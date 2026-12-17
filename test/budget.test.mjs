import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import budget from "../extensions/budget/index.ts";
import { startModelSession } from "./model-session.mjs";

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "example.txt"), "test text");
  // The fixture returns 1,234 input and 56 output tokens, costing $1.29 per response.
  const model = { id: "regular", name: "regular", cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 } };
  return startModelSession(t, dir, { local: [model] }, ["--tools", "read"]);
}

test("Pi starts each prompt at zero and stops before executing an over-budget tool call", { timeout: 20_000 }, async t => {
  const { client, requests, callToolNext } = await setup(t);
  const read = () => callToolNext("read", { path: "example.txt" });
  await client.promptAndWait("Earlier work");
  assert.equal(await client.prompt("/budget $1.29"), "handled");
  read();
  const limited = await client.promptAndWait("Try reading the file");
  assert.equal(limited.at(-1).aborted, true);
  assert.equal(requests.length, 2);
  assert.equal(limited.find(e => e.type === "tool_execution_end").isError, true);
  assert.equal(limited.filter(e => e.notifyType === "warning" && /budget reached/.test(e.message)).length, 1);

  await client.prompt("/budget 2");
  read();
  const retry = await client.promptAndWait("Read the file again");
  assert.equal(requests.length, 4);
  assert.equal(retry.find(e => e.type === "tool_execution_end").isError, false);
  assert.match(retry.find(e => e.notifyType === "warning").message, /\$2\.58 of \$2$/);

  read();
  const unlimited = await client.promptAndWait("One more time");
  assert.equal(requests.length, 6);
  assert.equal(unlimited.at(-1).aborted, false);
  assert.equal(unlimited.some(e => e.statusKey === "budget"), false);
  assert.doesNotMatch(JSON.stringify(requests), /\/budget/);
});

test("a new budget waits for the queued prompt, even before the agent settles", { timeout: 20_000 }, async t => {
  const { client, requests, holdNextRequest } = await setup(t);
  await client.prompt("/budget .50");
  const gate = holdNextRequest();
  const events = client.collectEvents();
  await client.prompt("First");
  await gate.started.promise;
  try {
    assert.equal(await client.prompt("/budget 2"), "handled");
    assert.equal(await client.followUp("Second"), "queued");
  } finally {
    gate.release.resolve();
  }
  const done = await events;
  assert.equal(requests.length, 2);
  assert.equal(done.at(-1).aborted, false);
  const statuses = done.filter(e => e.statusKey === "budget").map(e => e.statusText);
  assert.ok(statuses.includes("budget $1.29 / $0.50 · next budget $2"));
  assert.ok(statuses.includes("budget $0 / $2"));
  assert.equal(statuses.at(-1), undefined);
  assert.match(done.find(e => e.notifyType === "warning").message, /\$1\.29 of \$0\.50$/);
  assert.ok(done.some(e => e.notifyType === "info" && /\$1\.29 of \$2$/.test(e.message)));
});

function harness() {
  const handlers = new Map();
  let command;
  budget({
    registerCommand(_name, options) { command = options.handler; },
    on(name, handler) { handlers.set(name, handler); },
  });
  const notices = [];
  let status;
  let aborts = 0;
  const ctx = {
    hasUI: true, mode: "tui", hasPendingMessages: () => false, abort() { aborts++; },
    ui: {
      theme: { fg: (color, text) => `<${color}>${text}</${color}>` },
      setStatus(_key, text) { status = text; },
      notify(message, type) { notices.push({ message, type }); },
    },
  };
  const emit = (type, data) => handlers.get(type)?.({ type, ...data }, ctx);
  const start = () => {
    emit("turn_start");
    emit("message_start", { message: { role: "user" } });
  };
  return { run: args => command(args, ctx), emit, start, notices, status: () => status, aborts: () => aborts };
}

test("only the waiting budget is green, and whole-dollar amounts omit decimals", async () => {
  const { run, start, status, notices } = harness();
  await run("10");
  assert.equal(status(), "<success>next budget $10</success>");
  start();
  await run("0.125");
  assert.equal(status(), "budget $0 / $10 · <success>next budget $0.125</success>");
  await run("status");
  assert.equal(notices.at(-1).message, "budget $0 / $10 · next budget $0.125");
});

test("invalid budgets preserve the previous amount, and off and session changes clear it", async () => {
  const { run, start, emit, notices, status } = harness();
  await run("1");
  await run(" $2.50 ");
  for (const arg of ["0", "-1", "1.2.3", "1e2", "Infinity", "2xyz", "9".repeat(500), ".0000000001"]) {
    await run(arg);
    assert.equal(notices.at(-1).type, "error");
  }
  await run("");
  assert.equal(notices.at(-1).message, "next budget $2.50");
  await run("off");
  start();
  assert.equal(status(), undefined);
  await run("3");
  emit("session_shutdown", { reason: "reload" });
  start();
  assert.equal(status(), undefined);
});

test("tools, retries and compaction share one budget until cancellation or settlement", async () => {
  const { run, emit, start, status, aborts, notices } = harness();
  const usage = total => ({ cost: { total } });
  const charge = (role, cost) => emit("message_end", { message: { role, usage: usage(cost) } });
  await run("1");
  start();
  charge("assistant", 0.25);
  charge("toolResult", 0.5);
  emit("agent_end");
  emit("session_compact", { compactionEntry: { usage: usage(0.125) } });
  emit("agent_start");
  emit("turn_start");
  assert.equal(aborts(), 0);
  charge("assistant", 0.125);
  charge("toolResult", 0.1);
  assert.equal(aborts(), 1);
  emit("agent_settled", { aborted: true });
  assert.equal(status(), undefined);
  assert.match(notices.at(-1).message, /\$1\.10 of \$1$/);

  await run("1");
  start();
  await run("2");
  emit("agent_settled", { aborted: true });
  assert.equal(status(), "<success>next budget $2</success>");
  start();
  charge("assistant", 1.5);
  assert.equal(aborts(), 1);
  emit("agent_settled", { aborted: false });
  assert.equal(status(), undefined);
});

test("a prompt warns once about unpriced responses and still tracks later costs", async () => {
  const { run, emit, start, notices, aborts } = harness();
  await run("10");
  start();
  const reply = total => emit("message_end", {
    message: { role: "assistant", usage: { totalTokens: 10, cost: { total } } },
  });
  reply(0);
  reply(0);
  assert.equal(notices.filter(n => n.type === "warning").length, 1);
  for (let i = 0; i < 99; i++) reply(0.1);
  assert.equal(aborts(), 0);
  reply(0.1);
  assert.equal(aborts(), 1);
});
