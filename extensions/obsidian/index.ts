import timers from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { reportError } from "../../lib/report-error.ts";

type Request = { controller: AbortController; polling: boolean; done?: Promise<void> };

async function postAndWatch(pi: ExtensionAPI, ctx: ExtensionContext, text: string, request: Request) {
  const { signal } = request.controller;
  async function exec(command: string, ...args: string[]) {
    signal.throwIfAborted();
    // Once Git starts writing the worktree, let it finish even on session shutdown.
    const updating = command === "git" && args[0] === "merge";
    const result = await pi.exec(command, args, updating ? { cwd: ctx.cwd } : { cwd: ctx.cwd, signal, timeout: 30_000 });
    signal.throwIfAborted();
    if (result.killed) throw new Error(`${command} ${args[0]} timed out.`);
    if (result.code !== 0) throw new Error(result.stderr.trim() || `${command} ${args[0]} failed.`);
    return result.stdout.trim();
  }

  const currentBranch = () => exec("git", "branch", "--show-current");
  const branch = await currentBranch();
  if (!branch) throw new Error("Check out a branch before using /o.");
  const ref = `refs/heads/${branch}`;
  const remote = `origin/${branch}`;
  async function checkBranch() {
    if (await currentBranch() !== branch) throw new Error(`You switched branches. Skipped updating ${branch}.`);
  }

  const pr = JSON.parse(await exec("gh", "pr", "view", "--json", "url,state,headRefName,headRefOid"));
  if (pr.state !== "OPEN" || pr.headRefName !== branch) throw new Error(`No open pull request for ${branch}.`);

  // Read origin before posting so even a commit pushed during gh pr comment is detected.
  async function remoteHead() {
    const refs = await exec("git", "ls-remote", "--refs", "origin", ref);
    return refs.split("\n").find(line => line.endsWith("\t" + ref))?.split("\t")[0];
  }
  const before = await remoteHead();
  if (!before || before !== pr.headRefOid) throw new Error(`${remote} does not match the head of ${pr.url}. No comment posted.`);
  await checkBranch();
  const comment = await exec("gh", "pr", "comment", pr.url, "--body", `/ai ${text}`);
  ctx.ui.notify(`Obsidian posted ${comment || pr.url}`, "info");

  request.polling = true;
  const status = `Obsidian · polling ${remote}`;
  ctx.ui.setStatus("obsidian", status);
  let failures = 0;
  for (;;) {
    await timers.setTimeout(10_000, undefined, { signal, ref: false });
    await checkBranch();
    let head;
    try {
      head = await remoteHead();
    } catch (error) {
      if (signal.aborted || ++failures >= 3) throw error;
      ctx.ui.setStatus("obsidian", `${status} · retrying`);
      continue;
    }
    if (failures) ctx.ui.setStatus("obsidian", status);
    failures = 0;
    if (!head) throw new Error(`Branch ${remote} disappeared.`);
    if (head === before) continue;

    request.polling = false;
    ctx.ui.setStatus("obsidian", `Obsidian · updating ${branch}`);
    // Fetch separately so we can recheck the checkout and apply only the observed commit.
    await exec("git", "fetch", "--no-tags", "--no-write-fetch-head", "origin", ref);
    if (await exec("git", "merge-base", before, head) !== before) {
      throw new Error(`${remote} history changed. Update ${branch} manually.`);
    }
    await checkBranch();
    await exec("git", "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", head);
    ctx.ui.notify(`Obsidian · ${branch} includes ${head.slice(0, 8)}. Ready for the next command.`, "info");
    return;
  }
}

export default function obsidian(pi: ExtensionAPI) {
  let active: Request | undefined;

  function stop(ctx: ExtensionContext) {
    if (!active) return;
    const { controller, done } = active;
    active = undefined;
    controller.abort();
    ctx.ui.setStatus("obsidian", undefined);
    return done;
  }

  pi.on("session_shutdown", (_event, ctx) => stop(ctx));
  pi.registerCommand("o", {
    description: "Obsidian · post /ai <text> on this branch’s PR and pull the next commit. /o alone stops polling.",
    async handler(args, ctx) {
      if (!ctx.hasUI) return reportError(ctx, "Use /o in an interactive Pi session to watch for commits.");
      if (!args.trim() && active?.polling) {
        stop(ctx);
        return ctx.ui.notify("Obsidian stopped polling. The PR comment is still posted.", "info");
      }
      if (active) {
        return ctx.ui.notify(active.polling ? "Obsidian is already polling. Use /o alone to stop." : "Obsidian is busy.", "warning");
      }
      if (!args.trim()) return ctx.ui.notify("Use /o <text> to post /ai <text> on this branch’s PR.", "info");

      const request: Request = { controller: new AbortController(), polling: false };
      active = request;
      ctx.ui.setStatus("obsidian", "Obsidian · posting…");
      request.done = postAndWatch(pi, ctx, args, request).catch(error => {
        if (active === request) reportError(ctx, `Obsidian stopped. ${error.message}`);
      }).finally(() => {
        if (active === request) stop(ctx);
      });
    },
  });
}
