import { groupLeftOut } from "../../learn-deeper/harvest/evidence.js";

const pullLimit = /^Analyses ([\d,]+) of the ([\d,]+) pull requests with comments from people \(the newest\); the rest would pass the run's limit\.$/u;
const commitLimit = /^Local history was limited to the newest ([\d,]+) commits\.$/u;
const format = (n: number) => n.toLocaleString("en-US");

function amount(value: string) {
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/u.test(value)) return;
  const n = Number(value.replaceAll(",", ""));
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function gapCause(label: string) {
  if (["Page limits", "Review replies", "Commit history", "Run limit", "Pull requests"].includes(label)) return "limit" as const;
  if (label === "Privacy" || label === "Reverted changes") return "excluded" as const;
  if (["Permissions", "Earlier code", "Unverified changes"].includes(label)) return "unverified" as const;
}

/** Checkpoints deduplicate messages across batches. Adding their privacy or
 * page counts would give a false total. Never send worker errors to the UI. */
export function deepCoverageGaps(raw: unknown, interrupted = false) {
  const gaps = Array.isArray(raw) ? raw : [];
  const rows = new Map<string, string>();
  const pageLimits = new Set<string>();
  const incomplete = new Set<string>();
  const other: string[] = [];
  let unknown = gaps.length > 24;
  if (interrupted) rows.set("Interrupted run", "Temporary sources were cleared after an interruption. Start a new run to check the remaining sources.");
  for (const gap of gaps.slice(0, 24)) {
    if (typeof gap !== "string" || !gap || gap.length > 400) { unknown = true; continue; }
    const pulls = pullLimit.exec(gap);
    const commits = commitLimit.exec(gap);
    const partial = /^GitHub returned an incomplete list of (changed files|review threads|thread replies|comments|reviews|labels)\.$/u.exec(gap);
    if (partial) {
      incomplete.add(partial[1]!);
    } else if (pulls) {
      const read = amount(pulls[1]!);
      const total = amount(pulls[2]!);
      if (read === undefined || total === undefined || read >= total) { unknown = true; continue; }
      const missed = format(total - read);
      rows.set("Pull requests", `This run covered ${format(read)} of ${format(total)} pull ${total === 1 ? "request" : "requests"} before reaching the old limit. Run Deep analysis again to check any of the remaining ${missed} still in the 18-month window.`);
    } else if (commits || gap === "Local history was limited to the newest commit.") {
      const n = commits ? amount(commits[1]!) : 1;
      if (!n) { unknown = true; continue; }
      const scope = n === 1 ? "commit" : format(n) + " commits";
      rows.set("Commit history", `mex checked only the newest ${scope}. Check the history for older conventions that still apply.`);
    } else if (gap === "Recent merged pull requests could not be read, so process rules keep their last check."
      || gap === "A process rule's check against recent merges could not be saved.") {
      rows.set("Process rules", "mex couldn’t update checks against recent merges. Some checks may be missing or out of date. Compare the rules with recent merges or check GitHub access and run again.");
    } else if (/^Privacy checks withheld \d+ (?:source texts?|code regions?)\b/u.test(gap)) {
      rows.set("Privacy", "mex kept private excerpts out of the analysis. You can review them locally.");
    } else if (gap === "Review threads on changes the team later reverted were left out.") {
      rows.set("Reverted changes", "mex skipped review threads on changes the team later undid.");
    } else if (/^The thread page limit left \d+ review threads unread\.$/u.test(gap)) {
      pageLimits.add("review threads");
    } else if (gap === "Some thread replies exceeded the reply limit.") {
      rows.set("Review replies", "This older run read only the first 4 messages in long threads. Later replies may contain the team’s final decision.");
    } else if (gap === "Some left-side review bases did not match the recorded hunk."
      || gap === "Some left-side review bases could not be recovered.") {
      rows.set("Earlier code", "mex couldn’t match some review comments to the original code. Compare the changes in those pull requests before applying the rules.");
    } else if (gap === "Some discussion comments or reviews exceeded the page limit.") {
      pageLimits.add("comments and reviews");
    } else if (gap === "Some changed paths exceeded the file page limit.") {
      pageLimits.add("changed files");
    } else if (gap === "Some authors' write access could not be verified." || gap === "Some review authors' write access could not be checked."
      || gap === "Some author permissions exceeded the lookup limit.") {
      rows.set("Permissions", "mex couldn’t tell whether some authors had write access to the repo. Check that their suggestions reflect team practice.");
    } else if (/^Analyses the newest [\d,]+ pull requests with comments from people; the rest would pass the run's limit\.$/u.test(gap)
      || gap === "Some pull requests with comments from people were left out; they would pass the run's limit.") {
      rows.set("Pull requests", "The old limit left out some pull requests. Run Deep analysis again to check those still in the 18-month window.");
    } else if (gap.startsWith("Learning left out ") || gap === "The last batch exceeded the approved limit."
      || gap === "Recent decisions did not fit this week's token allowance.") {
      rows.set("Run limit", "The run reached its approved limit. Check for missing conventions in the original reviews and documentation.");
    } else if (gap === "Source access changed. Run mex learn to start it again.") {
      rows.set("Source access", "The repository or its visibility changed during the run. Check your access and start a new run.");
    } else if (gap === "The repository moved." || gap === "The checkout's source repository changed."
      || gap === "The approved Git revision is no longer readable in this checkout.") {
      rows.set("Repository changed", "mex lost access to the original revision or repository. Check the repository and branch, then start a new run.");
    } else if (gap === "This run can't continue. Run mex learn to start it again.") {
      rows.set("Interrupted run", "mex couldn’t continue this run. Start a new run to check the remaining sources.");
    } else if (gap === "Review history requires an authenticated GitHub source.") {
      rows.set("Review history", "mex couldn’t use past reviews. Sign in to GitHub and run again to include them.");
    } else if (gap === "A paid model reply could not be recovered after an interruption.") {
      rows.set("Interrupted run", "Part of the analysis was lost after an interruption. Start a new run to check the missing sources.");
    } else if (gap === "Recent decisions could not be checked." || gap === "Some PR discussions could not be sorted.") {
      rows.set("Discussions", "mex couldn’t check some review discussions. Compare the rules with recent decisions in pull requests.");
    } else if (gap === "Some rule files could not be read for duplicate checks.") {
      rows.set("Duplicate checks", "mex couldn’t compare these rules with every rule file. Check for duplicates in Knowledge.");
    } else if (gap === "Some historical docs were skipped.") {
      rows.set("Documentation", "mex skipped some older documents. Check them for conventions that still apply.");
    } else if (gap === "The learned patterns could not be counted yet.") {
      rows.set("Pattern counts", "The counts for learned patterns may be out of date. Check matching code before relying on them.");
    } else if (gap === "Some folder mirror evidence could not be read." || gap === "Some package notices could not be checked.") {
      rows.set("Project structure", "mex couldn’t confirm every folder or package convention. Check the affected rules against the current project.");
    } else other.push(gap);
  }
  // The CLI formatter echoes unknown and variable messages. All variable
  // templates are handled above. Use only its fixed harvest descriptions.
  for (const { label, text } of groupLeftOut(other)) {
    const items = new Intl.ListFormat("en").format(text.split(" · "));
    if (items.length > 400) { unknown = true; continue; }
    if (label === "Not read") rows.set("Missing sources", `mex skipped ${items}. Check these sources for earlier decisions.`);
    else if (label === "Cut short") rows.set("Partial sources", `mex couldn’t finish reading ${items}. Check the originals for missing details.`);
    else if (label === "Couldn't check") rows.set("Unverified changes", `mex couldn’t confirm ${items}. Compare the rules with the original changes.`);
    else if (label === "Stopped early") rows.set("Run limit", "The run reached a limit on how much history it could read. Check past reviews and commits for missing decisions.");
    else unknown = true;
  }
  if (pageLimits.size) {
    const items = new Intl.ListFormat("en").format([...pageLimits].flatMap(item => item === "comments and reviews" ? ["comments", "reviews"] : [item]));
    rows.set("Page limits", `This older run read only part of some pull requests (${items}). Run Deep analysis again to read the rest.`);
  }
  if (incomplete.size) rows.set("Source availability", `GitHub didn’t return every entry for ${new Intl.ListFormat("en").format(incomplete)}. Check the original discussions for details.`);
  if (unknown || !rows.size) rows.set("Other checks", "Details of some skipped sources or checks weren’t saved. Review the rules before relying on them.");
  return [...rows].sort(([a], [b]) => Number(b === "Pull requests") - Number(a === "Pull requests"))
    .map(([label, detail]) => ({ label, detail, cause: gapCause(label) }));
}
