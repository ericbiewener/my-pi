import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { parseColor, stripTerminalSequences, styleText, visibleWidth } from "@earendil-works/pi-tui";
import footer from "../index.ts";
import { usageFields } from "../usage.ts";

function mount(t, cwd, branch, exec = async () => ({ code: 0, stdout: "" })) {
  const handlers = {};
  const statuses = new Map();
  const data = { branch, level: "high", context: { percent: 14.3, tokens: 38912, contextWindow: 272000 }, leaf: null, scans: 0 };
  const theme = {
    colors: { warning: parseColor("#ffcc00"), error: parseColor("#ff0000") },
    style: (text, options) => styleText(text, options, "truecolor"), fg: (_, text) => text,
  };
  let component;
  footer({
    on(event, handler) {
      handlers[event] = handler;
      return () => { delete handlers[event]; };
    },
    getThinkingLevel: () => data.level,
    exec,
  });
  const ctx = {
    cwd, mode: "tui", model: { id: "test-model" },
    ui: {
      theme,
      getEditorComponent() { return this.editorFactory; },
      setEditorComponent(factory) { this.editorFactory = factory; },
      setFooter(factory) {
        component = factory({ requestRender() {} }, theme, {
          getGitBranch: () => data.branch,
          getExtensionStatuses: () => statuses,
          onBranchChange(handler) {
            data.branchChanged = handler;
            return () => { delete data.branchChanged; };
          },
        });
      },
    },
    getContextUsage: () => data.context,
    sessionManager: { getLeafId: () => data.leaf, getEntries() { data.scans++; return []; } },
  };
  handlers.session_start({}, ctx);
  t.after(() => component.dispose());
  const plain = width => component.render(width).map(stripTerminalSequences);
  const checkout = () => plain(200)[1].split(/ {2,}/, 1)[0];
  return { component, data, ctx, plain, checkout, statuses };
}

