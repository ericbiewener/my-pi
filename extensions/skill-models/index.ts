import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isObject, readConfigObject } from "../../lib/config.ts";
import { reportError } from "../../lib/report-error.ts";
import { commandForInput, deliveredCommand, taggedPrompt } from "./commands.ts";

type Model = NonNullable<ExtensionContext["model"]>;
type PinKey = "skillModels" | "commandModels";

export function readPins(path: string, key: PinKey) {
  const config = readConfigObject(path);
  const pins = config[key];
  if (pins !== undefined && !isObject(pins)) {
    throw new Error(`Expected ${key} in ${path} to map names to model IDs.`);
  }
  return { config, pins: pins ?? {} };
}

export default function skillModels(pi: ExtensionAPI) {
  const configPath = join(getAgentDir(), "my-pi.json");
  let restore: { model: Model; thinking: ReturnType<typeof pi.getThinkingLevel>; target: Model } | undefined;
  let turnModel: Model | undefined;

  function pinnedModel(command: string, ctx: ExtensionContext) {
    const skill = command.startsWith("skill:");
    const name = skill ? command.slice("skill:".length) : command;
    const { pins } = readPins(configPath, skill ? "skillModels" : "commandModels");
    if (!Object.hasOwn(pins, name)) return;
    const pin = pins[name];
    const match = typeof pin === "string" && /^([^/\s]+)\/(\S+)$/.exec(pin);
    if (!match) throw new Error(`Use a provider/model-id string for "${name}" in ${configPath}.`);
    const model = ctx.modelRegistry.find(match[1], match[2]);
    if (!model) throw new Error(`Pi has no model named ${pin}.`);
    if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error(`No credentials configured for ${pin}.`);
    return model;
  }

  for (const kind of ["skill", "command"] as const) {
    pi.registerCommand(`${kind}-models`, {
      description: `Choose which model runs a ${kind}`,
      async handler(_args, ctx) {
        if (!ctx.hasUI) return reportError(ctx, `Open /${kind}-models in Pi or edit ${configPath}.`);
        try {
          const { configureModelPin } = await import("./settings.ts");
          await configureModelPin(pi, ctx, configPath, kind);
        } catch (error) {
          reportError(ctx, `Could not configure ${kind} models in ${configPath}. ${error}`);
        }
      },
    });
  }

  // Reject an unusable pin before Pi records the prompt or adds it to a queue.
  pi.on("input", async (event, ctx) => {
    const command = commandForInput(pi, event);
    if (!command) return;
    try {
      if (!pinnedModel(command.name, ctx) || command.source === "skill") return;
      return { action: "transform", text: await taggedPrompt(command, event.text) };
    } catch (error) {
      reportError(ctx, `/${command.name} stopped. ${error}`);
      return { action: "handled" };
    }
  });

  pi.on("turn_start", () => { turnModel = undefined; });
  // A later selection by the user becomes the session model to return to.
  pi.on("model_select", () => { restore = undefined; });
  pi.on("message_start", async ({ message }, ctx) => {
    if (message.role !== "user") return;
    const command = deliveredCommand(pi, message);
    if (!command) return;
    try {
      // Wait for delivery so a queued command cannot change an in-flight request.
      const target = pinnedModel(command, ctx);
      if (!target) return;
      if (turnModel && (target.provider !== turnModel.provider || target.id !== turnModel.id)) {
        throw new Error("Commands delivered together require different models. Run them separately.");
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
      reportError(ctx, `/${command} stopped. ${error}`);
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
      reportError(ctx, `Could not restore ${previous.model.provider}/${previous.model.id}. ${error}`);
    }
  });
}
