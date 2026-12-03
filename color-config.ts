import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";

export function readConfig(path: string, fallback: unknown): unknown {
  let json: string;
  try {
    json = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
  return JSON.parse(json);
}

export function saveConfig<T>(path: string, previous: T, next: T, read: (path: string) => T) {
  mkdirSync(dirname(path), { recursive: true });
  const unlock = lockfile.lockSync(path, { realpath: false });
  try {
    if (!isDeepStrictEqual(read(path), previous)) {
      throw new Error("Another session changed the color rules. Reopen the color settings to edit the updated list.");
    }
    const temp = path + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  } finally {
    unlock();
  }
}