test("only an exact suffix of the final directory replaces the separate branch", t => {
  const cwd = join(homedir(), "Repos", "org.repo.feature.v2");
  const { component, data, checkout } = mount(t, cwd, "feature.v2");
  const display = join("~", "Repos", "org.repo.feature.v2");
  assert.equal(checkout(), display);
  const line = component.render(100)[1];
  assert.match(line, /\x1b\[38;2;255;255;255m.*org\.repo\./);
  assert.match(line, /\x1b\[38;2;205;161;250mfeature\.v2/);
  for (const branch of ["main", "v", "feature/v2"]) {
    data.branch = branch;
    assert.equal(checkout(), display + " " + branch);
  }
  data.branch = null;
  assert.equal(checkout(), display);
  assert.equal(mount(t, join(cwd, "src"), "feature.v2").checkout(), join(display, "src") + " feature.v2");
  assert.equal(mount(t, homedir() + "-other", null).checkout(), homedir() + "-other");
});

test("dirty marker follows Git for both branch layouts", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "pi-footer-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const cwd = join(tmp, "repo.topic");
  await mkdir(cwd);
  const run = promisify(execFile);
  const git = (...args) => run("git", args, { cwd });
  await git("init", "-q", "-b", "topic");
  await writeFile(join(cwd, ".gitignore"), "ignored\n");
  await git("add", ".gitignore");
  const commit = () => git("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "commit", "-qm", "fixture");
  await commit();
  await writeFile(join(cwd, "ignored"), "ignored file");

  let pending;
  const { data, checkout } = mount(t, cwd, "topic", (command, args, options) => {
    pending = run(command, args, options).then(({ stdout }) => ({ code: 0, stdout }));
    return pending;
  });
  await pending;
  assert.equal(checkout(), cwd);

  async function checkLocation(expected) {
    data.branchChanged();
    await pending;
    assert.equal(checkout(), expected);
  }
  await writeFile(join(cwd, "new"), "untracked");
  await checkLocation(cwd + "*");
  await git("switch", "-qc", "other");
  data.branch = "other";
  await git("add", "new");
  await checkLocation(cwd + " other*");
  await commit();
  await checkLocation(cwd + " other");
  await writeFile(join(cwd, "new"), "unstaged");
  await checkLocation(cwd + " other*");
});

test("resizing preserves the full path and respects terminal cell width", t => {
  const name = "界".repeat(22) + ".main";
  const { plain } = mount(t, join(homedir(), "Repos", name), "main");
  for (const width of [12, 25, 40]) {
    const lines = plain(width);
    assert.ok(lines.every(line => visibleWidth(line) <= width));
    assert.ok(lines.join("").endsWith(join("~", "Repos", name)));
  }
});

test("thinking colors and context follow the current model and session leaf", t => {
  const { component, data, ctx, plain } = mount(t, homedir(), null);
  assert.ok(component.render(100)[0].includes("\x1b[38;2;232;198;90mtest-model"));
  for (const [level, color] of Object.entries({
    off: "131;207;134", minimal: "131;207;134", low: "131;207;134", medium: "232;198;90",
    high: "242;151;74", xhigh: "255;96;104", max: "172;48;58",
  })) {
    data.level = level;
    assert.ok(component.render(100)[0].includes(`\x1b[38;2;${color}m${level}`));
  }
  assert.equal(data.scans, 1);
  data.leaf = "compaction";
  data.context = { percent: null, tokens: null, contextWindow: 272000 };
  assert.ok(plain(100)[0].includes("ctx —/272k"));
  ctx.model = { id: "other-model" };
  data.context = { percent: 0, tokens: 0, contextWindow: 128000 };
  assert.ok(plain(100)[0].includes("0.0% · 0/128k"));
  assert.ok(plain(100)[0].startsWith("other-model"));
});

test("switching models and thinking levels updates the footer colors and prompt border", t => {
  const { component, ctx, data } = mount(t, homedir(), null);
  const editor = ctx.ui.getEditorComponent()(
    { terminal: { rows: 24 }, requestRender() {} }, { borderColor: text => text }, { matches: () => false },
  );
  const styled = (text, color) => styleText(text, { fg: parseColor(color) }, "truecolor");
  function checkColors(nameColor, thinkingColor) {
    const row = component.render(100)[0];
    assert.ok(row.includes(styled(ctx.model.id, nameColor)));
    assert.ok(row.includes(styled(data.level, thinkingColor)));
    assert.equal(editor.render(8)[0], styled("╭──────╮", thinkingColor));
  }
  ctx.model = { id: "ebay-test" };
  checkColors("#83cf86", "#83cf86");
  data.level = "xhigh";
  checkColors("#83cf86", "#83cf86");
  ctx.model = { id: "other-ebay-test" };
  checkColors("#e8c65a", "#ff6068");
});

test("context gauge matches the reference and keeps the numbers on narrow screens", t => {
  const { component, plain, data } = mount(t, homedir(), null);
  const readout = "14.3% · 39k/272k";
  assert.ok(plain(100)[0].includes(`[${" ".repeat(12)}] ${readout}`));
  const line = component.render(100)[0];
  assert.ok(line.includes("\x1b[48;2;166;153;216m  \x1b[49m"));
  assert.ok(line.includes("\x1b[48;2;40;45;51m" + " ".repeat(10) + "\x1b[49m"));
  assert.ok(line.includes("\x1b[38;2;166;153;216m14.3%"));
  assert.ok(plain(24).some(row => row.includes(`[     ] ${readout}`)));
  assert.ok(plain(16).includes(readout));

  data.leaf = "over-limit";
  data.context = { percent: 120, tokens: 120000, contextWindow: 100000 };
  const full = component.render(100)[0];
  assert.ok(full.includes("\x1b[48;2;255;0;0m" + " ".repeat(12) + "\x1b[49m"));
  assert.ok(stripTerminalSequences(full).includes("120.0% · 120k/100k"));
});

test("aligns usage with the model and live extension statuses with the checkout", t => {
  const cwd = join(homedir(), "Repos", "界.topic");
  const { statuses, plain } = mount(t, cwd, "topic");
  const clm = "clm 4.8k / 272k · r0";
  const mcp = "MCP: 0";
  statuses.set("clm", clm);
  statuses.set("mcp", "\x1b[35m🔌 MCP: 0 servers enabled (1 disabled)\x1b[39m");
  const rows = plain(120);
  assert.equal(rows.length, 2);
  const checkout = join("~", "Repos", "界.topic");
  assert.ok(rows[0].startsWith("test-model  high"));
  assert.ok(rows[0].endsWith("14.3% · 39k/272k  ↑ 0  ↓ 0"));
  assert.ok(rows[1].startsWith(checkout));
  assert.ok(rows[1].endsWith(clm + "  " + mcp));
  assert.ok(rows.every(row => visibleWidth(row) === 120));

  const narrow = plain(42);
  assert.ok(narrow.length > 2);
  assert.ok(narrow.every(row => visibleWidth(row) <= 42));
  assert.ok(narrow.some(row => row.startsWith(checkout) && row.endsWith(clm)));
  assert.equal(narrow.at(-1).trimStart(), mcp);
  assert.equal(visibleWidth(narrow.at(-1)), 42);
  statuses.clear();
  assert.equal(plain(120)[1], checkout);
});

test("MCP shows only the enabled count through status and connection updates", t => {
  const { statuses, plain } = mount(t, homedir(), null);
  const checkoutRow = () => plain(100)[1].replace(/ {2,}/g, " ");
  for (const [status, count] of [
    ["MCP: 1 server enabled (1 connected)", 1],
    ["MCP 2/12 · 1 MCP task", 12],
    ["🔌 MCP: connecting to server7...", 12],
  ]) {
    statuses.set("mcp", status);
    statuses.set("mcp-auth", "Authenticating server7...");
    assert.equal(checkoutRow(), `~ MCP: ${count}`);
  }
  statuses.delete("mcp");
  assert.equal(checkoutRow(), "~");
  statuses.set("mcp", "🔌 MCP: connecting to 3 servers...");
  assert.equal(checkoutRow(), "~");
});

test("session totals display only input, output, and accrued cost", () => {
  const usage = { input: 10, output: 4, cacheRead: 2, cacheWrite: 1, cost: { total: 0.01 } };
  const entries = [
    { type: "message", message: { role: "assistant", usage: { ...usage, reasoning: 2 } } },
    { type: "message", message: { role: "toolResult", usage } },
    { type: "compaction", usage },
    { type: "branch_summary", usage },
    { type: "usage", usage },
    { type: "message", message: { role: "user" } },
  ];
  assert.deepEqual(usageFields(entries), ["↑ 50", "↓ 20", "$0.050"]);
  assert.deepEqual(usageFields([]), ["↑ 0", "↓ 0"]);
});
