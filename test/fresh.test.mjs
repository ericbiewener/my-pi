import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import fresh from "../extensions/fresh/index.ts";
import { readPlan, readSubmission } from "../lib/read-plan.ts";
import { startModelSession } from "./model-session.mjs";

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-fresh-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("readPlan preserves prompt formatting and resolves Markdown image destinations", async t => {
  const dir = await tempDir(t);
  const path = join(dir, "plan notes.md");
  const image = "assets/image%201.png";
  const source = [
    " ---", "  one---two", "  keep indentation", " --- ", "---", "",
    `![preview](${image} "Title") and ![preview][screenshot]`,
    "", `[screenshot]: <${image}>`, "", "`![code](raw.png)` ![remote](https://example.org/x.png)", "---",
  ].join("\r\n");
  await writeFile(path, source);
  const url = pathToFileURL(dir).pathname + "/" + image;
  for (const arg of [path, "`plan notes.md`", "'plan notes.md'", '"plan notes.md"']) {
    assert.deepEqual(await readPlan(arg, dir), [
      "one---two\r\n  keep indentation",
      `![preview](<${url}> "Title") and ![preview][screenshot]\r\n\r\n[screenshot]: <${url}>\r\n\r\n\`![code](raw.png)\` ![remote](https://example.org/x.png)`,
    ]);
  }
  await assert.rejects(readPlan("", dir), /Usage/);
  await assert.rejects(readPlan("absent.md", dir), /ENOENT/);
  await writeFile(path, "---\n\n---");
  await assert.rejects(readPlan(path, dir), /no prompts/);
});

test("only a whole path to a regular file expands into plan prompts", async t => {
  const cwd = await tempDir(t);
  await writeFile(join(cwd, "plan notes"), "first\n---\nsecond");
  for (const input of ["plan notes", "`plan notes`", join(cwd, "plan notes")]) {
    assert.deepEqual(readSubmission(input, cwd), { source: input, prompts: ["first", "second"] });
  }
  for (const input of ["absent.md", "review plan notes", "plan notes/more", "'literal'", ".",
    "/supervise a task", "first\n---\nsecond", "x".repeat(10000)]) {
    assert.deepEqual(readSubmission(input, cwd), { prompts: [input] });
  }
  await writeFile(join(cwd, "empty"), "---");
  assert.throws(() => readSubmission("empty", cwd), /no prompts/);
});

test("fresh result headings show models, tokens, cost and session ID in order when collapsed or expanded", () => {
  const renderers = new Map();
  fresh({ registerEntryRenderer(type, renderer) { renderers.set(type, renderer); }, on() {}, registerCommand() {} });
  const render = renderers.get("fresh-result");
  assert.equal(renderers.get("multi-result"), render);
  const text = "one\ntwo\nthree\nfour\nfive\nsix\nseven";
  const theme = { fg: (_, value) => value };
  for (const [usage, expected] of [
    [{ cost: 0.123456, input: 12400, output: 987, models: ["local/first", "local/second"], sessionId: "child-session" },
      "local/first, local/second · ↑ 12.4K ↓ 987 · $0.123 · child-session"],
    [{ cost: 0.0001 }, "<$0.001"],
    [{ cost: 0, input: 0, output: 0, models: [] }, "↑ 0 ↓ 0 · $0.000"],
    [{}, "cost unavailable"],
  ]) {
    for (const expanded of [false, true]) {
      const entry = { data: { item: "Item 2/3", text, ...usage } };
      const lines = render(entry, { expanded }, theme).render(100).map(line => line.trim());
      assert.equal(lines[0], `Item 2/3 · ${expected}`);
      assert.equal(lines.at(-1), expanded ? "seven" : "…");
    }
  }
});

