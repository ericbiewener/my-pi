import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import autoUpdate from "../extensions/auto-update/index.ts";

const exec = promisify(execFile);
const extension = new URL("../extensions/auto-update/index.ts", import.meta.url);
const worker = fileURLToPath(new URL("../extensions/auto-update/update.mjs", import.meta.url));

function loadUpdater() {
  const handlers = new Map();
  autoUpdate({ on(name, handler) {
    handlers.set(name, handler);
    return () => handlers.delete(name);
  } });
  return (event, ctx) => handlers.get(event.type)?.(event, ctx);
}

test("automatic updates only run for online interactive startup", t => {
  const emit = loadUpdater();
  function start(event, ctx) {
    emit({ type: "session_start", ...event }, ctx);
    emit({ type: "session_shutdown", reason: "quit" }, ctx);
  }
  const ctx = { mode: "tui", isProjectTrusted: () => assert.fail("unexpected update") };
  for (const key of ["PI_OFFLINE", "PI_SKIP_VERSION_CHECK"]) {
    const original = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  for (const mode of ["rpc", "json", "print"]) start({ reason: "startup" }, { ...ctx, mode });
  for (const reason of ["reload", "new", "resume", "fork"]) start({ reason }, ctx);
  process.env.PI_OFFLINE = "yes";
  start({ reason: "startup" }, ctx);
  delete process.env.PI_OFFLINE;
  process.env.PI_SKIP_VERSION_CHECK = "1";
  start({ reason: "startup" }, ctx);
});

test("Pi's availability banners are silent while the updater is loaded in the TUI", t => {
  const emit = loadUpdater();
  const tui = InteractiveMode.prototype;
  const versionBanner = tui.showNewVersionNotification;
  const packageBanner = tui.showPackageUpdateNotification;
  t.after(() => {
    tui.showNewVersionNotification = versionBanner;
    tui.showPackageUpdateNotification = packageBanner;
  });
  emit({ type: "session_start", reason: "reload" }, { mode: "rpc" });
  assert.equal(tui.showNewVersionNotification, versionBanner);
  assert.equal(tui.showPackageUpdateNotification, packageBanner);
  emit({ type: "session_start", reason: "reload" }, { mode: "tui" });
  const ui = { chatContainer: { addChild: () => assert.fail("unexpected update banner") } };
  tui.showNewVersionNotification.call(ui, { version: "99.0.0" });
  tui.showPackageUpdateNotification.call(ui, ["example"]);
  emit({ type: "session_shutdown", reason: "reload" }, { mode: "tui" });
  assert.equal(tui.showNewVersionNotification, versionBanner);
  assert.equal(tui.showPackageUpdateNotification, packageBanner);
});

async function waitFor(condition) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "background update timed out");
    await delay(20);
  }
}

test("closing Pi preserves the update and its lock, and a later launch can retry", async t => {
  const dir = await mkdtemp(join(tmpdir(), "my-pi update "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, "agent");
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "", PI_SKIP_VERSION_CHECK: "" };
  const options = { cwd: dir, env, timeout: 10_000 };
  const log = join(agentDir, "auto-update.log");
  const lock = log + ".lock";
  const cli = join(dir, "fake pi.mjs");
  await writeFile(cli, `
    import { appendFileSync, existsSync } from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    appendFileSync("calls", JSON.stringify(process.argv.slice(2)) + "\\n");
    console.log("Checking extensions");
    const deadline = Date.now() + 15_000;
    while (!existsSync("finish") && Date.now() < deadline) await delay(20);
    process.exitCode = 3;
  `);
  const launch = `
    import autoUpdate from ${JSON.stringify(extension.href)};
    autoUpdate({ on(name, handler) {
      if (name === "session_start") {
        handler({ reason: "startup" }, { mode: "tui", cwd: process.cwd(), isProjectTrusted: () => false });
      }
      return () => {};
    } });
  `;
  // argv[1] is the fake CLI. The launch must exit while its updater is still waiting.
  await exec(process.execPath, ["--input-type=module", "-e", launch, cli], options);
  await waitFor(() => existsSync(join(dir, "calls")));
  await exec(process.execPath, [worker, process.execPath, cli, "update", "--all"], options);
  assert.equal(await readFile(join(dir, "calls"), "utf8"), '["update","--all","--no-approve"]\n');
  await writeFile(join(dir, "finish"), "");
  await waitFor(() => !existsSync(lock));
  assert.match(await readFile(log, "utf8"), /Checking extensions\n.*exited with 3/);

  // Recover a lock left by an interrupted worker, and replace the failed run's log.
  await mkdir(lock);
  await utimes(lock, 0, 0);
  await exec(process.execPath, [worker, process.execPath, "-e", 'console.log("up to date")'], options);
  assert.match(await readFile(log, "utf8"), /up to date/);
  assert.doesNotMatch(await readFile(log, "utf8"), /exited with 3/);
  assert.equal(existsSync(lock), false);
});
