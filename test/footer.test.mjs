import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { parseColor, sliceByColumn, stripTerminalSequences, styleText, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import footer from "../extensions/tui/index.ts";
import { readColorRules, saveColorRules } from "../extensions/tui/model-colors.ts";
import { readWorkingConfig, installWorking } from "../extensions/tui/working.ts";
import { usageFields } from "../extensions/tui/usage.ts";

test.beforeEach(async t => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const dir = await mkdtemp(join(tmpdir(), "pi-footer-profile-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
});

function mount(t, cwd, branch, exec = async () => ({ code: 0, stdout: "" })) {
  const handlers = {};
  const commands = {};
  const notices = [];
  const statuses = new Map();
  const data = { branch, level: "high", context: { percent: 14.3, tokens: 38912, contextWindow: 272000 }, leaf: null, scans: 0 };
  const theme = {
    colors: { warning: parseColor("#ffcc00"), error: parseColor("#ff0000") },
    style: (text, options) => styleText(text, options, "truecolor"), fg: (_, text) => text,
  };
  let component;
  const calls = {};
  footer({
    registerCommand(name, command) { commands[name] = command; },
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
      notify(message, type) { notices.push({ message, type }); },
      getEditorComponent() { return this.editorFactory; },
      setEditorComponent(factory) { this.editorFactory = factory; },
      setWorkingVisible(visible) { calls.setWorkingVisible = visible; },
      setWorkingIndicator(options) { calls.setWorkingIndicator = options; },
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
  async function runSettings(command, responses) {
    const reply = () => {
      assert.ok(responses.length, "unexpected dialog");
      return responses.shift();
    };
    ctx.ui.select = (_title, options) => {
      const response = reply();
      if (response === undefined) return;
      const match = options.find(option => stripTerminalSequences(option).startsWith(response));
      assert.ok(match, `expected ${response} among ${options.map(stripTerminalSequences)}`);
      return match;
    };
    ctx.ui.editor = reply;
    ctx.ui.input = reply;
    ctx.ui.confirm = reply;
    await commands[command].handler("", ctx);
    assert.deepEqual(responses, []);
  }
  const configure = (...responses) => runSettings("model-colors", responses);
  const footerColors = (...responses) => runSettings("footer-colors", responses);
  return { component, data, ctx, plain, checkout, statuses, configure, footerColors, notices, calls };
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

test("a wildcard rule from the color picker updates the mounted footer and prompt border", async t => {
  const { component, ctx, data, configure } = mount(t, homedir(), null);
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
  checkColors("#e8c65a", "#f2974a");
  await configure("Add rule", "ebay-*", "Custom pattern", "*high", "Green", "Off", "Done");
  checkColors("#83cf86", "#83cf86");
  data.level = "xhigh";
  checkColors("#83cf86", "#83cf86");
  ctx.model = { id: "other-ebay-test" };
  checkColors("#e8c65a", "#ff6068");
  ctx.model = { id: "ebay-" };
  checkColors("#83cf86", "#83cf86");
  data.level = "medium";
  checkColors("#e8c65a", "#e8c65a");
});

test("color rules persist, respect list order, and can be edited or removed", async t => {
  const first = mount(t, homedir(), null);
  await first.configure("Add rule", "*", "* (any", "Blue", "Off", "Add rule", "test-?????", "high", "Custom hex", "bad", "#f0cAfE", "Off", "Done");
  assert.ok(first.notices.some(notice => notice.type === "warning"));
  const { configure, component } = mount(t, homedir(), null);
  const nameColor = hex => styleText("test-model", { fg: parseColor(hex) }, "truecolor");
  assert.ok(component.render(100)[0].includes(nameColor("#82b5ff")));
  await configure("2.", "Move up", "Done");
  assert.ok(component.render(100)[0].includes(nameColor("#f0cafe")));
  await configure("1.", "Edit rule", "*", "* (any", undefined, "Done");
  assert.ok(component.render(100)[0].includes(nameColor("#f0cafe")));
  await configure("1.", "Edit rule", "test.model", "high", "Current", "On", "Done");
  assert.ok(component.render(100)[0].includes(nameColor("#82b5ff")));
  await configure("2.", "Delete rule", false, "Done");
  assert.ok(component.render(100)[0].includes(nameColor("#82b5ff")));
  await configure("2.", "Delete rule", true, "Done");
  assert.ok(component.render(100)[0].includes(nameColor("#e8c65a")));
  const saved = JSON.parse(await readFile(join(process.env.PI_CODING_AGENT_DIR, "pi-tui-edb-colors.json"), "utf8"));
  assert.deepEqual(saved, [{ model: "test.model", thinking: "high", color: "#f0cafe", shimmer: true }]);
});

test("a legacy rule can toggle shimmer on the matching prompt and footer", async t => {
  const path = join(process.env.PI_CODING_AGENT_DIR, "pi-tui-edb-colors.json");
  await writeFile(path, JSON.stringify([{ model: "test-*", thinking: "high", color: "#83cf86" }]));
  const { ctx, component, configure, data } = mount(t, homedir(), null);
  const editor = ctx.ui.getEditorComponent()(
    { terminal: { rows: 24 }, requestRender() {} }, { borderColor: text => text }, { matches: () => false },
  );
  const border = () => editor.render(32)[0];
  const solid = border();
  const footer = component.render(100);
  await configure("1.", "Turn shimmer on", "Done");
  assert.notEqual(border(), solid);
  assert.notEqual(component.render(100)[0], footer[0]);
  assert.deepEqual(component.render(100).map(stripTerminalSequences), footer.map(stripTerminalSequences));
  assert.equal(readColorRules(path)[0].shimmer, true);
  data.level = "low";
  assert.equal(border(), solid); // The fallback for low uses the same green.
  data.level = "high";
  await configure("1.", "Turn shimmer off", "Done");
  assert.equal(border(), solid);
  assert.deepEqual(component.render(100), footer);
  assert.equal(readColorRules(path)[0].shimmer, false);
});

test("border, model, and thinking share a shimmer frame and terminal columns, including after wrapping", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { ctx, component, configure } = mount(t, homedir(), null);
  ctx.model = { id: "test-界e\u0301👩‍💻" };
  await configure("Add rule", "test-*", "high", "Green", "On", "Done");
  const editor = ctx.ui.getEditorComponent()(
    { terminal: { rows: 24 }, requestRender() {} }, { borderColor: text => text }, { matches: () => false },
  );
  const graphemes = new Intl.Segmenter();
  const foreground = (line, column) => sliceByColumn(line, column, 1).match(/\x1b\[38;2;[\d;]+m/g)?.at(-1);
  for (const width of [40, 14, 8]) {
    for (let frame = 0; frame < 2; frame++) {
      const rows = component.render(width);
      const [top, rails, bottom] = editor.render(width);
      assert.equal(foreground(rails, 0), foreground(top, 0));
      assert.equal(foreground(rails, width - 1), foreground(top, width - 1));
      const labelRows = wrapTextWithAnsi(ctx.model.id + "  high", width);
      for (const [row, label] of labelRows.entries()) {
        assert.ok(stripTerminalSequences(rows[row]).startsWith(label));
        let column = 0;
        for (const { segment } of graphemes.segment(label)) {
          if (segment !== " ") {
            const shade = foreground(top, column);
            assert.ok(shade);
            assert.equal(foreground(bottom, column), shade);
            assert.equal(foreground(rows[row], column), shade);
          }
          column += visibleWidth(segment);
        }
      }
      t.mock.timers.tick(80);
      assert.notEqual(component.render(width)[0], rows[0]);
    }
  }
});

test("a malformed rules file keeps the default footer usable and survives opening settings", async t => {
  const path = join(process.env.PI_CODING_AGENT_DIR, "pi-tui-edb-colors.json");
  const malformed = '[{"model":"*","thinking":"*","color":"oops"}]';
  await writeFile(path, malformed);
  const { configure, notices, plain } = mount(t, homedir(), null);
  assert.ok(plain(100)[0].startsWith("test-model  high"));
  await configure();
  assert.ok(notices.some(notice => notice.type === "error" && notice.message.includes(path)));
  assert.equal(await readFile(path, "utf8"), malformed);
});

test("saving from a stale settings screen preserves the newer list on disk", () => {
  const path = join(process.env.PI_CODING_AGENT_DIR, "pi-tui-edb-colors.json");
  const before = readColorRules(path);
  const updated = [{ model: "*", thinking: "high", color: "#123456" }];
  saveColorRules(path, before, updated);
  assert.throws(() => saveColorRules(path, before, []), /Another session changed the color rules/);
  assert.deepEqual(readColorRules(path), updated);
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

test("global item colors apply across models, including worktree suffixes and live extension statuses", async t => {
  const cwd = join(homedir(), "repo.topic");
  const { component, ctx, statuses, footerColors, configure } = mount(t, cwd, "topic");
  statuses.set("live-context", "\x1b[35mclm 12k\x1b[39m");
  statuses.set("mcp", "MCP 1/2 · 1 MCP task");
  statuses.set("custom", "\x1b[34mcustom ready\x1b[39m");
  await configure("Footer items", "CWD", "Cyan", "Off", "Git branch", "Purple", "Off", "Done", "Done");
  await footerColors("CLM", "Green", "Off", "MCP", "Orange", "Off", "Extension · custom", "Red", "Off", "Done");
  const styled = (text, color) => styleText(text, { fg: parseColor(color) }, "truecolor");
  for (const model of ["a", "b"]) {
    ctx.model = { id: model };
    const row = component.render(120)[1];
    assert.ok(row.startsWith(styled("~/repo.", "#64cdd4") + styled("topic", "#cda1fa")));
    assert.ok(row.endsWith([styled("clm 12k", "#83cf86"), styled("MCP: 2", "#f2974a"), styled("custom ready", "#ff6068")].join("  ")));
  }
  const second = mount(t, join(cwd, "src"), "topic");
  assert.ok(second.component.render(120)[1].startsWith(styled("~/repo.", "#64cdd4") + styled("topic", "#cda1fa") + styled("/src", "#64cdd4")));
  await footerColors("CLM", "Restore default", "Done");
  assert.ok(component.render(120)[1].includes(statuses.get("live-context")));
});

test("right-aligned global shimmer shares columns with the prompt and supports independent colors", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { ctx, component, statuses, footerColors } = mount(t, homedir(), null);
  statuses.set("mcp", "MCP: 7");
  await footerColors("Prompt border", "Green", "On", "MCP", "Green", "On", "CWD", "Blue", "On", "Done");
  const editor = ctx.ui.getEditorComponent()(
    { terminal: { rows: 24 }, requestRender() {} }, { borderColor: text => text }, { matches: () => false },
  );
  const fg = (line, x) => sliceByColumn(line, x, 1).match(/\x1b\[38;2;[\d;]+m/g)?.at(-1);
  for (const width of [60, 13]) {
    const border = editor.render(width)[0];
    const rows = component.render(width);
    const row = rows.find(line => stripTerminalSequences(line).endsWith("MCP: 7"));
    assert.ok(row);
    for (const x of [width - 6, width - 5, width - 1]) {
      assert.ok(fg(border, x));
      assert.equal(fg(row, x), fg(border, x));
    }
    assert.notEqual(fg(row, 0), fg(border, 0));
    t.mock.timers.tick(80);
    assert.notEqual(component.render(width).at(-1), row);
  }
});

test("global usage and model item overrides can be changed and reset independently", async t => {
  const { ctx, component, configure, footerColors } = mount(t, homedir(), null);
  ctx.sessionManager.getEntries = () => [{ type: "usage", usage: { input: 123, output: 45, cost: { total: 0.1 } } }];
  await configure("Add rule", "*", "* (any", "Orange", "Off", "Done");
  await footerColors("Context usage", "Blue", "Off", "Input tokens", "Red", "Off", "Output tokens", "Green", "Off",
    "Session cost", "Purple", "Off", "Thinking level", "White", "Off", "Done");
  const row = component.render(120)[0];
  for (const [text, hex] of [["test-model", "#f2974a"], ["high", "#ffffff"], ["14.3%", "#82b5ff"],
    ["↑ 123", "#ff6068"], ["↓ 45", "#83cf86"], ["$0.100", "#cda1fa"]]) {
    assert.ok(row.includes(styleText(text, { fg: parseColor(hex) }, "truecolor")));
  }
  assert.ok(row.includes(styleText("  ", { bg: parseColor("#82b5ff") }, "truecolor")));
  await footerColors("Thinking level", "Restore default", "Done");
  assert.ok(component.render(120)[0].includes(styleText("high", { fg: parseColor("#f2974a") }, "truecolor")));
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

test("working indicator config hides the indicator glyph or the whole row", async t => {
  const dir = process.env.PI_CODING_AGENT_DIR;
  const path = join(dir, "pi-tui-edb-working.json");
  for (const config of [{ indicatorHidden: true }, { rowHidden: true }, {}]) {
    await writeFile(path, JSON.stringify(config));
    const { calls } = mount(t, homedir(), null);
    if (config.indicatorHidden) assert.deepEqual(calls.setWorkingIndicator, { frames: [] });
    else assert.equal(calls.setWorkingIndicator, undefined);
    if (config.rowHidden) assert.equal(calls.setWorkingVisible, false);
    else assert.equal(calls.setWorkingVisible, undefined);
  }
  await rm(path);
  assert.deepEqual(readWorkingConfig(join(dir, "no-such-file.json")), {});
  const bad = join(dir, "bad-working.json");
  await writeFile(bad, JSON.stringify({ indicatorHidden: "yes" }));
  assert.throws(() => readWorkingConfig(bad), /boolean/);
  await rm(bad);
  installWorking({ setWorkingVisible() {}, setWorkingIndicator() {} }, undefined);
});
