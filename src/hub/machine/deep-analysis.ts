import { MachineDeepRunSchema, type MachineDeepRun } from "@mex/hub-contracts/machine";
import { DEEP_STAGES, activityKey, displayDeepText, displayDeepTitle, readDeepRules, type DeepActivity, type DeepOutcome, type DeepRule } from "../../learn-deeper/activity.js";
import { safePath } from "../../learn-deeper/harvest/evidence.js";
import { deepQueueAhead } from "../../learn-deeper/job.js";
import { learnedRefusalKey } from "../../knowledge/mutations.js";
import { learnedTrialKey, reviewRowsKey, type ReviewRow } from "../../learn-deeper/pipeline.js";
import { deepCoverageGaps } from "./deep-gaps.js";
import { ASK_LIMIT, LEARN_KIND } from "../../learn-deeper/plan.js";
import { readUsageLimit } from "../../learn-deeper/usage-limit.js";
import { CEILING_WAIT } from "../../model-runner/consent.js";
import { openRecordReadOnly, type RecordReader } from "../../record/index.js";
import { MAX_SAME_FAILURES, projectName, type JobRow } from "../../record/jobs.js";
import type { LocationOptions } from "../../record/location.js";
import { waitClearsAt } from "../../record/wait-hold.js";
import { readStore } from "./read.js";
import type { WouldFireLine } from "../../learn-deeper/would-fire.js";

export const OPENED_DEEP_COMPLETION = "learning.deep.home.opened.";

function decode<T>(raw: string | null | undefined): Partial<T> {
  try { return JSON.parse(raw ?? "{}") ?? {}; } catch { return {}; }
}

export function deepProgress(activity: Partial<DeepActivity>): MachineDeepRun["progress"] {
  const count = activity.reading ?? activity;
  const { done, total, unit } = count;
  if (unit !== "pull requests" && unit !== "sources" && unit !== "batches") return;
  if (!Number.isSafeInteger(done) || done! < 0) return;
  return { unit, done: done!, total: Number.isSafeInteger(total) && total! >= done! ? total : undefined };
}

export function deepActivity(reader: Pick<RecordReader, "setting">, repoId: string, id: string) {
  return decode<DeepActivity>(reader.setting(repoId, activityKey(id)));
}

export function deepFailure(reason: string | null): string {
  if (!reason) return "Deep analysis couldn’t finish.";
  if (/space left|disk full|SQLITE_FULL/iu.test(reason)) return "There isn’t enough disk space to finish.";
  if (/busy|locked/iu.test(reason)) return "mex couldn’t save the last batch.";
  if (/model (?:command|result|prompt)/iu.test(reason)) {
    return /time limit/iu.test(reason) ? "The selected agent took too long to answer." : "The selected agent couldn’t finish the batch.";
  }
  if (/source host|github|gitlab/iu.test(reason)) return "mex couldn’t finish reading the source history.";
  return "mex couldn’t finish checking or saving the last batch.";
}

