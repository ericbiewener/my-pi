import { copyToClipboard, CustomEditor, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { type Color, type EditorComponent, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";

const copyLabel = "[Copy]";
const copySpace = copyLabel.length + 3; // A space on each side, then one stroke before the corner.

export function installPrompt(ui: ExtensionUIContext, getBorderColor: () => Color, copyDraft = copyToClipboard) {
  const previous = ui.getEditorComponent();
  ui.setEditorComponent((tui, theme, keybindings) => {
    const editor: EditorComponent = previous?.(tui, theme, keybindings)
      ?? new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
    if (!editor.borderColor) return editor;
    if ("setWorkingStatusIndicator" in editor) Object.assign(editor, { embedWorkingStatus: true });
    const setPaddingX = editor.setPaddingX?.bind(editor);
    if (setPaddingX) {
      editor.setPaddingX = padding => setPaddingX(Math.max(1, padding));
      editor.setPaddingX(1);
    }

    let framedWidth = 0;
    let copyRow = -1;
    const handleMouse = editor.handleMouse?.bind(editor);
    editor.handleMouse = event => {
      if (!framedWidth || event.width !== framedWidth) return handleMouse?.(event);
      const copyX = framedWidth - copySpace;
      if (copyRow >= 0 && event.y === copyRow && event.x >= copyX && event.x < copyX + copyLabel.length &&
          event.button === "left" && !event.shift && !event.alt && !event.ctrl) {
        // Pi synthesizes a click after a handled press and release on the same cell.
        if (event.type === "click") {
          void copyDraft(editor.getExpandedText?.() ?? editor.getText())
            .catch(() => ui.notify("Could not copy the draft to the clipboard.", "error"));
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
      const color = getBorderColor();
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
      const rail = paint("│");
      const edge = stripTerminalSequences(bottomBorder);
      let lower = paint("╰" + edge + "╯");
      if (tui.mode === "fullscreen" && edge.endsWith("─".repeat(copySpace)) && editor.getText()) {
        copyRow = bottom;
        lower = paint("╰" + edge.slice(0, -copySpace) + " ") + ui.theme.fg("muted", copyLabel) + paint(" ─╯");
      }

      return rows.map((line, index) => {
        // Pi supplies the live spinner, working message and scroll hints in its edge rows.
        if (index === 0) return paint("╭" + stripTerminalSequences(line) + "╮");
        if (index === bottom) return lower;
        const content = truncateToWidth(line, innerWidth, "", true);
        return index < bottom ? rail + content + rail : " " + content + " ";
      });
    };
    return editor;
  });
}
