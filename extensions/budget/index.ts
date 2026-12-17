import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { reportError } from "../../lib/report-error.ts";

const precision = 9;
const usd = new Intl.NumberFormat("en", { style: "currency", currency: "USD", maximumFractionDigits: precision });

function dollars(amount: number) {
  return usd.format(amount).replace(/\.00$/, "");
}

function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" = "info") {
  if (ctx.hasUI) ctx.ui.notify(message, level);
  else process.stderr.write(message + "\n");
}

export default function budget(pi: ExtensionAPI) {
  let next: number | undefined;
  let active: { limit: number; spent: number; reached: boolean; warned: boolean } | undefined;
  let receivedPrompt = false;

  function status(ctx?: ExtensionContext) {
    const parts = [];
    if (active) parts.push(`budget ${dollars(active.spent)} / ${dollars(active.limit)}`);
    if (next) {
      const text = `next budget ${dollars(next)}`;
      parts.push(ctx?.mode === "tui" ? ctx.ui.theme.fg("success", text) : text);
    }
    return parts.join(" · ") || undefined;
  }

  pi.registerCommand("budget", {
    description: "Set a USD limit for the next prompt (/budget 2.50), check it (/budget), or clear it (/budget off)",
    async handler(args, ctx) {
      const command = args.trim();
      if (!command || command === "status") {
        return notify(ctx, status() ?? "No prompt budget set. Use /budget 2.50 for the next prompt.");
      }
      if (command === "off") {
        next = undefined;
        notify(ctx, "Cleared the next prompt’s budget.");
      } else {
        const match = /^\$?(\d+|\d*\.\d+)$/.exec(command);
        const amount = Number(match?.[1]);
        if (!Number.isFinite(amount) || amount <= 0) {
          return reportError(ctx, "Enter a positive USD amount, such as /budget 2.50, or use /budget off.");
        }
        if (amount !== Number(amount.toFixed(precision))) {
          return reportError(ctx, `Use at most ${precision} decimal places for the prompt budget.`);
        }
        next = amount;
        notify(ctx, `Budget for the next prompt only · ${dollars(next)}`);
      }
      ctx.ui.setStatus("budget", status(ctx));
    },
  });

  function finish(ctx: ExtensionContext) {
    if (!active) return;
    const { limit, spent, reached } = active;
    active = undefined;
    const total = `${dollars(spent)} of ${dollars(limit)}`;
    if (reached) notify(ctx, `Prompt budget reached · spent ${total}`, "warning");
    else notify(ctx, `Prompt cost · ${total}`);
  }

  // Pi can deliver queued prompts before agent_settled, and several messages
  // delivered together share one model request.
  pi.on("turn_start", () => { receivedPrompt = false; });
  pi.on("message_start", ({ message }, ctx) => {
    if (message.role !== "user" || receivedPrompt) return;
    receivedPrompt = true;
    if (!next && !active) return;
    finish(ctx);
    if (next) active = { limit: next, spent: 0, reached: false, warned: false };
    next = undefined;
    ctx.ui.setStatus("budget", status(ctx));
  });

  function charge(ctx: ExtensionContext, cost: number | undefined, finalAnswer = false) {
    if (!active || !cost) return;
    active.spent += cost;
    ctx.ui.setStatus("budget", status(ctx));
    // Round only the comparison so accumulated floating-point error can't buy another request.
    if (active.reached || Number(active.spent.toFixed(precision)) < active.limit) return;
    active.reached = true;
    // Aborting an already complete answer would also cancel the next queued prompt.
    if (!finalAnswer || !ctx.hasPendingMessages()) ctx.abort();
  }

  // A turn can contain several tools. Check the response before Pi executes
  // them, then count each tool's own usage when its result arrives.
  pi.on("message_end", ({ message }, ctx) => {
    if (!active) return;
    if (message.role === "toolResult") return charge(ctx, message.usage?.cost.total);
    if (message.role !== "assistant") return;
    const { cost, totalTokens } = message.usage;
    if (!active.warned && totalTokens && !cost.total && !cost.totalFromProvider) {
      active.warned = true;
      notify(ctx, "Pi recorded no cost for a model response. Unpriced usage cannot count toward the budget.", "warning");
    }
    charge(ctx, cost.total, message.stopReason === "stop" && !message.content.some(part => part.type === "toolCall"));
  });
  pi.on("session_compact", ({ compactionEntry }, ctx) => charge(ctx, compactionEntry.usage?.cost.total));

  pi.on("agent_settled", (_event, ctx) => {
    if (!active) return;
    finish(ctx);
    ctx.ui.setStatus("budget", status(ctx));
  });
  pi.on("session_shutdown", (_event, ctx) => {
    if (!active && !next) return;
    active = undefined;
    next = undefined;
    ctx.ui.setStatus("budget", undefined);
  });
}
