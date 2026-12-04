import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { projectImages, type Analysis } from "./analysis.ts";
import { clipboardImages } from "./clipboard.ts";
import { configureModel, readModel, type VisionSettings } from "./settings.ts";

const analysisEntry = "pi-vision-fallback.analysis.v1";

export default function visionFallback(pi: ExtensionAPI) {
  const path = join(getAgentDir(), "pi-vision-fallback.json");
  const saved = new Map<string, string>();
  const failures = new Map<string, string>();
  let settings: VisionSettings | undefined;

  pi.on("session_start", async (_event, ctx) => {
    settings = undefined;
    saved.clear();
    failures.clear();
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== analysisEntry) continue;
      const data = entry.data as Partial<Analysis> | undefined;
      if (typeof data?.key === "string" && typeof data.text === "string") saved.set(data.key, data.text);
    }
    try {
      settings = await readModel(path);
    } catch (error) {
      ctx.ui.notify("Could not read " + path + ". " + String(error), "error");
    }
  });

  pi.registerCommand("vision-model", {
    description: "Choose the fallback model and thinking level (/vision-model provider/model-id [level])",
    async handler(args, ctx) {
      try {
        settings = await configureModel(args, ctx, path, settings);
      } catch (error) {
        ctx.ui.notify(String(error), "error");
      }
    },
  });

  pi.on("input", async (event, ctx) => {
    if (!settings || !ctx.model || ctx.model.input.includes("image") || event.source === "extension") return;
    if (!event.text.includes("pi-clipboard-")) return;
    const pasted = await clipboardImages(event.text, warning => ctx.ui.notify(warning, "warning"));
    const attached = event.images ?? [];
    const added = pasted.filter(image => !attached.some(other => other.data === image.data));
    if (added.length) return { action: "transform", text: event.text, images: [...attached, ...added] };
  });

  pi.on("agent_start", () => { failures.clear(); });
  pi.on("context", async (event, ctx) => {
    if (!settings || !ctx.model || ctx.model.input.includes("image")) return;
    return projectImages(event, ctx, settings, saved, failures, data => pi.appendEntry(analysisEntry, data));
  });
}
