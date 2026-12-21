import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startModelSession } from "./model-session.mjs";

test("Pi keeps a listed supervisor or switches to the first model when the prompt is delivered", { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-supervise-models-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "prompts"));
  await writeFile(join(dir, "prompts", "supervise.md"), "<!-- my-pi:supervise -->\nSupervise the requested task. $ARGUMENTS\n");
  const models = ["regular", "primary", "alternate"].map(id => ({ id, name: id }));
  const { client, requests, holdNextRequest } = await startModelSession(t, dir, { local: models, other: models });
  const configPath = join(dir, "my-pi.json");
  const configure = superviseModels => writeFile(configPath, JSON.stringify({ superviseModels }));

  await client.promptAndWait("/supervise");
  assert.equal(requests.at(-1).model, "regular");
  assert.match(JSON.stringify(requests.at(-1).messages), /Supervise the requested task/);

  await configure(["local/primary", "local/alternate", "other/regular"]);
  await client.promptAndWait("/supervise-example");
  assert.equal(requests.at(-1).model, "regular");
  await client.promptAndWait("/supervise Fix the footer.");
  assert.equal(requests.at(-1).model, "primary");
  assert.match(JSON.stringify(requests.at(-1).messages), /Fix the footer\./);
  await client.promptAndWait("Check one more case.");
  assert.equal(requests.at(-1).model, "primary");

  await client.setModel("local", "alternate");
  await client.promptAndWait("/supervise");
  assert.equal(requests.at(-1).model, "alternate");

  await configure(["local/missing", "local/alternate"]);
  await client.promptAndWait("/supervise");
  assert.equal(requests.at(-1).model, "alternate");
  await client.setModel("local", "regular");
  const beforeErrors = requests.length;
  assert.equal(await client.prompt("/supervise"), "handled");
  await configure("local/primary");
  assert.equal(await client.prompt("/supervise"), "handled");
  assert.equal(requests.length, beforeErrors);
  assert.equal((await client.getState()).model.id, "regular");

  await configure([]);
  await client.promptAndWait("/supervise");
  assert.equal(requests.at(-1).model, "regular");

  const gate = holdNextRequest();
  const settled = client.waitForIdle();
  await client.prompt("ordinary work");
  await gate.started.promise;
  try {
    await configure(["local/missing"]);
    assert.equal(await client.followUp("/supervise"), "handled");
    await configure(["local/primary"]);
    assert.equal(await client.followUp("/supervise"), "queued");
    assert.equal((await client.getState()).model.id, "regular");
  } finally {
    gate.release.resolve();
  }
  await settled;
  assert.deepEqual(requests.slice(-2).map(request => request.model), ["regular", "primary"]);
  assert.equal((await client.getState()).model.id, "primary");

  await writeFile(configPath, JSON.stringify({
    superviseModels: ["local/missing"], commandModels: { supervise: "local/alternate" },
  }));
  await client.promptAndWait("/supervise Use a temporary pin.");
  assert.equal(requests.at(-1).model, "alternate");
  assert.equal((await client.getState()).model.id, "primary");
});
