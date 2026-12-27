/**
 * `mex learn --review`: the full list of the rules a deep analysis run learned. Passing rules are already
 * live as trials. A tick keeps one permanently. The replay shows rules that would have stopped an edit or
 * appeared on a file touch. Bare `mex` doesn't open it: it asks about a few doubtful rules instead
 * (rule-questions.ts), and this list stays available for the newest run, reviewed or not.
 *
 * Only a person at a terminal sees the list. Anyone else gets one line.
 */
import { stripVTControlCharacters } from "node:util";
import type { KnowledgeEntry } from "../knowledge/entry.js";
import { BROAD_LEARNED_REASON, learnedScopeClassifier } from "../knowledge/learned-scope.js";
import { tombstone } from "../knowledge/state.js";
import { openRecord, type RecordWriter } from "../record/index.js";
import { readKey } from "./keys.js";
import type { Rich } from "./rich.js";
import { multiSelect } from "./select.js";
import { practiceLine } from "../learn-deeper/practice.js";
import type { ReviewRow } from "../learn-deeper/pipeline.js";
import { LEARNED_TRIAL_LABEL } from "../learn-deeper/trial-outcomes.js";
import type { WouldFireLine } from "../learn-deeper/would-fire.js";
import { agentName } from "../model-runner/agents.js";
import type { ScreenMode } from "./screen.js";
import { renderNotes } from "./screen.js";

type Print = (line: string) => void;
export interface ReviewListContext {
  root: string;
  projectId: string;
  write: Print;
  rich?: Rich;
  mode: ScreenMode;
  interactive: boolean;
  env: NodeJS.ProcessEnv;
  /** The MEX home; the default location when omitted. */
  home?: string;
  /** Tests: the keys a person would press. */
  keys?: () => Promise<string>;
  /** Tests: the model runner the verify pass uses. */
  model?: typeof import("../model-runner/index.js").runModel;
}

export type ReviewItem = {
  row: ReviewRow;
  entry: KnowledgeEntry;
  raw: string;
};
export interface Pending { jobId: string; items: ReviewItem[] }
type Decision = "keep" | "wait" | "drop";

export async function listLearnedRules(projectPath: string, json = false): Promise<void> {
  const [{ knowledgeProject }, { readNotes }, { isLearnedEntry, parseEntry }] = await Promise.all([
    import("../knowledge/context.js"), import("../knowledge/personal-store.js"), import("../knowledge/entry.js"),
  ]);
  const project = knowledgeProject({ projectPath });
  const broadScope = learnedScopeClassifier({ checkout: project.root, projectId: project.projectId, recordDirectory: project.location.directory });
  const replayEntries: string[] = [];
  const rules = [...readNotes(project.location.home, project.projectId).files.values()].flatMap(raw => {
    try {
      const { mex } = parseEntry(raw);
      if (!isLearnedEntry(mex)) return [];
      const broad = !mex.when?.length && broadScope(mex.scope);
      if (json && !broad && mex.status === "active") replayEntries.push(raw);
      return [{ id: mex.id, status: mex.status, rule: clean(mex.one_line, false), ...(broad ? { deliveryReason: BROAD_LEARNED_REASON } : {}) }];
    } catch { return []; }
  }).sort((a, b) => a.id.localeCompare(b.id));
  if (json) console.log(JSON.stringify({ ok: true, rules, replay: await replayLearned({ root: project.root, env: process.env }, replayEntries) }));
  else if (!rules.length) console.log("No learned rules in this repo yet.");
  else for (const { id, status, rule, deliveryReason } of rules) {
    console.log(`${id}  ${status}  ${rule}`);
    if (deliveryReason) console.log(`  ${deliveryReason}`);
  }
}

