import type { MachineJob, MachineJobActionRequest } from "@mex/hub-contracts/machine";
import { createHash } from "node:crypto";
import { ensureBackground } from "../../record/background.js";
import { openRecordReadOnly, type RecordReader, type RecordWriter } from "../../record/index.js";
import { blockedReason, jobKind, MAX_SAME_FAILURES, requestJob, type JobRow } from "../../record/jobs.js";
import type { LocationOptions } from "../../record/location.js";
import "../../record/job-kinds.js";
import { displayDeepText } from "../../learn-deeper/activity.js";
import { WEEKLY_KIND, WEEKLY_SCHEDULE_KEY, WeeklySchedule } from "../../learn-deeper/weekly-schedule.js";
import { waitClearsAt } from "../../record/wait-hold.js";
import { weeklyRefreshPreference } from "../../settings/values.js";
import { deepActivity, deepFailure, deepProgress, deepTimeLeft, deepWaiting, OPENED_DEEP_COMPLETION } from "./deep-analysis.js";
import { readStore } from "./read.js";

const JOB_LIMIT = 100;
const groupedCount = "(?:\\d{1,3}(?:,\\d{3})+|\\d+)";
const progressPattern = new RegExp(`(?<![\\w.,+-])(${groupedCount})\\s+of\\s+(${groupedCount})(?![\\w]|[.,]\\d)`, "giu");
type WithWriter = <T>(use: (writer: RecordWriter) => T) => T;
type JobRead = Pick<RecordReader, "all" | "get" | "setting">;
const deepKind = "learn-deeper";
const completionKey = (id: string) => OPENED_DEEP_COMPLETION + id;
const isFinished = (state: JobRow["state"]) => state === "done" || state === "done with gaps";

function stateFor(job: JobRow, wait?: MachineJob["wait"], failure?: MachineJob["failure"]): MachineJob["state"] {
  switch (job.state) {
    case "running": return {
      phase: "running",
      ...(job.request === "pause" ? { pausing: true } : {}),
      ...(job.request === "cancel" ? { stopping: true } : {}),
    };
    case "waiting": return { phase: "waiting", reason: wait?.reason ?? "MEX will try again when work can continue." };
    case "failed": return { phase: "failed", cause: failure!.meaning, identicalFailures: job.failures };
    case "done with gaps": return { phase: "doneWithGaps" };
    case "cancelled": return { phase: "stopped" };
    default: return { phase: job.state };
  }
}

