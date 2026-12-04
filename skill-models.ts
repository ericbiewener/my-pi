import { readFileSync } from "node:fs";
import { parseFrontmatter, parseSkillBlock, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Model = NonNullable<ExtensionContext["model"]>;

function report(ctx: ExtensionContext, message: string) {
  if (ctx.mode === "print" || ctx.mode === "json") process.stderr.write(message + "\n");
  else ctx.ui.notify(message, "error");
}

export function installSkillModels(pi: ExtensionAPI) {
  let restore: { model: Model; thinking: ReturnType<typeof pi.getThinkingLevel>; target: Model } | undefined;
  let turnModel: Model | undefined;

  function skillModel(name: string, ctx: ExtensionContext, location?: string) {
    // Use Pi's winning skill, including command-only skills and those from packages.
    const command = pi.getCommands().find(command => command.source === "skill" && command.name === `skill:${name}`);
    if (!command || (location !== undefined && location !== command.sourceInfo.path)) return;
    const { frontmatter } = parseFrontmatter(readFileSync(command.sourceInfo.path, "utf8"));
    if (frontmatter.model === undefined) return;
    const match = typeof frontmatter.model === "string" && /^([^/\s]+)\/(\S+)$/.exec(frontmatter.model);
    if (!match) throw new Error("Use model: provider/model-id in the skill frontmatter.");
    const model = ctx.modelRegistry.find(match[1], match[2]);
    if (!model) throw new Error(`Pi has no model named ${frontmatter.model}.`);
    if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error(`No credentials configured for ${frontmatter.model}.`);
    return model;
  }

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
