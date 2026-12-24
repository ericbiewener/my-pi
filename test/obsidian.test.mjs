import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import obsidian from "../extensions/obsidian/index.ts";

const branch = "feature/one";
const url = "https://github.com/example/project/pull/42";
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "my-pi-obsidian-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, "origin");
  const cwd = join(dir, "checkout");
  function runGit(cwd, args) {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const { status, stdout, stderr } = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      { env, cwd, encoding: "utf8" });
    return { code: status, stdout, stderr };
  }
  function git(cwd, ...args) {
    const { code, stdout, stderr } = runGit(cwd, args);
    assert.equal(code, 0, stderr);
    return stdout.trim();
  }
  function commit(where, text) {
    writeFileSync(join(where, "file"), text);
    git(where, "add", "file");
    git(where, "commit", "-qm", text);
    return git(where, "rev-parse", "HEAD");
  }
  git(dir, "init", "-qb", branch, origin);
  const before = commit(origin, "initial");
  git(dir, "clone", "-q", origin, cwd);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const comments = [];
  const notices = [];
  const statuses = [];
  const calls = [];
  const pr = { url, state: "OPEN", headRefName: branch, headRefOid: before };
  const ctx = { cwd, hasUI: true, mode: "tui", ui: {
    setStatus(key, text) { assert.equal(key, "obsidian"); statuses.push(text); },
    notify(message, type) { notices.push({ message, type }); },
  } };
  let command, shutdown;
  const pi = {
    registerCommand(name, options) { assert.equal(name, "o"); command = options.handler; },
    on(name, handler) { if (name === "session_shutdown") shutdown = handler; },
    async exec(bin, args, options) {
      assert.equal(options.cwd, cwd);
      calls.push([bin, ...args]);
      if (bin === "git") return runGit(options.cwd, args);
      let stdout;
      if (bin === "gh" && args[1] === "view") stdout = JSON.stringify(pr);
      else if (bin === "gh" && args[1] === "comment") {
        comments.push(args);
        stdout = url + "#issuecomment-1";
      } else assert.fail(`Unexpected command ${bin} ${args}`);
      return { code: 0, stdout, stderr: "" };
    },
  };
  obsidian(pi);
  const close = () => shutdown({ reason: "reload" }, ctx);
  t.after(close);
  return {
    pr, pi, comments, notices, calls, cwd, before, close, statuses,
    run: async text => { await command(text, ctx); await flush(); },
    poll: async () => { t.mock.timers.tick(10_000); await flush(); },
    local: (...args) => git(cwd, ...args),
    push: text => commit(origin, text),
    commitLocal: text => commit(cwd, text),
  };
}

test("/o posts literal multiline text and waits for a new origin commit even when already behind", async t => {
  const { run, poll, comments, statuses, notices, local, push, pr, before, cwd } = setup(t);
  pr.headRefOid = push("already on origin");
  const text = 'Fix "quotes" and $(echo hello)\n\nKeep `this` intact.';
  await run(text);
  assert.deepEqual(comments, [["pr", "comment", url, "--body", "/ai " + text]]);
  await poll();
  assert.match(statuses.at(-1), /polling origin\/feature\/one/);
  assert.equal(local("rev-parse", "HEAD"), before);

  const head = push("response");
  await poll();
  assert.equal(local("rev-parse", "HEAD"), head);
  assert.equal(readFileSync(join(cwd, "file"), "utf8"), "response");
  assert.equal(statuses.at(-1), undefined);
  assert.match(notices.at(-1).message, new RegExp(head.slice(0, 8) + ".*Ready"));
  pr.headRefOid = head;
  await run("stop");
  assert.equal(comments[1].at(-1), "/ai stop");
});

test("blank input explains /o, a second submission is blocked, and cancel or reload stops polling", async t => {
  const { run, poll, comments, calls, notices, statuses, close } = setup(t);
  await run("  ");
  assert.equal(calls.length, 0);
  assert.match(notices.at(-1).message, /Use \/o/);
  for (const stop of [() => run(""), close]) {
    await run("first");
    await run("second");
    assert.equal(notices.at(-1).type, "warning");
    await stop();
    const count = calls.length;
    await poll();
    assert.equal(calls.length, count);
    assert.equal(statuses.at(-1), undefined);
  }
  assert.deepEqual(comments.map(args => args.at(-1)), ["/ai first", "/ai first"]);
});