/** The newest finished run with learned rules left to settle; with `again`, the newest one even if it was reviewed. */
export async function pending(writer: RecordWriter, projectId: string, again = false): Promise<Pending | undefined> {
  const [{ reviewRows, reviewRowsKey }, { snapshotNotes }, { parseEntry, isLearnedEntry }, { learnedRefused, learnedReviewedKey }] = await Promise.all([
    import("../learn-deeper/pipeline.js"), import("../knowledge/personal-store.js"), import("../knowledge/entry.js"), import("../knowledge/mutations.js")]);
  const jobs = writer.db.prepare(`SELECT id FROM jobs WHERE kind IN ('learn-deeper','learn-deeper-weekly') AND project_id=? AND state IN ('done','done with gaps','failed','cancelled')
    AND EXISTS (SELECT 1 FROM settings WHERE scope=jobs.project_id AND key=? || jobs.id AND value<>'[]')
    AND (? OR NOT EXISTS (SELECT 1 FROM settings WHERE scope=jobs.project_id AND key=? || jobs.id))
    ORDER BY finished_at DESC, id DESC`).all(projectId, reviewRowsKey(""), again ? 1 : 0, learnedReviewedKey("")) as Array<{ id: string }>;
  if (!jobs.length) return undefined;
  const notes = snapshotNotes(writer, projectId).files;
  for (const { id } of jobs) {
    const items: ReviewItem[] = [];
    for (const row of reviewRows(writer, projectId, id)) {
      const raw = notes.get(row.entryId);
      if (!raw || tombstone(writer, projectId, row.entryId)) continue;
      try {
        const entry = parseEntry(raw);
        if (entry.mex.status !== "retired" && isLearnedEntry(entry.mex) && !learnedRefused(writer, projectId, entry, raw)) items.push({ row, entry, raw });
      } catch { /* A malformed file cannot be reviewed. */ }
    }
    if (items.length) return { jobId: id, items };
  }
}

export function clean(text: string, ascii: boolean): string {
  const plain = stripVTControlCharacters(text).replace(/[\t\r\n]/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/ +/gu, " ").trim();
  return ascii ? plain.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^ -~]/gu, "?") : plain;
}

export function wrap(line: string, width: number): string[] {
  const lines: string[] = [];
  while (line.length > width) {
    // Leave room for the continuation indent. Long source links can have no word break.
    const space = line.lastIndexOf(" ", width);
    const at = space > 4 ? space : width;
    lines.push(line.slice(0, at));
    line = "    " + line.slice(at).trimStart();
  }
  lines.push(line);
  return lines;
}

export async function replayLearned(context: Pick<ReviewListContext, "root" | "env">, entries: readonly string[]): Promise<WouldFireLine[]> {
  if (!entries.length) return [];
  try {
    const { pastEdits, wouldFire } = await import("../learn-deeper/would-fire.js");
    return wouldFire(entries, await pastEdits(context.root), context.env);
  } catch { return []; }
}

export function replayLine(item: WouldFireLine, ascii: boolean): string {
  const where = clean(`${item.commit.slice(0, 7)} ${item.path}${item.line ? `:${item.line}` : ""}`, ascii);
  return `Would have ${item.kind === "show" ? "been shown" : "stopped an edit"} at ${where}.${item.trial ? " On trial." : ""}`;
}

