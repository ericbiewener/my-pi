import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";

export async function startModelSession(t, dir, modelsByProvider, extraArgs = [], env = {}) {
  const requests = [];
  let hold;
  let tool;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks));
    requests.push(request);
    const gate = hold;
    hold = undefined;
    if (gate) {
      gate.started.resolve();
      const error = await gate.release.promise;
      if (error) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: error } }));
        return;
      }
    }
    const delta = tool
      ? { tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: tool }] }
      : { content: "OK" };
    const content = {
      model: request.model + "-snapshot",
      choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: tool ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 1234, completion_tokens: 56, total_tokens: 1290 },
    };
    tool = undefined;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(content)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const providers = Object.fromEntries(Object.entries(modelsByProvider).map(([provider, models]) => [provider, {
    api: "openai-completions", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", models,
  }]));
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers }));
  const client = new RpcClient({
    cliPath: fileURLToPath(new URL("bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent"))),
    cwd: dir, env: { PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", ...env }, model: "local/regular",
    args: ["--no-session", "--no-extensions", "--no-mcp", "--no-context-files", "--no-tools",
      "-e", fileURLToPath(new URL("../", import.meta.url)), ...extraArgs],
  });
  t.after(() => client.stop());
  await client.start();
  return {
    client,
    requests,
    callToolNext(name, args) {
      tool = { name, arguments: JSON.stringify(args) };
    },
    holdNextRequest() {
      hold = { started: Promise.withResolvers(), release: Promise.withResolvers() };
      return hold;
    },
  };
}
