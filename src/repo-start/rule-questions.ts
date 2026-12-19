/**
 * Bare `mex` after a deep analysis run (or a weekly one) finishes. The rules MEX is sure of are already
 * live, so they are recorded with no list and no keys: one "Team rules" row says how many. At most five
 * doubtful rules per run are ever asked, with the same question screen as the setup questions, and the
 * rest stay off. Setup questions and rule questions share one budget of five per `mex`; chosen questions
 * that don't fit wait for the next `mex` in a terminal. `mex learn --review` keeps the full list.
 *
 * Only a person at a terminal is asked. Anyone else gets the row, and one note while questions wait.
 */
import { basename } from "node:path";
import { openRecord } from "../record/index.js";
import { LEARNED_TRIAL_LABEL } from "../learn-deeper/trial-outcomes.js";
import type { LearnedQuestions, LearnedReviewDecision } from "../knowledge/mutations.js";
import { MAX_QUESTIONS } from "./questions/gaps.js";
import { clean, pending, personAt, replayLearned, replayLine, type ReviewItem, type ReviewListContext } from "./review-list.js";
import type { WouldFireLine } from "../learn-deeper/would-fire.js";
import { renderFindings, type Finding } from "./screen.js";

/** Doubtful rules asked about per run, ever: the same five as the setup questions. */
export const RULE_QUESTIONS = MAX_QUESTIONS;

export interface SettleContext extends ReviewListContext {
  /** Setup questions already shown in this `mex`, skipped ones included. */
  shown?: number;
}
export interface SettleResult {
  /** Learned rules of the run live for agents now: trials and kept ones. */
  live: number;
  kept: number;
  dropped: number;
  /** Rule questions that wait for the next `mex` in a terminal. */
  waiting: number;
  replay?: WouldFireLine[];
  /** For agents and scripts: the one line saying questions wait. */
  note?: string;
}

const isTrial = ({ entry }: ReviewItem) => entry.mex.status === "active" && !!entry.mex.source.label?.startsWith(LEARNED_TRIAL_LABEL);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Most evidence first: proven on the code, strong signal, more reviewers, more PRs, a review comment that says it. */
export function rankDoubtful(items: readonly ReviewItem[]): ReviewItem[] {
  const score = ({ row, entry }: ReviewItem) => [Number(row.proven), Number(row.signal === "strong"), row.reviewers || 0,
    row.support || 0, Number(!!entry.mex.source.quote), Number(row.route !== "procedure")];
  return items.map((item, index) => ({ item, index, score: score(item) })).sort((a, b) => {
    for (let i = 0; i < a.score.length; i++) if (a.score[i] !== b.score[i]) return b.score[i]! - a.score[i]!;
    return a.index - b.index;
  }).map(({ item }) => item);
}

/** One plain line on why MEX left the rule off, from what the run stored. */
export function whyUnsure({ row, entry }: ReviewItem): string {
  if (row.route === "procedure") return "Worked out from files that change together; nobody wrote it down.";
  if (!entry.mex.source.quote) {
    return entry.mex.source.type === "docs" ? "The docs don't say this in so many words." : "No review comment says this in so many words.";
  }
  if (!row.proven && row.support <= 1) return "It came up on only one pull request.";
  return "MEX couldn't confirm it on its own, so it stays off until you say.";
}

/** Where the rule came from: "From 1 review: PR #4951". */
export function whereFrom({ row, entry }: ReviewItem, ascii: boolean): string {
  const n = Math.max(1, row.support || 0);
  if (row.route === "procedure") return `From ${plural(n, "commit", "commits")}`;
  const ref = clean(row.link || entry.mex.source.ref, ascii);
  if (entry.mex.source.type === "docs") return `From ${ref}`;
  const pr = /\/(?:pull|merge_requests)\/(\d+)(?:[/?#]|$)/u.exec(ref);
  const where = pr ? `PR #${pr[1]}` : ref;
  if (n === 1) return `From 1 review: ${where}`;
  return `From ${n} PRs${row.reviewers > 1 ? `, ${row.reviewers} reviewers` : ""}, including ${where}`;
}

function parseQuestions(value: string | undefined | null): LearnedQuestions | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as LearnedQuestions;
    const strings = (list: unknown) => Array.isArray(list) && list.every(item => typeof item === "string");
    return strings(parsed.chosen) && strings(parsed.asked) ? { chosen: parsed.chosen, asked: parsed.asked } : undefined;
  } catch { return undefined; }
}

