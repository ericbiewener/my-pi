# my-pi

One Pi package with nine independently selectable extensions.

| Extension | What it does |
| --- | --- |
| [active-sessions](extensions/active-sessions/) | Records which Pi sessions are open and whether each agent is busy or idle |
| [auto-update](extensions/auto-update/) | Updates Pi and its installed packages in the background on interactive startup |
| [budget](extensions/budget/) | Sets a one-time spending limit for the next prompt in this conversation |
| [fresh](extensions/fresh/) | Queues prompts from text or Markdown files and runs each in a fresh session |
| [obsidian](extensions/obsidian/) | Posts an `/ai` comment on the current PR and pulls the next commit from origin |
| [tui](extensions/tui/) | Customizes the prompt, working indicator, and two-row footer |
| [skill-models](extensions/skill-models/) | Pins models to skills, prompt templates and `/clm-compact`, then restores the session model |
| [supervise-models](extensions/supervise-models/) | Selects the primary model for `/supervise` from an ordered list |
| [vision-fallback](extensions/vision-fallback/) | Lets text-only models use a vision model to analyze images |

## Install

```sh
pi install git:github.com/ericbiewener/my-pi
```

All extensions load by default. Run `pi config` to enable or disable them individually. Restart Pi or run `/reload` to apply changes. If you use pi-open-tui too, keep this package after it in Pi's package list and leave pi-open-tui's “Footer in editor border” option off.

To try the package from a checkout for one session, run `pnpm install`, then `pi --no-extensions -e .`. To try a single extension, pass its entry point, for example `pi --no-extensions -e ./extensions/tui/index.ts`. Use `pi install .` to load the checkout in regular sessions while developing.

## Find active sessions

Each Pi process writes `active/<pid>.json` in its agent directory (normally `~/.pi/agent`). To list sessions with a heartbeat in the last minute, run this with `jq` installed.

```sh
find "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/active" -type f -name '*.json' -mmin -1 -exec jq -c . {} +
```

Each record contains `pid`, `sessionId`, `sessionFile`, `cwd`, `mode` (`tui`, `rpc`, `print`, or `json`), and `status`. The session file path can appear before Pi writes the first message. With `--no-session`, the path is `null`.

Both `idle` and `busy` mean the session is open. The status becomes `busy` on `agent_start` and stays busy through retries and queued follow-ups. It returns to `idle` on `agent_settled`, even if you canceled the run. Switching sessions replaces the record. Closing Pi removes it.

The extension refreshes the file's modification time every 15 seconds. After a crash, the command above can show the session for up to a minute. Each Pi startup removes records for processes that have exited. For an immediate check, use `kill -0 <pid>` with the PID from the record. A reused PID can pass that check, so also check the heartbeat.

## Background updates

When you launch interactive Pi, the auto-update extension starts `pi update --all` in the session's working directory. You can type immediately or close Pi while the update runs. If another session is already updating the same agent directory, Pi skips the duplicate run. The next launch picks up the installed versions.

The extension hides Pi’s **Update Available** and **Package Updates Available** banners. If the background update fails while Pi is open, a warning appears. The latest update log is `~/.pi/agent/auto-update.log` (or `auto-update.log` in your custom agent directory).

Offline launches, noninteractive sessions, and in-session commands such as `/reload` skip the update. Setting `PI_SKIP_VERSION_CHECK=1` also skips it. To turn off background updates, deselect **auto-update** in `pi config`.

## Set a budget for one prompt

Run `/budget 2.50`, then send your prompt as usual. Each budget starts at $0. In this example, the review gets $2.50 and the follow-up gets its own $0.75, regardless of what the review cost.

```text
/budget 2.50
Review the changes to the footer.
/budget 0.75
Add a regression test for the wrapping issue.
```

The footer shows spending against the active limit, alongside any budget waiting for the next prompt. Run `/budget` to check both. Setting another amount replaces the waiting budget. `/budget off` clears it. Neither changes a prompt already running.

Pi starts the budget when it delivers your next user message, including a queued follow-up. Messages delivered together share one budget. When the work finishes or you cancel it, Pi reports the cost and clears the active limit. Later prompts run without a limit unless you set another one. Reloading or switching sessions clears waiting budgets. A budget in this conversation does not apply to separate `/fresh` sessions.

