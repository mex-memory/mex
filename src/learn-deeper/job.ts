import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { trimObservations } from "./observations.js";
import { publicationDropsKey, readPublicationDrops } from "./publication-drops.js";
import { automaticCheckoutEnabled } from "../controls/index.js";
import { refreshKnowledgeChecks } from "../knowledge/refresh-checks.js";
import { EntryIdSchema, KnowledgeError } from "../knowledge/entry.js";
import { containedDirectory, readEntryFile } from "../knowledge/files.js";
import { recoverNotes } from "../knowledge/personal-store.js";
import { ModelRunError, ModelWaitError, runModel, type ModelResult } from "../model-runner/index.js";
import { isModelLaunchError, nextLaunchRetry } from "../model-runner/errors.js";
import { CEILING_WAIT, recordedModelSpend, tokenCount } from "../model-runner/consent.js";
import { registerJobKind, type BatchContext, type BatchResult, type JobKind, type JobRow } from "../record/jobs.js";
import { holdForModelRun, holdForReviewRead, holdForSourceProblem, modelWaitFields, SOON_RETRY_MS } from "../record/wait-hold.js";
import type { RecordReader, RecordWriter } from "../record/index.js";
import { clearLearningRows, clearReviewRead, learningRunPrefix } from "../record/learning-rows.js";
import { refreshOwnUsage } from "../record/own-usage.js";
import { nativeBinary } from "../knowledge/check.js";
import { ForgeClient, hostToken, SourceError, Stopped } from "./forge.js";
import { githubRepositoryName } from "./repository-names.js";
import { clearLearningChecks, PinnedTree, readRemote } from "./git.js";
import { hosts } from "./hosts.js";
import { DEEP_ANALYSIS, LEARN_KIND, Plan, PlanFields, reviewWindow, type LearningPlan } from "./plan.js";
import { DEFAULT_HARVEST_BUDGET, planHarvest } from "./harvest/index.js";
import { readReviews, reviewReadNotice, savedReviewAccess, savedReviewChange, savedReviewCheckedAt, selectReviewAccess, type ReviewProgress } from "./review-read.js";
import { REVIEW_FILL_PROGRESS, screenMetaKey, screenReview, ScreenReviewChanged } from "./screen-read.js";
import { AgentActive, canTakeScreenRead, harvestClient, initialState, PipelineState, publishedBatch, reviewRows, runPipelineBatch, streamedRead } from "./pipeline.js";
import { CURSOR_KEY, savedCursor } from "./harvest/cursor.js";
import type { HarvestCursor, HarvestDeps, HarvestPlan } from "./harvest/types.js";
import { planWeekly, queuePatternRecount, RefreshDeferred, sweepExpiredTrials, sweepWeeklyRetirements, weeklySources } from "./weekly.js";
import { DAY_MS, nextWeeklyAt, publishWeeklyWake, SCHEDULE, scheduleFromPlan, sessionsActive, WEEKLY_KIND, WEEKLY_OFF, WeeklySchedule, weeklySchedule } from "./weekly-schedule.js";
import { modelCapPercent, weeklyRefreshPreference } from "../settings/values.js";
import { cancelLearning, clearRunEffects } from "./cancel.js";
import { activityKey, reviewActivity, saveActivity, sourcesRead, type DeepActivity, type DeepOutcome } from "./activity.js";
import type { WriterModel } from "./entries.js";
import { pastEdits, wouldFire, type WouldFireLine } from "./would-fire.js";
import { USAGE_LIMIT_WAIT, usageLimitPause } from "./usage-limit.js";

const modelName = z.string().regex(/^[A-Za-z\d][A-Za-z\d./_:@+-]{0,127}$/u);
const checkpointSchema = z.object({
  // Older checkpoints can still be read so an obsolete approved run can report a fresh quote.
  pull: z.number().int().nonnegative().optional(), doc: z.number().int().nonnegative().optional(),
  gaps: z.array(z.string().max(180)).max(24),
  retryAt: z.number().optional(), usageLimit: usageLimitPause.optional(), recovered: z.number().int().nonnegative().optional(),
  launchRetry: z.object({ failures: z.number().int().min(1).max(6), retryAt: z.number() }).optional(),
  weeklyPlan: Plan.optional(), prepared: Plan.optional(), v2: z.unknown().optional(),
  finish: z.boolean().optional(), home: z.string().optional(), weeklyDue: z.number().optional(), rawPurged: z.literal(true).optional(),
}).passthrough();
type Checkpoint = z.infer<typeof checkpointSchema> & { outcome?: DeepOutcome; wouldFire?: WouldFireLine[] };
type Context = BatchContext<unknown, Checkpoint>;

interface Dependencies {
  model: typeof runModel;
  client: (plan: Pick<LearningPlan, "checkout" | "origin">) => Promise<ForgeClient>;
  firstRules?: number;
  stagedFiles?: number;
  now: () => number;
  next: (now: number) => number;
}
const defaults: Dependencies = {
  model: runModel,
  client: async plan => new ForgeClient(plan.origin, await hostToken(plan.checkout, plan.origin)),
  now: Date.now,
  next: nextWeeklyAt,
};

function checkpoint(job: { checkpoint: string | null }, gaps: string[] = []): Checkpoint {
  return job.checkpoint === null ? { gaps } : checkpointSchema.parse(JSON.parse(job.checkpoint));
}

const REAPPROVE = "This run needs approval again. Run mex learn to start it again.";
const WEEKLY_ACCESS_CHANGED = "Source access changed. Run mex learn before weekly learning continues.";
const WEEKLY_RESTART = "This run can't continue. Run mex learn to start it again.";

