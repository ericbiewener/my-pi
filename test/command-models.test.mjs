import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configureModelPin } from "../extensions/skill-models/settings.ts";
import { startModelSession } from "./model-session.mjs";

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-command-models-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const models = ["regular", "review", "compact"].map(id => ({ id, name: id, reasoning: id === "regular" }));

test("the command picker saves prompt and CLM pins separately from skill pins", async t => {
  const dir = await directory(t);
  const path = join(dir, "my-pi.json");
  const original = { skillModels: { review: "local/regular" }, other: true };
  await writeFile(path, JSON.stringify(original));
  const pi = { getCommands: () => [
    { source: "extension", name: "other" }, { source: "extension", name: "clm-compact" },
    { source: "skill", name: "skill:review" }, { source: "prompt", name: "review" },
    { source: "prompt", name: "other" },
  ] };
  const read = async () => JSON.parse(await readFile(path, "utf8"));
  async function pick(...choices) {
    const menus = [];
    const ui = { select(_title, options) { menus.push(options); return choices.shift(); }, notify() {} };
    const modelRegistry = { getAvailable: () => models.map(model => ({ ...model, provider: "local" })) };
    await configureModelPin(pi, { ui, model: modelRegistry.getAvailable()[2], modelRegistry }, path, "command");
    assert.deepEqual(menus[0], ["clm-compact", "review"]);
    return menus[1];
  }
  await pick("review", undefined);
  assert.deepEqual(await read(), original);
  await pick("review", "local/review");
  await pick("clm-compact", "Pin current model (local/compact)");
  assert.deepEqual(await read(), { ...original, commandModels: { review: "local/review", "clm-compact": "local/compact" } });
  assert.equal((await pick("review", "Use session model"))[0], "local/review");
  assert.deepEqual(await read(), { ...original, commandModels: { "clm-compact": "local/compact" } });
});

test("pinned templates keep Pi argument expansion, queue identity and restoration", { timeout: 20_000 }, async t => {
  const dir = await directory(t);
  await mkdir(join(dir, "prompts"));
  const template = "---\ndescription: Review a change\n---\nCheck $1 against ${2:-main}. ${@:3}";
  for (const name of ["review", "review-all"]) await writeFile(join(dir, "prompts", name + ".md"), template);
  const config = commandModels => writeFile(join(dir, "my-pi.json"), JSON.stringify({ commandModels }));
  await config({ review: "local/review" });
  const { client, requests, holdNextRequest } = await startModelSession(t, dir, { local: models });
  await client.setThinkingLevel("high");
  const seen = () => requests.map(request => request.model);
  await client.promptAndWait('/review "feature one" dev check tests');
  assert.deepEqual(seen(), ["review"]);
  assert.match(JSON.stringify(requests[0].messages), /Check feature one against dev. check tests/);
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /my-pi:|description:/);
  assert.equal((await client.getState()).model.id, "regular");
  assert.equal((await client.getState()).thinkingLevel, "high");

  await client.promptAndWait("/review-all foo");
  const gate = holdNextRequest();
  const idle = client.waitForIdle();
  await client.prompt("ordinary work");
  await gate.started.promise;
  try {
    assert.equal(await client.followUp("/review foo"), "queued");
    assert.equal(await client.steer("/review-all foo"), "queued");
    assert.equal((await client.getState()).model.id, "regular");
    await config({ review: "local/compact" });
  } finally {
    gate.release.resolve();
  }
  await idle;
  assert.deepEqual(seen(), ["review", "regular", "regular", "regular", "compact"]);
  assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /Check foo against main/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /my-pi:/);
  assert.equal((await client.getState()).model.id, "regular");
  assert.equal((await client.getState()).thinkingLevel, "high");

  for (const bad of [{ review: "local/missing" }, { review: "review" }, []]) {
    await config(bad);
    assert.equal(await client.prompt("/review foo"), "handled");
  }
  assert.equal(requests.length, 5);
  await config({});
  await client.promptAndWait("/review foo");
  assert.equal(requests.at(-1).model, "regular");
});

test("only CLM's extension messages trigger compaction pins, including custom templates", { timeout: 20_000 }, async t => {
  const dir = await directory(t);
  const stock = "Compact your live context now.\n\nYour next request is about 1k tokens. Your context is mirrored at \`/tmp/live\`.";
  const custom = "<!-- my-pi:clm-compact -->\nCompact carefully.";
  const extension = join(dir, "clm.ts");
  await writeFile(extension, `export default function(pi) {
    pi.registerCommand("clm-compact", { handler(args) {
      pi.sendUserMessage(args === "custom" ? ${JSON.stringify(custom)} : ${JSON.stringify(stock)} + "\\nAlso: " + args);
    } });
  }`);
  await writeFile(join(dir, "my-pi.json"), JSON.stringify({ commandModels: { "clm-compact": "local/compact" } }));
  const { client, requests, holdNextRequest } = await startModelSession(t, dir, { local: models }, ["-e", extension]);
  await client.setThinkingLevel("high");
  await client.promptAndWait(stock);
  await client.promptAndWait(custom);
  await client.promptAndWait("/clm-compact keep the plan");
  assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /Also: keep the plan/);
  assert.equal((await client.getState()).model.id, "regular");
  assert.equal((await client.getState()).thinkingLevel, "high");
  await client.promptAndWait("/clm-compact custom");
  assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /Compact carefully/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages.at(-1)), /my-pi:/);
  await client.promptAndWait("continue");
  assert.deepEqual(requests.map(r => r.model), ["regular", "regular", "compact", "compact", "regular"]);

  const cancel = holdNextRequest();
  const idle = client.waitForIdle();
  await client.prompt("/clm-compact");
  await cancel.started.promise;
  try {
    assert.equal((await client.getState()).model.id, "compact");
    await client.abort();
  } finally {
    cancel.release.resolve();
  }
  await idle;
  assert.equal((await client.getState()).model.id, "regular");
  assert.equal((await client.getState()).thinkingLevel, "high");
});