test("fresh resume resolves older results by child ID and handles missing transcripts", async t => {
  const dir = await tempDir(t);
  t.mock.property(process, "env", { ...process.env, PI_CODING_AGENT_DIR: dir });
  const child = SessionManager.create(dir, join(dir, "sessions"));
  child.appendMessage({ role: "user", content: "Original child prompt", timestamp: Date.now() });
  const entries = [
    { type: "custom", customType: "fresh-result", data: { item: "Item 1/1", text: "No ID" } },
    { type: "custom", customType: "multi-result", data: { sessionId: child.getSessionId(), item: "Item 1/1", text: "Previous answer" } },
  ];
  let command;
  fresh({ registerEntryRenderer() {}, on() {}, registerCommand(_, options) { command = options.handler; } });
  const switched = [];
  const notices = [];
  const menus = [];
  const ctx = {
    hasUI: true, cwd: dir,
    sessionManager: {
      getSessionDir: () => child.getSessionDir(),
      getEntries: () => entries,
    },
    ui: {
      select: (_, options) => {
        menus.push(options);
        return options[0];
      },
      notify: (message, level) => notices.push([message, level]),
    },
    switchSession: file => switched.push(file),
  };
  await command("resume", ctx);
  assert.deepEqual(menus.at(-1), ["1. Item 1/1 · Previous answer"]);
  assert.deepEqual(switched, [child.getSessionFile()]);
  entries.unshift({ type: "custom", customType: "multi-session", data: {
    sessionId: child.getSessionId(), sessionFile: child.getSessionFile(), label: "Item 1/1 · Original child prompt",
  } });
  await command("resume", ctx);
  assert.deepEqual(menus.at(-1), ["1. Item 1/1 · Original child prompt"]);
  assert.deepEqual(switched, [child.getSessionFile(), child.getSessionFile()]);
  await rm(child.getSessionFile());
  await command("resume", ctx);
  assert.equal(switched.length, 2);
  assert.deepEqual(notices, [[`Could not find the saved /fresh session ${child.getSessionId()}.`, "warning"]]);
});

