import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export function reportError(ctx: ExtensionContext, message: string) {
  if (ctx.mode === "print" || ctx.mode === "json") process.stderr.write(message + "\n");
  else ctx.ui.notify(message, "error");
}
