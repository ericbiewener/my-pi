import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey, Text } from "@earendil-works/pi-tui";
import { reportError } from "../../lib/report-error.ts";
import { formatCost } from "../../lib/session-usage.ts";
import type { MultiEvent } from "./reporter.ts";

type ItemResult = { item: string; text: string; cost?: number };
type Batch = { cancel(): void; toggleDetails(): void; dispose(): Promise<void> };

function plainText(text: string) {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

export default function multi(pi: ExtensionAPI) {
  let batch: Batch | undefined;

  pi.registerEntryRenderer<ItemResult>("multi-result", (entry, { expanded }, theme) => {
    const { item, text, cost } = entry.data!;
    const heading = `${item} · ${cost === undefined ? "cost unavailable" : formatCost(cost)}`;
    const lines = text.split("\n");
    const preview = !expanded && lines.length > 6 ? [...lines.slice(0, 6), "…"] : lines;
    return new Text([theme.fg("accent", heading), ...preview].join("\n").trimEnd(), 1, 0);
  });

  pi.on("session_shutdown", async () => { await batch?.dispose(); });

  pi.registerCommand("multi", {
    description: "Run a plan in headless Pi sessions. /multi details expands progress, /multi stop cancels.",
    async handler(args, ctx) {
      const command = args.trim();
      if (batch) {
        if (command === "stop") return batch.cancel();
        if (command === "details") return batch.toggleDetails();
        return reportError(ctx, "A batch is running. Use /multi details or /multi stop.");
      }
      if (!command || command === "stop" || command === "details") return reportError(ctx, "Usage: /multi <plan file>");
      if (!ctx.hasUI) return reportError(ctx, "Run pi-multi <plan file> from the shell.");
      if (!ctx.model) return reportError(ctx, "/multi needs an active model.");

      const model = `${ctx.model.provider}/${ctx.model.id}:${pi.getThinkingLevel()}`;
      const runner = spawn("pi-multi", ["--model", model, "--", command], {
        cwd: ctx.cwd,
        env: { ...process.env, PI_MULTI_EVENTS: "1" },
        stdio: ["ignore", "ignore", "pipe", "pipe"],
      });

      let item = "Starting batch";
      let cost: number | undefined;
      let recent = "";
      let diagnostic = "";
      let workerDetail = "";
      let expanded = false;
      let stopping = false;
      let disposed = false;
      let timer: NodeJS.Timeout | undefined;
      let completed = 0;
      let total = 0;
      let unhook: (() => void) | undefined;
      const closed = new Promise<void>(resolve => {
        runner.once("close", (code, signal) => {
          clearTimeout(timer);
          unhook?.();
          batch = undefined;
          try {
            if (disposed) return;
            ctx.ui.setWidget("multi", undefined);
            if (cost !== undefined) recordResult(stopping ? "Stopped" : "Session ended without a result");
            if (stopping) {
              ctx.ui.notify(`Batch stopped · ${item}${diagnostic.trim() ? "\n" + diagnostic.trim() : ""}`, "warning");
            } else if (code === 0 && completed === total && total > 0) {
              ctx.ui.notify(`Batch complete · ${completed} of ${total} items`, "info");
            } else {
              reportError(ctx, `Batch stopped · ${item}\n${diagnostic.trim() || signal || `pi-multi exited ${code}`}`);
            }
          } finally { resolve(); }
        });
      });
      function recordResult(text: string) {
        pi.appendEntry<ItemResult>("multi-result", { item, text, cost });
        if (cost !== undefined) {
          pi.sendMessage({
            customType: "multi-cost",
            content: `/multi ${plainText(command)} · ${item} · recorded session cost ${cost} USD`,
            display: false,
          }, { triggerTurn: false });
        }
        cost = undefined;
      }
      function render() {
        if (disposed) return;
        const heading = stopping ? `${item} · stopping` : `${item} · /multi details · Esc to stop`;
        const lines = recent.trim().split("\n").slice(expanded ? -14 : -4);
        if (expanded && workerDetail) lines.push(...workerDetail.split("\n").slice(-4));
        ctx.ui.setWidget("multi", [heading, ...lines.map(line => line.slice(-400))]);
      }
      function scheduleRender() {
        if (disposed || timer) return;
        timer = setTimeout(() => { timer = undefined; render(); }, 80);
      }
      function cancel() {
        if (stopping) return;
        stopping = true;
        runner.kill("SIGTERM");
        render();
      }
      batch = {
        cancel,
        toggleDetails() { expanded = !expanded; render(); },
        async dispose() {
          disposed = true;
          clearTimeout(timer);
          unhook?.();
          unhook = undefined;
          cancel();
          await closed;
        },
      };
      if (ctx.mode === "tui") {
        unhook = ctx.ui.onTerminalInput(data => {
          if (matchesKey(data, "escape") && ctx.isIdle()) { cancel(); return { consume: true }; }
        });
      }
      runner.on("error", error => {
        diagnostic += (error as NodeJS.ErrnoException).code === "ENOENT"
          ? "Could not find pi-multi on PATH." : error.message;
      });
      runner.stderr!.setEncoding("utf8");
      runner.stderr!.on("data", chunk => { diagnostic = (diagnostic + plainText(chunk)).slice(-4000); });
      const progress = createInterface({ input: runner.stdio[3] as Readable, crlfDelay: Infinity });
      progress.on("line", line => {
        if (disposed) return;
        let event: MultiEvent;
        try { event = JSON.parse(line); }
        catch {
          diagnostic += "\nInvalid progress event from pi-multi.";
          cancel();
          return;
        }
        switch (event.type) {
          case "item":
            total = event.total;
            item = `Item ${event.index}/${total}`;
            cost = undefined;
            recent = "";
            workerDetail = "";
            render();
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
            if (Number.isFinite(event.cost) && event.cost >= 0) cost = event.cost;
            return;
          case "result":
            completed++;
            recordResult(plainText(event.text));
            break;
        }
        scheduleRender();
      });
      render();
    },
  });
}
