import { Command } from "commander";
import { KnowledgeError } from "../knowledge/contract.js";
import type { UpgradeIssue } from "./local-plan.js";
import type { UpgradePlan } from "./plan.js";
import { upgradeTeamNotice, UPGRADE_TEAM_NOTICE } from "./team-notice.js";

/** The files a unified diff touches, with what happens to each. */
export function diffFiles(diff: string): Array<{ path: string; change: "new" | "removed" | "changed" }> {
  const out: Array<{ path: string; change: "new" | "removed" | "changed" }> = [];
  for (const block of diff.split(/^diff --git /mu).slice(1)) {
    const path = /^a\/(.+?) b\//u.exec(block)?.[1] ?? block.split("\n")[0]!;
    out.push({ path, change: /^new file mode/mu.test(block) ? "new" : /^deleted file mode/mu.test(block) ? "removed" : "changed" });
  }
  return out;
}

/** What to do about one blocker, in one line. */
export function blockerLine(issue: UpgradeIssue): string {
  switch (issue.code) {
    case "UNCOMMITTED_OUTPUT": return `Commit or undo your change to ${issue.path}; MEX writes that file. Then run mex upgrade again.`;
    case "DESTINATION_EXISTS": return `Move ${issue.path} aside; MEX writes that file. Then run mex upgrade again.`;
    case "TRACKED_CACHE_REVIEW": return `${issue.path} is an old cache committed to Git. Run git rm --cached ${issue.path}, commit, then run mex upgrade again.`;
    case "ENTRY_EXISTS": return `Your note ${issue.path.replace(/^personal\//u, "").replace(/\.md$/u, "")} already exists with other text. Remove it with mex forget, then run mex upgrade again.`;
    case "LEGACY_DUPLICATE_ENTITY_ID": return `${issue.path} repeats an entry id used in another 0.8 file. Remove the copy, then run mex upgrade again.`;
    case "LEGACY_INVALID_CONFIG": return `${issue.path} isn't valid JSON. Fix it, then run mex upgrade again.`;
    case "CONFIG_SECRET": return `${issue.path} holds private settings. Move them out of that file before upgrade, then run mex upgrade again.`;
    case "CONFIG_AMBIGUOUS": return `${issue.path} has duplicate or unreadable settings. Fix that file, then run mex upgrade again.`;
    case "LEGACY_UNSAFE_PATH": return `${issue.path} is a link or special file, which MEX won't follow. Replace or remove it, then run mex upgrade again.`;
    case "LEGACY_CHANGED": return `${issue.path} changed while MEX read it. Run mex upgrade again.`;
    case "LEGACY_LIMIT": return `${issue.path} is too large to read. Move large files out of .mex, then run mex upgrade again.`;
    default: return `${issue.path} needs a look (${issue.code}). Fix it, then run mex upgrade again.`;
  }
}

/** Kept for review, in plain words. Info-level reader notes need no person. */
const REVIEW: Record<string, string> = {
  LEGACY_DOCUMENT_UNREADABLE: "couldn't be read as notes",
  INSTRUCTION_BLOCK_REVIEW: "its old MEX block was edited by hand; update it yourself",
  SKILL_REVIEW: "edited by hand, so it stays",
  OBSOLETE_DOCUMENT_REVIEW: "changed from every known stock 0.8 template, so cleanup left it in place",
  CUSTOM_HOOKS_PATH: "a custom Git hooks folder; any old MEX commit hook there stays",
  WATCH_HOOK_REVIEW: "mixed with your own hook lines; remove the MEX lines yourself",
  CACHE_REVIEW: "not a plain file, so it stays",
  ENTRY_GATE_REVIEW: "didn't pass the checks for a shared note",
  ENTRY_TEXT_CHANGED: "its note differs from what the file says. mex upgrade --diff shows how",
  RETIRED_ENTRY: "was marked wrong before, so it isn't imported again",
};

