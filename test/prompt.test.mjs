import assert from "node:assert/strict";
import test from "node:test";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, CURSOR_MARKER, KeybindingsManager, parseColor, stripTerminalSequences, styleText, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { installPrompt } from "../extensions/tui/prompt.ts";

const tui = { mode: "fullscreen", terminal: { rows: 24 }, requestRender() {} };
const theme = { borderColor: text => `\x1b[35m${text}\x1b[39m` };
const keybindings = { matches: () => false };
const plain = rows => rows.map(stripTerminalSequences);

function mount(previous, copyDraft, bindings = keybindings) {
  let editor;
  const state = { color: parseColor("#83cf86"), shimmer: false };
  installPrompt({
    theme: { style: (text, style) => styleText(text, style, "truecolor"), fg: (_, text) => text },
    getEditorComponent: () => previous,
    setEditorComponent: factory => {
      editor = factory(tui, theme, bindings);
      editor.setPaddingX?.(0); // Pi reapplies its saved setting after mounting.
    },
  }, () => ({ thinking: state.color, shimmer: state.shimmer }), copyDraft);
  return { editor, state };
}

test("Tab accepts the highlighted completion before the follow-up binding", async t => {
  const bindings = new KeybindingsManager({
    ...TUI_KEYBINDINGS,
    "app.message.followUp": { defaultKeys: "tab" },
  });
  const { editor } = mount(undefined, undefined, bindings);
  const queued = [];
  const submitted = [];
  editor.onAction("app.message.followUp", () => queued.push(editor.getText()));
  editor.onSubmit = text => submitted.push(text);
  editor.setAutocompleteProvider(new CombinedAutocompleteProvider([{ name: "hotkeys" }], process.cwd()));
  for (const char of "/hotk") editor.handleInput(char);
  await t.waitFor(() => assert.ok(editor.isShowingAutocomplete()));

  editor.handleInput("\t");
  assert.equal(editor.getText(), "/hotkeys ");
  assert.equal(editor.isShowingAutocomplete(), false);
  assert.deepEqual(queued, []);
  assert.deepEqual(submitted, []);

  editor.setText("follow up");
  editor.handleInput("\t");
  assert.deepEqual(queued, ["follow up"]);
  editor.setText("ordinary draft");
  editor.handleInput("\r");
  assert.deepEqual(submitted, ["ordinary draft"]);
});

test("rounded prompt follows the current color and preserves literal rules, blank lines, and the cursor", () => {
  const { editor, state } = mount();
  editor.focused = true;
  assert.deepEqual(plain(editor.render(8)), ["╭──────╮", "│      │", "╰──────╯"]);
  editor.setText("──│╯\n\n界");
  for (const color of ["#83cf86", "#ff6068"]) {
    state.color = parseColor(color);
    const rows = editor.render(8);
    assert.deepEqual(plain(rows), ["╭──────╮", "│ ──│╯ │", "│      │", "│ 界   │", "╰──────╯"]);
    assert.ok(rows[3].includes(CURSOR_MARKER));
    const paint = text => styleText(text, { fg: state.color }, "truecolor");
    assert.equal(rows[0], paint("╭──────╮"));
    assert.equal(rows.at(-1), paint("╰──────╯"));
    assert.ok(rows.slice(1, -1).every(row => row.startsWith(paint("│")) && row.endsWith(paint("│"))));
  }
  editor.setText("line\n".repeat(12));
  assert.match(plain(editor.render(40))[0], /↑ \d+ more/);
});

test("mouse coordinates match the framed draft and the completion menu", () => {
  const { editor } = mount();
  editor.setText("abcdef");
  assert.deepEqual(plain(editor.render(10))[1], "│ abcdef │");
  editor.handleMouse({ type: "click", button: "left", x: 4, y: 1, width: 10, height: 3 });
  editor.insertTextAtCursor("X");
  assert.equal(editor.getText(), "abXcdef");
  for (const width of [2, 3, 4, 10, 70]) {
    assert.ok(editor.render(width).every(row => visibleWidth(row) <= width));
  }
});

test("shimmer moves shades across the border and stops scheduling frames when disabled or hidden", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { editor, state } = mount();
  state.shimmer = true;
  editor.focused = true;
  editor.setText("界");
  const redraw = t.mock.method(tui, "requestRender");
  const first = editor.render(42);
  assert.equal(visibleWidth(first[0]), 42);
  assert.ok(new Set(first[0].match(/\x1b\[38;2;[\d;]+m/g)).size > 8);
  assert.ok(first[1].includes(CURSOR_MARKER));
  assert.ok(plain(first).at(-1).endsWith(" [Copy] ─╯"));
  editor.render(42);
  t.mock.timers.tick(80);
  assert.equal(redraw.mock.callCount(), 1);
  const second = editor.render(42);
  assert.deepEqual(plain(second), plain(first));
  assert.ok(second.every((row, i) => row !== first[i]));
  state.shimmer = false;
  const solid = editor.render(42);
  assert.deepEqual(plain(solid), plain(first));
  assert.equal(solid[0], styleText(plain(solid)[0], { fg: state.color }, "truecolor"));
  t.mock.timers.tick(1000);
  assert.equal(redraw.mock.callCount(), 2); // The shared clock finishes its already scheduled frame.
  state.shimmer = true;
  editor.render(42);
  t.mock.timers.tick(1000); // No render follows, as when a dialog takes the editor's place.
  assert.equal(redraw.mock.callCount(), 3);
});

