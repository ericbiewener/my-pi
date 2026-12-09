import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { formatCost, formatTokens, sessionUsage } from "../../lib/session-usage.ts";

export function formatContextTokens(tokens: number): string {
  if (tokens >= 10_000 && tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`;
  return formatTokens(tokens).replace("K", "k");
}

export function usageFields(entries: SessionEntry[]): string[] {
  const { input, output, cost } = sessionUsage(entries);
  const fields = [`↑ ${formatTokens(input)}`, `↓ ${formatTokens(output)}`];
  if (cost > 0) fields.push(formatCost(cost));
  return fields;
}
