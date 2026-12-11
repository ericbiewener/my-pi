import { existsSync } from "node:fs";
import type { ImageContent } from "@earendil-works/pi-ai";
import { type EntryRenderer, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { isObject } from "../../lib/config.ts";
import { readSubmission } from "../../lib/read-plan.ts";
import { reportError } from "../../lib/report-error.ts";
import { formatCost, formatTokens } from "../../lib/session-usage.ts";
import type { FreshEvent, FreshUsage } from "./reporter.ts";
import { type ChildPrompt, plainText, startPrompt } from "./runner.ts";

type ItemResult = { item: string; text: string } & Partial<FreshUsage>;
type Prompt = ChildPrompt & { source?: string; index: number; total: number };

// Saved parent sessions can contain entries written before the extension was renamed.
function matchesEntry(customType: string, kind: "session" | "result" | "mode") {
  return customType === `fresh-${kind}` || customType === `multi-${kind}`;
}

function preview(text: string) {
  const line = plainText(text).replace(/\s+/g, " ").trim();
  return line.length > 100 ? line.slice(0, 99) + "…" : line || "Image attachment";
}

async function changeModel(ctx: ExtensionContext, prompt: Prompt, signal: AbortSignal) {
  const available = new Set(ctx.modelRegistry.getAvailable().map(model => `${model.provider}/${model.id}`));
  if (!available.size) return ctx.ui.notify("Pi has no available models.", "info");

  const scoped = ctx.scopedModels.map(({ model }) => `${model.provider}/${model.id}`);
  const ordered = new Set([prompt.model, ...scoped, ...[...available].sort()]);
  const choices = [...ordered].filter(id => available.has(id));
  const selection = await ctx.ui.select(`Change model · currently ${prompt.model}`, choices, { signal });
  if (!signal.aborted && selection && available.has(selection)) prompt.model = selection;
}

function startBatch(pi: ExtensionAPI, ctx: ExtensionContext, prompts: Prompt[], onDone: () => void) {
  let [active, ...pending] = prompts;
  let runner: ReturnType<typeof startPrompt> | undefined;
  let activeSessionId: string | undefined;
  let usage: FreshUsage | undefined;
  let recent = "";
  let workerDetail = "";
  let expanded = false;
  let stopping = false;
  let disposed = false;
  let timer: NodeJS.Timeout | undefined;
  let finished = 0;
  const dialogs = new AbortController();
  let pause: Promise<void> | undefined;
  let resume: (() => void) | undefined;

  function item() { return `Item ${active.index}/${active.total}`; }
  function label() { return preview(active.source ?? active.text); }

  function recordResult(text: string) {
    pi.appendEntry<ItemResult>("fresh-result", { item: item(), text, ...usage });
    if (usage) {
      pi.sendMessage({
        customType: "fresh-cost",
        content: `/fresh ${label()} · ${item()} · recorded session cost ${usage.cost} USD`,
        display: false,
      }, { triggerTurn: false });
    }
  }

  function render() {
    if (disposed) return;
    const controls = stopping ? "stopping" : pause ? "queue editor open" : "/fresh · /fresh details · /fresh stop";
    const queued = pending.length ? ` · ${pending.length} queued` : "";
    const heading = `${item()}${!runner && finished ? " complete" : ""} · ${label()}${queued} · ${controls}`;
    const lines = recent.trim().split("\n").slice(expanded ? -14 : -4);
    if (expanded && workerDetail) lines.push(...workerDetail.split("\n").slice(-4));
    ctx.ui.setWidget("fresh", [heading, ...lines.map(line => line.slice(-400))]);
  }

  function cancel() {
    if (stopping) return;
    stopping = true;
    dialogs.abort();
    resume?.();
    runner?.cancel();
    render();
  }

  async function editQueue() {
    if (stopping || pause) return;
    if (!pending.length) return ctx.ui.notify(`No prompts waiting · ${item()} · ${preview(active.text)}`, "info");

    pause = new Promise<void>(resolve => { resume = resolve; });
    render();
    const dialog = { signal: dialogs.signal };
    const positions = () => pending.map((prompt, i) => `${i + 1}. ${preview(prompt.text)} · ${prompt.model}`);
    try {
      while (pending.length && !dialogs.signal.aborted) {
        const rows = positions();
        const choice = await ctx.ui.select("Queued prompts", [...rows, "Resume queue"], dialog);
        if (!choice || choice === "Resume queue" || dialogs.signal.aborted) break;
        const index = rows.indexOf(choice);
        if (index < 0) continue;
        const prompt = pending[index];
        const actions = ["Edit prompt", "Change model…"];
        if (pending.length > 1) actions.push("Move to position…");
        actions.push("Delete prompt");
        const action = await ctx.ui.select(choice, actions, dialog);
        if (!action || dialogs.signal.aborted) continue;
        if (action === "Edit prompt") {
          const draft = await ctx.ui.editor(`Edit queued prompt ${index + 1}`, prompt.text);
          if (draft === undefined || dialogs.signal.aborted) continue;
          if (draft.trim()) prompt.text = draft;
          else ctx.ui.notify("A queued prompt needs text. Kept the previous prompt.", "warning");
        } else if (action === "Change model…") {
          await changeModel(ctx, prompt, dialogs.signal);
        } else if (action === "Move to position…") {
          const slots = positions();
          const destination = await ctx.ui.select(`Choose final position for ${preview(prompt.text)}`, slots, dialog);
          if (!destination || dialogs.signal.aborted) continue;
          const target = slots.indexOf(destination);
          if (target < 0 || target === index) continue;
          pending.splice(index, 1);
          pending.splice(target, 0, prompt);
        } else if (action === "Delete prompt") {
          const confirmed = await ctx.ui.confirm("Delete queued prompt?", choice, dialog);
          if (!confirmed || dialogs.signal.aborted) continue;
          pending.splice(index, 1);
          render();
        }
      }
    } finally {
      resume?.();
      resume = undefined;
      pause = undefined;
      render();
    }
  }

  function onEvent(event: FreshEvent) {
    if (disposed) return;
    switch (event.type) {
      case "ready":
        activeSessionId = event.sessionId;
        if (event.sessionId && event.sessionFile) {
          pi.appendEntry("fresh-session", {
            sessionId: event.sessionId, sessionFile: event.sessionFile, label: `${item()} · ${preview(active.text)}`,
          });
        }
        return;
      case "text":
        recent = (recent + plainText(event.text)).slice(-8000);
        break;
      case "activity":
        recent = (recent.trimEnd() + "\n" + plainText(event.text) + "\n").slice(-8000);
        break;
      case "detail":
        workerDetail = plainText(event.text);
        break;
      case "cost":
        if (Number.isFinite(event.cost) && event.cost >= 0) {
          const { cost, input, output, models, sessionId } = event;
          usage = { cost, input, output, models, sessionId };
        }
        return;
    }
    timer ??= setTimeout(() => { timer = undefined; render(); }, 80);
  }

  async function runQueue() {
    try {
      for (;;) {
        if (stopping) break;
        const started = performance.now();
        runner = startPrompt(active, onEvent);
        render();
        const exit = await runner.closed;
        runner = undefined;
        activeSessionId = undefined;
        if (disposed) return;
        if (!exit.success || stopping) {
          if (usage) recordResult(stopping ? "Stopped" : "Session ended without a result");
          if (!stopping) throw new Error(exit.diagnostic);
          break;
        }
        recordResult(exit.text);
        finished++;
        pi.events.emit("fresh:item-complete", { index: active.index, total: active.total, elapsedMs: performance.now() - started });
        ctx.ui.notify(`${item()} complete`, "info");

        if (pause) { render(); await pause; }
        if (stopping) break;
        const next = pending.shift();
        if (!next) {
          ctx.ui.notify(`Batch complete · ${finished} ${finished === 1 ? "item" : "items"}`, "info");
          return;
        }
        active = next;
        usage = undefined;
        recent = "";
        workerDetail = "";
      }
      if (!disposed) ctx.ui.notify(stoppedMessage(), "warning");
    } catch (error) {
      if (!disposed) reportError(ctx, `${stoppedMessage()}\n${error instanceof Error ? error.message : error}`);
    } finally {
      dialogs.abort();
      clearTimeout(timer);
      if (!disposed) ctx.ui.setWidget("fresh", undefined);
      disposed = true;
      onDone();
    }
  }

  function stoppedMessage() {
    const dropped = pending.length ? ` · discarded ${pending.length} queued ${pending.length === 1 ? "prompt" : "prompts"}` : "";
    return `Batch stopped · ${label()} · ${item()}${dropped}`;
  }

  const closed = Promise.resolve().then(runQueue);
  return {
    get activeSessionId() { return activeSessionId; },
    enqueue(next: Prompt[]) {
      if (stopping) return reportError(ctx, "The batch is stopping. Submit the prompts after it stops.");
      pending = pending.concat(next);
      ctx.ui.notify(`Queued /fresh ${preview(next[0].source ?? next[0].text)} · ${pending.length} waiting`, "info");
      render();
    },
    editQueue, cancel,
    toggleDetails() { expanded = !expanded; render(); },
    async dispose() {
      disposed = true;
      cancel();
      await closed;
    },
  };
}

async function resumeChild(ctx: ExtensionCommandContext, batch?: ReturnType<typeof startBatch>) {
  const children = new Map<string, { label: string; file?: string }>();
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "custom" || !isObject(entry.data)) continue;
    const { sessionId, sessionFile, label, item, text } = entry.data;
    if (typeof sessionId !== "string" || !sessionId || sessionId === batch?.activeSessionId) continue;
    if (matchesEntry(entry.customType, "session") && typeof sessionFile === "string" && typeof label === "string") {
      children.set(sessionId, { label, file: sessionFile });
    } else if (matchesEntry(entry.customType, "result") && !children.has(sessionId) && typeof item === "string" && typeof text === "string") {
      // Older results have the session ID and the response, but no saved path or prompt.
      children.set(sessionId, { label: `${item} · ${preview(text)}` });
    }
  }
  if (!children.size) return ctx.ui.notify("No /fresh child sessions are ready to resume in this session.", "info");

  const sessions = [...children.entries()].reverse();
  const rows = sessions.map(([, child], i) => `${i + 1}. ${child.label}`);
  const title = batch ? "Resume a child session (switching stops the current queue)" : "Resume a child session";
  const choice = await ctx.ui.select(title, rows);
  const selected = choice && sessions[rows.indexOf(choice)];
  if (!selected) return;
  const [id, child] = selected;
  const file = child.file && existsSync(child.file) ? child.file
    : SessionManager.findById(ctx.cwd, id, ctx.sessionManager.getSessionDir()) ?? SessionManager.findById(ctx.cwd, id);
  if (!file) return ctx.ui.notify(`Could not find the saved /fresh session ${id}.`, "warning");
  await ctx.switchSession(file);
}