function dateTime(value: string | number | null | undefined): string | undefined {
  if (value === null || value === undefined) return;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function parseJson(raw: string | null | undefined): unknown {
  try { return raw && raw.length <= 65_536 ? JSON.parse(raw) : undefined; } catch { return undefined; }
}

function runner(params: unknown) {
  const agent = (params as { agent?: unknown } | null)?.agent;
  return agent === "codex" ? "Codex" : agent === "claude" || agent === "claude-code" ? "Claude Code" : undefined;
}

const agentName = (job: JobRow) => runner(parseJson(job.params)) ?? "your agent";

/** The engine's own job names, said plainly. Every other kind already reads well. */
const plainNames: Record<string, string> = {
  [deepKind]: "Deep analysis",
  [WEEKLY_KIND]: "Weekly refresh",
  filter: "Learning from your sessions",
  judge: "Knowledge check",
  "working-set": "Files you’re working on",
  "fail-pass": "Learning from fixed commands",
};
const jobName = (kind: string) => plainNames[kind] ?? jobKind(kind)?.label ?? "Unknown job";

/** "Waiting: Memory filter is running in shop", with the plain name in it. */
function plainQueue(reason: string | undefined): string | undefined {
  if (!reason) return;
  for (const [kind, name] of Object.entries(plainNames)) {
    const label = jobKind(kind)?.label;
    if (!label) continue;
    for (const said of [label, label.toLowerCase()]) reason = reason.replace(`Waiting: ${said} is running`, `Waiting: ${name} is running`);
  }
  return reason;
}

/** Why a small background job waits. Only fixed sentences: the stored reason is never shown as is. */
function waitingReason(reason: string, agent: string): string {
  if (/off here/iu.test(reason)) return "MEX is off here. Turn it on to continue.";
  if (/offline|could not be reached/iu.test(reason)) return "Offline. MEX will continue when the connection returns.";
  if (/space left|disk full|not enough disk space/iu.test(reason)) return "Free up disk space so MEX can continue.";
  if (/sign in/iu.test(reason)) return `Sign in to ${agent} so MEX can continue.`;
  if (/can't see your agent's usage/iu.test(reason)) {
    return `MEX can’t see how much you use ${agent}, so it does only a little background work each week. This continues by itself.`;
  }
  if (/allowance is used up/iu.test(reason)) return "MEX reached the limit for its own AI use. This continues by itself.";
  if (/usage limit|usage window/iu.test(reason)) return `Waiting for ${agent}’s usage limit to reset.`;
  if (/agent commands are off/iu.test(reason)) return "Background AI work is off.";
  if (/command could not start/iu.test(reason)) return `MEX couldn’t start ${agent}. It will try again.`;
  if (/installed check evaluator/iu.test(reason)) return "Update MEX so this can continue.";
  if (/still being edited/iu.test(reason)) return "Waiting until you pause editing.";
  if (/model batch is running/iu.test(reason)) return "Waiting for other MEX work to finish.";
  return "MEX will try again when work can continue.";
}

function failureFor(job: JobRow, deep: boolean): MachineJob["failure"] {
  if (job.state !== "failed") return;
  const reason = job.reason ?? "";
  if (/SQLITE_BUSY|database.*(?:busy|locked)/iu.test(reason)) {
    return { code: "RECORD_DB_BUSY", meaning: "The MEX database was busy. Try again shortly." };
  }
  const meaning = /permission denied|EACCES|EPERM/iu.test(reason)
    ? "MEX couldn’t open a folder or file because access was denied."
    : /space left|disk full|SQLITE_FULL/iu.test(reason) ? "There isn’t enough disk space to finish."
    : deep ? deepFailure(job.reason)
    : /model command failed/iu.test(reason) ? `${runner(parseJson(job.params)) ?? "Your agent"} couldn’t finish the request. Check that you’re signed in to it.`
    : /model command reached its time limit/iu.test(reason) ? `${runner(parseJson(job.params)) ?? "Your agent"} took too long to answer.`
    : "MEX couldn’t finish the last step.";
  return { code: "JOB_FAILED", meaning };
}

function safeProgress(raw: string | null): string | undefined {
  return raw && !/\b(?:tokens?|cost|ceiling|lease|verdict|receipt|daemon|lane)\b|[$€£]\s*\d/iu.test(raw)
    ? displayDeepText(raw) : undefined;
}

function waitFor(reader: JobRead, job: JobRow, deep: boolean, activity: ReturnType<typeof deepActivity>): MachineJob["wait"] {
  const wait = deep ? deepWaiting(reader, job, activity) : undefined;
  if (wait) {
    const { ahead, ...details } = wait;
    if (!ahead) return details;
    const minutes = ahead.seconds === undefined ? undefined : Math.max(1, Math.ceil(ahead.seconds / 60));
    return { ...details, reason: `Waiting: ${ahead.name} ${minutes ? `finishes in about ${minutes} min (estimate)` : "runs first"}.` };
  }
  if (job.state === "queued") return { reason: safeProgress(plainQueue(blockedReason(reader, job)) ?? null) ?? "Next in line. Starts when the current work is done." };
  if (job.state !== "waiting") return;
  const reason = job.reason ?? "";
  return {
    reason: waitingReason(reason, agentName(job)),
    // Work that was switched off doesn't come back at the next retry.
    until: /agent commands are off/iu.test(reason) ? undefined : dateTime(waitClearsAt(job.checkpoint)),
  };
}

function progressFor(activity: string | null): MachineJob["progress"] {
  // Only whole counts, optionally grouped with commas. Avoid matching pieces
  // of a decimal, invalid grouping, or a figure larger than the total.
  if (!activity) return undefined;
  const matches = activity.matchAll(progressPattern);
  const match = matches.next().value;
  if (!match || !matches.next().done) return undefined;
  const completed = Number(match[1].replaceAll(",", ""));
  const total = Number(match[2].replaceAll(",", ""));
  if (!Number.isSafeInteger(completed) || !Number.isSafeInteger(total) || total <= 0 || completed > total) return undefined;
  return { completed, total };
}

function resultFor(kind: string, count: number): MachineJob["result"] {
  if (count <= 0) return undefined;
  switch (kind) {
    case "learn-deeper":
    case "learn-deeper-weekly":
    case "session-learn": return { verb: "Learned", count, unit: "rule" };
    case "file-index":
    case "graph-build":
    case "graph-refresh": return { verb: "Mapped", count, unit: "file" };
    case "code-facts": return { verb: "Learned", count, unit: "fact" };
    case "check":
    case "knowledge-check":
    case "judge": return { verb: "Checked", count, unit: "rule" };
    case "graph-verify": return { verb: "Checked", count, unit: "file" };
    default: return undefined;
  }
}

function readSchedule(reader: JobRead, repoId: string): MachineJob["schedule"] {
  if (weeklyRefreshPreference(reader, repoId) === "off") return;
  const schedule = WeeklySchedule.safeParse(parseJson(reader.setting(repoId, WEEKLY_SCHEDULE_KEY)));
  if (!schedule.success) return;
  return {
    since: schedule.data.since, due: new Date(schedule.data.due).toISOString(),
    waitsForIdle: reader.setting("global", "learning.weekly.waitForIdle") !== "false",
  };
}

function toHubJob(reader: JobRead, job: JobRow): MachineJob {
  const deep = job.kind === deepKind || job.kind === WEEKLY_KIND;
  const finished = isFinished(job.state);
  const repoId = job.project_id ?? "";
  const activity = deep && repoId ? deepActivity(reader, repoId, job.id) : {};
  const count = deepProgress(activity);
  const wait = waitFor(reader, job, deep, activity);
  const failure = failureFor(job, deep);
  const details = parseJson(job.checkpoint) as { recovered?: number } | undefined;
  const doing = !finished && job.state !== "cancelled" && job.state !== "failed"
    ? (deep ? undefined : safeProgress(job.progress)) : undefined;
  return {
    id: job.id, repoId, kind: job.kind,
    label: jobName(job.kind),
    state: stateFor(job, wait, failure),
    pending: job.request ?? undefined,
    activity: doing,
    progress: count?.total ? { completed: count.done, total: count.total } : progressFor(doing ?? null),
    progressUnit: count?.unit,
    result: job.state === "cancelled" && deep ? undefined : resultFor(job.kind, job.results),
    started: dateTime(job.created_at), finished: dateTime(job.finished_at),
    agent: deep ? runner(parseJson(job.params)) : undefined,
    startedByYou: job.kind === deepKind,
    seconds: deep && !finished && !wait && job.state === "running" ? deepTimeLeft(job, activity) : undefined,
    wait,
    resumed: details?.recovered === 1,
    schedule: job.kind === WEEKLY_KIND && !finished ? readSchedule(reader, repoId) : undefined,
    failure,
    completionOpened: job.kind === deepKind && finished ? reader.setting(repoId, completionKey(job.id)) !== undefined : undefined,
  };
}

export function readHubJobs(location: LocationOptions, focusedId?: string): MachineJob[] {
  return readStore(openRecordReadOnly, location, (reader) => {
    if (!reader) return [];
    const jobs = reader.all<JobRow>(`SELECT * FROM jobs
      ORDER BY CASE
        WHEN state IN ('running','queued','waiting','paused') THEN 0
        WHEN kind=? AND state IN ('done','done with gaps') AND NOT EXISTS (
          SELECT 1 FROM settings WHERE scope=jobs.project_id AND key=?||jobs.id
        ) THEN 1
        WHEN state='failed' THEN 2
        ELSE 3
      END, created_at DESC,id DESC LIMIT ?`, deepKind, OPENED_DEEP_COMPLETION, JOB_LIMIT);
    const list = jobs.map((job) => toHubJob(reader, job));
    if (focusedId && !jobs.some(({ id }) => id === focusedId)) {
      const focused = reader.get<JobRow>(jobById, focusedId);
      if (focused) return [...list.slice(0, JOB_LIMIT - 1), toHubJob(reader, focused)];
    }
    const weekly = new Set(jobs.filter(row => row.kind === WEEKLY_KIND && !isFinished(row.state) && row.state !== "cancelled")
      .map(row => row.project_id));
    const projects = reader.all<{ scope: string }>(`SELECT s.scope FROM settings s JOIN projects p ON p.id=s.scope
      WHERE s.key=? ORDER BY s.scope LIMIT ?`, WEEKLY_SCHEDULE_KEY, JOB_LIMIT);
    const upcoming = projects.flatMap(({ scope }): MachineJob[] => {
      const schedule = !weekly.has(scope) && readSchedule(reader, scope);
      return schedule ? [{
        id: "weekly:" + scope, repoId: scope, kind: WEEKLY_KIND, label: "Weekly refresh",
        state: { phase: "queued" }, schedule: { ...schedule, scheduledOnly: true },
      }] : [];
    }).sort((a, b) => a.schedule!.due.localeCompare(b.schedule!.due));
    const firstDone = list.findIndex(job => ["done", "doneWithGaps", "stopped"].includes(job.state.phase));
    if (firstDone !== -1) list.splice(firstDone, 0, ...upcoming.slice(0, JOB_LIMIT - firstDone));
    else list.push(...upcoming);
    return list.slice(0, JOB_LIMIT);
  });
}

export function jobsFingerprint(location: LocationOptions): string {
  // Includes live progress and opened completions, which can change without updated_at.
  return createHash("sha256").update(JSON.stringify(readHubJobs(location))).digest("base64url");
}

const byAction = { pause: "pause", stop: "cancel", resume: "resume", reset: "resume" } as const;

function canRequest(job: JobRow, action: MachineJobActionRequest["action"]): boolean {
  const { state, request } = job;
  switch (action) {
    case "pause": return (state === "running" && request === null) || state === "queued" || state === "waiting";
    case "stop": return (state === "running" && request === null) || ["queued", "waiting", "paused", "failed"].includes(state);
    case "resume": return state === "paused" || state === "waiting";
    case "reset": return state === "failed" && job.failures >= MAX_SAME_FAILURES;
    case "openCompletion": return job.kind === deepKind && !!job.project_id && isFinished(state);
  }
}

type ActionResult = { status: 404 } | { status: 200 | 409; job: MachineJob };
const jobById = "SELECT * FROM jobs WHERE id=? LIMIT 1";

export function changeHubJob(
  location: LocationOptions, withWriter: WithWriter, env: NodeJS.ProcessEnv | undefined,
  id: string, { action, expectedState }: MachineJobActionRequest,
): ActionResult {
  const before = readStore(openRecordReadOnly, location, (reader): { row: JobRow } | { conflict: MachineJob } | undefined => {
    const row = reader?.get<JobRow>(jobById, id);
    if (!reader || !row) return undefined;
    if (row.state !== expectedState || !canRequest(row, action)) return { conflict: toHubJob(reader, row) };
    return { row };
  });
  if (!before) return { status: 404 };
  if ("conflict" in before) return { status: 409, job: before.conflict };

  const result = withWriter<ActionResult>((writer) => {
    const read: JobRead = {
      all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never,
      get: (sql, ...args) => writer.db.prepare(sql).get(...args) as never,
      setting: (scope, key) => writer.setting(scope, key),
    };
    const current = writer.db.prepare(jobById).get(id) as JobRow | undefined;
    if (!current) return { status: 404 };
    // A second request can arrive before the runner applies a pause or stop.
    // Compare those request flags in addition to the client's state.
    const initial = before.row;
    if (current.state !== initial.state || current.params !== initial.params || current.request !== initial.request
      || !canRequest(current, action)) {
      return { status: 409, job: toHubJob(read, current) };
    }

    if (action === "openCompletion") {
      // Opening a run also settles the repo's earlier ones, so Home never falls
      // back to an older finished run. Reopening it from another tab is harmless.
      writer.db.prepare(`INSERT OR IGNORE INTO settings(scope,key,value) SELECT project_id,?||id,'yes' FROM jobs
        WHERE project_id=? AND kind=? AND state IN ('done','done with gaps') AND created_at<=?`)
        .run(OPENED_DEEP_COMPLETION, current.project_id!, deepKind, current.created_at);
      return { status: 200, job: toHubJob(read, current) };
    }

    const changes = writer.db.prepare("SELECT total_changes() AS count");
    const priorChanges = changes.get()?.count;
    let updated: JobRow;
    try {
      updated = requestJob(writer, id, byAction[action], { state: current.state, params: current.params, reason: current.reason });
    } catch (error) {
      if (!writer.db.prepare("SELECT 1 FROM jobs WHERE id=? LIMIT 1").get(id)) return { status: 404 };
      throw error;
    }
    const job = toHubJob(read, updated);
    const changed = changes.get()?.count !== priorChanges && (updated.state !== current.state || updated.request !== current.request);
    return { status: changed ? 200 : 409, job };
  });
  if (result.status === 200 && action !== "openCompletion" && (byAction[action] === "resume" || byAction[action] === "cancel" && result.job.state.phase !== "stopped")) ensureBackground({ ...location, force: true, env });
  return result;
}