**The limit is best effort.** Pi counts reported or estimated costs for model responses, retries, tool results, and compaction during the prompt. It stops further work when the recorded total reaches the limit. A request or tool already in progress can take the total over budget. Costs Pi cannot price or that tools omit are excluded.

## Queue prompts in fresh sessions

Run `/fresh on` to queue each prompt for its own Pi session. The footer shows **fresh mode** while it’s on. Type a prompt or a plan file path and submit it with Enter or your Pi follow-up key. Use `/fresh` to view and edit waiting prompts.

`/fresh off` sends subsequent messages to the current conversation. Already queued prompts keep running. Pi remembers the mode when you reload or resume this session. New sessions start with it off.

You can also submit one item explicitly from ordinary chat.

```text
/fresh `/Users/ebiewener/Sync/Work Notes/Agent Plans/Opal Web UI.md`
/fresh Review the new footer on a narrow terminal.
/fresh queue
```

If the entire argument names an existing file, Pi reads it immediately and queues each section separated by `---` on its own line. Pi trims each section and skips empty ones. Paths can be bare or wrapped in quotes or backticks. Relative plan paths resolve from the project directory. Relative Markdown image links resolve from the plan file. Any other text becomes a single prompt, including multiline text containing `---`.

Open `/fresh` (or `/fresh queue`) to see waiting prompts in execution order alongside their assigned models. Select a prompt and choose **Edit prompt**, **Change model…**, **Move to position…**, or **Delete prompt**. A model change applies only to that item. To move it, pick its final numbered position. To delete it, confirm the selected prompt. Changes apply to the queued copy. The active prompt keeps running while the list is open. Choose **Resume queue** or press Escape in the list to let the next prompt start.

Submit more prompts or files with Enter or your Pi follow-up key. Each prompt runs in its own `pi -p` process from your PATH, in the project where you submitted it. The item starts with the model and thinking level selected at submission. If you change its model, Pi keeps the requested thinking level when supported and adjusts it to the model’s capabilities otherwise. Leading commands and templates such as `/supervise` use the child’s normal headless configuration. The runner waits for that process to exit successfully before starting the next prompt. Headless `pi-subagents` handles worker results and supervisor follow-ups.

The current Pi session shows the item number, live supervisor text, tool calls and worker activity. Use `/fresh details` to expand or collapse recent activity and the latest available worker detail. Each completed response shows the model that answered, input (↑) and output (↓) tokens, the cost, and the child session ID, for example `Item 2/3 · openai/gpt-5 · ↑ 12.4K ↓ 850 · $0.084 · <session-id>`. If the child uses multiple models for its replies, the heading lists each one. Token and cost totals use the same records as the child’s footer, including worker usage recorded by tools. You can ask the parent agent about costs on a later turn. Pi can estimate costs from model pricing. When running `pi-fresh` from the shell, each child prints its cost to stderr.

Run `/fresh resume` in the parent session to pick a child conversation, newest first. Select a prompt to continue in that child with its history, or press Escape to stay in the parent. The active child becomes available when it stops. Switching to a child while the queue is running cancels the remaining work.

After each successful item, the parent shows an `Item 2/3 complete` notice and emits `fresh:item-complete` on `pi.events` with `{ index, total, elapsedMs }`. Notification extensions can subscribe to this event for desktop alerts. The personal Ghostty Tab wrapper uses the same focus, minimum duration, bell, and desktop notification settings as for normal turns.

Use `/fresh stop` to cancel the active prompt and discard waiting prompts. Leaving the session or reloading also cancels the queue. Cancellation requests a stop for tracked detached workers before ending the current child process. If a prompt fails, the queue stops there.

## Send a PR request with Obsidian

On a branch with an open GitHub PR, run a command like this in Pi.

```text
/o Add a regression test for the footer wrapping issue.
```

Obsidian uses the authenticated GitHub CLI (`gh`) to post `/ai Add a regression test for the footer wrapping issue.` on the PR. The PR head must match the same branch on `origin`.

The footer shows **Obsidian · polling origin/your-branch** while Pi checks every 10 seconds. You can keep using Pi. The first new commit on the branch, from any author, triggers a fast-forward update. Pi shows the commit ID and tells you when it’s ready for the next command. If you switch branches, history diverges, or the update would overwrite local edits, Obsidian stops and reports the problem.

