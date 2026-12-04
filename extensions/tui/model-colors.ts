import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseColor, replaceControlCharacters } from "@earendil-works/pi-tui";
import { readConfig, saveConfig } from "../../lib/config.ts";

export interface ColorRule {
  model: string;
  thinking: string;
  color: string;
  shimmer?: boolean;
}

export const palette = {
  Green: "#83cf86", Yellow: "#e8c65a", Orange: "#f2974a", Red: "#ff6068", "Dark red": "#ac303a",
  Blue: "#82b5ff", Purple: "#cda1fa", Cyan: "#64cdd4", White: "#ffffff",
};

const green = parseColor(palette.Green);
const yellow = parseColor(palette.Yellow);
const thinkingColors = {
  off: green, minimal: green, low: green, medium: yellow,
  high: parseColor(palette.Orange), xhigh: parseColor(palette.Red), max: parseColor(palette["Dark red"]),
};
export const thinkingLevels = Object.keys(thinkingColors);

export function isPattern(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && replaceControlCharacters(value) === value;
}

export function isHexColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}

export function readColorRules(path: string): ColorRule[] {
  const rules = readConfig(path, []);
  if (!Array.isArray(rules) || !rules.every(rule =>
    rule && isPattern(rule.model) && isPattern(rule.thinking) && isHexColor(rule.color)
      && (rule.shimmer === undefined || typeof rule.shimmer === "boolean"))) {
    throw new Error("Each rule needs a model pattern, a thinking pattern, and a #RRGGBB color. Optional shimmer must be a boolean.");
  }
  return rules;
}

export function saveColorRules(path: string, previous: ColorRule[], next: ColorRule[]) {
  saveConfig(path, previous, next, readColorRules);
}

function matches(pattern: string, value: string): boolean {
  if (pattern === "*" || pattern === value) return true;
  const chars = Array.from(value);
  const tokens = Array.from(pattern);
  let offset = 0;
  let token = 0;
  let star = -1;
  let starEnd = 0;
  while (offset < chars.length) {
    if (tokens[token] === "*") {
      star = token++;
      starEnd = offset;
    } else if (tokens[token] === "?" || tokens[token] === chars[offset]) {
      offset++;
      token++;
    } else if (star >= 0) {
      // Let the last star consume one more character, then retry its suffix.
      offset = ++starEnd;
      token = star + 1;
    } else {
      return false;
    }
  }
  while (tokens[token] === "*") token++;
  return token === tokens.length;
}

export function modelColors(rules: ColorRule[], model: string | undefined, level: ReturnType<ExtensionAPI["getThinkingLevel"]>) {
  const rule = model === undefined ? undefined : rules.find(rule => matches(rule.model, model) && matches(rule.thinking, level));
  if (rule) {
    const color = parseColor(rule.color);
    return { name: color, thinking: color, shimmer: rule.shimmer ?? false };
  }
  return { name: yellow, thinking: thinkingColors[level] ?? thinkingColors.max, shimmer: false };
}