export function deepWaiting(reader: Pick<RecordReader, "get" | "all" | "setting">, row: JobRow, activity: Partial<DeepActivity>): MachineDeepRun["wait"] {
  if (row.state === "queued" && !row.request) {
    const first = deepQueueAhead(reader, row);
    if (first) {
      const plan = decode<{ origin: { slug: string } }>(first.params);
      const name = displayDeepText(plan.origin?.slug, 180) ?? displayDeepText(projectName(first.root_path)) ?? "the earlier repo";
      const position = reader.get<{ n: number }>(`SELECT count(*) AS n FROM jobs
        WHERE kind=? AND state IN ('running','queued') AND (state='running' OR rowid<=(SELECT rowid FROM jobs WHERE id=?))`, LEARN_KIND, row.id)?.n;
      return { reason: "Another repo is first in line.", ahead: { name }, position };
    }
    if (decode<{ waitForSetup: boolean }>(row.params).waitForSetup && reader.get(`SELECT 1 FROM jobs
      WHERE project_id=? AND kind IN ('file-index','code-facts','graph-build')
        AND state IN ('queued','running','waiting','paused') AND created_at<=? LIMIT 1`, row.project_id, row.created_at)) {
      return { reason: "Starts after the code map." };
    }
  }
  if (row.state === "paused") return { reason: "Paused. Your rules are still saved." };
  if (row.state !== "waiting" && !(row.state === "running" && activity.review?.waitingUntil)) return;
  const why = row.reason ?? "";
  const limit = readUsageLimit(row);
  const until = limit?.resetsAt ?? activity.review?.waitingUntil ?? waitClearsAt(row.checkpoint);
  const iso = until && Number.isFinite(new Date(until).getTime()) ? new Date(until).toISOString() : undefined;
  if (why === CEILING_WAIT) return { reason: "This run reached its approved limit. It needs your approval in the terminal to continue." };
  if (limit || /limit.*reset/iu.test(why) || activity.review?.waitingUntil) {
    return { reason: limit?.reportedTime && !iso ? `Limit reached. Resets ${limit.reportedTime}.` : "Limit reached.", until: iso };
  }
  if (/sign in.*github|sign in.*source/iu.test(why)) return { reason: "Sign in to GitHub so mex can finish reading reviews." };
  if (/sign in/iu.test(why)) return { reason: "Sign in to the selected agent to continue." };
  if (/could not be reached|offline/iu.test(why)) return { reason: "Offline. Deep analysis continues when the connection returns." };
  if (/sessions to go idle/iu.test(why)) return { reason: "Waiting while you’re coding. Starts once you haven’t had a session for 10 minutes." };
  if (/weekly refresh is off/iu.test(why)) return { reason: "Weekly refresh is off for this repo. Turn it on to continue." };
  if (/installed check evaluator/iu.test(why)) return { reason: "Update mex to finish checking rules." };
  if (/off here/iu.test(why)) return { reason: "mex is off here. Turn it on to continue." };
  if (row.request === "cancel") return { reason: "Couldn’t finish removing the rules. mex will try again." };
  return { reason: "mex is waiting to continue.", until: iso };
}

interface ReportCheckpoint {
  recovered: number;
  outcome: DeepOutcome;
  gaps: unknown;
  rawPurged: boolean;
  finish: boolean;
  wouldFire: WouldFireLine[];
  v2: { counts?: unknown };
}

const isEntry = (value: unknown): value is string => typeof value === "string" && /^mx_[a-z0-9]{6,64}$/u.test(value);
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function recentRules(reader: RecordReader, repoId: string, id: string, finished: boolean) {
  // The feed interleaves candidates with published rules. Complete it from
  // the newest saved review page, without loading its unbounded overflow.
  const key = reviewRowsKey(id);
  const saved = reader.get<{ value: string | null }>(
    "SELECT CASE WHEN length(value)<=512000 THEN value END AS value FROM settings WHERE scope=? AND key=?", repoId, key);
  const published = new Map<string, DeepRule>();
  let incomplete = false;
  if (saved) {
    const rows = decode<ReviewRow[]>(saved.value);
    if (Array.isArray(rows)) {
      incomplete = rows.length > 200;
      for (const row of rows.slice(finished ? -200 : -60).reverse()) {
        const text = displayDeepText(row?.claim);
        const status = row?.status === "active" ? "trial" : row?.status === "proposed" ? "question"
          : row?.status === "retired" ? "dropped" : undefined;
        if (!text || !status || !isEntry(row?.entryId)) { incomplete = true; continue; }
        const entryId = row.entryId;
        if (!published.has(entryId)) published.set(entryId, { id: entryId, entryId, text, status });
      }
    } else incomplete = true;
  }

  const rules: DeepRule[] = [];
  const seen = new Set<string>();
  const entries = new Set<string>();
  for (const row of readDeepRules(reader, repoId, id)) {
    if (seen.has(row.id) || (finished && row.status === "checking")) continue;
    const entryId = isEntry(row.entryId) ? row.entryId : isEntry(row.id) ? row.id : undefined;
    if (entryId && entries.has(entryId)) continue;
    const text = displayDeepText(row.text);
    if (!text) continue;
    seen.add(row.id);
    if (entryId) entries.add(entryId);
    // Only generated IDs leave the store. Older feeds may use arbitrary keys.
    const generated = /^sha256:[a-f0-9]{64}$/u.test(row.id) || isEntry(row.id);
    const ruleId = generated ? row.id : entryId ?? "candidate-" + rules.length;
    const reason = generated && (row.status === "dropped" || row.status === "question") ? displayDeepText(row.reason) : undefined;
    const stored = entryId && published.get(entryId);
    rules.push(stored || { id: ruleId, entryId, text, status: row.status, reason });
  }
  for (const [entryId, rule] of published) if (!entries.has(entryId)) rules.push(rule);
  return { rules: finished ? rules : rules.slice(0, 60), incomplete };
}

