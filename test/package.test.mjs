import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

test("Pi discovers the package extensions and can enable each one independently", async t => {
  const dir = await mkdtemp(join(tmpdir(), "my-pi-package-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = fileURLToPath(new URL("../", import.meta.url));
  const expected = {
    "extensions/active-sessions/index.ts": [],
    "extensions/auto-update/index.ts": [],
    "extensions/budget/index.ts": ["budget"],
    "extensions/fresh/index.ts": ["fresh"],
    "extensions/obsidian/index.ts": ["o"],
    "extensions/tui/index.ts": ["footer-colors", "model-colors"],
    "extensions/skill-models/index.ts": ["command-models", "skill-models"],
    "extensions/supervise-models/index.ts": [],
    "extensions/vision-fallback/index.ts": ["vision-model"],
  };

  async function load(pkg) {
    const loader = new DefaultResourceLoader({
      cwd: dir, agentDir: dir, settingsManager: SettingsManager.inMemory({ packages: [pkg] }),
    });
    await loader.reload();
    const { extensions, errors } = loader.getExtensions();
    assert.deepEqual(errors, []);
    return Object.fromEntries(extensions.map(ext => [
      relative(source, ext.resolvedPath).split(sep).join("/"), [...ext.commands.keys()].sort(),
    ]));
  }

  assert.deepEqual(await load(source), expected);
  for (const [path, commands] of Object.entries(expected)) {
    assert.deepEqual(await load({ source, extensions: [path] }), { [path]: commands });
  }
});