function reviewDetails({ entry, row }: ReviewItem, ascii: boolean, rich?: Rich): string[] {
  const claim = clean(entry.mex.one_line, ascii);
  const body = clean(entry.text, ascii);
  const reason = body === claim ? "" : body.startsWith(claim + " ") ? body.slice(claim.length + 1) : body;
  const why = reason || clean(entry.mex.source.label ?? "", ascii)
    || (row.proven ? "Proven on the code." : row.support >= 2 ? "Seen on several PRs." : "Seen on one PR.");
  const fix = clean(entry.mex.fix?.snippet ?? "", ascii);
  const ref = clean(row.link || entry.mex.source.ref, ascii);
  const pr = /\/(?:pull|merge_requests)\/(\d+)(?:[/?#]|$)/u.exec(ref);
  const source = clean(row.label, ascii);
  const evidence = clean(practiceLine(entry.mex.practice), ascii);
  return [
    rich ? rich.dim(`Why: ${rich.codeTint(why)}`) : `Why: ${why}`,
    ...(evidence ? [evidence] : []),
    ...(fix ? [`Fix: ${fix.length > 120 ? fix.slice(0, 117) + "..." : fix}`] : []),
    rich ? `${pr ? rich.link(`PR #${pr[1]}`, ref) : rich.codeTint(ref)}${rich.dim(` · ${source}`)}`
      : `Source: ${pr ? `PR #${pr[1]} · ` : ""}${ref}${source ? ` · ${source}` : ""}`.replace(/·/gu, "-"),
  ];
}

/** A person at a terminal, or a test that supplies the keys. */
export function personAt(context: Pick<ReviewListContext, "interactive" | "keys">): boolean {
  return context.interactive && (!!context.keys || process.stdin.isTTY === true);
}

/** `mex learn --review`: the full list for the newest run with learned rules, even one already reviewed. */
export async function reviewLearned(context: ReviewListContext): Promise<{ kept: number; trials: number; waiting: number; dropped: number } | undefined> {
  const at = context.home ? { home: context.home } : undefined;
  const writer = openRecord(at);
  let list: Pending | undefined;
  const broadScope = learnedScopeClassifier({ checkout: context.root, projectId: context.projectId, recordDirectory: writer.location.directory });
  try { list = await pending(writer, context.projectId, true); } finally { writer.close(); }
  if (!list) {
    for (const line of renderNotes(["No learned rules to review in this repo yet. `mex learn` starts deep analysis."], context.mode)) context.write(line);
    return undefined;
  }
  const width = Math.max(30, Math.min(80, context.mode.width ?? 80));
  const out = (lines: string[]) => {
    for (const line of lines.flatMap(line => wrap(line, width))) context.write(line);
  };
  if (!personAt(context)) {
    for (const line of renderNotes(["The learned rules list needs a person at a terminal: run `mex learn --review` there. `mex rules --learned` prints them."], context.mode)) context.write(line);
    return undefined;
  }
  const trialItems = list.items.filter(({ entry }) => entry.mex.status === "active" && entry.mex.source.label?.startsWith(LEARNED_TRIAL_LABEL));
  const trials = new Set(trialItems);
  // A hand-in marker is not an edit pattern. A repo-wide process rule still
  // belongs with the rules that can load every session.
  const editWhen = (when: { type: string }[] | undefined) => when?.some(item => item.type !== "hand-in") ?? false;
  const broad = new Set(list.items.filter(({ entry }) => !editWhen(entry.mex.when) && broadScope(entry.mex.scope)));
  const items = [...trialItems.filter(item => !broad.has(item)), ...trialItems.filter(item => broad.has(item)),
    ...list.items.filter(item => !trials.has(item))];
  const rich = context.rich;
  const counts = [`${items.length} learned`, trials.size ? `${trials.size} on trial` : "",
    items.length > trials.size ? `${items.length - trials.size} to confirm` : ""].filter(Boolean).join(" · ");
  const title = rich ? rich.section("YOUR TEAM'S RULES", counts) : [`Your team's rules · ${counts}`.replace(/·/gu, "-"), ""];
  const fired = await replayLearned(context, items.filter(item => !broad.has(item)).map(item => item.raw));
  const replay = new Map(fired.map(item => [item.entryId, [replayLine(item, context.mode.ascii)]]));

  const next = context.keys ?? (() => readKey());
  const rewrites = new Map<string, string>(), drops = new Set<string>();
  const canCheck = items.some(item => item.entry.mex.status === "proposed");
  const checkHint = "v check this rule against the code (uses your plan)";
  const summary = trials.size ? "Tick to keep a rule permanently. Unticked trials stay live on Enter."
    : "Tick the rules your agents should get.";
  const guidance = trialItems.some(item => broad.has(item))
    ? [summary, "Some learned rules cover most of the code. Agents get them at the first read or edit of a file they cover."]
    : [summary];
  let dropUnticked = false;
  const selected = await multiSelect(items.map(item => {
    const claim = clean(item.entry.mex.one_line, context.mode.ascii);
    const trial = trials.has(item);
    const details = [...(trial ? [] : reviewDetails(item, context.mode.ascii, rich)),
      ...(!trial && broad.has(item) ? [BROAD_LEARNED_REASON] : []), ...(replay.get(item.row.entryId) ?? []).slice(0, 1)];
    const group = trial ? broad.has(item) ? "Repo-wide trials" : "Scoped trials" : trials.size ? "Other rules" : undefined;
    return { value: item, label: rich?.codeTint(claim) ?? claim, group, details, checked: !trial && item.entry.mex.status === "active" };
  }), {
    rich: rich ?? null,
    title: [...title, ...(rich ? rich.text(guidance) : guidance), ""],
    hint: `↑↓ move · Space tick${trials.size ? " · d drop unticked trials" : ""}${canCheck ? ` · ${checkHint}` : ""} · Enter save`,
    plainHint: `Type a number to tick a rule.${trials.size ? " d marks unticked trials to drop." : ""}${canCheck ? " v then a number checks a rule." : ""} Enter saves.`,
    compact: true,
    onDropUnticked: trials.size ? drop => { dropUnticked = drop; } : undefined,
    ...(context.keys ? { read: next } : {}),
    ...(rich ? {} : { write: text => out(text.trimEnd().split("\n")) }),
    onCheck: canCheck ? async ({ value: item }) => {
      if (item.entry.mex.status !== "proposed") return undefined;
      const result = await verifyOne(context, item.entry, next, out, rewrites);
      if (result === "quit") return null;
      if (result === undefined) return undefined;
      if (result === "drop") drops.add(item.row.entryId);
      else drops.delete(item.row.entryId);
      return result === "keep";
    } : undefined,
  });
  if (!selected) return undefined;

  const [{ finishLearnedReview }, { queueNativeRebuild }] = await Promise.all([
    import("../knowledge/mutations.js"), import("../knowledge/native-queue.js")]);
  const options = { projectPath: context.root, ...(context.home ? { home: context.home } : {}) };
  const reviewed = items.map(item => {
    const id = item.row.entryId;
    let decision: Decision | "trial" = "wait";
    if (selected.includes(item)) decision = "keep";
    else if (trials.has(item)) decision = dropUnticked ? "drop" : "trial";
    else if (drops.has(id)) decision = "drop";
    return { id, raw: item.raw, support: item.row.support, decision, rewrite: rewrites.get(id) };
  });
  let result;
  try { result = finishLearnedReview(list.jobId, context.projectId, reviewed, options, new Date(), { again: true }); }
  catch {
    out(["Could not save the review. Run `mex learn --review` to open it again."]);
    return undefined;
  }
  const { kept, trials: stillOnTrial, waiting: waits, dropped } = result;
  if (kept || dropped) queueNativeRebuild(context.root, { local: true, manual: true });
  const saved = `${kept} kept permanently`;
  const delivery = [stillOnTrial ? `${stillOnTrial} still on trial` : "", waits ? `${waits} waiting` : "",
    dropped ? `${dropped} dropped` : ""].filter(Boolean).map(part => " · " + part).join("");
  const help = "`mex rules --learned` lists them all · `mex expand <id>` shows one with its evidence";
  const ids = selected.map(({ entry }) => {
    const claim = clean(entry.mex.one_line, context.mode.ascii);
    return rich ? `  ${rich.dim(entry.mex.id)}  ${rich.codeTint(claim)}` : `  ${entry.mex.id}  ${claim}`;
  });
  if (rich) {
    for (const line of rich.text([`${rich.paint("ok", "✓")} ${rich.bold(saved)}${rich.dim(delivery)}`, ...ids, rich.commands(help)])) context.write(line);
  } else out([saved + delivery.replace(/·/gu, "-"), ...ids, help.replace(/·/gu, "-")]);
  if (waits || dropped) {
    try {
      const [{ expandTeam }, { sessionsActive }, { reviewBoundaryNotes }, { openRecord }] = await Promise.all([
        import("../knowledge/team.js"), import("../learn-deeper/weekly-schedule.js"), import("../learn-deeper/review-policy.js"), import("../record/index.js")]);
      const shared = reviewed.filter(item => item.decision === "wait" || item.decision === "drop").map(item => item.id).filter(id => {
        try { return !!expandTeam(id, options); } catch { return false; }
      });
      const record = openRecord(context.home ? { home: context.home, projectPath: context.root } : { projectPath: context.root });
      let sessionActive = false;
      try { sessionActive = sessionsActive(record, Date.now()); } finally { record.close(); }
      out(reviewBoundaryNotes(shared, sessionActive));
    } catch { /* The review is already saved. */ }
  }
  return result;
}

/** Queue the check's recommendation alongside the person's other decisions. */
async function verifyOne(context: ReviewListContext, entry: KnowledgeEntry, next: () => Promise<string>,
  out: (lines: string[]) => void, rewrites: Map<string, string>): Promise<Decision | "quit" | undefined> {
  const [{ chooseAgent }, { verifyRule, VERIFY_TIMEOUT_MS }, { runModel, ModelRunError, ModelToolLimitError }, { gateEntry }, { references }] = await Promise.all([
    import("../learn-deeper/offer.js"), import("../learn-deeper/verify.js"), import("../model-runner/index.js"), import("../knowledge/gates.js"), import("../knowledge/references.js")]);
  const agent = chooseAgent(context.projectId);
  if (!agent) { out(["Checking a rule needs an agent's command-line tool, such as Claude Code or Codex."]); return undefined; }
  const claim = clean(entry.mex.one_line, context.mode.ascii);
  out([`Ask ${agentName(agent)} to check "${claim}"?`,
    `One read-only call with evidence from the checkout, up to ${VERIFY_TIMEOUT_MS / 60_000} minutes. It uses your plan.`,
    "Enter checks it. q leaves the review. Any other key cancels the check."]);
  const consent = await next();
  if (consent === "q" || consent === "quit") return "quit";
  if (consent !== "enter") return undefined;
  let answer;
  try { answer = await verifyRule({ claim: entry.mex.one_line, why: entry.text, scope: entry.mex.scope }, context.root, agent, context.model ?? runModel); }
  catch (error) {
    if (error instanceof ModelToolLimitError || error instanceof ModelRunError && error.category === "timeout") {
      out(["The check reached its limit. Any partial answer was discarded."]);
    } else out(["The check couldn't run."]);
    return undefined;
  }
  if (!answer) { out(["The check returned no usable answer."]); return undefined; }
  const where = clean(answer.evidence.slice(0, 3).join(", "), context.mode.ascii);
  const source = references(context.root);
  if (answer.verdict === "keep") {
    try { gateEntry({ ...entry, mex: { ...entry.mex, status: "active" } }, source); }
    catch {
      out([`The check suggested keep (${where}), and the producer gate did not accept the rule. It stays waiting.`]);
      return undefined;
    }
    out([`Suggested decision: keep (${where}). Review it before saving.`]);
    return "keep";
  }
  if (answer.verdict === "drop") {
    out([`Suggested decision: drop (${where}). Saving retires the rule.`]);
    return "drop";
  }
  const suggested = answer.text?.trim();
  if (!suggested) { out([`The check suggested a rewrite (${where}) and gave no wording.`]); return undefined; }
  try {
    const text = suggested.replace(/\s+/gu, " ");
    gateEntry({ ...entry, text, mex: { ...entry.mex, one_line: text.slice(0, 1024), status: "proposed" } }, source);
    rewrites.set(entry.mex.id, text);
  } catch {
    out([`The check suggested a rewrite (${where}), and the producer gate did not accept that wording.`]);
    return undefined;
  }
  out([`Suggested wording is staged (${where}). Saving keeps it waiting until you tick it.`]);
  return "wait";
}

/** `mex learn --review` from the command line: the full list for a person at a terminal, a hint for anyone else. */
export async function runLearnReview(projectPath = process.cwd(), env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const [{ knowledgeProject }, { detectCaller }, { screenMode }, { Rich, RICH_MIN_COLUMNS }] = await Promise.all([
    import("../knowledge/context.js"), import("./caller.js"), import("./screen.js"), import("./rich.js")]);
  const project = knowledgeProject({ projectPath });
  const mode = screenMode({ env });
  const person = detectCaller({ env }) === "person";
  const rich = person && mode.color && !mode.ascii && (mode.width ?? 0) >= RICH_MIN_COLUMNS ? new Rich(env, Math.min(mode.width ?? 100, 110)) : undefined;
  await reviewLearned({ root: project.root, projectId: project.projectId, write: line => console.log(line), rich, mode, interactive: person, env });
}
