import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { parseColor, replaceControlCharacters } from "@earendil-works/pi-tui";
import { readConfig, saveConfig } from "../../lib/config.ts";
import { pickColor } from "./color-settings.ts";
import { isHexColor, isPattern } from "./model-colors.ts";

export interface ItemStyle {
  color: string;
  shimmer: boolean;
}
export type ItemStyles = Partial<Record<string, ItemStyle>>;

export function statusItem(key: string) {
  return "status:" + (key === "live-context" ? "clm" : key);
}

const items = new Map(Object.entries({
  cwd: "CWD", branch: "Git branch", model: "Model name", thinking: "Thinking level", border: "Prompt border",
  context: "Context usage", input: "Input tokens", output: "Output tokens", cost: "Session cost",
  "status:clm": "CLM", "status:mcp": "MCP",
}));

export function readItemStyles(path: string): ItemStyles {
  const value = readConfig(path, {});
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object of footer item styles.");
  for (const [key, style] of Object.entries(value)) {
    if (!(items.has(key) || (key.startsWith("status:") && isPattern(key.slice(7)))) ||
        !style || !isHexColor(style.color) || typeof style.shimmer !== "boolean") {
      throw new Error(`Invalid footer style for ${replaceControlCharacters(key)}.`);
    }
  }
  return value as ItemStyles;
}

export async function configureItems(ui: ExtensionUIContext, path: string, statuses: () => string[], apply: (styles: ItemStyles) => void) {
  let styles = readItemStyles(path);
  apply(styles);
  while (true) {
    const choices = new Map<string, string>();
    const keys = new Set([...items.keys(), ...statuses().filter(key => key !== "mcp-auth").map(statusItem), ...Object.keys(styles)]);
    for (const key of keys) {
      const name = items.get(key) ?? replaceControlCharacters(key.slice(7));
      const style = styles[key];
      const detail = style ? ui.theme.style("■", { fg: parseColor(style.color) }) + " " + style.color + (style.shimmer ? " · shimmer" : "") : "Default";
      const label = items.has(key) ? name : `Extension · ${name}`;
      choices.set(`${label}  ${detail}`, key);
    }
    const custom = "Other extension status…";
    const selected = await ui.select("Footer colors · across all models", [...choices.keys(), custom, "Done"]);
    if (!selected || selected === "Done") return;
    let key = choices.get(selected);
    if (selected === custom) {
      const status = (await ui.input("Extension status key"))?.trim();
      if (!isPattern(status) || status === "mcp-auth") continue;
      key = statusItem(status);
    }
    if (!key) continue;
    const current = styles[key];
    const title = items.get(key) ?? key.slice(7);
    const next = { ...styles };
    const toggle = current?.shimmer ? "Turn shimmer off" : "Turn shimmer on";
    const action = current ? await ui.select(title, ["Change color", toggle, "Restore default"]) : "Change color";
    if (!action) continue;
    if (action === "Restore default") {
      delete next[key];
    } else if (action === toggle && current) {
      next[key] = { ...current, shimmer: !current.shimmer };
    } else {
      const color = await pickColor(ui, current?.color, `Color for ${title}`);
      if (!color) continue;
      const shimmer = await ui.select(`Shimmer · ${title}`, current?.shimmer ? ["On", "Off"] : ["Off", "On"]);
      if (!shimmer) continue;
      next[key] = { color, shimmer: shimmer === "On" };
    }
    saveConfig(path, styles, next, readItemStyles);
    styles = next;
    apply(styles);
  }
}