function printPreview(plan: UpgradePlan, full: boolean): void {
  if (!plan.present) { console.log("No MEX 0.8 files here."); return; }
  const list = (title: string, items: string[], limit = 5) => {
    if (!items.length) return;
    console.log(`${title} (${items.length}):`);
    for (const item of items.slice(0, limit)) console.log(`  ${item}`);
    if (items.length > limit) console.log(`  … and ${items.length - limit} more`);
  };
  const team = plan.entries.filter(e => e.level === "team").length;
  if (plan.upgraded) console.log("This repo is already upgraded to MEX 0.9.");
  else console.log(`Upgrade ${plan.entries.length} entries: ${team} for the team, ${plan.personal.length} personal notes on this machine.`);
  if (plan.diff && full) console.log(plan.diff);
  else if (plan.tracked.length) {
    // The full diff of a real repo runs to thousands of lines: list the files, keep the lines one flag away.
    console.log(`On a new branch for review${plan.from ? `, from your branch ${plan.from}` : ""} (${plan.tracked.length} files):`);
    const kind = (c: { before: string | null; after: string | null }) => c.before === null ? "new" : c.after === null ? "removed" : "changed";
    for (const c of plan.tracked.slice(0, 15)) console.log(`  ${kind(c).padEnd(7)} ${c.path}`);
    if (plan.tracked.length > 15) console.log(`  … and ${plan.tracked.length - 15} more`);
    console.log("Every line of it: mex upgrade --diff");
  }
  if (plan.carried.length) {
    list("Your uncommitted changes go onto the review branch. Check them for secrets or other sensitive fields", plan.carried, 15);
  }
  if (plan.local.some(change => change.path === ".mex/config.json" && change.after === null)
    && plan.tracked.some(change => change.path === ".mex/config.json")) {
    console.log("This checkout's untracked .mex/config.json is removed on this machine during local cleanup.");
    console.log("The review branch gets the 0.9 config built from it.");
    console.log("Check .mex/config.json for secrets or other sensitive fields before you share the branch.");
  }
  const here = [
    ...plan.local.map(c => `${c.after === null ? "remove" : "update"} ${c.path}`),
    ...plan.assets.caches.map(cache => `remove old cache ${cache.path} (${cache.bytes.toLocaleString("en-US")} bytes)`),
    ...plan.assets.hook ? ["remove the old MEX commit hook"] : [],
  ];
  list("On this machine", here, 6);
  const skippedObsolete = new Set(plan.issues.filter(issue => issue.code === "OBSOLETE_DOCUMENT_REVIEW").map(issue => issue.path));
  list("Left as they are, unchanged", [...new Set(plan.retained)].filter(path => !skippedObsolete.has(path)));
  if (plan.log) {
    console.log(`The original ${plan.log.path} stays.`);
    if (!plan.log.complete) console.log("Some log rows could not be read, so this preview is not complete.");
    const decisions = plan.log.kinds.decision;
    const logOnly = plan.log.rows - decisions.personal;
    if (decisions.personal) {
      console.log(`${decisions.personal} logged ${decisions.personal === 1 ? "decision becomes a personal note" : "decisions become personal notes"} on this machine.`);
      if (decisions.existing) console.log(`${decisions.existing} of ${decisions.existing === 1 ? "them is" : "them are"} already saved.`);
    } else console.log("No logged decisions become personal notes.");
    if (logOnly) console.log(`${logOnly} ${logOnly === 1 ? "row stays" : "rows stay"} only in the log.`);
  }
  const blockers = plan.issues.filter(issue => issue.blocking);
  if (blockers.length) {
    console.log(`Not ready: ${blockers.length === 1 ? "one thing needs" : `${blockers.length} things need`} you first.`);
    for (const issue of blockers.slice(0, 10)) console.log(`  ${blockerLine(issue)}`);
    if (blockers.length > 10) console.log(`  … and ${blockers.length - 10} more: mex upgrade --json lists them all`);
  }
  const open = plan.issues.filter(issue => !issue.blocking);
  const review = [...new Set(open.filter(issue => issue.code === "ENTRY_NEEDS_REVIEW").map(issue => issue.path))];
  list("Part of these could not become notes; the files stay as they are. Save what still matters with mex note", review);
  const retired = open.filter(issue => issue.code === "RETIRED_COMMAND").map(issue => {
    const where = issue.line ? `${issue.path}:${issue.line}` : issue.path;
    return issue.command ? `${where} names mex ${issue.command}` : where;
  });
  list("Imported notes that name removed MEX commands are withheld pending human review. They are not active", [...new Set(retired)]);
  list("Kept for you to check", open.filter(issue => REVIEW[issue.code]).map(issue => `${issue.path}: ${REVIEW[issue.code]}`));
  if (plan.ready && (plan.diff || plan.personal.length)) console.log(`To apply exactly this: mex upgrade --apply --expect ${plan.revision}\n${plan.tracked.length ? "This commits to a new branch on this machine and pushes nothing. Add --pr to push it and open a pull request." : "This changes files on this machine only and commits nothing."}`);
  else if (plan.ready && plan.upgraded) console.log("Nothing left to do here.");
  const notice = upgradeTeamNotice(plan);
  if (notice) console.log(notice);
}