export default function fresh(pi: ExtensionAPI) {
  let batch: ReturnType<typeof startBatch> | undefined;
  let modeEnabled = false;

  function showMode(ctx: ExtensionContext) {
    ctx.ui.setStatus("fresh-mode", modeEnabled ? "fresh mode" : undefined);
  }

  function submit(input: string, ctx: ExtensionContext, images?: ImageContent[]) {
    if (!ctx.model) return reportError(ctx, "/fresh needs an active model.");
    const model = `${ctx.model.provider}/${ctx.model.id}`;
    const thinkingLevel = pi.getThinkingLevel();
    try {
      const { source, prompts } = readSubmission(input, ctx.cwd);
      const items = prompts.map((text, i) => ({ text, images, source, cwd: ctx.cwd, model, thinkingLevel, index: i + 1, total: prompts.length }));
      if (batch) batch.enqueue(items);
      else batch = startBatch(pi, ctx, items, () => { batch = undefined; });
    } catch (error) {
      reportError(ctx, error instanceof Error ? error.message : String(error));
    }
  }

  const renderResult: EntryRenderer<ItemResult> = (entry, { expanded }, theme) => {
    const { item, text, cost, input, output, models, sessionId } = entry.data!;
    const fields = [item];
    if (models?.length) fields.push(plainText(models.join(", ")).replace(/\s+/g, " "));
    if (typeof input === "number" && typeof output === "number") fields.push(`↑ ${formatTokens(input)} ↓ ${formatTokens(output)}`);
    fields.push(cost === undefined ? "cost unavailable" : formatCost(cost));
    if (sessionId) fields.push(sessionId);
    const lines = text.split("\n");
    const preview = !expanded && lines.length > 6 ? [...lines.slice(0, 6), "…"] : lines;
    return new Text([theme.fg("accent", fields.join(" · ")), ...preview].join("\n").trimEnd(), 1, 0);
  };
  pi.registerEntryRenderer("fresh-result", renderResult);
  pi.registerEntryRenderer("multi-result", renderResult);

  pi.on("session_start", (_event, ctx) => {
    modeEnabled = false;
    if (!ctx.hasUI) return;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && matchesEntry(entry.customType, "mode")) modeEnabled = entry.data === true;
    }
    showMode(ctx);
  });
  pi.on("session_shutdown", async () => { await batch?.dispose(); });

  pi.on("input", (event, ctx) => {
    if (!modeEnabled || !ctx.hasUI || event.source === "extension") return;
    if (event.text.trim() || event.images?.length) submit(event.text, ctx, event.images);
    return { action: "handled" };
  });

  pi.registerCommand("fresh", {
    description: "View or edit the queue. /fresh resume opens a child session. /fresh on or off switches fresh mode. /fresh <prompt or file> queues once.",
    async handler(args, ctx) {
      const command = args.trim();
      if (!ctx.hasUI) return reportError(ctx, "Run pi-fresh <plan file> from the shell.");
      if (command === "resume") return resumeChild(ctx, batch);
      if (command === "on" || command === "off") {
        const enabled = command === "on";
        if (enabled !== modeEnabled) pi.appendEntry("fresh-mode", enabled);
        modeEnabled = enabled;
        showMode(ctx);
        return ctx.ui.notify(enabled ? "Fresh mode on · messages go to the queue · /fresh off to exit" : "Fresh mode off · messages go to this conversation", "info");
      }
      if (!command || command === "queue") {
        if (batch) return batch.editQueue();
        return ctx.ui.notify("The /fresh queue is empty.", "info");
      }
      if (command === "stop" || command === "details") {
        if (!batch) return ctx.ui.notify("The /fresh queue is empty.", "info");
        return command === "stop" ? batch.cancel() : batch.toggleDetails();
      }
      submit(command, ctx);
    },
  });
}
