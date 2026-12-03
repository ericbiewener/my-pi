# pi-tui-edb

A TypeScript footer extension for Pi 1.7. The first row pairs the model and thinking level with right-aligned context usage and session totals. The second pairs the checkout with right-aligned extension statuses.

The rounded prompt border is green for model IDs starting with `ebay-` and follows the thinking level’s color for all other models. The prompt has one cell of horizontal padding on each side by default. Pi’s spinner and working message appear in the upper-left edge during a turn. In fullscreen, click `[Copy]` on the lower-right edge to copy the current draft.

```text
claude-sonnet-4-5  high             [██░░░░░░░░░░] 14.3% · 39k/272k  ↑ 12.4K  ↓ 3.1K  $0.084
~/Repos/Work/opal-ai.topic*                                      clm 39k / 272k · r0  MCP: 0
```

## Try it

Run this command from the checkout to try the footer for one session.

```sh
pi --no-extensions -e ./index.ts
```

To enable it in your regular Pi sessions, run `pi install .` here, then restart Pi or run `/reload`. Pi loads the TypeScript directly. If you use pi-open-tui too, keep this package after it in Pi's package list and leave pi-open-tui's “Footer in editor border” option off.

## Reading the footer

- The full directory path appears in white with `~` for home. In `~/Repos/Work/opal-ai.topic`, checking out `topic` turns just `topic` magenta. Checking out `main` shows the whole path in white followed by a separate magenta `main`. Long paths wrap across rows.
- A magenta `*` after the branch (e.g. `opal-ai.topic*` or `opal-ai main*`) means the worktree has staged, unstaged, or untracked changes. The marker refreshes every three seconds, including for edits made outside Pi.
- For model IDs starting with `ebay-`, the model name and thinking level share the prompt border’s green. For other models, the name appears in yellow and the thinking level uses green for off, minimal, and low, yellow for medium, orange for high, red for xhigh, and dark red for max.
- The context bar shows the percentage used and the used/total tokens for the active model. It turns the theme's warning color at 70% and error color at 90%. A dash means Pi is waiting for a measurement, including after compaction.
- `↑` and `↓` count session input and output tokens. Output includes reasoning tokens. The dollar amount appears as cost accrues and can include catalog estimates.

Session totals include all recorded branches, tool-reported usage, summaries, and cache warming. On narrow terminals, fields that need more room wrap onto right-aligned continuation lines.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
```