/** Recheck fork/parent with the frozen selection window, not the incremental harvest interval. */
function accessWindow(plan: LearningPlan): { since: string; until: string } {
  if (plan.selection) return plan.selection;
  const weekly = plan.harvest && typeof plan.harvest === "object" && (plan.harvest as { mode?: unknown }).mode === "weekly";
  return weekly ? reviewWindow(new Date(plan.until)) : { since: plan.since, until: plan.until };
}

function harvestField(harvest: LearningPlan["harvest"], key: string): unknown {
  return harvest && typeof harvest === "object" ? (harvest as Record<string, unknown>)[key] : undefined;
}

const isoDate = PlanFields.shape.since;

/** Plan keeps the quoted ISO spelling; harvest rewrites times with toISOString. Compare instants, not text. */
function isoInstant(value: unknown): { time: number; fraction: string } | undefined {
  if (typeof value !== "string" || !isoDate.safeParse(value).success) return;
  const offset = /[+-](\d{2}):?(\d{2})$/u.exec(value);
  if (offset && (Number(offset[1]) > 23 || Number(offset[2]) > 59)) return;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return;
  return { time, fraction: (/\.(\d+)/u.exec(value)?.[1] ?? "").slice(3).replace(/0+$/u, "") };
}

function sameIsoInstant(left: unknown, right: unknown): boolean {
  const a = isoInstant(left), b = isoInstant(right);
  return !!a && !!b && a.time === b.time && a.fraction === b.fraction;
}

function sameSelection(left: LearningPlan["selection"], right: LearningPlan["selection"]): boolean {
  if (!left || !right) return left === right;
  return sameIsoInstant(left.since, right.since) && sameIsoInstant(left.until, right.until);
}

function sameHarvestFlag(harvest: LearningPlan["harvest"], quoted: LearningPlan, key: string): boolean {
  if (quoted.harvest === undefined) return true;
  return (harvestField(harvest, key) === true) === (harvestField(quoted.harvest, key) === true);
}

/** Harvest may change after a deferred read; identity and paid scope stay on the quote. */
function sameHarvest(harvest: LearningPlan["harvest"], quoted: LearningPlan): boolean {
  if (!harvest) return true;
  const source = harvestField(harvest, "source");
  if (source !== undefined && !isDeepStrictEqual(source, quoted.source)) return false;
  const checkout = harvestField(harvest, "checkout"), head = harvestField(harvest, "head"), agent = harvestField(harvest, "agent");
  const since = harvestField(harvest, "since"), until = harvestField(harvest, "until"), budget = harvestField(harvest, "budget");
  if (checkout !== undefined && checkout !== quoted.checkout) return false;
  if (head !== undefined && head !== quoted.head) return false;
  if (agent !== undefined && agent !== quoted.agent) return false;
  if (since !== undefined && !sameIsoInstant(since, quoted.since)) return false;
  if (until !== undefined && !sameIsoInstant(until, quoted.until)) return false;
  // Older harvests omitted defaultHead. A known approved revision must stay put.
  const quotedDefault = harvestField(quoted.harvest, "defaultHead");
  if (typeof quotedDefault === "string" && harvestField(harvest, "defaultHead") !== quotedDefault) return false;
  if (!(budget === undefined || quoted.harvest === undefined || harvestField(quoted.harvest, "budget") === undefined
    || budget === harvestField(quoted.harvest, "budget"))) return false;
  const quotedMode = harvestField(quoted.harvest, "mode");
  if (quotedMode !== undefined && harvestField(harvest, "mode") !== quotedMode) return false;
  const quotedRequest = harvestField(quoted.harvest, "requestBudget");
  if (quotedRequest !== undefined && harvestField(harvest, "requestBudget") !== quotedRequest) return false;
  return sameHarvestFlag(harvest, quoted, "issues") && sameHarvestFlag(harvest, quoted, "recentDecisions");
}

function approvedDefaultHead(harvest: LearningPlan["harvest"]): string | undefined {
  const value = harvestField(harvest, "defaultHead");
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value) ? value : undefined;
}

