import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { ContextUsage, ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
  parseColor, replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { formatContextTokens, usageFields } from "./usage.ts";
import { installPrompt } from "./prompt.ts";

const white = parseColor("#ffffff");
const yellow = parseColor("#e8c65a");
const magenta = parseColor("#cda1fa");
const green = parseColor("#83cf86");
const darkRed = parseColor("#ac303a");
const lavender = parseColor("#a699d8");
const contextTrack = parseColor("#282d33");
const contextPunctuation = parseColor("#7e888e");
const thinkingColors = {
  off: green,
  minimal: green,
  low: green,
  medium: yellow,
  high: parseColor("#f2974a"),
  xhigh: parseColor("#ff6068"),
  max: darkRed,
};

function modelColors(modelId: string | undefined, level: ReturnType<ExtensionAPI["getThinkingLevel"]>) {
  if (modelId?.startsWith("ebay-")) return { name: green, thinking: green };
  return { name: yellow, thinking: thinkingColors[level] ?? darkRed };
}

function contextGauge(theme: Theme, usage: ContextUsage | undefined, modelWindow: number | undefined, width: number) {
  const capacity = usage?.contextWindow ?? modelWindow;
  if (!usage || usage.percent === null || usage.tokens === null) {
    return theme.fg("muted", capacity ? `ctx —/${formatContextTokens(capacity)}` : "ctx —");
  }

  const { percent, tokens, contextWindow } = usage;
  const accent = percent >= 90 ? theme.colors.error : percent >= 70 ? theme.colors.warning : lavender;
  const punctuation = (text: string) => theme.style(text, { fg: contextPunctuation });
  const counts = theme.fg("text", formatContextTokens(tokens)) + punctuation("/") + theme.fg("text", formatContextTokens(contextWindow));
  const readout = theme.style(`${percent.toFixed(1)}%`, { fg: accent }) + punctuation(" · ") + counts;

  const cells = Math.min(12, width - visibleWidth(readout) - 3); // Two brackets and a space.
  if (cells < 4) return readout;
  const filled = Math.round(cells * Math.max(0, Math.min(100, percent)) / 100);
  const bar = theme.style(" ".repeat(filled), { bg: accent }) + theme.style(" ".repeat(cells - filled), { bg: contextTrack });
  return punctuation("[") + bar + punctuation("]") + " " + readout;
}

function location(theme: Theme, cwd: string, branch: string | null, dirty: boolean): string {
  const absolute = resolve(cwd);
  const fromHome = relative(homedir(), absolute);
  const insideHome = fromHome !== ".." && !fromHome.startsWith(`..${sep}`) && !isAbsolute(fromHome);
  const path = insideHome ? (fromHome ? `~${sep}${fromHome}` : "~") : absolute;
  if (!branch) return theme.style(replaceControlCharacters(path), { fg: white });
  const branchLabel = theme.style(replaceControlCharacters(branch) + (dirty ? "*" : ""), { fg: magenta });
  const directory = basename(path);
  if (branch !== "detached" && directory.length > branch.length + 1 && directory.endsWith(`.${branch}`)) {
    const prefix = path.slice(0, -branch.length);
    return theme.style(replaceControlCharacters(prefix), { fg: white }) + branchLabel;
  }
  const coloredPath = theme.style(replaceControlCharacters(path), { fg: white });
  return `${coloredPath} ${branchLabel}`;
}

function alignedRows(label: string, fields: string[], width: number): string[] {
  const rows = wrapTextWithAnsi(label, width);
  let left = rows.pop() ?? "";
  let right = "";

  function finishRow() {
    const padding = right ? Math.max(0, width - visibleWidth(left) - visibleWidth(right)) : 0;
    rows.push(left + " ".repeat(padding) + right);
    left = "";
    right = "";
  }

  for (const field of fields) {
    for (const part of wrapTextWithAnsi(field, width)) {
      const candidate = right ? `${right}  ${part}` : part;
      const available = left ? width - visibleWidth(left) - 2 : width;
      if (visibleWidth(candidate) > available && (left || right)) {
        finishRow();
        right = part;
      } else {
        right = candidate;
      }
    }
  }
  if (left || right) finishRow();
  return rows;
}

export default function footer(pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    installPrompt(ctx.ui, () => modelColors(ctx.model?.id, pi.getThinkingLevel()).thinking);
    ctx.ui.setFooter((tui, theme, footerData) => {
      let dirty = false;
      let enabledMcpServers: string | undefined;
      let checking = false;
      const lifetime = new AbortController();
      async function refreshStatus() {
        if (checking || lifetime.signal.aborted || !footerData.getGitBranch()) return;
        checking = true;
        try {
          const result = await pi.exec("git", [
            "--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=normal", "--no-renames",
          ], { cwd: ctx.cwd, signal: lifetime.signal, timeout: 15000, maxBuffer: 4096 });
          // Even a truncated list needs only one status entry to establish that the tree is dirty.
          const hasChanges = result.stdout.length > 0;
          if (lifetime.signal.aborted || (result.code !== 0 && !(result.truncated && hasChanges))) return;
          if (dirty !== hasChanges) {
            dirty = hasChanges;
            tui.requestRender();
          }
        } finally {
          checking = false;
        }
      }

      void refreshStatus();
      const timer = setInterval(refreshStatus, 3000);
      timer.unref();
      function stopPolling() {
        clearInterval(timer);
        lifetime.abort();
      }
      const offShutdown = pi.on("session_shutdown", stopPolling);
      const offBranch = footerData.onBranchChange(() => {
        void refreshStatus();
        tui.requestRender();
      });
      // Both usage calls walk session history. Reuse them while Pi redraws the same turn.
      let cached: {
        leaf: string | null;
        model: typeof ctx.model;
        context: ContextUsage | undefined;
        fields: string[];
      } | undefined;

      return {
        dispose() {
          stopPolling();
          offShutdown();
          offBranch();
        },
        invalidate() {
          cached = undefined;
        },
        render(width) {
          if (width < 1) return [];
          const model = ctx.model;
          const leaf = ctx.sessionManager.getLeafId();
          if (!cached || cached.leaf !== leaf || cached.model !== model) {
            cached = {
              leaf, model,
              context: ctx.getContextUsage(),
              fields: usageFields(ctx.sessionManager.getEntries()),
            };
          }

          const cwd = location(theme, ctx.cwd, footerData.getGitBranch(), dirty);
          const usage = [
            contextGauge(theme, cached.context, model?.contextWindow, width),
            ...cached.fields.map(field => theme.fg("muted", field)),
          ];

          let modelLabel = "no model";
          if (model) {
            const level = pi.getThinkingLevel();
            const colors = modelColors(model.id, level);
            modelLabel = theme.style(replaceControlCharacters(model.id), { fg: colors.name });
            modelLabel += "  " + theme.style(level, { fg: colors.thinking });
          }
          const extensionStatuses = footerData.getExtensionStatuses();
          if (!extensionStatuses.has("mcp")) enabledMcpServers = undefined;
          const statuses: string[] = [];
          for (const [key, value] of extensionStatuses) {
            if (key === "mcp") {
              const status = stripTerminalSequences(value);
              // Full mode reports the enabled count first. Compact mode reports connected/enabled.
              const match = status.match(/\bMCP:\s*(\d+)\b/) ?? status.match(/\bMCP\s+\d+\/(\d+)\b/);
              if (match) enabledMcpServers = match[1];
              if (enabledMcpServers !== undefined) statuses.push(theme.fg("accent", `MCP: ${enabledMcpServers}`));
            } else if (key !== "mcp-auth") {
              statuses.push(value.replace(/[\r\n\t]+/g, " "));
            }
          }
          const lines = [...alignedRows(modelLabel, usage, width), ...alignedRows(cwd, statuses, width)];
          return lines.map(line => truncateToWidth(line, width, "…"));
        },
      };
    });
  });
}
