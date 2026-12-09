import type { SessionEntry } from "@earendil-works/pi-coding-agent";

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

export function formatTokens(tokens: number): string {
  return compact.format(tokens);
}

function entryUsage(entry: SessionEntry) {
  if ("usage" in entry) return entry.usage;
  if (entry.type === "message") {
    const message = entry.message;
    if (message.role === "assistant" || message.role === "toolResult") return message.usage;
  }
}

export function sessionUsage(entries: SessionEntry[]) {
  let input = 0;
  let output = 0;
  let cost = 0;
  for (const entry of entries) {
    const usage = entryUsage(entry);
    if (!usage) continue;
    input += usage.input;
    output += usage.output;
    cost += usage.cost.total;
  }
  return { input, output, cost };
}

export function formatCost(cost: number): string {
  return cost > 0 && cost < 0.001 ? "<$0.001" : `$${cost.toFixed(3)}`;
}