test("fresh presents a child batch in the original session and forwards cancellation", { timeout: 15_000 }, async t => {
  const dir = await tempDir(t);
  const bin = join(dir, "bin");
  await mkdir(bin);
  await writeFile(join(dir, "success.md"), "first\n---\nsecond\n---\nthird");
  await writeFile(join(dir, "plan file.md"), "long running prompt");
  const interrupted = SessionManager.create(dir, join(dir, "children"));
  interrupted.appendMessage({ role: "user", content: "long running prompt", timestamp: Date.now() });
  await writeFile(join(bin, "pi"), `#!/usr/bin/env node
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync('invocations', JSON.stringify([prompt, ...process.argv.slice(2)]) + '\\n');
function report(event) { fs.writeSync(3, JSON.stringify(event) + '\\n'); }
process.on('SIGUSR2', () => { fs.appendFileSync('cancelled', 'yes\\n'); process.exit(143); });
report(prompt === 'long running prompt'
  ? { type: 'ready', sessionId: ${JSON.stringify(interrupted.getSessionId())}, sessionFile: ${JSON.stringify(interrupted.getSessionFile())} }
  : { type: 'ready' });
report({ type: 'activity', text: '→ read example.ts' });
report({ type: 'text', text: 'Streaming supervisor reply' });
switch (prompt) {
  case 'first': report({ type: 'cost', cost: 0.123456, input: 12400, output: 987, models: ['local/worker'] }); console.log('Finished the fixture'); break;
  case 'second': report({ type: 'cost', cost: 0 }); console.log('No cost recorded'); break;
  case 'third': console.log('Legacy reporter'); break;
  case 'error.md': report({ type: 'cost', cost: 0.004 }); console.error('worker request failed'); process.exitCode = 9; break;
  default: setInterval(() => {}, 1000);
}
`, { mode: 0o755 });
  const fixture = join(dir, "read-results.mjs");
  await writeFile(fixture, `
    import { appendFileSync } from "node:fs";
    export default function(pi) {
      pi.events.on("fresh:item-complete", event => {
        appendFileSync("completions", JSON.stringify(event) + "\\n");
      });
      pi.registerCommand("results", { handler: async (_,ctx) => {
        const results = ctx.sessionManager.getEntries().filter(e => e.customType === "fresh-result");
        ctx.ui.notify(JSON.stringify(results.map(e => e.data)), "info");
      } });
    }
  `);
  const models = ["regular", "selected"].map(id => ({ id, name: id, reasoning: true }));
  const { client, requests } = await startModelSession(t, dir, { local: models }, ["-e", fixture], {
    PATH: bin + ":" + process.env.PATH,
  });
  await client.setModel("local", "selected");
  await client.setThinkingLevel("high");
  const session = (await client.getState()).sessionId;
  function until(predicate) {
    return new Promise(resolve => {
      const off = client.onEvent(event => { if (predicate(event)) { off(); resolve(event); } });
    });
  }
  function notice(pattern) { return until(e => e.method === "notify" && pattern.test(e.message)); }
  const itemNotices = [];
  client.onEvent(event => {
    if (event.method === "notify" && /^Item .* complete$/.test(event.message)) itemNotices.push(event.message);
  });
  const complete = notice(/Batch complete/);
  await client.prompt("/fresh success.md");
  await complete;
  const results = notice(/Finished the fixture/);
  await client.prompt("/results");
  assert.deepEqual(JSON.parse((await results).message), [
    { item: "Item 1/3", text: "Finished the fixture", cost: 0.123456, input: 12400, output: 987, models: ["local/worker"] },
    { item: "Item 2/3", text: "No cost recorded", cost: 0 },
    { item: "Item 3/3", text: "Legacy reporter" },
  ]);

  const error = notice(/worker request failed/);
  await client.prompt("/fresh error.md");
  assert.equal((await error).notifyType, "error");

  const live = () => until(e => e.method === "setWidget" && e.widgetLines?.join(" ").includes("Streaming supervisor reply"));
  let ready = live();
  await client.prompt("/fresh `plan file.md`");
  assert.match((await ready).widgetLines[0], /\/fresh stop/);
  const noChildren = notice(/No \/fresh child sessions/);
  await client.prompt("/fresh resume");
  await noChildren;
  ready = live();
  await client.prompt("/fresh details");
  assert.match((await ready).widgetLines.join(" "), /→ read example.ts/);
  const queued = notice(/Queued .*later.md/);
  await client.prompt("/fresh later.md", undefined, "followUp");
  await queued;
  const stopped = notice(/Batch stopped/);
  await client.prompt("/fresh stop");
  assert.match((await stopped).message, /discarded 1 queued prompt/);
  assert.equal((await client.getState()).sessionId, session);
  assert.equal(requests.length, 0);
  await client.promptAndWait("What did the child sessions cost?");
  const messages = JSON.stringify(requests.at(-1).messages);
  assert.match(messages, /success\.md · Item 1\/3 · recorded session cost 0\.123456 USD/);
  assert.match(messages, /success\.md · Item 2\/3 · recorded session cost 0 USD/);
  assert.match(messages, /error\.md · Item 1\/1 · recorded session cost 0\.004 USD/);
  assert.doesNotMatch(messages, /Finished the fixture/);

  ready = live();
  await client.prompt("/fresh shutdown.md");
  await ready;
  await client.prompt("/fresh discard-on-shutdown.md");
  const selection = until(e => e.method === "select");
  const resuming = client.prompt("/fresh resume");
  const picker = await selection;
  assert.match(picker.title, /stops the current queue/);
  assert.deepEqual(picker.options, ["1. Item 1/1 · long running prompt"]);
  client.process.stdin.write(JSON.stringify({ type: "extension_ui_response", id: picker.id, value: picker.options[0] }) + "\n");
  await resuming;
  assert.equal((await client.getState()).sessionId, interrupted.getSessionId());
  assert.deepEqual(itemNotices, ["Item 1/3 complete", "Item 2/3 complete", "Item 3/3 complete"]);
  const completions = (await readFile(join(dir, "completions"), "utf8")).trim().split("\n").map(s => JSON.parse(s));
  assert.deepEqual(completions.map(e => [e.index, e.total]), [[1, 3], [2, 3], [3, 3]]);
  assert.ok(completions.every(e => Number.isFinite(e.elapsedMs) && e.elapsedMs >= 0));
  assert.equal(await readFile(join(dir, "cancelled"), "utf8"), "yes\nyes\n");
  const calls = (await readFile(join(dir, "invocations"), "utf8")).trim().split("\n").map(s => JSON.parse(s));
  assert.deepEqual(calls.map(c => c[0]), ["first", "second", "third", "error.md", "long running prompt", "shutdown.md"]);
  assert.ok(calls.every(c => c.slice(1, 7).join(" ") === "-p --model local/selected --thinking high -e"));
});

