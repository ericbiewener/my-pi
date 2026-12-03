import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { parseColor } from "@earendil-works/pi-tui";
import { type ColorRule, isHexColor, isPattern, palette, readColorRules, saveColorRules, thinkingLevels } from "./model-colors.ts";

function swatch(ui: ExtensionUIContext, hex: string) {
  return ui.theme.style("■", { fg: parseColor(hex) });
}

async function editPattern(ui: ExtensionUIContext, field: string, current?: string) {
  let draft = current;
  while (true) {
    draft = await ui.editor(`${field} pattern (* matches any text, ? matches one character)`, draft);
    if (draft === undefined) return;
    const pattern = draft.trim();
    if (isPattern(pattern)) return pattern;
    ui.notify("Enter a single-line pattern. Use * to match everything.", "warning");
  }
}

async function pickThinking(ui: ExtensionUIContext, current = "*") {
  const levels = [...new Set([current, "*", ...thinkingLevels])];
  const labels = levels.map(level => level === "*" ? "* (any thinking level)" : level);
  const custom = "Custom pattern…";
  const choice = await ui.select("Thinking level", [...labels, custom]);
  if (choice === undefined) return;
  if (choice === custom) return editPattern(ui, "Thinking level", current === "*" ? undefined : current);
  return levels[labels.indexOf(choice)];
}

export async function pickColor(ui: ExtensionUIContext, current?: string, title = "Color for the model, thinking level, and prompt border") {
  const options = new Map<string, string>();
  if (current) options.set(`Current  ${current}  ${swatch(ui, current)}`, current);
  for (const [name, hex] of Object.entries(palette)) {
    if (hex !== current?.toLowerCase()) options.set(`${name}  ${hex}  ${swatch(ui, hex)}`, hex);
  }
  const custom = "Custom hex…";
  const choice = await ui.select(title, [...options.keys(), custom]);
  if (choice === undefined) return;
  if (choice !== custom) return options.get(choice);

  let draft = current;
  while (true) {
    draft = await ui.editor("Custom color (#RRGGBB)", draft);
    if (draft === undefined) return;
    const hex = draft.trim().toLowerCase();
    if (isHexColor(hex)) return hex;
    ui.notify("Use a six-digit hex color such as #83cf86.", "warning");
  }
}

async function editRule(ui: ExtensionUIContext, rule?: ColorRule): Promise<ColorRule | undefined> {
  const model = await editPattern(ui, "Model ID", rule?.model);
  if (model === undefined) return;
  const thinking = await pickThinking(ui, rule?.thinking);
  if (thinking === undefined) return;
  const color = await pickColor(ui, rule?.color);
  if (color === undefined) return;
  const shimmer = await ui.select("Shimmer · animate the prompt border, model name, and thinking level", rule?.shimmer ? ["On", "Off"] : ["Off", "On"]);
  if (shimmer !== undefined) return { model, thinking, color, shimmer: shimmer === "On" };
}

export async function configureColors(ui: ExtensionUIContext, path: string, apply: (rules: ColorRule[]) => void, openItems: () => Promise<void>) {
  let rules = readColorRules(path);
  apply(rules);
  while (true) {
    const labels = rules.map(({ model, thinking, color, shimmer }, i) =>
      `${i + 1}. ${model}  ·  ${thinking}  ·  ${color}  ${swatch(ui, color)}${shimmer ? "  ·  shimmer" : ""}`);
    const choice = await ui.select("Model colors · first matching rule wins", [...labels, "Add rule", "Footer items…", "Done"]);
    if (!choice || choice === "Done") return;
    if (choice === "Footer items…") {
      await openItems();
      continue;
    }
    const next = [...rules];
    if (choice === "Add rule") {
      const added = await editRule(ui);
      if (!added) continue;
      next.push(added);
    } else {
      const index = labels.indexOf(choice);
      const rule = rules[index];
      const toggle = rule.shimmer ? "Turn shimmer off" : "Turn shimmer on";
      const actions = ["Edit rule", toggle];
      if (index > 0) actions.push("Move up");
      if (index < rules.length - 1) actions.push("Move down");
      actions.push("Delete rule");
      const action = await ui.select(choice, actions);
      if (!action) continue;
      if (action === "Edit rule") {
        const edited = await editRule(ui, rule);
        if (!edited) continue;
        next[index] = edited;
      } else if (action === toggle) {
        next[index] = { ...rule, shimmer: !rule.shimmer };
      } else if (action === "Delete rule") {
        if (!await ui.confirm("Delete color rule?", choice)) continue;
        next.splice(index, 1);
      } else {
        const target = action === "Move up" ? index - 1 : index + 1;
        [next[index], next[target]] = [next[target], next[index]];
      }
    }
    saveColorRules(path, rules, next);
    rules = next;
    apply(rules);
  }
}
