import type { SessionEntry } from "@earendil-works/pi-coding-agent";

function entryUsage(entry: SessionEntry) {
  if ("usage" in entry) return entry.usage;
  if (entry.type === "message") {
    const message = entry.message;
    if (message.role === "assistant" || message.role === "toolResult") return message.usage;
  }
}

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

export function formatContextTokens(tokens: number): string {
  if (tokens >= 10_000 && tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`;
  return compact.format(tokens).replace("K", "k");
}

export function usageFields(entries: SessionEntry[]): string[] {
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

  const fields = [`↑ ${compact.format(input)}`, `↓ ${compact.format(output)}`];
  if (cost > 0) fields.push(cost < 0.001 ? "<$0.001" : `$${cost.toFixed(3)}`);
  return fields;
}
