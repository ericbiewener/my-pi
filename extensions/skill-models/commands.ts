import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { UserMessage } from "@earendil-works/pi-ai";
import {
  getPackageDir, parseSkillBlock, stripFrontmatter, type ExtensionAPI, type InputEvent,
} from "@earendil-works/pi-coding-agent";

type Command = ReturnType<ExtensionAPI["getCommands"]>[number];
const clmMarker = /^<!-- my-pi:clm-compact -->\r?\n/;
const clmPrompt = "Compact your live context now.\n\nYour next request is about ";

export function supportsCommand(command: Command) {
  return command.source === "prompt" || (command.source === "extension" && command.name === "clm-compact");
}

export function commandForInput(pi: ExtensionAPI, { source, text }: InputEvent) {
  // Extension commands run before input handlers. CLM then sends its own user
  // message. Restrict prompt recognition to extension-originated messages.
  if (source === "extension") {
    if (clmMarker.test(text) || (text.startsWith(clmPrompt) && text.includes("Your context is mirrored at `"))) {
      return pi.getCommands().find(cmd => cmd.source === "extension" && cmd.name === "clm-compact");
    }
    return;
  }
  if (!text.startsWith("/")) return;
  // Pi splits skills at a literal space and prompt names at any whitespace.
  if (text.startsWith("/skill:")) {
    const name = text.split(" ", 1)[0].slice(1);
    return pi.getCommands().find(cmd => cmd.source === "skill" && cmd.name === name);
  }
  const name = text.split(/\s/, 1)[0].slice(1);
  const command = pi.getCommands().find(cmd => cmd.name === name);
  if (command?.source === "prompt") return command;
}

// A queue can reorder or discard messages, and unrelated templates can produce
// identical text. Carry the command name with the individual message until delivery.
// Pi shows the first line in its queue preview. Keep the command name visible there.
const tag = `\n<!-- my-pi:${randomUUID()} -->\n`;

export async function taggedPrompt(command: Command, text: string): Promise<string> {
  let prompt = text.replace(clmMarker, "");
  if (command.source === "prompt") {
    // Pi discards the name during expansion. Use the running Pi's own template
    // expander to preserve quoted arguments, defaults and slices.
    const module = pathToFileURL(join(getPackageDir(), "dist/core/prompt-templates.js"));
    const { expandPromptTemplate } = await import(module.href);
    const content = stripFrontmatter(readFileSync(command.sourceInfo.path, "utf8"));
    prompt = expandPromptTemplate(text, [{ name: command.name, content }]);
  }
  return `Pinned /${command.name}${tag}${prompt}`;
}

export function deliveredCommand(pi: ExtensionAPI, message: UserMessage) {
  const part = typeof message.content === "string" ? undefined : message.content.find(part => part.type === "text");
  const text = typeof message.content === "string" ? message.content : part?.text;
  if (!text) return;
  if (text.startsWith("Pinned /")) {
    // Pi passes this same message to the UI, session log and model after message_start.
    const end = text.indexOf("\n");
    if (end === -1 || !text.startsWith(tag, end)) return;
    const prompt = text.slice(end + tag.length);
    if (part) part.text = prompt;
    else message.content = prompt;
    return text.slice("Pinned /".length, end);
  }
  if (!text.startsWith("<skill ")) return;
  const skill = parseSkillBlock(text);
  if (!skill) return;
  const command = pi.getCommands().find(cmd => cmd.source === "skill" && cmd.name === `skill:${skill.name}`);
  if (command && command.sourceInfo.path === skill.location) return command.name;
}
