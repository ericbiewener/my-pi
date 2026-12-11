import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parser } from "@lezer/markdown";

type Span = { from: number; to: number };

function resolveImages(text: string, file: URL) {
  if (!text.includes("![")) return text;

  const destinations: Span[] = [];
  const references = new Set<string>();
  const definitions = new Map<string, Span>();
  const labelKey = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();

  parser.parse(text).iterate({ enter(ref) {
    if (ref.name !== "Image" && ref.name !== "LinkReference") return;
    const node = ref.node;
    const url = node.getChild("URL");
    const label = node.getChild("LinkLabel");
    const name = label && text.slice(label.from + 1, label.to - 1);
    if (ref.name === "LinkReference") {
      if (url && name && !definitions.has(labelKey(name))) definitions.set(labelKey(name), url);
    } else if (url) {
      destinations.push(url);
    } else {
      const closing = node.getChildren("LinkMark")[1];
      if (closing) references.add(labelKey(name || text.slice(node.from + 2, closing.from)));
    }
  }});
  for (const name of references) {
    const url = definitions.get(name);
    if (url) destinations.push(url);
  }

  // Edit from the end to preserve source offsets, titles, and surrounding Markdown.
  for (const { from, to } of destinations.sort((a, b) => b.from - a.from)) {
    const raw = text.slice(from, to);
    const path = raw.replace(/^<(.*)>$/s, "$1").replace(/\\([!-\/:-@\[-`{-~])/g, "$1");
    if (!path || /^(?:[a-z][a-z0-9+.-]*:|[/#?])/i.test(path)) continue;
    const url = new URL(path, file);
    const destination = url.pathname + url.search + url.hash;
    text = text.slice(0, from) + "<" + destination + ">" + text.slice(to);
  }
  return text;
}

function planPath(args: string, cwd: string) {
  const path = args.trim().replace(/^(["'`])([\s\S]*)\1$/, "$2");
  if (!path) return undefined;
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(cwd, path);
}

function parsePlan(contents: string, path: string) {
  const file = pathToFileURL(path);
  const prompts = contents.split(/^[^\S\r\n]*---[^\S\r\n]*\r?$/m)
    .map(section => section.trim()).filter(Boolean);
  if (!prompts.length) throw new Error("The plan contains no prompts.");
  return prompts.map(prompt => resolveImages(prompt, file));
}

// The standalone pi-fresh runner takes a plan file.
export async function readPlan(args: string, cwd: string) {
  const path = planPath(args, cwd);
  if (!path) throw new Error("Usage: /fresh <file>");
  return parsePlan(await readFile(path, "utf8"), path);
}

export function readSubmission(input: string, cwd: string): { source?: string; prompts: string[] } {
  const literal = { prompts: [input] };
  if (input.includes("\0")) return literal;
  const path = planPath(input, cwd);
  if (!path) return literal;
  try {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return literal;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENAMETOOLONG" || code === "ENOTDIR") return literal;
    throw error;
  }
  return { source: input, prompts: parsePlan(readFileSync(path, "utf8"), path) };
}
