import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import activeSessions from "../extensions/active-sessions/index.ts";
import { startModelSession } from "./model-session.mjs";

async function tempDir(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "my-pi-active-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function readStatus(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

test("Pi reports a busy run, settlement, session changes and exit on disk", { timeout: 20_000 }, async t => {
  const dir = await tempDir(t);
  const active = join(dir, "active");
  const { client, holdNextRequest } = await startModelSession(t, dir, { local: [{ id: "regular", name: "regular" }] });
  const state = await client.getState();
  const files = await readdir(active);
  assert.equal(files.length, 1);
  const path = join(active, files[0]);
  const record = await readStatus(path);
  assert.deepEqual(record, {
    pid: Number.parseInt(files[0], 10), sessionId: state.sessionId, sessionFile: null,
    cwd: dir, mode: "rpc", status: "idle",
  });
  assert.equal(files[0], `${record.pid}.json`);
  process.kill(record.pid, 0);
  if (process.platform !== "win32") {
    assert.equal((await stat(active)).mode & 0o077, 0);
    assert.equal((await stat(path)).mode & 0o077, 0);
  }

  const gate = holdNextRequest();
  const settled = client.waitForIdle();
  await client.prompt("Hello");
  await gate.started.promise;
  try {
    assert.deepEqual(await readStatus(path), { ...record, status: "busy" });
  } finally {
    gate.release.resolve();
  }
  await settled;
  assert.deepEqual(await readStatus(path), record);
  await client.newSession();
  const next = await client.getState();
  assert.notEqual(next.sessionId, state.sessionId);
  assert.deepEqual(await readStatus(path), { ...record, sessionId: next.sessionId, sessionFile: next.sessionFile ?? null });
  await client.stop();
  assert.deepEqual(await readdir(active), []);
});

async function setup(t) {
  const dir = await tempDir(t);
  t.mock.property(process, "env", { ...process.env, PI_CODING_AGENT_DIR: dir });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const active = join(dir, "active");
  const path = join(active, `${process.pid}.json`);
  const notices = [];
  const ctx = {
    cwd: dir, mode: "tui", isIdle: () => true, ui: { notify: message => notices.push(message) },
    sessionManager: { getSessionId: () => "session", getSessionFile: () => join(dir, "session.jsonl") },
  };
  const handlers = new Map();
  activeSessions({ on: (name, handler) => handlers.set(name, handler) });
  const emit = (type, data) => handlers.get(type)?.({ type, ...data }, ctx);
  t.after(() => emit("session_shutdown", { reason: "quit" }));
  return { active, path, ctx, emit, notices };
}

test("heartbeats keep idle and busy sessions fresh and stop on reload", async t => {
  const { path, ctx, emit } = await setup(t);
  emit("session_start", { reason: "startup" });
  assert.equal((await readStatus(path)).sessionFile, ctx.sessionManager.getSessionFile());
  await utimes(path, 0, 0);
  t.mock.timers.tick(15_000);
  assert.ok((await stat(path)).mtimeMs > 0);
  emit("agent_start");
  emit("agent_end");
  assert.equal((await readStatus(path)).status, "busy");
  await rm(path);
  t.mock.timers.tick(15_000);
  assert.equal((await readStatus(path)).status, "busy");
  emit("agent_settled", { aborted: true });
  assert.equal((await readStatus(path)).status, "idle");
  emit("session_shutdown", { reason: "reload" });
  t.mock.timers.tick(30_000);
  assert.equal(existsSync(path), false);
});

test("startup prunes crashed sessions and preserves live, inaccessible and unrelated files", async t => {
  const { active, emit } = await setup(t);
  await mkdir(active);
  const dead = process.pid + 1;
  const protectedPid = process.pid + 2;
  for (const pid of [dead, protectedPid, process.ppid]) {
    await writeFile(join(active, `${pid}.json`), JSON.stringify({ pid, sessionId: "other" }));
  }
  const unrelated = join(active, `${dead + 2}.json`);
  await writeFile(unrelated, "{}");
  t.mock.method(process, "kill", (pid, signal) => {
    assert.equal(signal, 0);
    if (pid === process.pid || pid === process.ppid) return true;
    throw Object.assign(new Error(), { code: pid === protectedPid ? "EPERM" : "ESRCH" });
  });
  emit("session_start");
  emit("session_shutdown");
  assert.equal(existsSync(join(active, `${dead}.json`)), false);
  assert.equal(existsSync(join(active, `${process.ppid}.json`)), true);
  assert.equal(existsSync(join(active, `${protectedPid}.json`)), true);
  assert.equal(existsSync(unrelated), true);
});

test("a failed write warns once and the next heartbeat recovers the latest status", async t => {
  const { active, path, emit, notices } = await setup(t);
  await writeFile(active, "occupied");
  emit("session_start");
  emit("agent_start");
  t.mock.timers.tick(15_000);
  assert.equal(notices.length, 1);
  await rm(active);
  t.mock.timers.tick(15_000);
  assert.equal((await readStatus(path)).status, "busy");
});