Run `/o` without text to stop polling. Reloading, switching sessions, or closing Pi also stops polling. The comment stays on the PR.

## Supervise an implementation

Give the primary agent a task, or run `/supervise` on its own for a task you have already discussed.

```text
/supervise Fix the footer wrapping when the branch name is wider than the terminal.
```

To choose which models can supervise, add `superviseModels` to `~/.pi/agent/my-pi.json` (or `my-pi.json` in your custom Pi agent directory). Use exact `provider/model-id` values from `pi --list-models`, with your preferred model first.

```json
{
  "superviseModels": ["openai-codex/gpt-6.2-sol", "openai-codex/gpt-6.2-astra"]
}
```

If any listed model is active, Pi keeps it. Otherwise Pi switches to the first model before the supervisor's first request and keeps it selected for follow-ups. If Pi cannot select that first model, it reports the error and stops the command. An empty or omitted list uses the active model. Edits take effect on the next invocation.

The supervisor sets acceptance criteria and chooses one global worker. It uses `ui-worker` when the result depends on layout, visual fidelity, or interaction in the running interface. This worker exercises the affected view and returns screenshots or a terminal capture for the supervisor to inspect. Other implementation tasks go to `supervised-worker`. The supervisor reviews the changes, checks an edge case, and sends back corrections when needed.

