import { join } from "node:path";
import { getAgentDir, parseSkillBlock, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readConfig } from "./color-config.ts";

type Model = NonNullable<ExtensionContext["model"]>;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readSkillModelConfig(path: string): Record<string, unknown> & { skillModels?: Record<string, unknown> } {
  const config = readConfig(path, {});
  if (!isObject(config)) throw new Error(`Expected a JSON object in ${path}.`);
  if (config.skillModels !== undefined && !isObject(config.skillModels)) {
    throw new Error(`Expected skillModels in ${path} to map skill names to model IDs.`);
  }
  return config;
}

function report(ctx: ExtensionContext, message: string) {
  if (ctx.mode === "print" || ctx.mode === "json") process.stderr.write(message + "\n");
  else ctx.ui.notify(message, "error");
}

export function installSkillModels(pi: ExtensionAPI) {
  const configPath = join(getAgentDir(), "my-pi.json");
  let restore: { model: Model; thinking: ReturnType<typeof pi.getThinkingLevel>; target: Model } | undefined;
  let turnModel: Model | undefined;

  function skillModel(name: string, ctx: ExtensionContext, location?: string) {
    // Use Pi's winning skill, including command-only skills and those from packages.
    const command = pi.getCommands().find(command => command.source === "skill" && command.name === `skill:${name}`);
    if (!command || (location !== undefined && location !== command.sourceInfo.path)) return;
    const pins = readSkillModelConfig(configPath).skillModels;
    if (!pins || !Object.hasOwn(pins, name)) return;
    const pin = pins[name];
    const match = typeof pin === "string" && /^([^/\s]+)\/(\S+)$/.exec(pin);
    if (!match) throw new Error(`Use a provider/model-id string for "${name}" in ${configPath}.`);
    const model = ctx.modelRegistry.find(match[1], match[2]);
    if (!model) throw new Error(`Pi has no model named ${pin}.`);
    if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error(`No credentials configured for ${pin}.`);
    return model;
  }

  pi.registerCommand("skill-models", {
    description: "Choose which model runs a skill",
    async handler(_args, ctx) {
      if (!ctx.hasUI) return report(ctx, `Open /skill-models in Pi or edit ${configPath}.`);
      try {
        const { configureSkillModel } = await import("./skill-model-settings.ts");
        await configureSkillModel(pi, ctx, configPath);
      } catch (error) {
        report(ctx, `Could not configure skill models in ${configPath}. ${error}`);
      }
    },
  });

  // Reject an unusable pin before Pi records the prompt or adds it to a queue.
  pi.on("input", (event, ctx) => {
    if (!event.text.startsWith("/skill:")) return;
    // Match Pi's native /skill:name argument boundary.
    const name = event.text.split(" ", 1)[0].slice(7);
    try {
      skillModel(name, ctx);
    } catch (error) {
      report(ctx, `/skill:${name} stopped. ${error}`);
      return { action: "handled" };
    }
  });

  pi.on("turn_start", () => { turnModel = undefined; });
  // A later selection by the user becomes the session model to return to.
  pi.on("model_select", () => { restore = undefined; });
  pi.on("message_start", async ({ message }, ctx) => {
    if (message.role !== "user") return;
    const text = typeof message.content === "string" ? message.content :
      message.content.find(part => part.type === "text")?.text;
    if (!text?.startsWith("<skill ")) return;
    const skill = parseSkillBlock(text);
    if (!skill) return;
    try {
      // Wait for delivery so a queued command cannot change an in-flight request.
      const target = skillModel(skill.name, ctx, skill.location);
      if (!target) return;
      if (turnModel && (target.provider !== turnModel.provider || target.id !== turnModel.id)) {
        throw new Error("Skills delivered together require different models. Run them separately.");
      }
      turnModel = target;
      const current = ctx.model;
      if (current?.provider === target.provider && current.id === target.id) return;
      if (!current) throw new Error("Pi has no current model to restore.");
      const previous = restore ?? { model: current, thinking: pi.getThinkingLevel() };
      if (!await pi.setModel(target)) throw new Error(`Pi could not select ${target.provider}/${target.id}.`);
      restore = { ...previous, target };
    } catch (error) {
      ctx.abort();
      report(ctx, `/skill:${skill.name} stopped. ${error}`);
    }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    const previous = restore;
    restore = undefined;
    if (!previous || ctx.model?.provider !== previous.target.provider || ctx.model.id !== previous.target.id) return;
    try {
      if (!await pi.setModel(previous.model)) throw new Error("Model is unavailable.");
      pi.setThinkingLevel(previous.thinking);
    } catch (error) {
      report(ctx, `Could not restore ${previous.model.provider}/${previous.model.id}. ${error}`);
    }
  });
}