// A run's saved review rows are historical. Keep its original counters, but
// stop asking about entries since accepted, edited, declined or retired.
function pendingRules(reader: RecordReader, project: string, rules: DeepRule[]) {
  const receiptKeys = (id: string) => [learnedTrialKey(id), learnedRefusalKey(id), "knowledge.retired." + id];
  const keys = rules.flatMap(rule => rule.status === "question" && rule.entryId ? receiptKeys(rule.entryId) : []);
  if (!keys.length) return rules;
  const receipts = new Set(reader.all<{ key: string }>(
    "SELECT key FROM settings WHERE scope=? AND key IN (SELECT value FROM json_each(?))",
    project, JSON.stringify(keys)).map(row => row.key));
  return rules.filter(rule => rule.status !== "question" || !rule.entryId || !receiptKeys(rule.entryId).some(key => receipts.has(key)));
}

// Older checkpoints may only have the counters used to build the final outcome.
function previousTotal(counts: unknown, prefix: string) {
  if (!counts || typeof counts !== "object") return 0;
  let total = 0;
  for (const [key, n] of Object.entries(counts)) if (key.startsWith(prefix)) total += count(n) ?? 0;
  return count(total) ?? 0;
}

function runResults(reader: RecordReader, row: JobRow, checkpoint: Partial<ReportCheckpoint>, rules: DeepRule[], incomplete: boolean) {
  const { outcome, v2 } = checkpoint;
  const sources = count(outcome?.sources) ?? previousTotal(v2?.counts, "harvested.");
  const totalDropped = count(outcome?.dropped) ?? previousTotal(v2?.counts, "gate.drop-");
  const active = rules.filter(rule => rule.status === "trial").length;
  // A conflict question without an entry is not a saved rule.
  const proposed = rules.filter(rule => rule.status === "question" && rule.entryId).length;
  const dropped = rules.filter(rule => rule.status === "dropped").length;
  const trials = Math.max(active, count(outcome?.keptAutomatically) ?? 0);
  const questions = Math.max(proposed, count(outcome?.toConfirm) ?? 0);
  const learned = Math.max(count(outcome?.learned) ?? count(row.results) ?? 0, count(trials + questions) ?? trials);
  const overflow = count(outcome?.learned) === undefined && reader.get(
    "SELECT 1 FROM settings WHERE scope=? AND key=? AND length(value)>2", row.project_id, reviewRowsKey(row.id) + ".overflow");
  return {
    rulesIncomplete: incomplete || !!overflow || trials > active || questions > proposed || learned > active + proposed,
    outcome: { sources, learned, trials, dropped: Math.max(dropped, totalDropped) },
  };
}

function reportGaps(reader: RecordReader, row: JobRow, checkpoint: Partial<ReportCheckpoint>) {
  if (row.state !== "done with gaps") return;
  const saved = Array.isArray(checkpoint.gaps) && checkpoint.gaps.length ? deepCoverageGaps(checkpoint.gaps) : [];
  const interrupted = checkpoint.rawPurged === true;
  // finishGap keeps earlier coverage limits in the checkpoint but records why
  // the run stopped only in its last batch. A normal finish has a recap there.
  if (interrupted || checkpoint.finish !== true || !saved.length) {
    const last = interrupted ? undefined : reader.get<{ summary: string }>(
      "SELECT substr(summary,1,401) AS summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1", row.id);
    const [reason] = deepCoverageGaps(interrupted ? [] : [last?.summary], interrupted);
    if (reason && (!saved.length || reason.label !== "Other checks")) {
      return [reason, ...saved.filter(gap => gap.label !== reason.label)].slice(0, 24);
    }
  }
  return saved.slice(0, 24);
}