The command uses the template at `~/.pi/agent/prompts/supervise.md` and requires `pi-subagents` (`pi install npm:pi-subagents`). Configure the workers in `~/.pi/agent/agents/ui-worker.md` and `~/.pi/agent/agents/supervised-worker.md`. Each file defines its model, tools, and implementation instructions. On this setup the directory is linked to `pi/agents/` in the personal dotfiles checkout. [Agent file format](https://github.com/nicobailon/pi-subagents/blob/main/docs/agents.md)

## Footer and prompt

The first footer row pairs the model and thinking level with right-aligned context usage and session totals. The second pairs the checkout with right-aligned extension statuses.

By default, the rounded prompt border follows the thinking level’s color. The prompt has one cell of horizontal padding on each side. Pi’s spinner and working message appear in the upper-left edge during a turn. In fullscreen, click `[Copy]` on the lower-right edge to copy the current draft. A ✅ appears for one second after a successful copy.

For a fading `Working` label, set `"indicatorHidden": true` in `~/.pi/agent/pi-tui-edb-working.json` and run `/reload`. This hides the spinner and pulses the label in the prompt border’s color.

```text
claude-sonnet-4-5  high             [██░░░░░░░░░░] 14.3% · 39k/272k  ↑ 12.4K  ↓ 3.1K  $0.084
~/Repos/Work/opal-ai.topic*                                      clm 39k / 272k · r0  MCP: 0
```

## Pin a model to a skill or command

Enable **skill-models** in `pi config` and run `/reload` if the pickers are missing. Choose the skill or command, then choose a model.

| Picker | Applies to |
| --- | --- |
| `/skill-models` | Explicit skill calls such as `/skill:basic-review` |
| `/command-models` | Markdown prompt templates such as `/commit` and the `/clm-compact` command from pi-clm |

**Pin current model** saves the displayed provider and model ID across sessions. **Use session model** clears the pin. Escape cancels either picker.

Both pickers save to `~/.pi/agent/my-pi.json` (or `my-pi.json` in your custom Pi agent directory). You can also edit the file directly. Use names without the leading `/` or `skill:` and exact `provider/model-id` values from `pi --list-models`.

```json
{
  "skillModels": {
    "basic-review": "anthropic/claude-sonnet-4-6"
  },
  "commandModels": {
    "commit": "openai/gpt-5",
    "clm-compact": "anthropic/claude-sonnet-4-6"
  }
}
```

Invoke the command as usual, including any arguments. Pi switches models when it delivers the message, so a queued command leaves the current request alone. When the run settles, including after cancellation, Pi restores the previous model and thinking level. If you select another model during the run, that selection takes precedence. An unavailable model or missing credentials stops the pinned command. Changes apply on the next invocation.

A temporary pin for `/supervise` takes precedence over `superviseModels`. Clear the pin to resume the [supervisor selection rules](#supervise-an-implementation). Skills read during a plain-language request continue to use the session model.

**CLM** works with the stock compaction prompt. If you use a [custom CLM prompt](https://github.com/lolipopshock/pi-clm/blob/main/docs/configuration.md), put `<!-- my-pi:clm-compact -->` on its own first line. The extension recognizes this marker only in messages sent by extensions. Pi's built-in `/compact` and other extension commands have separate handlers and are outside the picker.

## Use vision fallback with a text-only model

Run `/vision-model` to choose an image-capable model and its thinking level. Paste a screenshot, attach one on the CLI, or ask Pi to read an image. The vision model receives the images and your question together. Your text-only model gets the findings and continues the task. An image-capable primary model receives the original images directly.

When you switch to a text-only model, the next turn also checks earlier images in the conversation. A line above the prompt shows which images are being analyzed, for example `Vision fallback · Analyzing images 2–3 of 6 · before.png, after.png`. Images from the same message are analyzed together. The count skips cached analyses and duplicate requests.

| Command | Action |
| --- | --- |
| `/vision-model provider/model-id` | Use the provider's default thinking level |
| `/vision-model provider/model-id high` | Use a supported thinking level for image analysis |
| `/vision-model status` | Show the configured fallback |
| `/vision-model off` | Disable fallback |

The selection is stored in `pi-vision-fallback.json` in your Pi agent directory. Successful analyses are cached in the session for later turns and resumes.

## Configure model colors

Run `/model-colors` in Pi and choose **Add rule**. For example, enter `ebay-*` as the model ID pattern, choose `* (any thinking level)`, then select the green swatch. The footer’s model name, thinking level, and prompt border will all turn green when that rule matches. You can also enter a custom `#RRGGBB` color.

Choose **On** at the **Shimmer** prompt to sweep a highlight across the prompt border, model name, and thinking level in the selected color. The highlight lines up vertically across all three. Shimmer defaults to **Off**. To toggle it later, select the rule and choose **Turn shimmer on** or **Turn shimmer off**.

Both patterns match the entire field and are case-sensitive. Use `*` for any sequence of characters and `?` for one character. For example, the thinking pattern `*high` matches both `high` and `xhigh`. The first matching rule wins. Select an existing rule to edit, move, or delete it.

The rule list starts empty. Changes take effect immediately in the current session and are saved in your Pi agent directory (normally `~/.pi/agent/pi-tui-edb-colors.json`).

## Configure individual items

Open `/footer-colors`, or choose **Footer items…** in `/model-colors`. Select an item, pick a swatch or enter a hex color, and choose whether it shimmers. These settings apply across all models. A global override for the model name, thinking level, or prompt border takes precedence over that item's model rule. **Restore default** returns the item to its model rule, theme, or extension-provided colors.

You can style the working directory, Git branch, context usage, input tokens, output tokens, session cost, CLM, MCP, and other extension statuses independently. Active extensions appear in the menu. **Other extension status…** accepts a status key before the extension is active. Item settings are saved in `pi-tui-edb-footer.json` in your Pi agent directory.

The branch color also applies to the branch name inside a worktree path. For example, in `~/repos/app.topic/src` on branch `topic`, the path uses the CWD color and `topic` uses the branch color. The dirty marker uses the branch color too.

## Reading the default footer

- The full directory path appears in white with `~` for home. In `~/Repos/Work/opal-ai.topic`, checking out `topic` turns just `topic` magenta. Checking out `main` shows the whole path in white followed by a separate magenta `main`. Long paths wrap across rows.
- A magenta `*` after the branch (e.g. `opal-ai.topic*` or `opal-ai main*`) means the worktree has staged, unstaged, or untracked changes. The marker refreshes every three seconds, including for edits made outside Pi.
- With no matching color rule, the model name appears in yellow. The thinking level and prompt border use green for off, minimal, and low, yellow for medium, orange for high, red for xhigh, and dark red for max.
- The context bar shows the percentage used and the used/total tokens for the active model. It turns the theme's warning color at 70% and error color at 90%. A dash means Pi is waiting for a measurement, including after compaction.
- `↑` and `↓` count session input and output tokens. Output includes reasoning tokens. The dollar amount appears as cost accrues and can include catalog estimates.

Session totals include all recorded branches, tool-reported usage, summaries, and cache warming. On narrow terminals, fields that need more room wrap onto right-aligned continuation lines.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
```
