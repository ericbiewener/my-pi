import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import multi from "../extensions/multi/index.ts";
import { readPlan } from "../lib/read-plan.ts";
import { startModelSession } from "./model-session.mjs";

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-multi-"));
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

test("multi result headings show the session cost with the response collapsed or expanded", () => {
  let render;
  multi({ registerEntryRenderer(_, renderer) { render = renderer; }, on() {}, registerCommand() {} });
  const text = "one\ntwo\nthree\nfour\nfive\nsix\nseven";
  const theme = { fg: (_, value) => value };
  for (const [cost, amount] of [[0.123456, "$0.123"], [0.0001, "<$0.001"], [0, "$0.000"], [undefined, "cost unavailable"]]) {
    for (const expanded of [false, true]) {
      const entry = { data: { item: "Item 2/3", text, cost } };
      const lines = render(entry, { expanded }, theme).render(60).map(line => line.trim());
      assert.equal(lines[0], `Item 2/3 · ${amount}`);
      assert.equal(lines.at(-1), expanded ? "seven" : "…");
    }
  }
});

test("multi presents a child batch in the original session and forwards cancellation", { timeout: 15_000 }, async t => {
  const dir = await tempDir(t);
  const bin = join(dir, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "pi-multi"), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync('invocations', JSON.stringify(args) + '\\n');
function report(event) { fs.writeSync(3, JSON.stringify(event) + '\\n'); }
const total = args.at(-1) === 'success.md' ? 3 : 1;
report({ type: 'item', index: 1, total });
report({ type: 'activity', text: '→ read example.ts' });
report({ type: 'text', text: 'Streaming supervisor reply' });
if (args.at(-1) === 'success.md') {
  report({ type: 'cost', cost: 0.123456 });
  report({ type: 'result', text: 'Finished the fixture' });
  report({ type: 'item', index: 2, total });
  report({ type: 'cost', cost: 0 });
  report({ type: 'result', text: 'No cost recorded' });
  report({ type: 'item', index: 3, total });
  report({ type: 'result', text: 'Legacy reporter' });
} else if (args.at(-1) === 'error.md') {
  report({ type: 'cost', cost: 0.004 });
  console.error('worker request failed');
  process.exitCode = 9;
} else {
  process.on('SIGTERM', () => { fs.appendFileSync('cancelled', 'yes\\n'); process.exit(143); });
  setInterval(() => {}, 1000);
}
`, { mode: 0o755 });
  const fixture = join(dir, "read-results.mjs");
  await writeFile(fixture, `
    export default function(pi) {
      pi.registerCommand("results", { handler: async (_,ctx) => {
        const results = ctx.sessionManager.getEntries().filter(e => e.customType === "multi-result");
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
  const complete = notice(/Batch complete/);
  await client.prompt("/multi success.md");
  await complete;
  const results = notice(/Finished the fixture/);
  await client.prompt("/results");
  assert.deepEqual(JSON.parse((await results).message), [
    { item: "Item 1/3", text: "Finished the fixture", cost: 0.123456 },
    { item: "Item 2/3", text: "No cost recorded", cost: 0 },
    { item: "Item 3/3", text: "Legacy reporter" },
  ]);

  const error = notice(/worker request failed/);
  await client.prompt("/multi error.md");
  assert.equal((await error).notifyType, "error");

  const live = () => until(e => e.method === "setWidget" && e.widgetLines?.join(" ").includes("Streaming supervisor reply"));
  let ready = live();
  await client.prompt("/multi `plan file.md`");
  await ready;
  ready = live();
  await client.prompt("/multi details");
  assert.match((await ready).widgetLines.join(" "), /→ read example.ts/);
  const duplicate = notice(/batch is running/);
  await client.prompt("/multi duplicate.md");
  await duplicate;
  const stopped = notice(/Batch stopped/);
  await client.prompt("/multi stop");
  await stopped;
  assert.equal((await client.getState()).sessionId, session);
  assert.equal(requests.length, 0);
  await client.promptAndWait("What did the child sessions cost?");
  const messages = JSON.stringify(requests.at(-1).messages);
  assert.match(messages, /success\.md · Item 1\/3 · recorded session cost 0\.123456 USD/);
  assert.match(messages, /success\.md · Item 2\/3 · recorded session cost 0 USD/);
  assert.match(messages, /error\.md · Item 1\/1 · recorded session cost 0\.004 USD/);
  assert.doesNotMatch(messages, /Finished the fixture/);

  ready = live();
  await client.prompt("/multi shutdown.md");
  await ready;
  await client.newSession();
  assert.equal(await readFile(join(dir, "cancelled"), "utf8"), "yes\nyes\n");
  const calls = (await readFile(join(dir, "invocations"), "utf8")).trim().split("\n").map(s => JSON.parse(s));
  assert.deepEqual(calls.map(c => c.at(-1)), ["success.md", "error.md", "`plan file.md`", "shutdown.md"]);
  assert.ok(calls.every(c => c.join(" ").startsWith("--model local/selected:high -- ")));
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
        pi.events.emit("subagent:async-started", { id: "worker-1", agent: "ui-worker", asyncDir: ctx.cwd });
        await new Promise(resolve => setTimeout(resolve, 8000));
      }});
    }
  `);
  const cli = fileURLToPath(new URL("bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
  const reporter = fileURLToPath(new URL("../extensions/multi/reporter.ts", import.meta.url));
  const child = spawn(process.execPath, [cli, "-p", "--no-extensions", "--no-mcp", "--no-session",
    "-e", reporter, "-e", fixture, "/launch-fixture"], {
    cwd: dir, stdio: ["ignore", "ignore", "pipe", "pipe"],
    env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_MULTI_EVENTS: "1", PI_MULTI_READY: join(dir, "ready") },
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
  assert.deepEqual(events.at(-1), { type: "cost", cost: 0 });
  assert.ok(events.some(e => e.type === "activity" && e.text.includes("ui-worker started")));
  assert.ok(events.some(e => e.type === "activity" && e.text.includes("read · ui.tsx · 3 tool calls")));
  assert.ok(events.some(e => e.type === "detail" && e.text.includes("ui.tsx:42")));
  assert.deepEqual(JSON.parse(await readFile(join(dir, "stop-request"), "utf8")), ["stop", "worker-1"]);
});
