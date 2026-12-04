import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { RpcClient } from "@earendil-works/pi-coding-agent";

test("Pi runs explicit and queued skills on their pinned model and restores the session", { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-skill-models-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests = [];
  let hold;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks));
    requests.push(request);
    const gate = hold;
    hold = undefined;
    if (gate) {
      gate.started.resolve();
      await gate.release.promise;
    }
    const content = { choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }] };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(content)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const models = ["regular", "review"].map(id => ({ id, name: id, reasoning: id === "regular" }));
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { local: {
    api: "openai-completions", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", models,
  } } }));
  const skillDir = join(dir, "skills", "basic-review");
  await mkdir(skillDir, { recursive: true });
  const skillFile = join(skillDir, "SKILL.md");
  const setPin = model => writeFile(skillFile, [
    "---", "name: basic-review", "description: Review a branch", "disable-model-invocation: true",
    ...(model ? [`model: ${model}`] : []), "---", "Review the branch.",
  ].join("\n"));
  await setPin("local/review");
  const client = new RpcClient({
    cliPath: fileURLToPath(new URL("bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent"))),
    cwd: dir, env: { PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1" }, model: "local/regular",
    args: ["--no-session", "--no-extensions", "--no-mcp", "--no-context-files", "--no-tools",
      "-e", fileURLToPath(new URL("../index.ts", import.meta.url))],
  });
  t.after(() => client.stop());
  await client.start();
  await client.setThinkingLevel("high");

  await client.promptAndWait("/skill:basic-review Check the latest commit.");
  assert.deepEqual(requests.map(r => r.model), ["review"]);
  assert.match(JSON.stringify(requests[0].messages), /Check the latest commit/);
  const restored = await client.getState();
  assert.equal(restored.model.id, "regular");
  assert.equal(restored.thinkingLevel, "high");

  const gate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  hold = gate;
  const settled = client.waitForIdle();
  await client.prompt("ordinary work");
  await gate.started.promise;
  try {
    await client.followUp("/skill:basic-review");
    assert.equal((await client.getState()).model.id, "regular");
  } finally {
    gate.release.resolve();
  }
  await settled;
  assert.deepEqual(requests.map(r => r.model), ["review", "regular", "review"]);
  assert.equal((await client.getState()).model.id, "regular");

  await setPin("local/unavailable");
  assert.equal(await client.prompt("/skill:basic-review"), "handled");
  assert.equal(requests.length, 3);
  await setPin();
  await client.promptAndWait("/skill:basic-review");
  assert.deepEqual(requests.map(r => r.model), ["review", "regular", "review", "regular"]);

  await setPin("local/review");
  const cancel = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  hold = cancel;
  const cancelled = client.waitForIdle();
  await client.prompt("/skill:basic-review");
  await cancel.started.promise;
  try {
    assert.equal((await client.getState()).model.id, "review");
    await client.abort();
  } finally {
    cancel.release.resolve();
  }
  await cancelled;
  assert.equal((await client.getState()).model.id, "regular");
  assert.equal((await client.getState()).thinkingLevel, "high");

  // The pin can also become unusable after Pi accepts a queued command.
  const queued = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  hold = queued;
  const rejected = client.waitForIdle();
  await client.prompt("ordinary work");
  await queued.started.promise;
  const beforeDelivery = requests.length;
  try {
    await client.followUp("/skill:basic-review");
    await setPin("local/unavailable");
  } finally {
    queued.release.resolve();
  }
  await rejected;
  assert.equal(requests.length, beforeDelivery);
  assert.equal((await client.getState()).model.id, "regular");
});