test("fresh edits, reorders and deletes waiting prompts alongside Pi follow-ups and stops on failure", { timeout: 15_000 }, async t => {
  const dir = await tempDir(t);
  const planContents = "first from file\n---\nsecond from file";
  await writeFile(join(dir, "second plan.md"), planContents);
  await writeFile(join(dir, "pi"), `#!/usr/bin/env node
const fs = require('node:fs');
const model = process.argv[process.argv.indexOf('--model') + 1];
const thinking = process.argv[process.argv.indexOf('--thinking') + 1];
const prompt = fs.readFileSync(0, 'utf8');
function log(phase) { fs.appendFileSync('order', JSON.stringify([phase, prompt, model, thinking]) + '\\n'); }
log('start');
const timer = setInterval(() => {
  if (prompt === 'first.md' && !fs.existsSync('release')) return;
  clearInterval(timer);
  if (prompt === 'fail.md') { console.error('failed plan'); process.exitCode = 1; return; }
  console.log(prompt);
  log('finish');
}, 10);
`, { mode: 0o755 });
  const models = ["regular", "selected"].map(id => ({ id, name: id, reasoning: true }));
  const alternate = "other/team/queue:fast";
  const { client, requests, holdNextRequest } = await startModelSession(t, dir, {
    local: models, other: [{ id: "team/queue:fast", name: "Queue", reasoning: true }],
  }, [], {
    PATH: dir + ":" + process.env.PATH,
  });
  function notice(pattern) {
    return new Promise(resolve => {
      const off = client.onEvent(e => {
        if (e.method === "notify" && pattern.test(e.message)) { off(); resolve(e.message); }
      });
    });
  }
  const order = async () => (await readFile(join(dir, "order"), "utf8")).trim().split("\n").map(line => JSON.parse(line));

  await client.setThinkingLevel("low");
  await client.prompt("/fresh first.md");
  await client.setModel("local", "selected");
  await client.setThinkingLevel("high");
  const held = holdNextRequest();
  const idle = client.waitForIdle();
  await client.prompt("ordinary work");
  await held.started.promise;
  try {
    await client.prompt("ordinary follow-up", undefined, "followUp");
    await client.prompt("/fresh on");
    assert.equal(await client.prompt(join(dir, "second plan.md"), undefined, "followUp"), "handled");
    assert.equal(await client.prompt("third.md", undefined, "steer"), "handled");
    await client.prompt("/fresh off");
  } finally {
    held.release.resolve();
  }
  await idle;
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].messages), /ordinary follow-up/);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /second plan\.md|third\.md/);
  const nextDialog = method => new Promise(resolve => {
    const off = client.onEvent(event => { if (event.method === method) { off(); resolve(event); } });
  });
  function answer(dialog, response) {
    client.process.stdin.write(JSON.stringify({ type: "extension_ui_response", id: dialog.id, ...response }) + "\n");
  }
  function reply(dialog, response, nextMethod = "select") {
    const next = nextDialog(nextMethod);
    answer(dialog, typeof response === "string" ? { value: response } : response);
    return next;
  }

  let selection = nextDialog("select");
  const viewing = client.prompt("/fresh");
  let picker = await selection;
  assert.deepEqual(picker.options, ["1. first from file · local/selected", "2. second from file · local/selected",
    "3. third.md · local/selected", "Resume queue"]);
  let actions = await reply(picker, picker.options[0]);
  assert.deepEqual(actions.options, ["Edit prompt", "Change model…", "Move to position…", "Delete prompt"]);
  const editor = await reply(actions, "Edit prompt", "editor");
  assert.equal(editor.prefill, "first from file");
  const currentFinished = notice(/Item 1\/1 complete/);
  await writeFile(join(dir, "release"), "");
  await currentFinished;
  assert.deepEqual((await order()).map(row => row[0]), ["start", "finish"]);

  const edited = "/supervise revised\n---\nkeep this as one prompt";
  picker = await reply(editor, edited);
  assert.equal(picker.options[0], "1. /supervise revised --- keep this as one prompt · local/selected");
  actions = await reply(picker, picker.options[0]);
  const modelPicker = await reply(actions, "Change model…");
  assert.equal(modelPicker.options[0], "local/selected");
  assert.ok(modelPicker.options.includes(alternate));
  picker = await reply(modelPicker, alternate);
  assert.equal(picker.options[0], `1. /supervise revised --- keep this as one prompt · ${alternate}`);
  actions = await reply(picker, picker.options[2]);
  const cancelledModel = await reply(actions, "Change model…");
  picker = await reply(cancelledModel, { cancelled: true });
  assert.equal(picker.options[2], "3. third.md · local/selected");
  actions = await reply(picker, picker.options[2]);
  const direct = await reply(actions, "Edit prompt", "editor");
  assert.equal(direct.prefill, "third.md");
  picker = await reply(direct, { cancelled: true });

  async function move(from, to) {
    const actions = await reply(picker, picker.options[from]);
    const slots = await reply(actions, "Move to position…");
    assert.deepEqual(slots.options, picker.options.slice(0, -1));
    return reply(slots, slots.options[to]);
  }
  picker = await move(0, 2);
  assert.deepEqual(picker.options.slice(0, 2), ["1. second from file · local/selected", "2. third.md · local/selected"]);
  picker = await move(1, 0);
  assert.deepEqual(picker.options.slice(0, 2), ["1. third.md · local/selected", "2. second from file · local/selected"]);

  async function deleteDialog(row) {
    const actions = await reply(picker, picker.options[row]);
    return reply(actions, "Delete prompt", "confirm");
  }
  let confirmation = await deleteDialog(1);
  assert.equal(confirmation.message, "2. second from file · local/selected");
  picker = await reply(confirmation, { confirmed: false });
  assert.equal(picker.options[1], "2. second from file · local/selected");
  confirmation = await deleteDialog(1);
  picker = await reply(confirmation, { confirmed: true });
  assert.deepEqual(picker.options, ["1. third.md · local/selected", `2. /supervise revised --- keep this as one prompt · ${alternate}`, "Resume queue"]);
  const complete = notice(/Batch complete/);
  answer(picker, { cancelled: true }); // Escape closes the list and resumes the queue.
  await viewing;
  assert.match(await complete, /3 items/);
  assert.equal(await readFile(join(dir, "second plan.md"), "utf8"), planContents);
  const plans = [["first.md", "local/regular", "low"], ["third.md", "local/selected", "high"], [edited, alternate, "high"]];
  assert.deepEqual(await order(), plans.flatMap(plan => [["start", ...plan], ["finish", ...plan]]));
  assert.equal((await client.getState()).model.id, "selected");

  await rm(join(dir, "release"));
  await client.prompt("/fresh first.md");
  await client.prompt("/fresh only waiting prompt");
  selection = nextDialog("select");
  const clearing = client.prompt("/fresh");
  picker = await selection;
  actions = await reply(picker, picker.options[0]);
  assert.deepEqual(actions.options, ["Edit prompt", "Change model…", "Delete prompt"]);
  confirmation = await reply(actions, "Delete prompt", "confirm");
  answer(confirmation, { confirmed: true });
  await clearing;
  await client.prompt("/fresh fail.md");
  await client.prompt("/fresh discarded.md");
  const failed = notice(/failed plan/);
  await writeFile(join(dir, "release"), "");
  assert.match(await failed, /fail\.md .*discarded 1 queued prompt/);
  assert.deepEqual((await order()).slice(6).map(([phase, plan]) => [phase, plan]), [
    ["start", "first.md"], ["finish", "first.md"], ["start", "fail.md"],
  ]);
});