/**
 * Record the newest finished run's learned rules: the ones it is sure of stay live, at most five doubtful
 * ones are asked (within what this `mex` has left of its five questions), and the others stay off.
 */
export async function settleLearned(context: SettleContext): Promise<SettleResult | undefined> {
  const [{ finishLearnedReview, learnedQuestionsKey, learnedWaitingKey }, { queueNativeRebuild }] = await Promise.all([
    import("../knowledge/mutations.js"), import("../knowledge/native-queue.js")]);
  const project = context.projectId;
  const writer = openRecord(context.home ? { home: context.home } : undefined);
  let list, stored: LearnedQuestions | undefined, leftBefore = new Set<string>();
  try {
    list = await pending(writer, project);
    if (list) {
      stored = parseQuestions(writer.setting(project, learnedQuestionsKey(list.jobId)));
      leftBefore = new Set(list.items.filter(item => writer.setting(project, learnedWaitingKey(item.row.entryId))).map(item => item.row.entryId));
    }
  } finally { writer.close(); }
  if (!list) return undefined;
  const { jobId, items } = list;
  const options = { projectPath: context.root, ...(context.home ? { home: context.home } : {}) };
  const decide = (item: ReviewItem, decision: LearnedReviewDecision["decision"]): LearnedReviewDecision =>
    ({ id: item.row.entryId, raw: item.raw, support: item.row.support, decision });
  const save = (decisions: LearnedReviewDecision[], questions: LearnedQuestions, done: boolean) =>
    finishLearnedReview(jobId, project, decisions, options, new Date(), { questions, done });
  const ascii = context.mode.ascii;
  const dot = ascii ? "-" : "·";

  let state = stored;
  if (!state) {
    // First time this run is seen: the sure rules stay as they are, exactly as Enter left them on the
    // old list, and the doubtful ones beyond the chosen five stay off and are never asked.
    const doubtful = items.filter(item => item.entry.mex.status === "proposed");
    // A rule the person already left off in an earlier run is not asked again.
    const chosen = rankDoubtful(doubtful.filter(item => !leftBefore.has(item.row.entryId))).slice(0, RULE_QUESTIONS).map(item => item.row.entryId);
    const decisions = items.flatMap(item => item.entry.mex.status === "active" ? [decide(item, isTrial(item) ? "trial" : "keep")]
      : chosen.includes(item.row.entryId) ? [] : [decide(item, "wait")]);
    state = { chosen, asked: [] };
    try { save(decisions, state, chosen.length === 0); }
    catch {
      for (const line of renderFindings([{ state: "attention", text: "Team rules: the learned rules changed while MEX saved them. Run mex again." }], context.mode)) context.write(line);
      return undefined;
    }
  }

  const byId = new Map(items.map(item => [item.row.entryId, item]));
  const asked = new Set(state.asked);
  // A chosen rule that changed or went away since counts as asked.
  const remaining = state.chosen.filter(id => !asked.has(id) && byId.get(id)?.entry.mex.status === "proposed").map(id => byId.get(id)!);
  const askedNow = (ids: Set<string>) => state.chosen.filter(id => ids.has(id) || !remaining.some(item => item.row.entryId === id));
  if (!remaining.length && stored) {
    try { save([], { chosen: state.chosen, asked: askedNow(asked) }, true); } catch { /* the next mex tries again */ }
  }
  const live = items.filter(item => item.entry.mex.status === "active").length;
  const off = items.filter(item => item.entry.mex.status === "proposed").length - remaining.length;
  const person = personAt(context);
  const now = person ? remaining.slice(0, Math.max(0, MAX_QUESTIONS - (context.shown ?? 0))) : [];
  const later = remaining.length - now.length;

  const name = basename(context.root);
  const rich = context.rich;
  const parts = [live ? `${live} learned from ${name}'s reviews, live for your agents` : `nothing learned from ${name}'s reviews is live yet`,
    ...(now.length ? [`${now.length} ${now.length === 1 ? "needs" : "need"} your answer`] : []),
    ...(later ? [person ? `${later} more at your next mex` : `${later} ${later === 1 ? "needs" : "need"} your answer`] : []),
    // "more" only right after the live count; after the questions it would read as more questions.
    ...(off ? [`${off} ${live && !remaining.length ? "more " : ""}left off`] : [])];
  const help = "mex learn --review lists them";
  const replay = stored ? [] : await replayLearned(context, items.filter(item => isTrial(item) || now.includes(item)).map(item => item.raw));
  const details = [...(person ? replay : []).map(item => {
    const rule = byId.get(item.entryId);
    const claim = rule ? clean(rule.entry.mex.one_line, ascii) : item.entryId;
    return `${claim} ${replayLine(item, ascii)}`;
  }), rich?.dim(help) ?? help];
  const row: Finding[] = [{ state: live ? "ok" : "background", text: `Team rules: ${parts.join(` ${dot} `)}`, details }];
  for (const line of rich ? rich.rows(row) : renderFindings(row, context.mode)) context.write(line);
  const result: SettleResult = { live, kept: 0, dropped: 0, waiting: later, ...(replay.length ? { replay } : {}) };
  if (!person) {
    if (later) result.note = `${later === 1 ? "1 rule question waits" : `${later} rule questions wait`} for you: run \`mex\` in a terminal.`;
    return result;
  }
  if (!now.length) return result;

  const [{ terminalAsker, questionTitle }] = await Promise.all([import("./deeper-steps.js")]);
  const write = context.write;
  const count = now.length === 1 ? "1 QUICK QUESTION" : `${now.length} QUICK QUESTIONS`;
  const about = "about rules MEX isn't sure of";
  if (rich) for (const line of rich.section(count, about)) write(line);
  else write(`${count.toLowerCase()} ${about}`);
  const ask = terminalAsker({ write, rich, mode: context.mode, ...(context.keys ? { read: context.keys } : {}) });
  let skippedRestAt: number | undefined;
  for (const [index, item] of now.entries()) {
    const question = {
      title: clean(item.entry.mex.one_line, ascii), question: "",
      details: [whyUnsure(item), whereFrom(item, ascii)],
      choices: [{ key: "keep", label: `Keep it ${ascii ? "-" : "—"} your agents get it` }, { key: "drop", label: "Drop it" }],
      // Enter keeps it, as the person was told; nothing is marked "suggested" for a rule MEX doubts.
      start: "keep",
    };
    const reply = skippedRestAt !== undefined ? "skip" : await ask(question, index, now.length);
    if (reply === "skip-all") skippedRestAt = index;
    const decision = reply === "keep" ? "keep" : reply === "drop" ? "drop" : "wait";
    const next = new Set(asked).add(item.row.entryId);
    const done = remaining.every(left => next.has(left.row.entryId));
    let shownAs: "ok" | "attention" | "skipped" = decision === "wait" ? "skipped" : "ok";
    let text = decision === "keep" ? `Kept ${dot} your agents get it` : decision === "drop" ? "Dropped"
      : skippedRestAt === index ? "skipped the rest" : `Skipped ${dot} stays off, not asked again`;
    try {
      const saved = save([decide(item, decision)], { chosen: state.chosen, asked: askedNow(next) }, done);
      asked.add(item.row.entryId);
      result.kept += saved.kept;
      result.dropped += saved.dropped;
    } catch {
      shownAs = "attention";
      text = "Not saved: the rule changed meanwhile. mex learn --review lists it.";
    }
    if (skippedRestAt !== undefined && index > skippedRestAt) continue;
    if (rich) {
      write(questionTitle(question, index, now.length, rich));
      write(`      ${rich.answered(shownAs, rich.codeTint(text))}`);
    } else for (const line of renderFindings([{ state: shownAs === "skipped" ? "background" : shownAs, text }], context.mode)) write(line);
    write("");
  }
  result.live += result.kept;
  if (result.kept || result.dropped) queueNativeRebuild(context.root, { local: true, manual: true });
  return result;
}