test("closed or mismatched PRs and detached HEAD never post a comment", async t => {
  const { run, pr, comments, local, notices, statuses } = setup(t);
  pr.state = "MERGED";
  await run("closed");
  pr.state = "OPEN";
  pr.headRefOid = "wrong";
  await run("wrong tip");
  local("switch", "--detach");
  await run("detached");
  assert.deepEqual(comments, []);
  assert.deepEqual(notices.map(n => n.type), ["error", "error", "error"]);
  assert.equal(statuses.at(-1), undefined);
});

test("a failed comment reports the CLI error and never starts polling", async t => {
  const { pi, run, poll, calls, statuses, notices } = setup(t);
  const exec = pi.exec;
  pi.exec = (bin, args, options) => args[1] === "comment"
    ? { code: 1, stderr: "permission denied" } : exec(bin, args, options);
  await run("test");
  const count = calls.length;
  await poll();
  assert.equal(calls.length, count);
  assert.equal(statuses.at(-1), undefined);
  assert.match(notices.at(-1).message, /permission denied/);
});

test("a transient poll failure retries without reposting or missing a fast response", async t => {
  const { pi, run, poll, comments, statuses, push, local } = setup(t);
  const exec = pi.exec;
  let head;
  let offline = true;
  pi.exec = async (bin, args, options) => {
    if (args[0] === "ls-remote" && head && offline) {
      offline = false;
      return { code: 1, stderr: "offline" };
    }
    if (args[1] === "comment") head = push("immediate response");
    return exec(bin, args, options);
  };
  await run("test");
  await poll();
  assert.match(statuses.at(-1), /retrying/);
  await poll();
  assert.equal(local("rev-parse", "HEAD"), head);
  assert.equal(comments.length, 1);
  assert.equal(statuses.at(-1), undefined);
});

test("session shutdown waits for an in-progress fast-forward and suppresses stale notifications", async t => {
  const { pi, run, poll, notices, push, local, close } = setup(t);
  await run("test");
  const head = push("response");
  const exec = pi.exec;
  const gate = Promise.withResolvers();
  pi.exec = async (bin, args, options) => {
    if (args[0] === "merge") {
      assert.equal(options.signal, undefined);
      await gate.promise;
    }
    return exec(bin, args, options);
  };
  await poll();
  let closed = false;
  const closing = close().then(() => { closed = true; });
  await flush();
  assert.equal(closed, false);
  gate.resolve();
  await closing;
  assert.equal(local("rev-parse", "HEAD"), head);
  assert.equal(notices.length, 1);
});

test("switching branches during fetch never updates the other branch", async t => {
  const { pi, run, poll, push, local, before, notices } = setup(t);
  await run("test");
  push("response");
  const exec = pi.exec;
  pi.exec = async (bin, args, options) => {
    const result = await exec(bin, args, options);
    if (args[0] === "fetch") local("switch", "-c", "other");
    return result;
  };
  await poll();
  assert.equal(local("rev-parse", "HEAD"), before);
  assert.match(notices.at(-1).message, /switched branches/);
});

test("divergence and conflicting worktree edits are preserved without reporting ready", async t => {
  const { run, poll, push, commitLocal, local, cwd, before, pr, notices } = setup(t);
  await run("test");
  writeFileSync(join(cwd, "file"), "in progress");
  pr.headRefOid = push("response");
  await poll();
  assert.equal(local("rev-parse", "HEAD"), before);
  assert.equal(readFileSync(join(cwd, "file"), "utf8"), "in progress");
  assert.equal(notices.at(-1).type, "error");
  const mine = commitLocal("mine");
  await run("again");
  push("another response");
  await poll();
  assert.equal(local("rev-parse", "HEAD"), mine);
  assert.equal(notices.at(-1).type, "error");
  assert.ok(!notices.some(n => n.message.includes("Ready")));
});
