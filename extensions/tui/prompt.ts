import { copyToClipboard, CustomEditor, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { type Color, Editor, type EditorComponent, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Shimmer } from "./shimmer.ts";

const copyLabel = "[Copy]";
const copiedLabel = "  ✅  "; // Center the two-cell checkmark in the same six-cell button.
const copySpace = copyLabel.length + 3; // A space on each side, then one stroke before the corner.
const statusPrefix = "╭── ";
const workingLabel = "Working";

export function installPrompt(ui: ExtensionUIContext, getModelColors: () => { thinking: Color; shimmer: boolean }, copyDraft = copyToClipboard, animation = new Shimmer()) {
  const previous = ui.getEditorComponent();
  ui.setEditorComponent((tui, theme, keybindings) => {
    const editor: EditorComponent = previous?.(tui, theme, keybindings)
      ?? new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
    if (editor instanceof Editor) {
      const handleInput = editor.handleInput.bind(editor);
      editor.handleInput = data => {
        // CustomEditor checks follow-up first. Give an open menu Pi's native Tab behavior.
        if (editor.isShowingAutocomplete() && keybindings.matches(data, "tui.input.tab")
            && keybindings.matches(data, "app.message.followUp")) {
          Editor.prototype.handleInput.call(editor, data);
          return;
        }
        handleInput(data);
      };
    }
    if (!editor.borderColor) return editor;
    if ("setWorkingStatusIndicator" in editor) Object.assign(editor, { embedWorkingStatus: true });
    const setPaddingX = editor.setPaddingX?.bind(editor);
    if (setPaddingX) {
      editor.setPaddingX = padding => setPaddingX(Math.max(1, padding));
      editor.setPaddingX(1);
    }

    let framedWidth = 0;
    let copyRow = -1;
    let copiedTimer: NodeJS.Timeout | undefined;
    const handleMouse = editor.handleMouse?.bind(editor);
    editor.handleMouse = event => {
      if (!framedWidth || event.width !== framedWidth) return handleMouse?.(event);
      const copyX = framedWidth - copySpace;
      if (copyRow >= 0 && event.y === copyRow && event.x >= copyX && event.x < copyX + copyLabel.length &&
          event.button === "left" && !event.shift && !event.alt && !event.ctrl) {
        // Pi synthesizes a click after a handled press and release on the same cell.
        if (event.type === "click") {
          void copyDraft(editor.getExpandedText?.() ?? editor.getText()).then(() => {
            clearTimeout(copiedTimer);
            copiedTimer = setTimeout(() => {
              copiedTimer = undefined;
              tui.requestRender();
            }, 1000);
            copiedTimer.unref();
            tui.requestRender();
          }, () => ui.notify("Could not copy the draft to the clipboard.", "error"));
        }
        if (event.type === "press" || event.type === "click") return { handled: true, render: false };
      }
      return handleMouse?.({ ...event, x: event.x - 1, width: framedWidth - 2 });
    };

    const render = editor.render.bind(editor);
    editor.render = width => {
      framedWidth = 0;
      copyRow = -1;
      if (width < 3) return render(width);
      const innerWidth = width - 2;
      const { thinking: color, shimmer } = getModelColors();
      const paint = (text: string) => ui.theme.style(text, { fg: color });
      // Pi draws its bottom border last, then appends any completion rows. Track the
      // painted border so a draft containing box-drawing characters is still editable text.
      let bottomBorder = "";
      const originalColor = editor.borderColor;
      let rows: readonly string[];
      try {
        editor.borderColor = text => {
          bottomBorder = paint(text);
          return bottomBorder;
        };
        rows = render(innerWidth);
      } finally {
        editor.borderColor = originalColor;
      }
      const bottom = rows.lastIndexOf(bottomBorder);
      if (!bottomBorder || bottom < 2) return render(width);

      framedWidth = width;
      const paintShimmer = shimmer ? animation.painter(tui, ui.theme, color) : undefined;
      function paintBorder(text: string, column = 0) {
        if (!paintShimmer) return paint(text);
        // Only the border strokes shimmer.
        return text.replace(/([─│╭╮╰╯]+)|[^─│╭╮╰╯]+/gu, (part, strokes) => {
          const styled = strokes ? paintShimmer(part, column) : paint(part);
          column += visibleWidth(part);
          return styled;
        });
      }
      const edge = stripTerminalSequences(bottomBorder);
      let lower: string;
      if (tui.mode === "fullscreen" && edge.endsWith("─".repeat(copySpace)) && editor.getText()) {
        copyRow = bottom;
        const label = copiedTimer ? copiedLabel : copyLabel;
        lower = paintBorder("╰" + edge.slice(0, -copySpace) + " ")
          + ui.theme.fg("muted", label) + paintBorder(" ─╯", width - 3);
      } else lower = paintBorder("╰" + edge + "╯");

      return rows.map((line, index) => {
        if (index === 0) {
          const top = "╭" + stripTerminalSequences(line) + "╮";
          if (!top.startsWith(statusPrefix + workingLabel + " ")) return paintBorder(top);
          const end = statusPrefix.length + workingLabel.length;
          const label = ui.theme.style(workingLabel, { fg: animation.pulse(tui, ui.theme, color) });
          return paintBorder(statusPrefix) + label + paintBorder(top.slice(end), end);
        }
        if (index === bottom) return lower;
        const content = truncateToWidth(line, innerWidth, "", true);
        return index < bottom ? paintBorder("│") + content + paintBorder("│", width - 1) : " " + content + " ";
      });
    };
    return editor;
  });
}