test("fresh mode forwards images, starts fresh children, and resumes a child from its parent", { timeout: 20_000 }, async t => {
  const dir = await tempDir(t);
  const cli = fileURLToPath(new URL("bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
  await symlink(cli, join(dir, "pi"));
  const reload = join(dir, "reload.mjs");
  await writeFile(reload, `export default pi => pi.registerCommand("test-reload", { handler: (_, ctx) => ctx.reload() });`);
  const models = [{ id: "regular", name: "regular", input: ["text", "image"] }];
  const { client, requests } = await startModelSession(t, dir, { local: models }, ["-e", reload], { PATH: dir + ":" + process.env.PATH });
  const parent = SessionManager.create(dir, join(dir, "parents"));
  parent.appendMessage({ role: "user", content: "Earlier parent message", timestamp: Date.now() });
  parent.appendCustomEntry("multi-mode", true);
  const statuses = [];
  client.onEvent(e => { if (e.method === "setStatus" && e.statusKey === "fresh-mode") statuses.push(e.statusText); });
  await client.switchSession(parent.getSessionFile());
  assert.equal(statuses.at(-1), "fresh mode");
  async function submit(text, images) {
    const finished = new Promise(resolve => {
      const off = client.onEvent(e => {
        if (e.method === "notify" && e.message.startsWith("Batch ")) { off(); resolve(e.message); }
      });
    });
    assert.equal(await client.prompt(text, images), "handled");
    assert.equal(await finished, "Batch complete · 1 item");
  }
  const image = { type: "image", mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4zwAE/xkgFAAb8gP91pbyKwAAAABJRU5ErkJggg==" };
  await submit("Inspect the image", [image]);
  await client.prompt("/test-reload");
  assert.equal(statuses.at(-1), "fresh mode");
  await submit("stop"); // Bare control words are prompts in fresh mode.
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[0].messages), /data:image\/png;base64,/);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /Inspect the image/);
  const results = (await client.getEntries()).entries.filter(entry => entry.customType === "fresh-result");
  assert.deepEqual(results.map(({ data }) => [data.input, data.output, data.models]), [
    [1234, 56, ["local/regular-snapshot"]], [1234, 56, ["local/regular-snapshot"]],
  ]);
  const sessionIds = results.map(({ data }) => data.sessionId);
  assert.ok(sessionIds.every(id => typeof id === "string" && id.length > 0));
  assert.equal(new Set([...sessionIds, (await client.getState()).sessionId]).size, 3);
  await client.prompt("/fresh off");
  await client.prompt("/test-reload");
  await client.promptAndWait("parent chat");
  assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /parent chat/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /data:image/);
  assert.equal(statuses.at(-1), undefined);
  await client.prompt("/fresh on");
  await client.newSession();
  await client.promptAndWait("new session chat");
  assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /new session chat/);

  const notices = [];
  client.onEvent(e => { if (e.method === "notify") notices.push(e.message); });
  await client.prompt("/fresh resume");
  assert.match(notices.at(-1), /No \/fresh child sessions/);

  await client.switchSession(parent.getSessionFile());
  let selection;
  client.onEvent(event => {
    if (event.method !== "select") return;
    assert.deepEqual(event.options, ["1. Item 1/1 · stop", "2. Item 1/1 · Inspect the image"]);
    const response = selection === undefined ? { cancelled: true } : { value: event.options[selection] };
    client.process.stdin.write(JSON.stringify({ type: "extension_ui_response", id: event.id, ...response }) + "\n");
  });
  await client.prompt("/fresh resume");
  assert.equal((await client.getState()).sessionId, parent.getSessionId());
  selection = 1;
  await client.prompt("/fresh resume");
  assert.equal((await client.getState()).sessionId, sessionIds[0]);
  await client.promptAndWait("Follow up on the image");
  const conversation = JSON.stringify(requests.at(-1).messages);
  assert.match(conversation, /Inspect the image/);
  assert.match(conversation, /Follow up on the image/);
  assert.doesNotMatch(conversation, /Earlier parent message/);
});

