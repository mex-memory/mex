import { createInterface } from "node:readline/promises";
import { KnowledgeError } from "./contract.js";
import { closeHandoff, draftHandoff, draftRevision, previewCloseHandoff, writeHandoff, type HandoffDraft } from "./handoff.js";
import { checkHandoffRevision, handoffIgnored } from "./handoff-store.js";

export interface HandoffOptions { to?: string; yes?: boolean; dryRun?: boolean; branch?: string; expect?: string; json?: boolean; projectPath?: string; }

function preview(draft: HandoffDraft): string {
  const lines = [`${draft.replaces ? "Replaces" : "Writes"} ${draft.path}:`, "", ...draft.content.trimEnd().split("\n").map(l => `  ${l}`)];
  if (draft.held.length) {
    lines.push("", "Left out:");
    for (const h of draft.held) lines.push(`  ${h.line}  (${h.reason})`);
  }
  if (draft.uncommitted.length) lines.push("", `${draft.uncommitted.length} uncommitted file${draft.uncommitted.length === 1 ? "" : "s"} won't reach your teammate unless you commit ${draft.uncommitted.length === 1 ? "it" : "them"} too.`);
  return lines.join("\n");
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(?:es)?$/iu.test((await rl.question(question)).trim()); } finally { rl.close(); }
}

/** Returns the exit code. */
export async function runHandoff(words: string[], opts: HandoffOptions): Promise<number> {
  const options = { projectPath: opts.projectPath ?? process.cwd() };
  // Even an empty --expect pins the run; it is refused as invalid.
  if (opts.expect !== undefined) checkHandoffRevision(opts.expect);
  if (words[0] === "done") {
    // A mistyped close must never fall through and replace the handoff.
    if (words.length > 1) throw new KnowledgeError("INVALID_INPUT", "`mex handoff done` takes no extra arguments. To close another branch's handoff, use `mex handoff done --branch <name>`.");
    if (opts.to !== undefined) throw new KnowledgeError("INVALID_INPUT", "--to only applies when writing a handoff; drop it to run `mex handoff done`.");
    if (opts.dryRun) {
      const planned = previewCloseHandoff(options, opts.branch, opts.expect);
      if (opts.json) console.log(JSON.stringify({ ok: true, dryRun: true, removed: false, ...planned }));
      else {
        if (!planned.wouldRemove) console.log(`No handoff for ${planned.branch} at ${planned.path}. Nothing to remove; nothing would change.`);
        else console.log(`Would remove the handoff for ${planned.branch}: ${planned.path}.${planned.tracked ? " If you close it, you would need to commit the deletion with your next commit." : ""} Dry run: nothing changed.`);
        console.log(`To guard a later run with this revision, repeat the command without --dry-run and add --expect ${planned.revision}`);
      }
      return 0;
    }
    const closed = closeHandoff(options, opts.branch, opts.expect);
    if (opts.json) console.log(JSON.stringify({ ok: true, ...closed }));
    else if (!closed.removed) console.log(`No handoff for ${closed.branch} here.`);
    else console.log(`Closed the handoff for ${closed.branch}: removed ${closed.path}.${closed.tracked ? " Commit the deletion with your next commit." : ""}`);
    return 0;
  }
  if (opts.branch !== undefined) throw new KnowledgeError("INVALID_INPUT", "--branch only applies to `mex handoff done`. A new handoff always belongs to the current branch.");
  const draft = draftHandoff({ line: words.length ? words.join(" ") : undefined, to: opts.to }, options);
  // A stale revision is refused here, before any prompt or preview.
  const revision = opts.dryRun || opts.expect !== undefined ? draftRevision(draft, opts.expect) : undefined;
  const write = !opts.dryRun && (opts.yes || (!opts.json && process.stdin.isTTY && process.stdout.isTTY && await (async () => {
    console.log(preview(draft));
    return confirm("\nWrite it? [y/N] ");
  })()));
  if (!write) {
    if (opts.json) console.log(JSON.stringify({ ok: true, written: false, branch: draft.branch, path: draft.path, content: draft.content, held: draft.held, uncommitted: draft.uncommitted.length, replaces: draft.replaces, ...(opts.dryRun ? { revision } : {}) }));
    else {
      if (opts.dryRun || !process.stdin.isTTY || !process.stdout.isTTY) console.log(preview(draft));
      console.log(opts.dryRun || process.stdin.isTTY ? "\nNothing written." : "\nNothing written. Run `mex handoff --yes` with the same words to write it.");
      if (opts.dryRun) console.log(`To write exactly this revision later, repeat the command without --dry-run and add --yes --expect ${revision}`);
    }
    return 0;
  }
  writeHandoff(draft, opts.expect);
  if (opts.json) console.log(JSON.stringify({ ok: true, written: true, branch: draft.branch, path: draft.path, content: draft.content, held: draft.held, uncommitted: draft.uncommitted.length, replaces: draft.replaces }));
  else {
    if (opts.yes) console.log(preview(draft));
    // A person's own ignore rules may hide .mex/; then a plain git add refuses the file.
    const ignored = handoffIgnored(draft.root, draft.path);
    // Branch names may hold shell syntax, so the example commit message is fixed.
    console.log(`\nWrote ${draft.path}. Commit it with the branch, for example by running this from the repository root:\n  git add ${ignored ? "-f " : ""}${draft.path} && git commit -m "Hand off branch"\nMEX never pushes. The next agent session on ${draft.branch} gets it once.`);
  }
  return 0;
}