function approvedHarvestBudget(value: unknown): number | "unlimited" | undefined {
  if (value === "unlimited") return value;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function approvedRemoteName(quoted: LearningPlan | undefined): string | undefined {
  if (typeof quoted?.remoteName === "string" && quoted.remoteName) return quoted.remoteName;
  const value = harvestField(quoted?.harvest, "remoteName");
  return typeof value === "string" && value ? value : undefined;
}

function samePrepared(prepared: LearningPlan, quoted: LearningPlan): boolean {
  return prepared.agent === quoted.agent && prepared.checkout === quoted.checkout && prepared.head === quoted.head
    && prepared.setup === quoted.setup
    && isDeepStrictEqual(prepared.source, quoted.source) && isDeepStrictEqual(prepared.origin, quoted.origin)
    && prepared.remoteName === quoted.remoteName
    && sameIsoInstant(prepared.since, quoted.since) && sameIsoInstant(prepared.until, quoted.until) && prepared.visibility === quoted.visibility
    && sameSelection(prepared.selection, quoted.selection)
    && prepared.ceiling === quoted.ceiling && prepared.reviewRead === quoted.reviewRead
    && prepared.refresh === quoted.refresh && prepared.procedures === quoted.procedures
    && prepared.branch === quoted.branch && prepared.detached === quoted.detached
    && sameHarvest(prepared.harvest, quoted);
}

/** Weekly harvest stays incremental, but the saved plan must keep the schedule's source and harvest identity. */
function weeklyPlanStop(schedule: { checkout: string; origin: LearningPlan["origin"]; source: LearningPlan["source"];
  visibility: LearningPlan["visibility"]; agent: LearningPlan["agent"]; setup: LearningPlan["setup"]; preferred: readonly string[] },
  plan: LearningPlan): string | undefined {
  if (plan.checkout !== schedule.checkout || !isDeepStrictEqual(plan.origin, schedule.origin)
    || !isDeepStrictEqual(plan.source, schedule.source) || plan.visibility !== schedule.visibility) {
    return WEEKLY_ACCESS_CHANGED;
  }
  // Weekly resume keeps the schema/planWeekly harvest mode even when the rest of the identity matches.
  const harvestMode = harvestField(plan.harvest, "mode");
  if (plan.agent !== schedule.agent || plan.setup !== schedule.setup || !isDeepStrictEqual(plan.preferred, schedule.preferred)
    || (harvestMode !== undefined && harvestMode !== "weekly")
    || !sameHarvest(plan.harvest, plan)) {
    return WEEKLY_RESTART;
  }
  return undefined;
}

/** Quoted identity is authoritative. A matching prepared plan may only supply a harvest that still fits that quote. */
function approvedPlan(quoted: LearningPlan, prepared: LearningPlan | undefined): LearningPlan {
  if (!prepared || !samePrepared(prepared, quoted)) return quoted;
  return { ...quoted, harvest: prepared.harvest ?? quoted.harvest };
}

function reapprovalCheckpoint(state: Checkpoint): Checkpoint {
  return {
    gaps: state.gaps.includes(REAPPROVE) ? state.gaps : [REAPPROVE, ...state.gaps].slice(0, 24),
    ...(state.recovered !== undefined ? { recovered: state.recovered } : {}),
  };
}

/** True when saved approval, harvest source, or a continued review read no longer matches the quote. */
function approvalMismatch(quoted: LearningPlan, state: Checkpoint, project: string, writer: RecordWriter, job: JobRow): boolean {
  if (state.prepared && !samePrepared(state.prepared, quoted)) return true;
  if (!sameHarvest(quoted.harvest, quoted)) return true;
  const continuing = !!(state.v2 || state.prepared || job.progress || job.results);
  if (continuing && quoted.reviewRead) {
    const saved = savedReviewAccess(writer.db, project);
    if (saved && (!isDeepStrictEqual(saved.source, quoted.source) || saved.visibility !== quoted.visibility)) return true;
  }
  return false;
}

function waitForIdle(state: Checkpoint, now: number): BatchResult<Checkpoint> {
  return { checkpoint: { ...state, retryAt: now + 60_000 }, wait: "Waiting for agent sessions to go idle", hold: "soon" };
}

function pipelineSummary(state: PipelineState, gaps: readonly string[]): string {
  const c = state.counts, n = (name: string) => c[name] ?? 0;
  const harvested = Object.entries(c).filter(([name]) => name.startsWith("harvested.")).reduce((sum, [, v]) => sum + v, 0);
  const dropped = Object.entries(c).filter(([name]) => name.startsWith("triage-dropped.")).reduce((sum, [, v]) => sum + v, 0);
  const parts = [`Read ${harvested} sources and kept ${n("triage-kept")} after sorting (${dropped} dropped).`];
  if (state.phase === "write" || state.phase === "finish") {
    parts.push(`Wrote ${n("norms")} norms and ${n("doc-rules")} doc rules. The evidence gate kept ${n("gate.keep")}.`);
    parts.push(`Saved ${n("saved")} entries, including updates. ${n("proven")} had a proven pattern, ${n("prose")} had prose, and ${n("proposed")} await your tick.`);
  }
  for (const [key, one, many] of [
    ["notice.saved", "package location saved", "package locations saved"],
    ["trial.issues", "issue source kept", "issue sources kept"], ["trial.linter", "linter suggestion saved", "linter suggestions saved"],
    ["trial.alternatives", "alternative stored", "alternatives stored"], ["trial.procedures", "procedure waiting for a tick", "procedures waiting for a tick"],
    ["trial.pr.followed", "PR description with a Decisions section", "PR descriptions with a Decisions section"],
    ["trial.pr.ignored", "PR description without a Decisions section", "PR descriptions without a Decisions section"],
  ] as const) {
    const total = c[key];
    if (total !== undefined) parts.push(`Counted ${total} ${total === 1 ? one : many}.`);
  }
  return [...parts, ...gaps].join(" ");
}

function waitOn(error: unknown, state: Checkpoint, now: number): BatchResult<Checkpoint> | undefined {
  if (isModelLaunchError(error)) {
    const launchRetry = nextLaunchRetry(state.launchRetry, now);
    return { checkpoint: { ...state, launchRetry, retryAt: launchRetry.retryAt }, ...modelWaitFields(error) };
  }
  if (error instanceof SourceError && error.problem !== "unavailable") {
    return { checkpoint: { ...state, retryAt: error.retryAt ?? now + (error.problem === "login" ? 60_000 : 30_000) }, wait: error.message, hold: error.problem === "login" ? "soon" : holdForSourceProblem(error.problem) };
  }
  if (error instanceof ModelRunError && error.category === "usage_limit") {
    const reset = error.resetTime?.includes("T") ? Date.parse(error.resetTime) : NaN;
    const usageLimit = usageLimitPause.parse({
      agent: usageLimitPause.shape.agent.safeParse(error.tool).data,
      kind: error.limitKind,
      ...(Number.isFinite(reset) ? { resetsAt: reset } : { reportedTime: usageLimitPause.shape.reportedTime.safeParse(error.resetTime).data }),
    });
    return { checkpoint: { ...state, usageLimit, retryAt: reset > now ? reset : now + 60_000 }, wait: USAGE_LIMIT_WAIT, hold: holdForModelRun(error) };
  }
  if (error instanceof ModelRunError && error.category === "authentication") {
    return { checkpoint: { ...state, retryAt: now + 60_000 }, ...modelWaitFields(error), hold: "soon" };
  }
  return undefined;
}

/** Capture examples once at completion using only published rules and local commits. */
async function replayPastCommits(writer: RecordWriter, job: JobRow, checkout: string): Promise<WouldFireLine[] | undefined> {
  try {
    const directory = containedDirectory(writer.location.home, ["projects", job.project_id!, "notes"]);
    if (!directory) return;
    const entries = reviewRows(writer, job.project_id!, job.id).slice(-60).flatMap(row => {
      if (row.status !== "active" || !EntryIdSchema.safeParse(row.entryId).success) return [];
      const text = readEntryFile(join(directory, row.entryId + ".md"));
      return text ? [text] : [];
    });
    if (entries.length) return wouldFire(entries, await pastEdits(checkout));
  } catch { /* A missing replay does not change the learned rules. */ }
}

/** The model that did most of the work; never the alias that was requested. */
export function writerModel(response: Pick<ModelResult, "selectedModel" | "usage">): WriterModel {
  const id = modelName.parse(response.selectedModel);
  const named = (value: unknown) => {
    const parsed = modelName.safeParse(value);
    return parsed.success && !["mixed", "unknown"].includes(parsed.data) ? parsed.data : undefined;
  };
  let top: { model: string; tokens: number } | undefined;
  for (const item of response.usage.byModel ?? []) {
    const model = named(item.model), tokens = tokenCount(item);
    if (model && (!top || tokens > top.tokens)) top = { model, tokens };
  }
  return { id, version: top?.model ?? named(response.usage.model) ?? "unknown" };
}

function latestSummary(reader: Pick<RecordReader, "all">, jobId: string): string | undefined {
  return reader.all<{ summary: string }>("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1", jobId)[0]?.summary;
}

type JobReader = Parameters<NonNullable<JobKind<unknown, Checkpoint>["blockedBy"]>>[1];

function waitForSetup(job: JobRow, reader: JobReader): boolean {
  let waitsForSetup: boolean;
  try { waitsForSetup = JSON.parse(job.params)?.waitForSetup === true; } catch { return false; }
  return waitsForSetup && reader.all(`SELECT 1 FROM jobs WHERE project_id=? AND created_at<=?
    AND kind IN ('file-index','code-facts','graph-build')
    AND state IN ('queued','running','paused','waiting') LIMIT 1`, job.project_id, job.created_at).length > 0;
}

/** Keep the original insertion order between batches and when a worker restarts. */
export function deepQueueAhead(reader: JobReader, job: JobRow): (JobRow & { root_path: string }) | undefined {
  return reader.all<JobRow & { root_path: string }>(`SELECT j.*, p.root_path FROM jobs j
    JOIN projects p ON p.id=j.project_id
    JOIN checkouts c ON c.project_id=j.project_id AND c.path=json_extract(j.params,'$.checkout')
    WHERE j.kind=? AND j.id<>? AND j.request IS NULL
      AND (j.state='running' OR (j.state='queued'
        AND j.rowid<(SELECT rowid FROM jobs WHERE id=?)
        AND (c.state='on' OR (c.state='off until' AND c.off_until<=?))
        AND NOT (coalesce(json_extract(j.params,'$.waitForSetup'),0)=1 AND EXISTS (
          SELECT 1 FROM jobs f WHERE f.project_id=j.project_id AND f.created_at<=j.created_at
            AND f.kind IN ('file-index','code-facts','graph-build') AND f.state IN ('queued','running','paused','waiting')
        ))))
    ORDER BY (j.state='running') DESC,j.rowid LIMIT 1`, LEARN_KIND, job.id, job.id, new Date().toISOString())[0];
}

export function createLearnKind(dependencies: Partial<Dependencies> = {}, weeklyMode = false) {
  const deps = { ...defaults, ...dependencies };
  const kind: JobKind<unknown, Checkpoint> = {
    name: weeklyMode ? WEEKLY_KIND : LEARN_KIND, label: weeklyMode ? "Weekly learning" : DEEP_ANALYSIS,
    scope: "project", machineExclusive: true, sideEffects: "idempotent",
    ...(!weeklyMode ? { cancel: cancelLearning } : {}),
    ended(job, db) {
      const project = job.project_id;
      if (!project) return;
      clearLearningRows(db, project, job.id, true);
      if (!weeklyMode) trimObservations(db, project);
      if (job.state === "failed" && !weeklyMode) {
        const state = checkpoint(job);
        db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({
          gaps: state.gaps, recovered: state.recovered,
        }), job.id);
      }
      if (!["done", "done with gaps"].includes(job.state)) return;
      if (!weeklyMode) clearRunEffects(db, job);
      const state = checkpoint(job);
      const due = state.weeklyDue;
      if (!state.finish && due === undefined) return;
      const plan = state.finish ? (weeklyMode ? state.weeklyPlan! : Plan.parse(JSON.parse(job.params))) : undefined;
      if (plan?.reviewRead) clearReviewRead(db, project);
      const set = db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value");
      const pipeline = PipelineState.safeParse(state.v2);
      if (plan && pipeline.success && pipeline.data.cursor) {
        const cursor = pipeline.data.cursor as HarvestCursor;
        set.run(project, CURSOR_KEY, JSON.stringify({ ...cursor, repository: plan.source }));
      }
      if (weeklyMode || plan?.refresh) {
        const source = weeklyMode ? WeeklySchedule.parse(JSON.parse(job.params)) : undefined;
        const saved = db.prepare("SELECT value FROM settings WHERE scope=? AND key=?").get(project, SCHEDULE)?.value;
        if (source && saved !== JSON.stringify(source)) return;
        const schedule = plan ? scheduleFromPlan(plan, deps.next(deps.now())) : { ...source!, due: due! };
        set.run(project, SCHEDULE, JSON.stringify(schedule));
        if (state.home) publishWeeklyWake({ db, location: { home: state.home } });
      }
    },
    details(job, reader) {
      const summary = latestSummary(reader, job.id);
      const stored = job.project_id ? reader.all<{ value: string }>("SELECT value FROM settings WHERE scope=? AND key=?",
        job.project_id, publicationDropsKey(job.id))[0]?.value : undefined;
      const drops = readPublicationDrops(stored);
      return [summary, ...drops.map(row => `Did not save ${row.entryId} (${row.reason}). ${row.detail}`)].filter(Boolean).join("\n") || undefined;
    },
    display(job, reader) {
      const { outcome, gaps, rawPurged } = checkpoint(job);
      const finalReason = (!outcome || rawPurged) && job.state === "done with gaps" ? latestSummary(reader, job.id) : undefined;
      const action = [rawPurged ? finalReason : undefined, job.reason, ...gaps, finalReason].find(gap => gap &&
        /sign in|private repo|approved (?:ceiling|limit)|run mex learn|paid model reply could not be recovered/iu.test(gap));
      const summary = outcome ? [`read ${outcome.sources} sources`, `${outcome.learned} ${outcome.learned === 1 ? "rule" : "rules"} learned`,
        ...(outcome.toConfirm ? [`${outcome.toConfirm} to confirm`] : []), ...(action ? [action] : [])].join(" \u00b7 ")
        : action ?? undefined;
      return { used: Math.max(job.tokens_used, recordedModelSpend(reader, job.id)), summary };
    },
    interrupted(job, writer, backgroundStartup) {
      const resume = (state: Checkpoint) => publishedBatch(writer, job) || !job.progress
        ? {} : { checkpoint: JSON.stringify({ ...state, recovered: 1 }) };
      if (backgroundStartup) {
        const project = job.project_id!;
        const state = checkpoint(job);
        const params = JSON.parse(job.params) as LearningPlan;
        const pipeline = PipelineState.safeParse(state.v2).data;
        // A full-run approval is still valid after a restart. A serial stage has
        // the same named replies, charge ledger and publication receipts as a
        // parallel stage. Keep them until the job ends rather than buying it again.
        const resumable = !weeklyMode && params.ceiling === "unlimited" && Plan.safeParse(params).success
          && pipeline && !canTakeScreenRead(pipeline);
        if (!state.rawPurged && (resumable || streamedRead(writer, job)
          || writer.db.prepare("SELECT 1 FROM model_batches WHERE job_id=? AND admitted_at IS NOT NULL AND json_extract(pricing,'$.parallel')=1").get(job.id))) {
          return { ...resume(state), progress: publishedBatch(writer, job)
            ? "Finishing the saved batch after interruption" : "Resuming from the last finished batch" };
        }
        // Sources can be read again for free. A paid batch may already have
        // run, so keep only durable results after clearing temporary data.
        const admitted = writer.db.prepare("SELECT 1 FROM model_batches WHERE job_id=? AND admitted_at IS NOT NULL").get(job.id);
        const saved = job.results || reviewRows(writer, project, job.id).length;
        const screen = params.reviewRead && screenReview(writer, project, job.id);
        if (!state.rawPurged && (!state.v2 || pipeline && canTakeScreenRead(pipeline))
          && !admitted && !saved && screen && screen.checkedAt === savedReviewCheckedAt(writer.db, project)
          && writer.setting(project, learningRunPrefix(job.id) + REVIEW_FILL_PROGRESS)) {
          return { checkpoint: JSON.stringify({ ...state, prepared: params }), progress: "Continuing the reviewed code read" };
        }
        clearLearningRows(writer.db, project, job.id);
        return state.rawPurged || admitted || saved
          ? { checkpoint: JSON.stringify({ ...state, finish: false, rawPurged: true }), progress: "Finishing after interrupted learning was cleared" }
          : { checkpoint: JSON.stringify({ ...state, prepared: undefined, v2: undefined, ...(job.progress ? { recovered: 1 } : {}) }),
            // A GitHub job continues the saved review read; anything else reads its sources again.
            progress: params.reviewRead ? "Continuing the saved source read" : "Reading sources again after interruption" };
      }
      if (publishedBatch(writer, job)) return { progress: "Finishing the saved batch after interruption" };
      return { ...resume(checkpoint(job)), progress: "Resuming from the last finished batch" };
    },
    blockedBy(job, reader) {
      if (weeklyMode || job.request === "cancel") return;
      if (waitForSetup(job, reader)) return "Starts after the code map.";
      return deepQueueAhead(reader, job) ? "Waiting for an earlier Deep analysis run." : undefined;
    },
    ready(job, writer) {
      if (job.reason === CEILING_WAIT) return false;
      const state = checkpoint(job), now = deps.now();
      const parsed = JSON.parse(job.params);
      return (!state.retryAt || state.retryAt <= now)
        && (!weeklyMode || (weeklyRefreshPreference(writer, job.project_id!) === "on" && !sessionsActive(writer, now)))
        && automaticCheckoutEnabled(writer, job.project_id!, (weeklyMode ? WeeklySchedule.parse(parsed) : Plan.parse(parsed)).checkout, now);
    },
    async runBatch(context) {
      const { job, writer, progress } = context, project = job.project_id!, now = deps.now();
      const weekly = weeklyMode ? WeeklySchedule.parse(context.params) : undefined;
      const quoted = weekly ? undefined : Plan.parse(context.params);
      const state = checkpoint(job, quoted?.gaps);
      delete state.usageLimit;
      const params = weekly ?? quoted!;
      const spent = () => Math.max(0, recordedModelSpend(writer, job.id) - job.tokens_used);
      const outcomeFor = (v2: PipelineState): DeepOutcome => {
        const rows = reviewRows(writer, project, job.id);
        return { sources: sourcesRead(v2), learned: rows.length,
          keptAutomatically: rows.filter(row => row.status === "active").length,
          toConfirm: rows.filter(row => row.status === "proposed").length,
          dropped: Object.entries(v2.counts).filter(([name]) => name.startsWith("gate.drop-")).reduce((sum, [, n]) => sum + n, 0),
          tokens: recordedModelSpend(writer, job.id), minutes: Math.max(0, (deps.now() - Date.parse(job.created_at)) / 60_000) };
      };
      const finishGap = async (why: string, retry = now + DAY_MS): Promise<BatchResult<Checkpoint>> => {
        // A partial run may already have published rules in earlier batches.
        if (job.results || reviewRows(writer, project, job.id).length) {
          await refreshKnowledgeChecks(writer, project, params.checkout, context.signal);
        }
        return {
          checkpoint: { ...state, home: writer.location.home, weeklyDue: weekly ? retry : undefined,
            outcome: PipelineState.safeParse(state.v2).success ? outcomeFor(PipelineState.parse(state.v2)) : undefined },
          done: true, gaps: true, summary: why, tokens: spent(),
        };
      };
      if (weekly && weeklyRefreshPreference(writer, project) === "off") return { checkpoint: state, wait: WEEKLY_OFF, hold: "blocked" };
      if (!state.rawPurged) {
        if (weekly && weeklySchedule(writer, project) !== JSON.stringify(weekly)) return { checkpoint: state, done: true, summary: "A newer weekly schedule is in effect." };
        if (!automaticCheckoutEnabled(writer, project, params.checkout, now)) return { checkpoint: state, wait: "Waiting: MEX is off here", hold: "blocked" };
        if (weekly && sessionsActive(writer, now)) return waitForIdle(state, now);
        // Without it nothing that is paid for could be checked, or saved.
        if (!nativeBinary()) return { checkpoint: { ...state, retryAt: now + 60_000 }, wait: "Waiting: learning needs the installed check evaluator", hold: "blocked" };
      }
      await clearLearningChecks(writer.location.home, job.id);
      recoverNotes(writer, project);
      if (state.rawPurged) {
        // No source cursor advances when a run loses its input or model replies.
        const saved = reviewRows(writer, project, job.id).length;
        const summary = "Learning stopped after an interruption. Temporary sources and model replies were cleared. Run mex learn to start a new run.";
        return { ...await finishGap(summary), results: Math.max(0, saved - job.results) };
      }
      let client: ForgeClient | undefined;
      try {
        const remote = await readRemote(params.checkout);
        if (!remote.ok || remote.ambiguous || remote.unsupported || !isDeepStrictEqual(remote.repo, params.origin)
          || (!weekly && quoted?.remoteName && remote.name !== quoted.remoteName)) {
          return finishGap("The checkout's source repository changed.");
        }
        let recentHeaders: HarvestDeps["recentHeaders"];
        // Stop before any pipeline, stream, tree open, or paid call. A mismatched prepared plan,
        // harvest identity, or continued review read needs a new approval; dropping prepared and
        // reusing v2 would process saved content under the original quote.
        if (quoted && approvalMismatch(quoted, state, project, writer, job)) {
          return { checkpoint: reapprovalCheckpoint(state), done: true, gaps: true, summary: REAPPROVE, tokens: spent() };
        }
        const prepared = state.prepared && quoted && samePrepared(state.prepared, quoted) ? state.prepared : undefined;
        const plan = quoted ? approvedPlan(quoted, prepared) : state.weeklyPlan;
        if (weekly && plan) {
          const stop = weeklyPlanStop(weekly, plan);
          if (stop) return finishGap(stop);
        }
        if (weekly && !plan?.harvest) {
          progress?.("Checking sources on the default branch");
          let team, tree, recountGap = false;
          try {
            client = await deps.client(weekly);
            ({ tree, team } = await weeklySources(client, weekly, now));
          } finally {
            try { await queuePatternRecount(writer, project, weekly.checkout, team); }
            catch { recountGap = true; }
          }
          const next = await planWeekly(client, weekly, tree, now, savedCursor(writer, project, weekly.source), writer.setting(project, "learning.deep.issues") === "true");
          await sweepWeeklyRetirements(context, next, team);
          await sweepExpiredTrials(context, next, now);
          try { refreshOwnUsage(writer, { maxBytes: 512 << 10, maxFiles: 12, maxDiscoveryEntries: 256 }); } catch { /* admission requires measured usage */ }
          const gaps = recountGap ? [...next.gaps, "The weekly pattern recount could not be queued."] : next.gaps;
          return { checkpoint: { gaps, weeklyPlan: next }, progress: "Weekly sources selected" };
        }
        // An old plan, or a checkpoint this version cannot read, cannot continue. The person starts a new run.
        const restart = "This run can't continue. Run mex learn to start it again.";
        // Reject an unreadable saved pipeline before tree, forge, or model work, including older jobs.
        const decoded = PipelineState.safeParse(state.v2);
        if (state.v2 && !decoded.success) return finishGap(restart);
        if (!plan?.harvest) return finishGap(restart);
        const tree = await PinnedTree.open(plan.checkout, plan.head);
        if (!tree) return finishGap("The approved Git revision is no longer readable in this checkout.");
        const v2 = decoded.success ? decoded.data : initialState(savedCursor(writer, project, plan.source));
        let active = plan;
        const harvestOpen = v2.phase === "harvest" && !streamedRead(writer, job)?.state.harvestDone;
        // Recheck live metadata on every resumed batch, including after harvest.
        // A review-history read already checks this client, source and selection,
        // so that same batch does not repeat the lookup first. Never load a prior
        // harvest or review body just to confirm access.
        client = await deps.client(plan);
        client.signal ??= context.signal;
        if (harvestOpen && active.reviewRead) {
          if (client.anonymous) throw new SourceError("login");
          const screen = screenReview(writer, project, job.id);
          if (screen && canTakeScreenRead(v2)
            && state.prepared?.harvest?.id === quoted?.harvest?.id && screen.checkedAt !== savedReviewCheckedAt(writer.db, project)) {
            state.prepared = undefined;
          }
        }
        const readingReviews = harvestOpen && !!active.reviewRead && !state.prepared;
        if (!readingReviews) {
          if (plan.reviewRead || plan.origin.host === "github.com") {
            if (client.anonymous) throw new SourceError("login");
            const access = await selectReviewAccess(client, accessWindow(plan));
            if (!isDeepStrictEqual(access.source, plan.source) || access.visibility !== plan.visibility) {
              return finishGap(weekly ? "Source access changed. Run mex learn before weekly learning continues."
                : "Source access changed. Run mex learn to start it again.");
            }
          } else {
            // Public GitLab metadata is readable without a token. Recheck source,
            // parent and visibility on every batch, including triage/write resume.
            // Weekly and forge-read plans still need a sign-in; local-only public
            // GitLab quotes do not.
            const bands = (plan.harvest as unknown as HarvestPlan).inventory?.bands.length;
            if (client.anonymous && (weekly || bands)) throw new SourceError("login");
            const access = await hosts[plan.origin.host].access(client);
            if (!isDeepStrictEqual(access.source, plan.source) || access.visibility !== plan.visibility) {
              return finishGap("Source access changed. Run mex learn to start it again.");
            }
          }
        }
        if (harvestOpen) {
          client ??= await deps.client(active);
          client.signal ??= context.signal;
          if (active.reviewRead) {
            if (client.anonymous) throw new SourceError("login");
            const screen = screenReview(writer, project, job.id);
            if (!state.prepared) {
              progress?.("Reading review history on GitHub");
              const review: ReviewProgress = { access: { source: active.source, visibility: active.visibility } };
              const publish = (view: ReviewProgress) => {
                try { saveActivity(context, reviewActivity(active.agent, job.created_at, view)); }
                catch { /* A screen update must not hold up the read. */ }
              };
              // While GitHub responds, keep the offer's count or the last count from an interrupted read.
              try {
                const saved = JSON.parse(writer.setting(project, activityKey(job.id)) ?? "null") as DeepActivity | null;
                if (!saved?.review) publish(review);
                else Object.assign(review, saved.review);
              } catch { publish(review); }
              const stop = new AbortController();
              const interrupt = () => stop.abort();
              if (context.signal?.aborted) interrupt();
              else context.signal?.addEventListener("abort", interrupt, { once: true });
              const read = await readReviews(writer, project, active.origin, active, client, review, stop, deps.now, {
                onProgress: publish, expected: { source: active.source, visibility: active.visibility },
              }).finally(() => context.signal?.removeEventListener("abort", interrupt));
              // The job waits the same way for a read that ended short as for any other source problem.
              if (read.kind === "offline") throw new SourceError("offline");
              if (read.kind === "slow") throw new SourceError("timeout");
              if (read.kind === "login" || read.kind === "private") throw new SourceError("login");
              if (read.kind === "later") throw new SourceError("rate-limit", read.retryAt);
              if (read.kind === "changed") return finishGap("Source access changed. Run mex learn to start it again.");
              if (read.kind !== "ready") {
                return { checkpoint: { ...state, retryAt: deps.now() + 3000 }, wait: reviewReadNotice(read) ?? "Waiting for the review read", hold: holdForReviewRead(read.kind) };
              }
              const { access, items } = read.snapshot;
              recentHeaders = read.snapshot.recentHeaders;
              // Keep the approved source. A different fork or parent needs a new quote.
              if (!isDeepStrictEqual(access.source, active.source) || access.visibility !== active.visibility) {
                return finishGap("Source access changed. Run mex learn to start it again.");
              }
              if (screen && screen.checkedAt === read.snapshot.checkedAt) state.prepared = active;
              else {
                // A deferred GitHub inventory must retain the original approval,
                // including a finite source budget, request cap (including 0),
                // pinned defaultHead, and selected remote. An unlimited model
                // ceiling does not widen those harvest limits. A quote that
                // omitted requestBudget keeps planHarvest's original default.
                const originalBudget = approvedHarvestBudget(quoted?.harvest?.budget);
                const originalRequest = approvedHarvestBudget(harvestField(quoted?.harvest, "requestBudget"));
                const defaultHead = approvedDefaultHead(quoted?.harvest ?? active.harvest);
                const remoteName = approvedRemoteName(quoted);
                const harvest = await planHarvest({
                  budget: originalBudget ?? (quoted?.ceiling === "unlimited" ? "unlimited" : DEFAULT_HARVEST_BUDGET),
                  checkout: active.checkout, head: active.head, source: active.source, agent: active.agent,
                  since: active.since, until: active.until, issues: !!active.harvest?.issues,
                  ...(originalRequest !== undefined ? { requestBudget: originalRequest } : {}),
                  ...(defaultHead ? { defaultHead } : {}),
                  ...(remoteName ? { remoteName } : {}),
                  ...(active.harvest?.recentDecisions === true ? { recentDecisions: true } : {}),
                }, { client: harvestClient(client, active.source), tree, reviewItems: items }, savedCursor(writer, project, active.source));
                state.prepared = active = { ...active, harvest: { ...harvest } };
              }
            }
          } else if (client.anonymous && (weekly || (active.harvest as unknown as HarvestPlan).inventory?.bands.length)) {
            throw new SourceError("login");
          }
        }
        const gaps = new Set(state.gaps);
        // Each batch closes its own connections. Every resumed batch reopens the
        // source to revalidate metadata; lookups and process-rule checks reuse that client.
        const openClient = async () => {
          if (context.signal?.aborted) throw new Stopped();
          client ??= await deps.client(active);
          client.signal ??= context.signal;
          return client;
        };
        const lookupRepository = active.origin.host === "github.com" ? async (slug: string) =>
          githubRepositoryName(await openClient(), slug) : undefined;
        const out = await runPipelineBatch({ context, plan: active as LearningPlan & { harvest: HarvestPlan }, state: v2,
          deps: { model: deps.model, now: deps.now, client: client && harvestClient(client, active.source), tree, recentHeaders,
            firstRules: deps.firstRules, stagedFiles: deps.stagedFiles, lookupRepository,
            openPracticeClient: async () => harvestClient(await openClient(), active.source),
            ...(active.reviewRead ? {
              savedChange: (key: string) => savedReviewChange(writer.db, project, key),
              reviewCheckedAt: () => savedReviewCheckedAt(writer.db, project),
            } : {}) }, weekly: !!weekly, gaps });
        if (!weekly && active.ceiling !== "unlimited" && recordedModelSpend(writer, job.id) > active.ceiling) gaps.add("The last batch exceeded the approved limit.");
        // A learned pattern has no count until the index is built with it. The first rules don't wait for the rest.
        if (out.results && !job.results || out.done && job.results + out.results > 0) {
          try { await queuePatternRecount(writer, project, plan.checkout, undefined, out.done && !weekly ? context : undefined); }
          catch { gaps.add("The learned patterns could not be counted yet."); }
        }
        const next: Checkpoint = { ...state, retryAt: undefined, launchRetry: undefined, v2: out.state, gaps: [...gaps].slice(0, 24), finish: out.done,
          home: out.done ? writer.location.home : undefined };
        if (out.done) {
          next.outcome = outcomeFor(out.state);
          if (!weekly && next.outcome.keptAutomatically) next.wouldFire = await replayPastCommits(writer, job, plan.checkout);
          await refreshKnowledgeChecks(writer, project, plan.checkout, context.signal);
        }
        return { checkpoint: next, results: out.results, tokens: spent(), done: out.done,
          gaps: out.done && next.gaps.length > 0, summary: pipelineSummary(out.state, next.gaps), progress: out.progress };
      } catch (error) {
        if (error instanceof Stopped && writer.db.prepare("SELECT request FROM jobs WHERE id=?").get(job.id)?.request) {
          return { checkpoint: state, wait: "Waiting to continue deep analysis", hold: "soon", until: deps.now() + SOON_RETRY_MS };
        }
        if (error instanceof ScreenReviewChanged) {
          writer.db.prepare(`UPDATE settings SET value='' WHERE scope=? AND key=?
            AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND owner=? AND state='running')`)
            .run(project, screenMetaKey(job.id), job.id, job.owner);
          return { checkpoint: { ...state, prepared: undefined }, progress: "Checking the saved review history again" };
        }
        if (weekly && !isModelLaunchError(error)) {
          if (error instanceof AgentActive) return waitForIdle(state, deps.now());
          if (error instanceof ModelWaitError || error instanceof SourceError || error instanceof ModelRunError
            || error instanceof RefreshDeferred || error instanceof KnowledgeError) {
            const why = error instanceof ModelWaitError && error.reason === "cap"
              ? `The measured rolling ${modelCapPercent(writer)}% allowance is unavailable or cannot cover the next weekly batch.`
              : error instanceof KnowledgeError && error.code !== "LEARN_SOURCES" ? "The local or team knowledge could not be read for weekly learning." : error.message;
            return finishGap(why);
          }
        }
        if (error instanceof SourceError && error.problem === "moved") return finishGap(error.message);
        const wait = waitOn(error, state, deps.now());
        if (wait) return wait;
        throw error;
      } finally { await client?.close(); }
    },
  };
  return kind;
}

registerJobKind(createLearnKind());
registerJobKind(createLearnKind({}, true));
