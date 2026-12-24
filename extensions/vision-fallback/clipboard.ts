import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";

// Pi's TUI inserts this exact temporary filename when the clipboard holds pixels.
// Other local paths stay in the prompt for Pi's normal read tool.
const prefix = join(tmpdir(), "pi-clipboard-").replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const clipboardPath = new RegExp('(?<![\\w./\\\\-])' + prefix + uuid + '\\.(png|jpg|webp|gif)(?![\\w/\\\\-]|\\.\\w)', 'g');

export function* clipboardFiles(text: string) {
  const seen = new Set<string>();
  for (const [path, extension] of text.matchAll(clipboardPath)) {
    if (seen.has(path)) continue;
    seen.add(path);
    yield { path, extension };
  }
}

export async function clipboardImages(text: string, warn: (message: string) => void): Promise<ImageContent[]> {
  const images: ImageContent[] = [];
  for (const { path, extension } of clipboardFiles(text)) {
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await file.stat()).isFile()) throw new Error("Expected a regular image file.");
        const data = await file.readFile("base64");
        images.push({ type: "image", mimeType: "image/" + (extension === "jpg" ? "jpeg" : extension), data });
      } finally {
        await file.close();
      }
    } catch (error) {
      warn("Could not attach pasted image " + path + ". " + String(error));
    }
  }
  return images;
}
