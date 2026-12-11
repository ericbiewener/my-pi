// Loaded explicitly into each headless supervisor process.
import { randomUUID } from "node:crypto";
import { createWriteStream, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isObject } from "../../lib/config.ts";
import { formatCost, sessionUsage } from "../../lib/session-usage.ts";

export type FreshUsage = { cost: number; input?: number; output?: number; models?: string[]; sessionId?: string };

export type FreshEvent =
  | { type: "ready"; sessionId?: string; sessionFile?: string }
  | ({ type: "cost" } & FreshUsage)
  | { type: "text" | "activity" | "detail"; text: string };

type Worker = { name: string; directory: string; lastActivity?: string; lastDetail?: string };

export default function reportBatchProgress(pi: ExtensionAPI) {
  const ready = process.env.PI_FRESH_READY;
  const events = process.env.PI_FRESH_EVENTS === "1"
    ? createWriteStream("", { fd: 3, autoClose: false }) : undefined;
  if (!ready && !events) return;
  const workers = new Map<string, Worker>();
  const models = new Set<string>();
  let closed = false;
  let cancelling = false;
  let polling = false;
  let timer: NodeJS.Timeout | undefined;

  function report(type: "activity" | "text" | "detail", value: string) {
    if (closed) return;
    const text = stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
    if (events) events.write(JSON.stringify({ type, text }) + "\n");
    else if (type === "activity") process.stderr.write(text + "\n");
  }

  // Status files are display-only. The supervisor owns worker completion.
  async function refreshWorkers() {
    if (polling || closed) return;
    polling = true;
    try {
      for (const [id, worker] of workers) {
        try {
          const status = JSON.parse(await readFile(join(worker.directory, "status.json"), "utf8"));
          if (!workers.has(id) || closed) continue;
          const steps = Array.isArray(status.steps) ? status.steps : [];
          const step = steps.find((s: { status?: string }) => s.status === "running") ?? steps.at(-1) ?? status;
          const activity = [step.currentTool, step.currentPath, step.toolCount && `${step.toolCount} tool calls`]
            .filter(Boolean).join(" · ");
          if (activity && activity !== worker.lastActivity) {
            worker.lastActivity = activity;
            report("activity", `${worker.name} · ${activity}`);
          }
          const detail = [step.currentToolArgs, step.progressText, step.recentOutput?.at(-1)]
            .filter((value): value is string => typeof value === "string" && value.trim() !== "")
            .map(value => value.slice(-240)).join("\n");
          if (events && detail && detail !== worker.lastDetail) {
            worker.lastDetail = detail;
            report("detail", `${worker.name}\n${detail}`);
          }
        } catch { /* A new run may not have published its status yet. */ }
      }
    } finally { polling = false; }
  }

  pi.events.on("subagent:async-started", data => {
    if (!isObject(data) || typeof data.id !== "string" || typeof data.asyncDir !== "string") return;
    const name = typeof data.agent === "string" ? data.agent : "Worker";
    workers.set(data.id, { name, directory: data.asyncDir });
    report("activity", `${name} started`);
    timer ??= setInterval(() => void refreshWorkers(), 1500).unref();
  });
  pi.events.on("subagent:async-complete", data => {
    if (!isObject(data) || typeof data.runId !== "string") return;
    const worker = workers.get(data.runId);
    if (!worker) return;
    workers.delete(data.runId);
    report("activity", `${worker.name} returned${typeof data.status === "string" ? " · " + data.status : ""}`);
    if (!workers.size) { clearInterval(timer); timer = undefined; }
  });
  pi.on("message_update", event => {
    const update = event.assistantMessageEvent;
    if (events && update.type === "text_delta") report("text", update.delta);
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    if (events) {
      models.add(`${message.provider}/${message.responseModel ?? message.model}`);
      report("text", "\n");
    } else if (message.stopReason === "toolUse") {
      for (const part of message.content) if (part.type === "text" && part.text.trim()) report("activity", part.text);
    }
  });
  pi.on("tool_execution_start", event => {
    const detail = event.args?.command ?? event.args?.path ?? event.args?.agent ?? event.args?.action;
    report("activity", `→ ${event.toolName}${typeof detail === "string" ? " " + detail.split("\n")[0].slice(0, 200) : ""}`);
  });
  pi.on("tool_execution_end", event => {
    if (event.isError) report("activity", `✗ ${event.toolName} failed`);
  });

  // Ask the owning pi-subagents runtime to stop detached work before Pi quits.
  function stopWorker(id: string) {
    return new Promise<void>(resolve => {
      const requestId = randomUUID();
      const finish = (warning?: string) => {
        clearTimeout(timeout);
        unsubscribe();
        if (warning) process.stderr.write(warning + "\n");
        resolve();
      };
      const timeout = setTimeout(() => finish(`No stop acknowledgement for worker ${id}`), 2500);
      const unsubscribe = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, reply => {
        finish(isObject(reply) && reply.success === true ? undefined : `Could not confirm stop for worker ${id}`);
      });
      pi.events.emit("subagents:rpc:v1:request", { version: 1, requestId, method: "stop", params: { id } });
    });
  }
  async function cancel() {
    if (cancelling) return;
    cancelling = true;
    try { await Promise.all([...workers.keys()].map(stopWorker)); }
    finally { process.kill(process.pid, "SIGTERM"); }
  }
  pi.on("session_start", (_event, ctx) => {
    process.on("SIGUSR2", cancel);
    if (ready) writeFileSync(ready, String(process.pid));
    else events!.write(JSON.stringify({
      type: "ready", sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile(),
    } satisfies FreshEvent) + "\n");
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    closed = true;
    clearInterval(timer);
    if (ready) rmSync(ready, { force: true });
    process.off("SIGUSR2", cancel);
    const usage = sessionUsage(ctx.sessionManager.getEntries());
    if (events) {
      const sessionId = ctx.sessionManager.getSessionId();
      events.end(JSON.stringify({ type: "cost", ...usage, models: [...models], sessionId } satisfies FreshEvent) + "\n");
      await finished(events);
    } else {
      process.stderr.write(`pi-fresh: session cost ${formatCost(usage.cost)}\n`);
    }
  });
}