export function readDeepAnalysis(location: LocationOptions, repoId: string, jobId?: string, unopened = false) {
  return readStore(openRecordReadOnly, location, reader => {
    if (!reader) return { run: null };
    const row = jobId
      ? reader.get<JobRow>("SELECT * FROM jobs WHERE id=? AND project_id=? AND kind=?", jobId, repoId, LEARN_KIND)
      : unopened ? reader.get<JobRow>(`SELECT * FROM jobs WHERE project_id=? AND kind=?
          AND state IN ('done','done with gaps') AND NOT EXISTS (
            SELECT 1 FROM settings WHERE scope=jobs.project_id AND key=?||jobs.id
          ) ORDER BY created_at DESC,rowid DESC LIMIT 1`, repoId, LEARN_KIND, OPENED_DEEP_COMPLETION)
      : reader.get<JobRow>(`SELECT * FROM jobs WHERE project_id=? AND kind=?
        ORDER BY (state IN ('done','done with gaps','cancelled')), created_at DESC,rowid DESC LIMIT 1`, repoId, LEARN_KIND);
    if (!row) return { run: null };
    const activity = deepActivity(reader, repoId, row.id);
    const checkpoint = decode<ReportCheckpoint>(row.checkpoint);
    const source = activity.source ?? activity.current;
    const current = row.state === "running" && displayDeepText(source?.subject, 160);
    const agent = decode<{ agent: string }>(row.params).agent;
    const finished = row.state === "done" || row.state === "done with gaps";
    const stopped = row.state === "cancelled";
    const ongoing = !finished && !stopped;
    const { rules: history, incomplete } = stopped ? { rules: [], incomplete: false } : recentRules(reader, repoId, row.id, finished);
    const rules = pendingRules(reader, repoId, history);
    const gaps = reportGaps(reader, row, checkpoint);
    const recovery = gaps?.find(item => ["Interrupted run", "Source access", "Repository changed", "Review history"].includes(item.label))?.detail;
    return MachineDeepRunSchema.parse({ run: {
      id: row.id, state: row.state, pending: ongoing ? row.request ?? undefined : undefined,
      agent: agent === "codex" ? "Codex" : agent === "claude" || agent === "claude-code" ? "Claude Code" : undefined,
      stage: ongoing && count(activity.stage) !== undefined ? DEEP_STAGES[activity.stage!] : undefined,
      current: current ? { subject: current, title: displayDeepTitle(source?.title) } : undefined,
      progress: ongoing ? deepProgress(activity) : undefined, wait: deepWaiting(reader, row, activity),
      resumed: ongoing && checkpoint.recovered === 1,
      error: row.state === "failed" ? deepFailure(row.reason) : undefined,
      canRetry: row.state === "failed" && row.failures >= MAX_SAME_FAILURES,
      rules, questions: rules.filter(row => row.status === "question").slice(0, ASK_LIMIT),
      gaps, recovery,
      ...(finished && runResults(reader, row, checkpoint, history, incomplete)),
      wouldFire: finished && Array.isArray(checkpoint.wouldFire) ? checkpoint.wouldFire.slice(0, 3).flatMap(item => {
        const path = safePath(item?.path) && item.path.slice(0, 160);
        return path && typeof item.commit === "string" && /^[a-f0-9]{7,64}$/u.test(item.commit) && isEntry(item.entryId)
          ? [{ entryId: item.entryId, commit: item.commit.slice(0, 7), path, line: count(item.line) }] : [];
      }) : undefined,
    } });
  });
}