/** What applying prints. The team sentence is only there once a branch exists to merge. */
export function upgradeResultText(result: {
  personal: number; local: number; commit: string | null; branch: string; files: readonly string[];
  pr?: string; carried?: readonly string[];
}): string {
  // Git won't merge over a local edit, even an identical one. Do not name a
  // destructive checkout of those paths: a later edit can be lost, and a path
  // can be unsafe to paste into a shell.
  const carried = result.carried?.length
    ? `\nIt holds your uncommitted edits to ${result.carried.length === 1 ? "one 0.8 file" : `${result.carried.length} 0.8 files`}:\n${result.carried.map(path => `  ${path}`).join("\n")}\nCompare tracked working files with ${result.branch} (git diff ${result.branch} --) and preserve all user edits you still need. Merge only after those files match what you intend to keep. Check the carried files for secrets or other sensitive fields before you share the branch.`
    : "";
  return `Imported ${result.personal} personal entries and applied ${result.local} local changes.${result.commit ? `\nTracked changes: ${result.branch} (${result.files.length} files).\n${result.pr ?? `Review the branch; push only when ready: git push -u origin ${result.branch}`}` : ""}${carried}${result.commit ? `\n${UPGRADE_TEAM_NOTICE}` : ""}`;
}

export function buildUpgradeCommand(effects: { afterUpgrade?: () => void } = {}): Command {
  return new Command("upgrade").description("Preview the 0.8 upgrade; keep human documents and import their knowledge")
    .option("--apply", "Apply the approved personal/local changes and prepare a separate tracked branch")
    .option("--expect <revision>", "The exact revision printed by the preview")
    .option("--pr", "With --apply or --finish: push the upgrade branch and open its pull request")
    .option("--finish", "Finish an interrupted upgrade from its exact recorded outputs")
    .option("--discard", "Discard pending tracked output; applied personal/local changes stay")
    .option("--json", "Print the full preview or result as JSON")
    .option("--diff", "Show every line of the tracked changes in the preview")
    .action(async opts => {
      try {
        const { runUpgrade, finishUpgrade, discardUpgrade, pendingUpgrade, completedUpgrade } = await import("./run.js");
        const options = { projectPath: process.cwd() };
        if ([opts.apply, opts.finish, opts.discard].filter(Boolean).length > 1 || (opts.pr && !opts.apply && !opts.finish) || (opts.expect && !opts.apply)) throw new KnowledgeError("UPGRADE_OPTIONS", "Choose preview, --apply --expect, --finish, or --discard; --pr requires --apply or --finish.");
        if (opts.discard) {
          const result = await discardUpgrade(options);
          console.log(opts.json ? JSON.stringify({ ok: true, ...result }) : `Discarded pending tracked output for ${result.branch}. Applied personal/local changes stay.${result.branchKept ? " Its committed branch was kept." : ""}`);
          return;
        }
        const waiting = pendingUpgrade(options);
        if (!opts.finish && waiting) throw new KnowledgeError("UPGRADE_IN_PROGRESS", `Upgrade ${waiting.branch} stopped after ${waiting.step}; use --finish or --discard.`);
        const done = completedUpgrade(options);
        if (!opts.finish && done) {
          console.log(opts.json ? JSON.stringify({ ok: true, alreadyUpgraded: true, ...done }) : `This checkout has already been upgraded.${done.commit ? ` Review ${done.pr ?? done.branch}.` : ""}`);
          if (!opts.json) effects.afterUpgrade?.();
          return;
        }
        if (opts.apply || opts.finish) {
          if (opts.apply && !opts.expect) throw new KnowledgeError("PREVIEW_REQUIRED", "Run mex upgrade, then pass --apply --expect <revision>.");
          const result = opts.finish ? await finishUpgrade(options, { pr: opts.pr }) : await runUpgrade(options, opts.expect, { pr: opts.pr });
          console.log(opts.json ? JSON.stringify({ ok: true, applied: true, ...result }) : upgradeResultText(result));
          if (!opts.json) effects.afterUpgrade?.();
          return;
        }
        const { prepareUpgrade } = await import("./plan.js");
        const { stampEditRevision } = await import("../knowledge/edit-revision.js");
        const now = new Date();
        const plan = prepareUpgrade(options, now);
        const shown = { ...plan, revision: stampEditRevision(now, plan.revision) };
        if (opts.json) console.log(JSON.stringify({ ok: true, applied: false, ...shown }));
        else printPreview(shown, !!opts.diff);
      } catch (error) {
        const code = error instanceof KnowledgeError ? error.code : "UPGRADE_UNAVAILABLE";
        const message = error instanceof KnowledgeError ? error.message : "The upgrade could not finish; existing files and any recovery record were kept for review.";
        if (opts.json) console.log(JSON.stringify({ ok: false, error: { code, message } })); else console.error(message);
        process.exitCode = 1;
      }
    });
}
