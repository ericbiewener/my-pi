import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startModelSession } from "./model-session.mjs";
import { configureModelPin } from "../extensions/skill-models/settings.ts";

test("the picker lists skills before models and only saves a confirmed change", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-skill-picker-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "my-pi.json");
  const target = join(dir, "dotfiles.json");
  const original = { other: true, skillModels: { imported: "local/regular" } };
  await writeFile(target, JSON.stringify(original));
  await symlink(target, path);
  const read = async () => JSON.parse(await readFile(target, "utf8"));
  const pi = { getCommands: () => [
    { source: "extension", name: "skill-models" }, { source: "skill", name: "skill:imported" },
    { source: "prompt", name: "review-prompt" }, { source: "skill", name: "skill:basic-review" },
  ] };
  let modelLookups = 0;
  const registry = { getAvailable() {
    modelLookups++;
    return [{ provider: "local", id: "review" }, { provider: "local", id: "regular" }];
  } };
  const menus = [];
  let activeModel;
  async function pick(...choices) {
    menus.length = 0;
    const ui = { select(_title, options) { menus.push(options); return choices.shift(); }, notify() {} };
    await configureModelPin(pi, { ui, model: activeModel, modelRegistry: registry }, path, "skill");
  }
  await pick(undefined);
  assert.deepEqual(menus, [["basic-review", "imported"]]);
  assert.equal(modelLookups, 0);
  await pick("basic-review", undefined);
  assert.deepEqual(menus[1], ["Use session model", "local/regular", "local/review"]);
  assert.deepEqual(await read(), original);
  await pick("basic-review", "local/review");
  assert.deepEqual(await read(), { ...original, skillModels: { ...original.skillModels, "basic-review": "local/review" } });
  activeModel = { provider: "local", id: "regular" };
  await pick("basic-review", "Pin current model (local/regular)");
  assert.deepEqual(menus[1].slice(0, 2), ["local/review", "Pin current model (local/regular)"]);
  activeModel = { provider: "local", id: "review" };
  await pick("basic-review", undefined);
  assert.equal(menus[1][0], "local/regular");
  assert.deepEqual(await read(), { ...original, skillModels: { ...original.skillModels, "basic-review": "local/regular" } });
  await pick("basic-review", "Use session model");
  assert.deepEqual(await read(), original);
  assert.equal(await readlink(path), target);
});

test("Pi runs explicit and queued skills on their pinned model and restores the session", { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-skill-models-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const skillDir = join(dir, "skills", "basic-review");
  await mkdir(skillDir, { recursive: true });
  const skillFile = join(skillDir, "SKILL.md");
  await writeFile(skillFile, [
    "---", "name: basic-review", "description: Review a branch", "disable-model-invocation: true",
    "---", "Review the branch.",
  ].join("\n"));
  const configFile = join(dir, "my-pi.json");
  const setPin = model => writeFile(configFile, JSON.stringify({ skillModels: { "basic-review": model } }));
  await setPin("local/review");
  const models = ["regular", "review"].map(id => ({ id, name: id, reasoning: id === "regular" }));
  const { client, requests, holdNextRequest } = await startModelSession(t, dir, { local: models });
  await client.setThinkingLevel("high");

  await client.promptAndWait("/skill:basic-review Check the latest commit.");
  assert.deepEqual(requests.map(r => r.model), ["review"]);
  assert.match(JSON.stringify(requests[0].messages), /Check the latest commit/);
  const restored = await client.getState();
  assert.equal(restored.model.id, "regular");
  assert.equal(restored.thinkingLevel, "high");

  const gate = holdNextRequest();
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
  await writeFile(configFile, JSON.stringify({ skillModels: { "another-skill": "local/review" } }));
  await client.promptAndWait("/skill:basic-review");
  assert.deepEqual(requests.map(r => r.model), ["review", "regular", "review", "regular"]);

  await setPin("local/review");
  const cancel = holdNextRequest();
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
  const queued = holdNextRequest();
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

  for (const invalid of ["{", '{"skillModels":[]}', '{"skillModels":{"basic-review":"review"}}']) {
    await writeFile(configFile, invalid);
    assert.equal(await client.prompt("/skill:basic-review"), "handled");
  }
  assert.equal(requests.length, beforeDelivery);
  await rm(configFile);
  await client.promptAndWait("/skill:basic-review");
  assert.equal(requests.at(-1).model, "regular");
});
