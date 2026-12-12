import { Command } from "commander";
import { KnowledgeError } from "../knowledge/entry.js";
import type { ReviewAction } from "./actions.js";
import type { RulePreview } from "./preview.js";

export function buildReviewCommand(): Command {
  const command = new Command("review").description("Review rules that need your decision")
    .option("--json", "Print the visible queue as JSON")
    .action(async opts => run(opts.json, async () => {
      const { reviewQueue } = await import("./queue.js"), result = reviewQueue({ projectPath: process.cwd() });
      const { rulePreviews } = await import("./preview.js"), previews = rulePreviews(process.cwd());
      // JSON shows the diffs but never records that a person saw them.
      if (opts.json) { console.log(JSON.stringify({ ok: true, ...result, previews: previews.map(({ hash: _hash, ...preview }) => preview) })); return; }
      await showPreviews(previews);
      if (!result.items.length) { if (!previews.length) console.log("No rules waiting for Review."); return; }
      for (const [index, card] of result.items.entries()) {
        if (card.upkeep) {
          const action = card.upkeep === "noise" ? `\nRestore: mex review restore ${card.entry.mex.id}`
            : card.upkeep === "age" ? `\nVerify: mex review verify ${card.entry.mex.id}` : "";
          console.log(`${index + 1}. ${card.entry.mex.one_line}\n${card.reason}${action}\n`);
          continue;
        }
        if (card.conflictsWith) {
          console.log(`${index + 1}. ${card.entry.text}\nContradicts ${card.conflictsWith.join(", ")}.\nKeep current: mex review keep ${card.id}\nUse proposal: mex review use ${card.id}\n`);
          continue;
        }
        console.log(`${index + 1}. ${card.entry.text}\nAsking because ${card.reason.replace(/\.$/u, "")}.\n${card.checkedByModel ? "Checked by model.\n" : ""}Share: mex review share ${card.id}\nKeep for me: mex review keep ${card.id}\nEdit: mex review edit ${card.id} "corrected rule"\n`);
      }
      if (result.hidden) console.log(`${result.hidden} more will appear as these cards leave Review.`);
    }));
  for (const action of ["share", "keep", "edit", "use"] as const) {
    const child = command.command(action).description(action === "share" ? "Preview sharing a rule in this working tree" : action === "keep" ? "Keep a claim personal and never ask again" : action === "use" ? "Use a proposed rule in a contradiction" : "Save a corrected rule personally")
      .argument("<card>", "Visible card id or number (1-5)");
    if (action === "edit") child.argument("<text>", "Corrected rule in plain words");
    child.option("--apply", "Apply this exact preview").option("--expect <revision>", "Revision printed by the preview").option("--json", "Print the preview or result as JSON");
    const perform = async (card: string, text: string | undefined, opts: { json?: boolean; apply?: boolean; expect?: string }) => {
      opts = { ...opts, json: child.optsWithGlobals().json };
      return run(opts.json, async () => {
      const { reviewAction } = await import("./actions.js");
      const result = await reviewAction(card, action as ReviewAction, { projectPath: process.cwd() }, { text, apply: opts.apply, expect: opts.expect });
      if (result.applied && action !== "share") (await import("../knowledge/native-queue.js")).queueNativeRebuild(process.cwd(), { manual: true });
      if (opts.json) console.log(JSON.stringify({ ok: true, ...result }));
      else if (result.applied) console.log(action === "share" ? "Shared in this working tree. Include the diff in your next commit." : action === "keep" ? result.preview.conflict ? "Kept the current entries." : "Kept for you. This claim will not return to Review." : action === "use" ? "Saved the proposal personally." : "Saved personally. Its checks must be recorded before sharing.");
      else console.log(`${result.preview.message}\n${result.preview.diff}\nRepeat with --apply --expect ${result.preview.revision}`);
      });
    };
    if (action === "edit") child.action((card, text, opts) => perform(card, text, opts));
    else child.action((card, opts) => perform(card, undefined, opts));
  }
  for (const action of ["restore", "verify"] as const) {
    command.command(action).description(action === "restore" ? "Restore a learned rule's speed bump" : "Confirm a learned rule still holds")
      .argument("<id>", "Stable entry id")
      .action(async (id: string, _opts, child: Command) => {
        const { json } = child.optsWithGlobals();
        await run(json, async () => {
          const { upkeepAction } = await import("../knowledge/upkeep.js");
          upkeepAction(action, id, { projectPath: process.cwd() });
          if (json) console.log(JSON.stringify({ ok: true, id }));
          else console.log(action === "restore" ? "Restored the speed bump and restarted its count." : "Recorded your verification.");
        });
      });
  }
  return command;
}
async function showPreviews(previews: RulePreview[]): Promise<void> {
  if (!previews.length) return;
  const { canRecordPreview, recordPreviewSeen } = await import("./preview.js");
  const person = canRecordPreview(false);
  const { askYesNo } = await import("../repo-start/command.js");
  for (const preview of previews) {
    console.log(`Rule update proposed in a ${preview.agent === "codex" ? "Codex" : "Claude Code"} session:\n${preview.text.trimEnd()}\n`);
    if (!person) { console.log("Only you can let it go ahead: run mex review in your own terminal.\n"); continue; }
    if (!await askYesNo(["Let MEX make exactly this change? [y/N]"], line => console.log(line))) { console.log("Nothing changed.\n"); continue; }
    console.log(`${recordPreviewSeen(process.cwd(), preview).message}\n`);
  }
}
async function run(json: boolean | undefined, action: () => Promise<void>): Promise<void> {
  try { await action(); }
  catch (error) {
    const known = error instanceof KnowledgeError;
    const detail = { code: known ? error.code : "REVIEW_UNAVAILABLE", message: known ? error.message : "Review could not be read or updated." };
    if (json) console.log(JSON.stringify({ ok: false, error: detail })); else console.error(detail.message);
    process.exitCode = 1;
  }
}
