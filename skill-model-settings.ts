import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { saveConfig } from "./color-config.ts";
import { readSkillModelConfig } from "./skill-models.ts";

export async function configureSkillModel(pi: ExtensionAPI, ctx: ExtensionContext, path: string) {
  const skills = pi.getCommands().filter(command => command.source === "skill")
    .map(command => command.name.slice("skill:".length)).sort();
  if (!skills.length) return ctx.ui.notify("Pi has no available skills.", "info");
  const skill = await ctx.ui.select("Choose a skill", skills);
  if (skill === undefined) return;

  const config = readSkillModelConfig(path);
  const pins = config.skillModels ?? {};
  const hasPin = Object.hasOwn(pins, skill);
  const current = hasPin ? pins[skill] : undefined;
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
  const title = typeof current === "string" ? `Model for ${skill} (currently ${current})` : `Model for ${skill}`;
  const selection = await ctx.ui.select(title, options);
  if (selection === undefined) return;
  const choice = activeId && selection === pinActive ? activeId : selection;
  if (choice === useSession ? !hasPin : choice === current) return;
  const updated = { ...pins, [skill]: choice };
  if (choice === useSession) delete updated[skill];
  saveConfig(path, config, { ...config, skillModels: updated }, readSkillModelConfig,
    "Another session changed the settings. Reopen /skill-models to edit the latest version.");
  ctx.ui.notify(choice === useSession ? `${skill} will use the session model.` : `${skill} will use ${choice}.`, "info");
}
