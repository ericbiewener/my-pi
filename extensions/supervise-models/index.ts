import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isObject, readConfigObject } from "../../lib/config.ts";
import { reportError } from "../../lib/report-error.ts";

const marker = "<!-- my-pi:supervise -->\n";

export default function superviseModels(pi: ExtensionAPI) {
  const template = join(getAgentDir(), "prompts", "supervise.md");
  const path = join(getAgentDir(), "my-pi.json");

  async function selectModel(ctx: ExtensionContext, deferSwitch = false) {
    const { superviseModels: models, commandModels } = readConfigObject(path);
    if (models === undefined) return;
    // A temporary command pin takes precedence when the pinning extension is enabled.
    if (isObject(commandModels) && Object.hasOwn(commandModels, "supervise") &&
        pi.getCommands().some(cmd => cmd.source === "extension" && cmd.name === "command-models")) return;
    if (!Array.isArray(models) || !models.every(id => typeof id === "string" && /^[^/\s]+\/\S+$/.test(id))) {
      throw new Error(`Expected superviseModels in ${path} to be an array of provider/model-id strings.`);
    }
    if (!models.length || (ctx.model && models.includes(`${ctx.model.provider}/${ctx.model.id}`))) return;

    const first: string = models[0];
    const slash = first.indexOf("/");
    const target = ctx.modelRegistry.find(first.slice(0, slash), first.slice(slash + 1));
    if (!target) throw new Error(`Pi has no model named ${first}.`);
    if (!ctx.modelRegistry.hasConfiguredAuth(target)) throw new Error(`No credentials configured for ${first}.`);
    if (!deferSwitch && !await pi.setModel(target)) throw new Error(`Pi could not select ${first}.`);
  }

  // Switch before Pi checks the idle session's credentials and processes attachments.
  pi.on("input", async (event, ctx) => {
    if (!/^\/supervise(?:\s|$)/.test(event.text) || event.source === "extension") return;
    const command = pi.getCommands().find(command => command.name === "supervise");
    if (command?.source !== "prompt" || command.sourceInfo.path !== template) return;
    try {
      await selectModel(ctx, !ctx.isIdle());
    } catch (error) {
      reportError(ctx, `/supervise stopped. ${error}`);
      return { action: "handled" };
    }
  });

  // Queued prompts reach this point already expanded, just before their model request.
  pi.on("message_start", async ({ message }, ctx) => {
    if (message.role !== "user") return;
    const content = message.content;
    const text = typeof content === "string" ? content : content.find(part => part.type === "text")?.text;
    if (!text?.startsWith(marker)) return;
    try {
      await selectModel(ctx);
    } catch (error) {
      ctx.abort();
      reportError(ctx, `/supervise stopped. ${error}`);
    }
  });
}
