import { MachineDeepRunSchema, type MachineDeepRun } from "@mex/hub-contracts/machine";
import { DEEP_STAGES, activityKey, displayDeepText, displayDeepTitle, readDeepRules, type DeepActivity, type DeepOutcome, type DeepRule } from "../../learn-deeper/activity.js";
import { deepQueueAhead } from "../../learn-deeper/job.js";
import { reviewRowsKey, type ReviewRow } from "../../learn-deeper/pipeline.js";
import { ASK_LIMIT, estimateMinutes, LEARN_KIND } from "../../learn-deeper/plan.js";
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
  if (/busy|locked/iu.test(reason)) return "MEX couldn’t save the last batch.";
  if (/model (?:command|result|prompt)/iu.test(reason)) {
    return /time limit/iu.test(reason) ? "The selected agent took too long to answer." : "The selected agent couldn’t finish the batch.";
  }
  if (/source host|github|gitlab/iu.test(reason)) return "MEX couldn’t finish reading the source history.";
  return "MEX couldn’t finish checking or saving the last batch.";
}

export function deepTimeLeft(row: JobRow, activity: Partial<DeepActivity>): number | undefined {
  if (!row.tokens_estimate) return;
  const progress = deepProgress(activity);
  const stage = activity.stage ?? 0;
  const fraction = progress?.total ? Math.min(1, progress.done / progress.total) : 0;
  const share = Math.min(0.95, (stage + fraction) / DEEP_STAGES.length);
  return Math.max(1, Math.ceil(estimateMinutes(row.tokens_estimate) * (1 - share))) * 60;
}

export function deepWaiting(reader: Pick<RecordReader, "get" | "all" | "setting">, row: JobRow, activity: Partial<DeepActivity>): MachineDeepRun["wait"] {
  if (row.state === "queued" && !row.request) {
    const first = deepQueueAhead(reader, row);
    if (first) {
      const plan = decode<{ origin: { slug: string } }>(first.params);
      const name = displayDeepText(plan.origin?.slug, 180) ?? displayDeepText(projectName(first.root_path)) ?? "the earlier repo";
      const seconds = deepTimeLeft(first, deepActivity(reader, first.project_id!, first.id));
      const position = reader.get<{ n: number }>(`SELECT count(*) AS n FROM jobs
        WHERE kind=? AND state IN ('running','queued') AND (state='running' OR rowid<=(SELECT rowid FROM jobs WHERE id=?))`, LEARN_KIND, row.id)?.n;
      return { reason: "Another repo is first in line.", ahead: { name, seconds }, position };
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
  if (/sign in.*github|sign in.*source/iu.test(why)) return { reason: "Sign in to GitHub so MEX can finish reading reviews." };
  if (/sign in/iu.test(why)) return { reason: "Sign in to the selected agent to continue." };
  if (/could not be reached|offline/iu.test(why)) return { reason: "Offline. Deep analysis continues when the connection returns." };
  if (/sessions to go idle/iu.test(why)) return { reason: "Waiting while you’re coding. Starts once you haven’t had a session for 10 minutes." };
  if (/weekly refresh is off/iu.test(why)) return { reason: "Weekly refresh is off for this repo. Turn it on to continue." };
  if (/installed check evaluator/iu.test(why)) return { reason: "Update MEX to finish checking rules." };
  if (/off here/iu.test(why)) return { reason: "MEX is off here. Turn it on to continue." };
  if (row.request === "cancel") return { reason: "Couldn’t finish removing the rules. MEX will try again." };
  return { reason: "MEX is waiting to continue.", until: iso };
}

function recentRules(reader: RecordReader, repoId: string, id: string): DeepRule[] {
  const feed = readDeepRules(reader, repoId, id);
  // Old jobs only have the bounded tail of published entries, in publication order.
  const saved = reader.setting(repoId, reviewRowsKey(id));
  let rows: ReviewRow[] = [];
  try { if (saved && saved.length < 512_000) rows = JSON.parse(saved).slice(-60).reverse(); } catch { /* there is no readable legacy feed */ }
  const seen = new Set(feed.map(row => row.entryId));
  return [...feed, ...rows.filter(row => !seen.has(row.entryId)).map((row): DeepRule => ({
    id: row.entryId, entryId: row.entryId, text: row.claim,
    status: row.status === "active" ? "trial" : row.status === "proposed" ? "question" : "dropped",
  }))].slice(0, 60).flatMap(row => {
    const text = displayDeepText(row.text);
    return text ? [{ id: row.id, text, status: row.status, reason: displayDeepText(row.reason),
      entryId: /^mx_[a-z0-9]{6,64}$/u.test(row.entryId ?? "") ? row.entryId : undefined }] : [];
  });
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
    const checkpoint = decode<{ recovered: number; outcome: DeepOutcome; wouldFire: WouldFireLine[] }>(row.checkpoint);
    const source = activity.source ?? activity.current;
    const current = row.state === "running" && displayDeepText(source?.subject, 160);
    const outcome = checkpoint.outcome;
    const agent = decode<{ agent: string }>(row.params).agent;
    const finished = row.state === "done" || row.state === "done with gaps";
    // Nothing is still being checked once the run is over.
    const rules = row.state === "cancelled" ? [] : recentRules(reader, repoId, row.id).filter(rule => !finished || rule.status !== "checking");
    const found = Math.max(0, outcome?.learned ?? row.results);
    return MachineDeepRunSchema.parse({ run: {
      id: row.id, state: row.state, pending: row.request ?? undefined,
      agent: agent === "codex" ? "Codex" : agent === "claude" || agent === "claude-code" ? "Claude Code" : undefined,
      stage: activity.stage === undefined ? undefined : DEEP_STAGES[activity.stage],
      current: current ? { subject: current, title: displayDeepTitle(source?.title) } : undefined,
      progress: deepProgress(activity), seconds: deepTimeLeft(row, activity), wait: deepWaiting(reader, row, activity),
      resumed: checkpoint.recovered === 1,
      error: row.state === "failed" ? deepFailure(row.reason) : undefined,
      canRetry: row.state === "failed" && row.failures >= MAX_SAME_FAILURES,
      rules, questions: rules.filter(row => row.status === "question").slice(0, ASK_LIMIT),
      outcome: finished ? {
        sources: outcome?.sources ?? 0, learned: found, trials: outcome?.keptAutomatically ?? rules.filter(rule => rule.status === "trial").length,
        dropped: Math.max(outcome?.dropped ?? 0, rules.filter(rule => rule.status === "dropped").length),
      } : undefined,
      wouldFire: finished && Array.isArray(checkpoint.wouldFire) ? checkpoint.wouldFire.slice(0, 3).flatMap(item => {
        const path = displayDeepText(item.path, 160);
        return path && /^[a-f0-9]{7,64}$/u.test(item.commit) && /^mx_[a-z0-9]{6,64}$/u.test(item.entryId)
          ? [{ entryId: item.entryId, commit: item.commit.slice(0, 7), path, line: item.line }] : [];
      }) : undefined,
    } });
  });
}