test("the headless reporter streams worker details and requests a stop before Pi exits", { timeout: 12_000 }, async t => {
  const dir = await tempDir(t);
  const fixture = join(dir, "detached.mjs");
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: {
    local: { baseUrl: "http://127.0.0.1:1", apiKey: "test", api: "openai-completions", models: [{ id: "test", name: "test" }] },
  } }));
  await writeFile(join(dir, "status.json"), JSON.stringify({ steps: [
    { status: "running", currentTool: "read", currentPath: "ui.tsx", currentToolArgs: "ui.tsx:42", toolCount: 3 },
  ] }));
  await writeFile(fixture, `
    import { writeFileSync } from "node:fs";
    export default function(pi) {
      pi.events.on("subagents:rpc:v1:request", request => {
        writeFileSync("stop-request", JSON.stringify([request.method, request.params.id]));
        pi.events.emit("subagents:rpc:v1:reply:" + request.requestId, { success: true });
      });
      pi.registerCommand("launch-fixture", { handler: async (_, ctx) => {
        writeFileSync("session-id", ctx.sessionManager.getSessionId());
        pi.events.emit("subagent:async-started", { id: "worker-1", agent: "ui-worker", asyncDir: ctx.cwd });
        await new Promise(resolve => setTimeout(resolve, 8000));
      }});
    }
  `);
  const cli = fileURLToPath(new URL("bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
  const reporter = fileURLToPath(new URL("../extensions/fresh/reporter.ts", import.meta.url));
  const child = spawn(process.execPath, [cli, "-p", "--no-extensions", "--no-mcp", "--no-session",
    "-e", reporter, "-e", fixture, "/launch-fixture"], {
    cwd: dir, stdio: ["ignore", "ignore", "pipe", "pipe"],
    env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_FRESH_EVENTS: "1", PI_FRESH_READY: join(dir, "ready") },
  });
  t.after(() => child.kill("SIGKILL"));
  const exit = once(child, "close");
  const events = [];
  let diagnostic = "";
  child.stderr.on("data", data => { diagnostic += data; });
  for await (const line of createInterface({ input: child.stdio[3] })) {
    const event = JSON.parse(line);
    events.push(event);
    if (event.type === "detail") child.kill("SIGUSR2");
  }
  assert.deepEqual(await exit, [143, null], diagnostic);
  const sessionId = await readFile(join(dir, "session-id"), "utf8");
  assert.deepEqual(events.at(-1), { type: "cost", cost: 0, input: 0, output: 0, models: [], sessionId });
  assert.ok(events.some(e => e.type === "activity" && e.text.includes("ui-worker started")));
  assert.ok(events.some(e => e.type === "activity" && e.text.includes("read · ui.tsx · 3 tool calls")));
  assert.ok(events.some(e => e.type === "detail" && e.text.includes("ui.tsx:42")));
  assert.deepEqual(JSON.parse(await readFile(join(dir, "stop-request"), "utf8")), ["stop", "worker-1"]);
});
