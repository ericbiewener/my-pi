import { lutimesSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readConfigObject, writeJsonAtomic } from "../../lib/config.ts";
import { reportError } from "../../lib/report-error.ts";

type Status = "idle" | "busy";

function hasExited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // EPERM means the process may be alive but owned by another user.
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function pruneExitedProcesses(directory: string) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[1-9]\d*\.json$/.test(entry.name)) continue;
    const pid = Number.parseInt(entry.name, 10);
    if (pid === process.pid || !hasExited(pid)) continue;
    const path = join(directory, entry.name);
    try {
      const record = readConfigObject(path);
      if (record.pid === pid && typeof record.sessionId === "string") unlinkSync(path);
    } catch { /* Leave unrecognized files alone. Another Pi may also have cleaned up. */ }
  }
}

function trackSession(ctx: ExtensionContext) {
  const directory = resolve(getAgentDir(), "active");
  const path = join(directory, `${process.pid}.json`);
  const session = {
    pid: process.pid,
    sessionId: ctx.sessionManager.getSessionId(),
    sessionFile: ctx.sessionManager.getSessionFile() ?? null,
    cwd: ctx.cwd,
    mode: ctx.mode,
  };
  let status: Status = ctx.isIdle() ? "idle" : "busy";
  let writeFailed = false;

  function publish(next: Status) {
    status = next;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeJsonAtomic(path, { ...session, status });
      writeFailed = false;
    } catch (error) {
      if (!writeFailed) reportError(ctx, `Could not write Pi session status to ${path}. ${error}`);
      writeFailed = true;
    }
  }

  publish(status);
  if (!writeFailed) {
    try { pruneExitedProcesses(directory); }
    catch { /* Listing other sessions is optional. */ }
  }

  // The mtime is the heartbeat. Only rewrite the JSON on changes or to recover a missing file.
  const timer = setInterval(() => {
    if (!writeFailed) {
      const now = new Date();
      try { return lutimesSync(path, now, now); }
      catch { /* Republish below. */ }
    }
    publish(status);
  }, 15_000).unref();

  function stop() {
    clearInterval(timer);
    process.off("exit", stop);
    try { unlinkSync(path); }
    catch { /* If cleanup fails the heartbeat will expire. */ }
  }
  process.once("exit", stop);
  return { publish, stop };
}

export default function activeSessions(pi: ExtensionAPI) {
  let current: ReturnType<typeof trackSession> | undefined;
  pi.on("session_start", (_event, ctx) => {
    current?.stop();
    current = trackSession(ctx);
  });
  pi.on("agent_start", () => current?.publish("busy"));
  pi.on("agent_settled", () => current?.publish("idle"));
  pi.on("session_shutdown", () => {
    current?.stop();
    current = undefined;
  });
}
