import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { configureModel, readModel } from "../extensions/vision-fallback/settings.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4zwAE/xkgFAAb8gP91pbyKwAAAABJRU5ErkJggg==", "base64");
const cli = fileURLToPath(new URL("bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const extension = fileURLToPath(new URL("../extensions/vision-fallback/index.ts", import.meta.url));

test("the picker persists an available vision model, supports cancellation and disables cleanly", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-vision-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "config.json");
  const vision = { provider: "local", id: "team/vision", input: ["image", "text"], reasoning: true };
  const textOnly = { provider: "local", id: "text", input: ["text"] };
  const id = "local/team/vision";
  const high = { model: id, thinkingLevel: "high" };
  let notice;
  const ctx = {
    hasUI: true,
    modelRegistry: { getAvailable: () => [textOnly, vision] },
    ui: {
      notify(message) { notice = message; },
      select: async (title, choices) => {
        if (title.startsWith("Thinking level")) {
          assert.ok(choices.includes("high"));
          assert.ok(!choices.includes("max"));
          return "high";
        }
        assert.ok(choices.includes(id));
        assert.ok(!choices.includes("local/text"));
        return id;
      },
    },
  };
  assert.equal(await readModel(file), undefined);
  assert.deepEqual(await configureModel("", ctx, file), high);
  assert.deepEqual(await readModel(file), high);
  await configureModel("status", ctx, file, high);
  assert.match(notice, /thinking: high/);
  ctx.ui.select = async title => title.startsWith("Thinking level") ? undefined : id;
  assert.equal(await configureModel("", ctx, file, high), high);
  await assert.rejects(configureModel("local/text", ctx, file, high));
  await assert.rejects(configureModel(id + " max", ctx, file, high), /supported by/);
  assert.deepEqual(await readModel(file), high);
  assert.deepEqual(await configureModel(id + " low", ctx, file), { model: id, thinkingLevel: "low" });
  await configureModel(id, ctx, file);
  assert.equal((await readModel(file)).thinkingLevel, undefined);
  await configureModel("off", ctx, file);
  assert.equal(await readModel(file), undefined);
});

test("Pi delegates attachments, clipboard pastes and read results, and reuses analysis on resume", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-vision-cli-"));
  const agentDir = join(dir, "agent");
  await mkdir(agentDir);
  const paste = join(tmpdir(), "pi-clipboard-" + randomUUID() + ".png");
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => rm(paste, { force: true }));
  await writeFile(paste, png, { flag: "wx" });
  await writeFile(join(dir, "sample.png"), png);

  const requests = [];
  const report = "The screenshot shows error E42.";
  let failVision = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    if (failVision && body.model === "vision") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Test provider could not inspect the image" } }));
      return;
    }
    const wantsRead = body.model === "text" && JSON.stringify(body.messages.at(-1)).includes("Open sample.png");
    const delta = wantsRead
      ? { tool_calls: [{ index: 0, id: "read_1", type: "function", function: { name: "read", arguments: '{"path":"sample.png"}' } }] }
      : { content: body.model === "vision" ? report : "Done." };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta, reason) => "data: " + JSON.stringify({
      id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason: reason }],
    }) + "\n\n";
    res.end(chunk({ role: "assistant", ...delta }, null) + chunk({}, wantsRead ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { localtest: {
    api: "openai-completions", apiKey: "test", baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    models: [{ id: "text", input: ["text"] }, {
      id: "vision", input: ["text", "image"], reasoning: true, thinkingLevelMap: { off: "none" },
    }],
  } } }));
  await writeFile(join(agentDir, "pi-vision-fallback.json"), JSON.stringify({ model: "localtest/vision" }));

  async function run(model, ...args) {
    requests.length = 0;
    const command = promisify(execFile)(process.execPath, [cli, "--agent-dir", agentDir, "--offline", "--no-extensions", "-e", extension,
      "--no-skills", "--no-mcp", "--no-context-files", "--no-prompt-templates", "--no-approve",
      "--tools", "read", "--model", "localtest/" + model, "--thinking", "off", "-p", ...args],
    { cwd: dir, timeout: 30_000, env: { PATH: process.env.PATH, TMPDIR: tmpdir(), PI_OFFLINE: "1" } });
    command.child.stdin.end();
    await command;
    return requests.map(req => req.model);
  }
  function checkHandoff(question, imageCount) {
    const vision = requests.find(req => req.model === "vision");
    const content = vision.messages.find(msg => msg.role === "user").content;
    assert.ok(content.some(part => part.type === "text" && part.text.includes(question)));
    assert.equal(content.filter(part => part.type === "image_url").length, imageCount);
    const primary = JSON.stringify(requests.at(-1).messages);
    assert.ok(primary.includes(report));
    assert.ok(!primary.includes("data:image/"));
  }

  const session = join(dir, "saved.jsonl");
  assert.deepEqual(await run("text", "--session", session, "@sample.png", "What is the error?"), ["vision", "text"]);
  checkHandoff("What is the error?", 1);
  assert.deepEqual(await run("text", "--session", session, "Repeat the error."), ["text"]);
  assert.ok(JSON.stringify(requests[0].messages).includes(report));
  assert.deepEqual(await run("text", "--session", session, "@sample.png", "What color is it?"), ["vision", "text"]);
  checkHandoff("What color is it?", 1);
  assert.deepEqual(await run("text", "--no-session", "@sample.png", "@sample.png", "Compare the images."), ["vision", "text"]);
  checkHandoff("Compare the images.", 2);
  assert.deepEqual(await run("text", "--no-session", "What warning appears? " + paste), ["vision", "text"]);
  checkHandoff("What warning appears?", 1);
  assert.deepEqual(await run("text", "--no-session", "Open sample.png and quote the error."), ["text", "vision", "text"]);
  checkHandoff("Open sample.png and quote the error.", 1);
  assert.deepEqual(await run("vision", "--no-session", "@sample.png", "What is visible?"), ["vision"]);
  assert.ok(JSON.stringify(requests[0].messages).includes("data:image/"));
  assert.deepEqual(await run("text", "--no-session", "Hello"), ["text"]);

  failVision = true;
  const retry = join(dir, "retry.jsonl");
  assert.deepEqual(await run("text", "--session", retry, "@sample.png", "Read the warning."), ["vision", "text"]);
  assert.ok(JSON.stringify(requests.at(-1).messages).includes("Image analysis unavailable"));
  failVision = false;
  assert.deepEqual(await run("text", "--session", retry, "Try again."), ["vision", "text"]);
  checkHandoff("Read the warning.", 1);
  // A new level must reanalyze the same image and question, including on resume.
  for (const [thinkingLevel, effort] of [["high", "high"], ["off", "none"]]) {
    await writeFile(join(agentDir, "pi-vision-fallback.json"), JSON.stringify({ model: "localtest/vision", thinkingLevel }));
    assert.deepEqual(await run("text", "--session", retry, "Repeat the warning."), ["vision", "text"]);
    assert.equal(requests[0].reasoning_effort, effort);
    assert.equal(requests[1].reasoning_effort, undefined);
    assert.deepEqual(await run("text", "--session", retry, "Once more."), ["text"]);
  }
  await rm(join(agentDir, "pi-vision-fallback.json"));
  assert.deepEqual(await run("text", "--no-session", "@sample.png", "What is visible?"), ["text"]);
});
