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
import { clearLearningChecks, origin, PinnedTree } from "./git.js";
import { hosts } from "./hosts.js";
import { DEEP_ANALYSIS, LEARN_KIND, Plan, type LearningPlan } from "./plan.js";
import { DEFAULT_HARVEST_BUDGET, planHarvest } from "./harvest/index.js";
import { readReviews, reviewReadNotice, savedReviewChange, savedReviewCheckedAt, type ReviewProgress } from "./review-read.js";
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
        if (!isDeepStrictEqual(await origin(params.checkout), params.origin)) return finishGap("The checkout's source repository changed.");
        let recentHeaders: HarvestDeps["recentHeaders"];
        const plan = state.prepared && quoted ? { ...state.prepared, ceiling: quoted.ceiling } : quoted ?? state.weeklyPlan;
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
        if (!plan?.harvest) return finishGap(restart);
        const tree = await PinnedTree.open(plan.checkout, plan.head);
        if (!tree) return finishGap("The approved Git revision is no longer readable in this checkout.");
        const decoded = PipelineState.safeParse(state.v2);
        if (state.v2 && !decoded.success) return finishGap(restart);
        const v2 = decoded.success ? decoded.data : initialState(savedCursor(writer, project, plan.source));
        let active = plan;
        if (v2.phase === "harvest" && !streamedRead(writer, job)?.state.harvestDone) {
          client = await deps.client(active);
          if (active.reviewRead) {
            if (client.anonymous) throw new SourceError("login");
            const screen = screenReview(writer, project, job.id);
            if (screen && canTakeScreenRead(v2)
              && state.prepared?.harvest?.id === quoted?.harvest?.id && screen.checkedAt !== savedReviewCheckedAt(writer.db, project)) {
              state.prepared = undefined;
            }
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
              const read = await readReviews(writer, project, active.origin, active, client, review, stop, deps.now, { onProgress: publish })
                .finally(() => context.signal?.removeEventListener("abort", interrupt));
              // The job waits the same way for a read that ended short as for any other source problem.
              if (read.kind === "offline") throw new SourceError("offline");
              if (read.kind === "slow") throw new SourceError("timeout");
              if (read.kind === "login" || read.kind === "private") throw new SourceError("login");
              if (read.kind === "later") throw new SourceError("rate-limit", read.retryAt);
              if (read.kind !== "ready") {
                return { checkpoint: { ...state, retryAt: deps.now() + 3000 }, wait: reviewReadNotice(read) ?? "Waiting for the review read", hold: holdForReviewRead(read.kind) };
              }
              const { access, items } = read.snapshot;
              recentHeaders = read.snapshot.recentHeaders;
              // The quote names a fork's upstream. The read keeps the fork when the team's reviews are there.
              const fork = !isDeepStrictEqual(access.source, active.source) && isDeepStrictEqual(access.source, active.origin)
                && (access.visibility === "public" || active.visibility === "private");
              if (fork) active = { ...active, source: access.source };
              else if (!isDeepStrictEqual(access.source, active.source) || access.visibility !== active.visibility) {
                return finishGap("Source access changed. Run mex learn to start it again.");
              }
              if (screen && screen.checkedAt === read.snapshot.checkedAt) state.prepared = active;
              else {
                // A deferred GitHub inventory must retain the original approval,
                // including the finite source budget of pre-upgrade jobs.
                const originalBudget = quoted?.harvest?.budget;
                const harvest = await planHarvest({
                  budget: quoted?.ceiling === "unlimited" ? "unlimited"
                    : typeof originalBudget === "number" ? originalBudget : DEFAULT_HARVEST_BUDGET,
                  checkout: active.checkout, head: active.head, source: active.source, agent: active.agent,
                  since: active.since, until: active.until, issues: !!active.harvest?.issues,
                  ...(active.harvest?.recentDecisions === true ? { recentDecisions: true } : {}),
                }, { client: harvestClient(client, active.source), tree, reviewItems: items }, savedCursor(writer, project, active.source));
                state.prepared = active = { ...active, harvest: { ...harvest } };
              }
            }
          } else {
            if (client.anonymous && (weekly || (active.harvest as unknown as HarvestPlan).inventory?.bands.length)) throw new SourceError("login");
            const access = await hosts[active.origin.host].access(client);
            const renamed = client.renamed;
            if (!isDeepStrictEqual(access.source, active.source) || access.visibility !== active.visibility) {
              if (renamed && isDeepStrictEqual(access.source, renamed) && access.visibility === active.visibility && renamed.host === active.origin.host) {
                active = { ...active, source: access.source, origin: { ...active.origin, slug: access.source.slug } };
              } else return finishGap("Source access changed. Run mex learn to start it again.");
            }
          }
        }
        const gaps = new Set(state.gaps);
        // Each batch closes its own connections. Later batches reopen the
        // source only for an actual repository lookup or process-rule check.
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
