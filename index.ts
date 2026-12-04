import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getAgentDir, type ContextUsage, type ExtensionAPI, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";
import {
  type Color, parseColor, replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth,
} from "@earendil-works/pi-tui";
import { formatContextTokens, usageFields } from "./usage.ts";
import { installPrompt } from "./prompt.ts";
import { Shimmer } from "./shimmer.ts";
import { configureColors } from "./color-settings.ts";
import { type ColorRule, modelColors, readColorRules } from "./model-colors.ts";
import { alignedRows, type Field, type Paint } from "./footer-layout.ts";
import { configureItems, readItemStyles, statusItem, type ItemStyles } from "./footer-items.ts";
import { installWorking, readWorkingConfig, type WorkingConfig } from "./working.ts";
import { installSkillModels } from "./skill-models.ts";
import installVisionFallback from "./vision/index.ts";

const white = parseColor("#ffffff");
const magenta = parseColor("#cda1fa");
const lavender = parseColor("#a699d8");
const contextTrack = parseColor("#282d33");
const contextPunctuation = parseColor("#7e888e");

function contextGauge(theme: Theme, usage: ContextUsage | undefined, modelWindow: number | undefined, width: number,
    customText?: Paint, customFill?: Paint): Field {
  const capacity = usage?.contextWindow ?? modelWindow;
  if (!usage || usage.percent === null || usage.tokens === null) {
    return [{ text: capacity ? `ctx —/${formatContextTokens(capacity)}` : "ctx —", paint: customText ?? (text => theme.fg("muted", text)) }];
  }

  const { percent, tokens, contextWindow } = usage;
  const accent = percent >= 90 ? theme.colors.error : percent >= 70 ? theme.colors.warning : lavender;
  const punctuation: Paint = customText ?? (text => theme.style(text, { fg: contextPunctuation }));
  const count: Paint = customText ?? (text => theme.fg("text", text));
  const readout: Field = [
    { text: `${percent.toFixed(1)}%`, paint: customText ?? (text => theme.style(text, { fg: accent })) },
    { text: " · ", paint: punctuation },
    { text: formatContextTokens(tokens), paint: count },
    { text: "/", paint: punctuation },
    { text: formatContextTokens(contextWindow), paint: count },
  ];
  const cells = Math.min(12, width - readout.reduce((sum, span) => sum + visibleWidth(span.text), 0) - 3);
  if (cells < 4) return readout;
  const filled = Math.round(cells * Math.max(0, Math.min(100, percent)) / 100);
  return [
    { text: "[", paint: punctuation },
    { text: " ".repeat(filled), paint: customFill ?? (text => theme.style(text, { bg: accent })) },
    { text: " ".repeat(cells - filled), paint: text => theme.style(text, { bg: contextTrack }) },
    { text: "]", paint: punctuation }, { text: " " }, ...readout,
  ];
}

function location(cwd: string, branch: string | null, dirty: boolean, cwdPaint: Paint, branchPaint: Paint): Field {
  const absolute = resolve(cwd);
  const fromHome = relative(homedir(), absolute);
  const insideHome = fromHome !== ".." && !fromHome.startsWith(`..${sep}`) && !isAbsolute(fromHome);
  const path = replaceControlCharacters(insideHome ? (fromHome ? `~${sep}${fromHome}` : "~") : absolute);
  if (!branch || branch === "detached") {
    const field: Field = [{ text: path, paint: cwdPaint }];
    if (branch) field.push({ text: " " }, { text: branch + (dirty ? "*" : ""), paint: branchPaint });
    return field;
  }

  const name = replaceControlCharacters(branch);
  const directory = basename(path);
  const embedded = directory.length > name.length + 1 && directory.endsWith(`.${name}`);
  const prefix = embedded ? path.slice(0, -name.length) : path;
  const parts: Field = [];
  let start = 0;
  // Highlight branch names at component or worktree-name boundaries, including in ancestor directories.
  const boundary = (char: string | undefined) => !char || char === sep || "._-".includes(char);
  for (let i = prefix.indexOf(name); i >= 0; i = prefix.indexOf(name, i + name.length)) {
    if (!boundary(prefix[i - 1]) || !boundary(prefix[i + name.length])) continue;
    parts.push({ text: prefix.slice(start, i), paint: cwdPaint }, { text: name, paint: branchPaint });
    start = i + name.length;
  }
  if (start < prefix.length) parts.push({ text: prefix.slice(start), paint: cwdPaint });
  if (!embedded) parts.push({ text: " " });
  parts.push({ text: name + (dirty ? "*" : ""), paint: branchPaint });
  return parts;
}

