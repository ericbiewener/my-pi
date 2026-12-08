import { spawn } from "node:child_process";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, InteractiveMode, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const worker = fileURLToPath(new URL("./update.mjs", import.meta.url));

// Pi renders these two banners directly in the TUI, outside the extension notification API.
function hideBanner<K extends "showNewVersionNotification" | "showPackageUpdateNotification">(method: K) {
  const tui = InteractiveMode.prototype;
  const original = tui[method];
  const hidden = () => {};
  if (typeof original === "function") tui[method] = hidden;
  return () => {
    if (tui[method] === hidden) tui[method] = original;
  };
}

export default function autoUpdate(pi: ExtensionAPI) {
  pi.on("session_start", (event, ctx) => {
    if (ctx.mode !== "tui") return;
    const restoreVersion = hideBanner("showNewVersionNotification");
    const restorePackages = hideBanner("showPackageUpdateNotification");
    const unsubscribe = pi.on("session_shutdown", () => {
      restoreVersion();
      restorePackages();
      unsubscribe();
    });

    if (event.reason !== "startup") return;
    if (/^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "") || process.env.PI_SKIP_VERSION_CHECK) return;

    const agentDir = resolve(getAgentDir());
    // Node installations run a CLI script. The standalone Pi binary is itself the CLI.
    const standalone = !!process.versions.bun && !/^bun(\.exe)?$/i.test(basename(process.execPath));
    const cli = standalone ? [process.execPath] : [process.execPath, resolve(process.argv[1])];
    const args = [worker, ...cli, "update", "--all"];
    if (!ctx.isProjectTrusted()) args.push("--no-approve");

    const child = spawn(standalone ? "node" : process.execPath, args, {
      cwd: ctx.cwd, detached: true, stdio: "ignore", windowsHide: true,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, GIT_TERMINAL_PROMPT: "0" },
    });
    child.on("error", error => ctx.ui.notify(`Could not start the Pi background updater. ${error.message}`, "warning"));
    child.on("exit", code => {
      if (code !== 0) ctx.ui.notify(`Pi background update failed. See ${join(agentDir, "auto-update.log")}.`, "warning");
    });
    child.unref();
  });
}