test("native animated working status occupies the upper-left border, then clears", () => {
  const previous = new CustomEditor(tui, theme, keybindings);
  const render = previous.render.bind(previous);
  previous.render = width => [...render(width), "\x1b[32m/model\x1b[39m"];
  previous.handleMouse = ({ x, y, width }) => ({ x, y, width });
  const { editor, state } = mount(() => previous);
  assert.equal(editor, previous);
  assert.equal(editor.embedWorkingStatus, true);
  let spinner = "⠋";
  editor.setWorkingStatusIndicator({
    renderInBorder: () => `\x1b[35m${spinner} Working\x1b[39m`,
    renderSpinnerInBorder: () => spinner,
  });
  for (spinner of ["⠋", "⠙"]) {
    const rows = editor.render(40);
    const top = plain(rows)[0];
    assert.ok(top.startsWith(`╭── ${spinner} Working ─`));
    assert.equal(rows[0], styleText(top, { fg: state.color }, "truecolor"));
    assert.equal(rows.length, 4);
    assert.equal(plain(rows).at(-1).trim(), "/model");
    assert.deepEqual(editor.handleMouse({ x: 4, y: 3, width: 40 }), { x: 3, y: 3, width: 38 });
  }
  editor.setWorkingStatusIndicator(undefined);
  assert.equal(plain(editor.render(40))[0], "╭" + "─".repeat(38) + "╮");
});

test("spinner-free Working fades out and back while the rest of the prompt stays steady", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { editor } = mount();
  editor.setText("Working"); // The same word in the draft must keep its own style.
  editor.setWorkingStatusIndicator({
    renderInBorder: () => "Working",
    renderSpinnerInBorder: () => "",
  });
  const first = editor.render(40);
  assert.ok(plain(first)[0].startsWith("╭── Working ─"));
  const frames = new Set();
  for (let frame = 1; frame <= 40; frame++) {
    t.mock.timers.tick(80);
    const rows = editor.render(40);
    const labelColor = /\x1b\[38;2;[\d;]+m(?=Working)/;
    frames.add(rows[0].match(labelColor)[0]);
    assert.equal(rows[0].replace(labelColor, ""), first[0].replace(labelColor, ""));
    assert.deepEqual(rows.slice(1), first.slice(1));
    if (frame === 20) assert.notEqual(rows[0], first[0]);
    if (frame === 40) assert.equal(rows[0], first[0]);
  }
  assert.ok(frames.size > 10);
  editor.setWorkingStatusIndicator(undefined);
  t.mock.timers.tick(80);
  const redraw = t.mock.method(tui, "requestRender");
  assert.equal(plain(editor.render(40))[0], "╭" + "─".repeat(38) + "╮");
  t.mock.timers.tick(1000);
  assert.equal(redraw.mock.callCount(), 0);
});

test("fullscreen Copy button copies the expanded draft and briefly confirms success", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const redraw = t.mock.method(tui, "requestRender");
  const copied = [];
  const { editor } = mount(undefined, async text => { copied.push(text); });
  const width = 40;
  editor.setText("draft");
  editor.getExpandedText = () => "expanded draft";
  const bottom = plain(editor.render(width)).at(-1);
  assert.ok(bottom.endsWith(" [Copy] ─╯"));
  const click = { type: "click", button: "left", x: bottom.indexOf("["), y: 2, width, height: 3 };
  editor.handleMouse({ ...click, type: "press" });
  editor.handleMouse({ ...click, type: "release" });
  assert.deepEqual(copied, []);
  editor.handleMouse(click);
  editor.handleMouse({ ...click, shift: true });
  editor.handleMouse({ ...click, x: 2 });
  assert.deepEqual(copied, ["expanded draft"]);
  await Promise.resolve();
  assert.ok(redraw.mock.callCount() > 0);
  const confirmed = plain(editor.render(width)).at(-1);
  assert.equal(confirmed, bottom.replace("[Copy]", "  ✅  "));
  assert.equal(visibleWidth(confirmed), width);
  t.mock.timers.tick(750);
  editor.handleMouse(click);
  await Promise.resolve();
  t.mock.timers.tick(750);
  assert.equal(plain(editor.render(width)).at(-1), confirmed);
  redraw.mock.resetCalls();
  t.mock.timers.tick(250);
  assert.equal(redraw.mock.callCount(), 1);
  assert.equal(plain(editor.render(width)).at(-1), bottom);
  editor.setText("");
  assert.ok(!plain(editor.render(width)).at(-1).includes("[Copy]"));
});
