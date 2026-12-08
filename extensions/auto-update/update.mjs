import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";

// The worker owns the lock so closing the session cannot release it mid-update.
const agentDir = process.env.PI_CODING_AGENT_DIR;
const logPath = join(agentDir, "auto-update.log");
await mkdir(agentDir, { recursive: true, mode: 0o700 });
let release;
try {
  release = await lockfile.lock(logPath, { realpath: false, stale: 60_000 });
} catch (error) {
  if (error.code === "ELOCKED") process.exit(0);
  throw error;
}

try {
  const log = await open(logPath, "w", 0o600);
  try {
    const [command, ...args] = process.argv.slice(2);
    await log.writeFile(`${new Date().toISOString()}  pi update --all in ${process.cwd()}\n`);
    const child = spawn(command, args, { stdio: ["ignore", log.fd, log.fd], windowsHide: true });
    const [code, signal] = await once(child, "exit");
    if (code !== 0) throw new Error(`Pi updater exited with ${signal ?? code}.`);
  } catch (error) {
    await log.writeFile(`${error}\n`);
    process.exitCode = 1;
  } finally {
    await log.close();
  }
} finally {
  await release();
}
