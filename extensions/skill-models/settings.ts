import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readConfigObject, saveConfig } from "../../lib/config.ts";
import { supportsCommand } from "./commands.ts";
import { readPins } from "./index.ts";

export async function configureModelPin(pi: ExtensionAPI, ctx: ExtensionContext, path: string, kind: "skill" | "command") {
  const commands = pi.getCommands();
  const names = kind === "skill"
    ? commands.filter(cmd => cmd.source === "skill").map(cmd => cmd.name.slice("skill:".length))
    : commands.filter((cmd, i) => supportsCommand(cmd) && commands.findIndex(c => c.name === cmd.name) === i)
        .map(cmd => cmd.name);
  if (!names.length) return ctx.ui.notify(`Pi has no available ${kind}s.`, "info");
  const name = await ctx.ui.select(`Choose a ${kind}`, names.sort());
  if (name === undefined) return;

  const key = `${kind}Models` as const;
  const { config, pins } = readPins(path, key);
  const hasPin = Object.hasOwn(pins, name);
  const current = hasPin ? pins[name] : undefined;
  const activeModel = ctx.model;
  const activeId = activeModel && `${activeModel.provider}/${activeModel.id}`;
  const models = ctx.modelRegistry.getAvailable().map(model => `${model.provider}/${model.id}`).sort();
  if (!models.length && !hasPin && !activeId) return ctx.ui.notify("Pi has no available models.", "info");
  const useSession = "Use session model";
  const pinActive = activeId && `Pin current model (${activeId})`;
  const options = typeof current === "string" && models.includes(current)
    ? [current, useSession, ...models.filter(id => id !== current)]
    : [useSession, ...models];
  if (pinActive) options.splice(1, 0, pinActive);
  const title = typeof current === "string" ? `Model for ${name} (currently ${current})` : `Model for ${name}`;
  const selection = await ctx.ui.select(title, options);
  if (selection === undefined) return;
  const choice = activeId && selection === pinActive ? activeId : selection;
  if (choice === useSession ? !hasPin : choice === current) return;
  const updated = { ...pins, [name]: choice };
  if (choice === useSession) delete updated[name];
  saveConfig(path, config, { ...config, [key]: updated }, readConfigObject,
    `Another session changed the settings. Reopen /${kind}-models to edit the latest version.`);
  ctx.ui.notify(choice === useSession ? `${name} will use the session model.` : `${name} will use ${choice}.`, "info");
}
