import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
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

export async function readPlan(args: string, cwd: string) {
  const path = args.trim().replace(/^(["'`])([\s\S]*)\1$/, "$2");
  if (!path) throw new Error("Usage: /multi <file>");
  const file = pathToFileURL(resolve(cwd, path));
  const contents = await readFile(file, "utf8");
  const prompts = contents.split(/^[^\S\r\n]*---[^\S\r\n]*\r?$/m)
    .map(section => section.trim()).filter(Boolean);
  if (!prompts.length) throw new Error("The plan contains no prompts.");
  return prompts.map(prompt => resolveImages(prompt, file));
}
