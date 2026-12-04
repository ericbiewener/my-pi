import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export interface VisionSettings {
  model: string;
  thinkingLevel?: string;
}

export function supportedThinkingLevel(model: Model<Api>, requested: string) {
  const levels = getSupportedThinkingLevels(model);
  const level = levels.find(level => level === requested);
  if (!level) throw new Error("Thinking levels supported by " + model.id + ": " + levels.join(", ") + ".");
  return level;
}

function describe(settings: VisionSettings) {
  return settings.model + " (thinking: " + (settings.thinkingLevel ?? "provider default") + ")";
}

function currentFirst(choices: string[], current?: string) {
  if (!current || !choices.includes(current)) return choices;
  return [current, ...choices.filter(choice => choice !== current)];
}

export async function readModel(path: string): Promise<VisionSettings | undefined> {
  let json: string;
  try {
    json = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const { model, thinkingLevel } = JSON.parse(json) ?? {};
  if (typeof model !== "string" || !/^[^\s/]+\/\S+$/.test(model)) {
    throw new Error("Expected a model setting in provider/model-id format.");
  }
  if (thinkingLevel !== undefined && typeof thinkingLevel !== "string") {
    throw new Error("Expected a string for thinkingLevel.");
  }
  return { model, thinkingLevel };
}

async function saveModel(path: string, settings: VisionSettings | undefined) {
  if (!settings) return rm(path, { force: true });
  await mkdir(dirname(path), { recursive: true });
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(settings, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function configureModel(args: string, ctx: ExtensionCommandContext, path: string, current?: VisionSettings) {
  const input = args.trim();
  if (input === "status") {
    ctx.ui.notify(current ? "Vision fallback uses " + describe(current) : "Vision fallback is off.", "info");
    return current;
  }
  const available = new Map(ctx.modelRegistry.getAvailable().filter(model => model.input.includes("image"))
    .map(model => [model.provider + "/" + model.id, model]));
  let [choice, requested, extra]: (string | undefined)[] = input.split(/\s+/);
  if (extra || (choice === "off" && requested)) throw new Error("Use /vision-model provider/model-id [level].");
  if (!input) {
    if (!ctx.hasUI) throw new Error("Use /vision-model provider/model-id [level] or /vision-model off.");
    const options = currentFirst([...available.keys()].sort(), current?.model);
    choice = await ctx.ui.select("Vision fallback model" + (current ? " (current: " + describe(current) + ")" : ""), [
      ...options, "Turn off vision fallback",
    ]);
    if (!choice) return current;
    if (choice === "Turn off vision fallback") choice = "off";
  }
  if (choice === "off") {
    await saveModel(path, undefined);
    ctx.ui.notify("Vision fallback turned off.", "info");
    return;
  }
  const model = available.get(choice);
  if (!model) {
    throw new Error("Choose an available chat model with image input. Run /vision-model to see the list.");
  }
  if (!input && model.reasoning) {
    const levels = ["default", ...getSupportedThinkingLevels(model)];
    const previous = current?.model === choice ? current.thinkingLevel : undefined;
    requested = await ctx.ui.select("Thinking level for " + choice, currentFirst(levels, previous));
    if (!requested) return current;
  }
  const thinkingLevel = requested && requested !== "default" ? supportedThinkingLevel(model, requested) : undefined;
  const next = { model: choice, thinkingLevel };
  await saveModel(path, next);
  ctx.ui.notify("Vision fallback set to " + describe(next), "info");
  return next;
}
