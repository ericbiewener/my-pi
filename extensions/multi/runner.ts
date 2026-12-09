import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { ImageContent, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { MultiEvent } from "./reporter.ts";

export function plainText(text: string) {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

export type ChildPrompt = { text: string; images?: ImageContent[]; model: string; thinkingLevel: ModelThinkingLevel; cwd: string };

export function startPrompt(prompt: ChildPrompt, onEvent: (event: MultiEvent) => void) {
  if (!prompt.images?.length) return spawnPrompt(prompt, onEvent, []);

  // Pi accepts image attachments as @file arguments alongside the prompt on stdin.
  const directory = mkdtempSync(join(tmpdir(), "pi-multi-images-"));
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  try {
    const files = prompt.images.map((image, i) => {
      const path = join(directory, `image-${i + 1}`);
      writeFileSync(path, image.data, "base64");
      return "@" + path;
    });
    const runner = spawnPrompt(prompt, onEvent, files);
    return { cancel: runner.cancel, closed: runner.closed.finally(cleanup) };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function spawnPrompt(prompt: ChildPrompt, onEvent: (event: MultiEvent) => void, fileArgs: string[]) {
  const reporter = fileURLToPath(new URL("./reporter.ts", import.meta.url));
  const child = spawn("pi", ["-p", "--model", prompt.model, "--thinking", prompt.thinkingLevel, "-e", reporter, ...fileArgs], {
    cwd: prompt.cwd,
    env: { ...process.env, PI_MULTI_EVENTS: "1", PI_MULTI_READY: "" },
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  let ready = false;
  let failure = "";
  let diagnostic = "";
  let response = "";
  let terminate: NodeJS.Timeout | undefined;
  let kill: NodeJS.Timeout | undefined;

  function cancel() {
    if (kill || child.exitCode !== null || child.signalCode !== null) return;
    child.kill(ready ? "SIGUSR2" : "SIGTERM");
    // Give the reporter time to stop detached workers, then bound shutdown.
    terminate = setTimeout(() => child.kill("SIGTERM"), 4000);
    kill = setTimeout(() => child.kill("SIGKILL"), 7000);
  }

  child.on("error", error => {
    failure = (error as NodeJS.ErrnoException).code === "ENOENT" ? "Could not find pi on PATH." : error.message;
  });
  child.stdin!.on("error", error => { failure ||= error.message; });
  child.stdin!.end(fileArgs.length && prompt.text ? prompt.text + "\n" : prompt.text);
  child.stdout!.setEncoding("utf8").on("data", chunk => { response += chunk; });
  child.stderr!.setEncoding("utf8").on("data", chunk => { diagnostic = (diagnostic + plainText(chunk)).slice(-4000); });
  const progress = createInterface({ input: child.stdio[3] as Readable, crlfDelay: Infinity });
  progress.on("line", line => {
    let event: MultiEvent;
    try { event = JSON.parse(line); }
    catch {
      failure = "Invalid progress event from pi.";
      cancel();
      return;
    }
    if (event.type === "ready") ready = true;
    else onEvent(event);
  });
  const closed = new Promise<{ success: boolean; diagnostic: string; text: string }>(resolve => {
    child.once("close", (code, signal) => {
      clearTimeout(terminate);
      clearTimeout(kill);
      resolve({
        success: code === 0 && !failure,
        diagnostic: failure || diagnostic.trim() || (code === 0 ? "" : signal || `pi exited ${code}`),
        text: plainText(response.trimEnd()),
      });
    });
  });
  return { cancel, closed };
}