export default function extension(pi: ExtensionAPI) {
  installSkillModels(pi);
  installVisionFallback(pi);
  const path = join(getAgentDir(), "pi-tui-edb-colors.json");
  const itemsPath = join(getAgentDir(), "pi-tui-edb-footer.json");
  const workingPath = join(getAgentDir(), "pi-tui-edb-working.json");
  let rules: ColorRule[] = [];
  let items: ItemStyles = {};
  let statusKeys: () => string[] = () => [];
  async function openItems(ui: ExtensionUIContext) {
    try {
      await configureItems(ui, itemsPath, statusKeys, updated => { items = updated; });
    } catch (error) {
      ui.notify(`Could not configure footer colors in ${itemsPath}. ${error}`, "error");
    }
  }
  pi.registerCommand("footer-colors", {
    description: "Configure colors and shimmer for individual footer items across all models",
    async handler(_args, ctx) {
      if (ctx.mode === "tui") await openItems(ctx.ui);
    },
  });
  pi.registerCommand("model-colors", {
    description: "Configure model and thinking-level color rules",
    async handler(_args, ctx) {
      if (ctx.mode !== "tui") return;
      try {
        await configureColors(ctx.ui, path, updated => { rules = updated; }, () => openItems(ctx.ui));
      } catch (error) {
        ctx.ui.notify(`Could not configure model colors in ${path}. ${error}`, "error");
      }
    },
  });
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    try {
      rules = readColorRules(path);
    } catch (error) {
      ctx.ui.notify(`Could not load model colors from ${path}. ${error}`, "error");
    }
    try {
      items = readItemStyles(itemsPath);
    } catch (error) {
      ctx.ui.notify(`Could not load footer colors from ${itemsPath}. ${error}`, "error");
    }
    let working: WorkingConfig | undefined;
    try {
      working = readWorkingConfig(workingPath);
    } catch (error) {
      ctx.ui.notify(`Could not load working indicator settings from ${workingPath}. ${error}`, "error");
    }
    installWorking(ctx.ui, working);
    const animation = new Shimmer();
    installPrompt(ctx.ui, () => items.border
      ? { thinking: parseColor(items.border.color), shimmer: items.border.shimmer }
      : modelColors(rules, ctx.model?.id, pi.getThinkingLevel()), undefined, animation);
    ctx.ui.setFooter((tui, theme, footerData) => {
      statusKeys = () => [...footerData.getExtensionStatuses().keys()];
      function colorPaint(color: Color, shimmer: boolean, background = false): Paint {
        if (shimmer) return (text, column) => animation.painter(tui, theme, color, background)(text, column);
        return text => theme.style(text, background ? { bg: color } : { fg: color });
      }
      function itemPaint(key: string, background = false) {
        const item = items[key];
        return item && colorPaint(parseColor(item.color), item.shimmer, background);
      }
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
      const offShutdown = pi.on("session_shutdown", () => {
        animation.stop();
        stopPolling();
      });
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

          const cwd = location(ctx.cwd, footerData.getGitBranch(), dirty,
            itemPaint("cwd") ?? colorPaint(white, false), itemPaint("branch") ?? colorPaint(magenta, false));
          const usageKeys = ["input", "output", "cost"];
          const usage = [
            contextGauge(theme, cached.context, model?.contextWindow, width, itemPaint("context"), itemPaint("context", true)),
            ...cached.fields.map((text, index): Field => [{ text, paint: itemPaint(usageKeys[index]) ?? (part => theme.fg("muted", part)) }]),
          ];

          let modelLabel: Field = [{ text: "no model", paint: itemPaint("model") }];
          if (model) {
            const level = pi.getThinkingLevel();
            const colors = modelColors(rules, model.id, level);
            modelLabel = [
              { text: replaceControlCharacters(model.id), paint: itemPaint("model") ?? colorPaint(colors.name, colors.shimmer) },
              { text: "  " }, { text: level, paint: itemPaint("thinking") ?? colorPaint(colors.thinking, colors.shimmer) },
            ];
          }
          const extensionStatuses = footerData.getExtensionStatuses();
          if (!extensionStatuses.has("mcp")) enabledMcpServers = undefined;
          const statuses: Field[] = [];
          for (const [key, value] of extensionStatuses) {
            if (key === "mcp") {
              const status = stripTerminalSequences(value);
              // Full mode reports the enabled count first. Compact mode reports connected/enabled.
              const match = status.match(/\bMCP:\s*(\d+)\b/) ?? status.match(/\bMCP\s+\d+\/(\d+)\b/);
              if (match) enabledMcpServers = match[1];
              if (enabledMcpServers !== undefined) statuses.push([{
                text: `MCP: ${enabledMcpServers}`, paint: itemPaint("status:mcp") ?? (part => theme.fg("accent", part)),
              }]);
            } else if (key !== "mcp-auth") {
              const paint = itemPaint(statusItem(key));
              const text = (paint ? stripTerminalSequences(value) : value).replace(/[\r\n\t]+/g, " ");
              statuses.push([{ text, paint }]);
            }
          }
          const lines = [...alignedRows(modelLabel, usage, width), ...alignedRows(cwd, statuses, width)];
          return lines.map(line => truncateToWidth(line, width, "…"));
        },
      };
    });
  });
}
