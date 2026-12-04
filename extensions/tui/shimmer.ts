import type { Theme } from "@earendil-works/pi-coding-agent";
import { colorToHex, type Color, mixColors, parseColor, type TUI, visibleWidth } from "@earendil-works/pi-tui";

const period = 40; // Terminal columns between highlights.
const white = parseColor("#ffffff");
const black = parseColor("#000000");
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export class Shimmer {
  private frame = 0;
  private timer?: NodeJS.Timeout;
  private palettes = new Map<string, Color[]>();

  stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private currentFrame(tui: TUI) {
    // Visible animations share one redraw. A hidden animation stops requesting frames.
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.frame = (this.frame + 1) % period;
        tui.requestRender();
      }, 80);
      this.timer.unref();
    }
    return this.frame;
  }

  pulse(tui: TUI, theme: Theme, color: Color): Color {
    const phase = 2 * Math.PI * this.currentFrame(tui) / period;
    const fade = 0.35 * (1 - Math.cos(phase));
    return mixColors(color, theme.appearance === "light" ? white : black, fade, "srgb");
  }

  painter(tui: TUI, theme: Theme, color: Color, background = false) {
    const offset = period - this.currentFrame(tui);
    const hex = colorToHex(color);
    let shades = this.palettes.get(hex);
    if (!shades) {
      shades = Array.from({ length: period }, (_, i) => {
        const wave = Math.cos(2 * Math.PI * i / period);
        return wave > 0 ? mixColors(color, white, 0.55 * wave * wave, "srgb") : mixColors(color, black, -0.35 * wave, "srgb");
      });
      this.palettes.set(hex, shades);
    }
    return (text: string, column = 0) => {
      let result = "";
      for (const { segment } of graphemes.segment(text)) {
        const shade = shades[(column + offset) % period];
        if (background) result += theme.style(segment, { bg: shade });
        else result += segment === " " ? segment : theme.style(segment, { fg: shade });
        column += visibleWidth(segment);
      }
      return result;
    };
  }
}
