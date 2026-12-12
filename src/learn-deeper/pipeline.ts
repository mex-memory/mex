import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { automaticWorkEnabled, checkoutOn } from "../controls/index.js";
import { buildIndex } from "../file-index/build.js";
import { globToRegExp } from "../file-index/glob.js";
import { indexDirectory } from "../file-index/store.js";
import { registerLiterals } from "../knowledge/check.js";
import { isLearnedEntry, parseEntry, serializeEntry } from "../knowledge/entry.js";
import { propose, type Proposal } from "../knowledge/gate.js";
import type { GateContext } from "../knowledge/gate-types.js";
import { learnedRefused, learnedRefusalKey, learnedWaitingKey } from "../knowledge/mutations.js";
import { readNotes, snapshotNotes } from "../knowledge/personal-store.js";
import { producerEntryId } from "../knowledge/producers.js";
import { claimHash, retiredClaimHashes, tombstone } from "../knowledge/state.js";
import { ModelWaitError, type runModel } from "../model-runner/index.js";
import { modelAgent } from "../model-runner/agents.js";
import { isModelLaunchError, ModelRunError } from "../model-runner/errors.js";
import { APPROVED_MODEL_PARALLELISM, recoverModelBatches, supportsParallelModelCalls, withModelJob } from "../model-runner/budget-queue.js";
import { CEILING_WAIT, recordedModelSpend, tokenCount } from "../model-runner/consent.js";
import type { RecordWriter } from "../record/index.js";
import type { BatchContext } from "../record/jobs.js";
import { learningRunPrefix } from "../record/learning-rows.js";
import { shortHash } from "../record/project.js";
import { activityFor, noteDeepRules, saveActivity, saveDeepRules, sourceSubject, stageOfCall, type DeepActivity, type DeepRule, type Subject } from "./activity.js";
import { rememberNote, rememberObservationLinks, rememberObservations, rememberSetting } from "./cancel.js";
import { coverageKey, learningProof, makeNoteProof, noteKey, readTeamCoverage, saveSourceReads, sourceRead, type SourceRef } from "./coverage.js";
import { dispositionKey, mergeDispositions, readDispositions, type CandidateDisposition } from "./dispositions.js";
import type { WriterModel } from "./entries.js";
import { Stopped } from "./forge.js";
import { revision, type PinnedTree } from "./git.js";
import { candidateSignal, mergeGapLines } from "./harvest/evidence.js";
import { censusQuote, PATTERNS_PER_BATCH, packDocumentSources } from "./harvest/estimate.js";
import { fillReviewBatch, harvestBatch } from "./harvest/index.js";
import type { Candidate, HarvestCursor, HarvestDeps, HarvestPlan, ReviewFillEvidence, ReviewFillGroup } from "./harvest/types.js";
import { branchScope, staleDoc } from "./history-docs.js";
import { networkGroups, networkProofKey, networkRowKey, readNetworkGroups } from "./network-proof.js";
import { collectGateEvidence, gateBatches, gateParts, gateRuleLimit, parseGate, type GateEvidence, type GateRule, type GateVerdict } from "./norm-gate.js";
import { defaultRuleTexts, defaultsScope, DEFAULTS_REPORT, DEFAULTS_SETTING, parseDefaultsReport } from "../knowledge/agent-defaults.js";
import { docsParts, normParts, packObservations, parseDocs, parseNorms, type Draft, type EarlierNorm } from "./norm-writer.js";
import { observationCutoff, readObservations, saveObservations, supportObservations } from "./observations.js";
import { LEARN_KIND, promptEstimate, type LearningPlan } from "./plan.js";
import { chunkCandidates, REUSED_READ, REVIEW_FILL_PROGRESS, reviewFillGroup, screenMetaKey, ScreenReviewChanged, takeScreenRead, type ScreenTake } from "./screen-read.js";
import { promptText, type PromptParts } from "./prompt-parts.js";
import { packMore, packUnits, reviewUnits, renderUnits, unitKey, type OpenPack, type PRUnit } from "./pr-units.js";
import { procedureParts, procedureProposal, procedureSamples, type ProcedureSample } from "./procedures.js";
import { proveEntry, stoppingType, type ProofResult } from "./prove.js";
import { routeEntry, type Routed } from "./route.js";
import { sourceDigest, type Repository } from "./source.js";
import { runStageCalls, type StageCalls, type StageControl } from "./stage-calls.js";
import { COMPACT_TRIAGE_VERSION, nearEmptyTriage, parseTriage, triageParts, type Observation } from "./triage.js";
import { replyJson } from "./reply.js";
import { sessionsActive } from "./weekly-schedule.js";
import { evidencePairs, parsePatterns, patternParts, type PatternInput, type WriterEntry } from "./write.js";

/** A best-model writer or gate call may think past the runner's default five minutes; the process cap is fifteen. */
const BEST_CALL_TIMEOUT_MS = 12 * 60_000;

export const PIPELINE_LIMITS = { stagedFiles: 2000 } as const;
const PITFALL_PATTERN_VERSION = 26;
export const Phase = z.enum(["harvest", "triage", "write", "finish"]);
export const trialReceiptKey = (jobId: string) => "learning.deep.trials." + jobId;
type TrialEntry = { id: string; issues?: number; procedure?: true; learned?: true; linter?: true; alternatives?: number };
export const PipelineState = z.object({
  version: z.union([z.literal(22), z.literal(23), z.literal(24), z.literal(COMPACT_TRIAGE_VERSION), z.literal(PITFALL_PATTERN_VERSION)]),
  phase: Phase, cursor: z.unknown().optional(),
  chunks: z.number().int().nonnegative(), harvestDone: z.boolean(), triaged: z.number().int().nonnegative(),
  early: z.boolean(), batches: z.number().int().nonnegative(), written: z.number().int().nonnegative(),
  counts: z.record(z.string().max(64), z.number().finite().nonnegative()),
  procedures: z.number().int().nonnegative().max(5).optional(),
}).strict();
export type PipelineState = z.infer<typeof PipelineState>;
export const CURSOR_KEY = "learning.deep.cursor";
export function savedCursor(reader: { setting(scope: string, key: string): string | undefined | null }, project: string): HarvestCursor | undefined {
  try {
    const cursor = JSON.parse(reader.setting(project, CURSOR_KEY) ?? "null") as HarvestCursor | null;
    if (cursor?.sources) return cursor;
  } catch { /* An unreadable cursor starts a new scan. */ }
}

export const initialState = (cursor?: HarvestCursor): PipelineState =>
  // Older jobs keep their prompt bytes so a saved reply still matches.
  ({ version: PITFALL_PATTERN_VERSION, phase: "harvest", cursor, chunks: 0, triaged: 0, early: false, harvestDone: false, batches: 0, written: 0, counts: {} });

export function canTakeScreenRead(state: PipelineState): boolean {
  return state.phase === "harvest" && state.chunks === 0 && !state.harvestDone
    && state.counts["read.reused"] === undefined && state.counts["read.fresh"] === undefined;
}

export class AgentActive extends Error {}

/** The checkout's upstream can be a different repository on the same forge. */
export function harvestClient(client: NonNullable<HarvestDeps["client"]>, source: Repository): NonNullable<HarvestDeps["client"]> {
  return { repo: source, anonymous: client.anonymous, get: client.get.bind(client), graphql: client.graphql.bind(client) };
}

type Context = BatchContext<unknown, unknown>;
export interface PipelineDeps {
  model: typeof runModel;
  now: () => number;
  /** Forge access for the harvest; undefined for local-only runs. */
  client?: HarvestDeps["client"];
  savedChange?: HarvestDeps["savedChange"];
  reviewCheckedAt?: () => number | undefined;
  tree: PinnedTree;
  /** Strong candidates that start the first rules, when not the usual number. */
  firstRules?: number;
  stagedFiles?: number;
}
export interface PipelineInput {
  context: Context;
  plan: LearningPlan & { harvest: HarvestPlan };
  state: PipelineState;
  deps: PipelineDeps;
  weekly: boolean;
  gaps: Set<string>;
  /** The live view's state for this batch, and what the next model call reads. Observing never holds up the job. */
  activityState?: PipelineState;
  subject?: Subject;
  activeCalls?: Map<string, NonNullable<DeepActivity["current"]> & { stage: number }>;
  stageControl?: StageControl;
}

const key = (job: { id: string }, name: string) => learningRunPrefix(job.id) + name;
export function publishedBatch(reader: Pick<RecordWriter, "setting">, job: Context["job"]): boolean {
  if (!job.checkpoint || !job.project_id) return false;
  const parsed = PipelineState.safeParse(JSON.parse(job.checkpoint).v2);
  if (!parsed.success) return false;
  const { phase, early } = parsed.data;
  const name = phase === "write" ? "window" : phase === "triage" && !early ? "early" : undefined;
  return !!name && !!reader.setting(job.project_id, key(job, name + ".done"));
}

const add = (counts: PipelineState["counts"], name: string, n = 1) => { if (n) counts[name] = (counts[name] ?? 0) + n; };

function save({ writer, job }: Context, name: string, value: unknown): void {
  const saved = writer.db.prepare(`INSERT INTO settings(scope,key,value)
    SELECT ?,?,? FROM jobs WHERE id=? AND owner=? AND state='running'
    ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`)
    .run(job.project_id!, key(job, name), JSON.stringify(value), job.id, job.owner);
  if (!saved.changes) throw new Error("Learning lost its job before saving.");
}
function load<T>(context: Context, name: string): T | undefined {
  const raw = context.writer.setting(context.job.project_id!, key(context.job, name));
  return raw ? JSON.parse(raw) as T : undefined;
}

/** A durable per-candidate reason. The key is not job-scoped, so cleanup keeps it. */
function noteDispositions(context: Context, rows: readonly CandidateDisposition[]): void {
  if (!rows.length || !context.job.project_id) return;
  const project = context.job.project_id;
  const stored = dispositionKey(context.job.id);
  const merged = mergeDispositions(readDispositions(context.writer.setting(project, stored)), rows);
  const saved = context.writer.db.prepare(`INSERT INTO settings(scope,key,value)
    SELECT ?,?,? FROM jobs WHERE id=? AND owner=? AND state='running'
    ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`)
    .run(project, stored, JSON.stringify(merged), context.job.id, context.job.owner);
  if (!saved.changes) throw new Error("Learning lost its job before saving.");
}

/** One learned entry of a run, as the review list shows it (job E2; the Hub's Review page reads the same rows). */
export interface ReviewRow {
  entryId: string; claim: string; label: string; support: number; reviewers: number; proven: boolean;
  status: "active" | "proposed" | "retired"; route: string; signal: "strong" | "weak"; link: string;
}
/** The review rows of one learning run; this row is not job-scoped, so it outlives the run's raw text. */
export const reviewRowsKey = (jobId: string) => `learning.deep.review.${jobId}`;
export function reviewRows(reader: { setting(scope: string, key: string): string | undefined | null }, project: string, jobId: string): ReviewRow[] {
  try {
    const key = reviewRowsKey(jobId);
    return [...JSON.parse(reader.setting(project, key + ".overflow") ?? "[]"), ...JSON.parse(reader.setting(project, key) ?? "[]")] as ReviewRow[];
  } catch { return []; }
}

function saveReviewRows(set: ReturnType<RecordWriter["db"]["prepare"]>, project: string, jobId: string, rows: ReviewRow[]): void {
  const key = reviewRowsKey(jobId);
  // Older readers still see the newest 200. The terminal can review the whole run.
  set.run(project, key, JSON.stringify(rows.slice(-200)));
  if (rows.length > 200) set.run(project, key + ".overflow", JSON.stringify(rows.slice(0, -200)));
}

function updateActivity(input: PipelineInput, item?: Subject, result?: string): void {
  const { context, plan, activityState } = input;
  if (!activityState) return;
  try {
    const old = load<DeepActivity>(context, "activity");
    const recent = item && result ? [{ ...item, result }, ...(old?.recent ?? [])].slice(0, 5) : old?.recent;
    const active = [...(input.activeCalls?.values() ?? [])];
    const first = active[0];
    const activity = activityFor(activityState, plan.agent, context.job.created_at,
      recordedModelSpend(context.writer, context.job.id), recent, first?.stage, plan.harvest);
    if (first) {
      const { stage, startedAt, subject, title } = first;
      activity.current = active.length === 1 ? { startedAt, subject, title }
        : { startedAt, subject: `${active.length} ${stage === 1 ? "source" : "rule"} batches` };
      if (active.length > 1) activity.source = { subject, title };
    }
    saveActivity(context, activity);
  } catch { /* Observing a job cannot hold up the job. */ }
}

/** What the live view says a finished call returned, from the reply's own shape. */
function replySummary(text: string): string {
  const parsed = replyJson(text);
  const list = (name: string) => {
    const value = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>)[name] : undefined;
    return Array.isArray(value) ? value : undefined;
  };
  const observations = list("observations")?.length ?? list("o")?.filter(row => row && typeof row === "object" && !Array.isArray(row)).length;
  const norms = list("norms")?.length, rules = list("rules")?.length, patterns = list("patterns")?.length, verdicts = list("verdicts")?.length;
  if (observations !== undefined) return `${observations} observation${observations === 1 ? "" : "s"} kept`;
  if (norms !== undefined || rules !== undefined) return `${(norms ?? 0) + (rules ?? 0)} rules drafted`;
  if (patterns !== undefined) return `${patterns} patterns proposed`;
  if (verdicts !== undefined) return `${verdicts} rules checked`;
  return "Reply received";
}

/** One model call under the run's consent: the approved ceiling, or weekly's automatic allowance. */
interface Reply { text: string; model: WriterModel; tokens: number; lost?: true; promptHash?: string }
function fixedOf(parts: PromptParts): string {
  return parts.evidence ? parts.fixed : "";
}
function modelParallelism(input: PipelineInput): number {
  return !input.weekly && supportsParallelModelCalls(modelAgent(input.plan.agent)) ? APPROVED_MODEL_PARALLELISM : 1;
}
function checkCallStop(input: PipelineInput): void {
  if (input.stageControl?.stopping() || input.context.signal?.aborted) throw new Stopped();
  if (input.stageControl) checkJobRequest(input);
}

async function call(input: PipelineInput, name: string, prompt: string, role: "cheap" | "best", rules: number,
  fixed = "", singleAttempt = false): Promise<Reply> {
  const { context, plan, deps, weekly } = input;
  const promptHash = sourceDigest(prompt);
  const saved = load<Reply>(context, `reply.${name}`);
  if (saved) {
    if (saved.lost) input.gaps.add("A paid model reply could not be recovered after an interruption.");
    // Earlier entries can change while a job is paused. A saved answer only describes its original questions.
    return saved.promptHash === promptHash ? saved : { ...saved, text: "" };
  }
  const { writer, job } = context;
  checkCallStop(input);
  const stage = `call.${name}`;
  const started = load<{ lastBatch: number; rejectedThrough?: number; tagged?: true }>(context, stage);
  const attemptScope = `job_id=? AND id>?
    AND (json_extract(pricing,'$.stage')=? OR (json_extract(pricing,'$.stage') IS NULL AND id>?))`;
  const attempts = writer.db.prepare(`SELECT id,state,charged_units FROM model_batches
    WHERE ${attemptScope} AND (charged_units>0 OR state='running')
    ORDER BY state='running' DESC,charged_units DESC LIMIT 1`);
  // Untagged old admissions can only be matched with the saved attempt boundary.
  const findAttempt = () => attempts.get(job.id, started?.rejectedThrough ?? 0, stage, started?.tagged ? null : started?.lastBatch ?? null);
  let prior = findAttempt();
  // A dead running row must become charged before deciding whether to retry.
  if (prior?.state === "running") {
    recoverModelBatches(writer);
    prior = findAttempt();
  }
  if (prior?.charged_units) {
    // The runner recorded the charge but died before saving the answer.
    input.gaps.add("A paid model reply could not be recovered after an interruption.");
    const reply: Reply = { text: "", lost: true, model: { id: "unknown", version: "unknown" }, tokens: recordedModelSpend(writer, job.id, Number(prior.id)), promptHash };
    save(context, `reply.${name}`, reply);
    return reply;
  }
  if (prior?.state === "running") throw new ModelWaitError("queue");
  const estimate = promptEstimate(prompt, plan.agent, role === "cheap" ? 0 : rules);
  // Procedure naming is a trial on the automatic allowance, not part of the consented quote.
  const procedure = name.startsWith("procedure.");
  const fits = () => tokenCount(estimate) <= plan.ceiling - recordedModelSpend(writer, job.id, undefined, true);
  if (!weekly && !procedure && !fits()) throw new ModelWaitError("cap", CEILING_WAIT);
  if (weekly && sessionsActive(writer, deps.now())) throw new AgentActive();
  const before = Number(writer.db.prepare("SELECT max(id) id FROM model_batches WHERE job_id=?").get(job.id)?.id ?? 0);
  const lastBatch = started?.lastBatch ?? before;
  save(context, stage, started ?? { lastBatch, tagged: true });
  const attemptSpend = () => writer.db.prepare(`SELECT id FROM model_batches WHERE ${attemptScope} AND admitted_at IS NOT NULL`)
    .all(job.id, before, stage, started && !started.tagged ? before : null)
    .reduce((total, row) => total + recordedModelSpend(writer, job.id, Number(row.id)), 0);
  const step = stageOfCall(name);
  const subject = input.subject ?? { subject: "Rules and evidence" };
  const agent = modelAgent(plan.agent);
  // The measured Claude run wrote far more batch-specific input than these stages read back.
  // The early and final gate share their repository evidence.
  const disablePromptCaching = agent === "claude" && input.state.version >= COMPACT_TRIAGE_VERSION
    && /^(?:triage|norm|docs|pattern)\./u.test(name);
  const ask = () => deps.tree.withCheckFiles(writer.location.home, job.id, [], async executionDirectory => {
    checkCallStop(input);
    const output = await withModelJob({ jobId: job.id, batch: job.batch, projectId: job.project_id,
      recordHome: writer.location.home, stage, parallel: !!input.stageControl && modelParallelism(input) > 1 }, () => deps.model({
      // Every learning call is text in, JSON out: Codex needs none of its tools or agent instructions.
      agent, setup: procedure ? "mixed" : plan.setup, role, projectRoot: plan.checkout, executionDirectory, allowNonGit: true, isolatedText: true,
      // A best-model writer or gate call over a large window can think for more than the default five minutes.
      ...(role === "best" ? { timeoutMs: BEST_CALL_TIMEOUT_MS } : {}),
      purpose: procedure ? "learn-deeper-procedure" : role === "cheap" ? "learn-deeper-filter" : LEARN_KIND, prompt,
      ...(fixed ? { fixed } : {}),
      ...(disablePromptCaching ? { disablePromptCaching } : {}),
      signal: context.signal,
      ...(weekly || procedure ? { automatic: { estimate, measuredUsageOnly: true } } : { consented: { ceiling: plan.ceiling, estimate } }),
    })).catch(error => {
      // Stop dispatch before this private directory's cleanup can free a sibling's slot.
      if (isModelLaunchError(error) || (error instanceof ModelRunError && error.category === "usage_limit")) input.stageControl?.stop(error);
      // A provider refusal counts against spend, but can't have left an answer behind.
      if (error instanceof ModelRunError && (error.category === "usage_limit" || error.category === "authentication")) {
        const rejected = writer.db.prepare(`SELECT max(id) id FROM model_batches WHERE ${attemptScope}
          AND state IN ('done','interrupted')`).get(job.id, before, stage, started && !started.tagged ? before : null)?.id;
        if (rejected != null) save(context, stage, { lastBatch, tagged: true, rejectedThrough: Number(rejected) });
      }
      throw error;
    });
    const { writerModel } = await import("./job.js");
    const reply: Reply = { text: output.text, model: writerModel(output), tokens: attemptSpend(), promptHash };
    save(context, `reply.${name}`, reply);
    return reply;
  });
  let reply: Reply | undefined;
  input.activeCalls?.set(stage, { ...subject, stage: step, startedAt: new Date(deps.now()).toISOString() });
  updateActivity(input);
  try {
    try { reply = await ask(); }
    catch (error) {
      // Try once more while the allowance covers it. Resuming would treat the charged attempt as lost.
      const transient = error instanceof ModelRunError && (error.category === "failed" || error.category === "protocol" || error.category === "timeout");
      if (!transient) throw error;
      if (singleAttempt) {
        // The caller has an answer to fall back to. Save this outcome for resume.
        reply = { text: "", model: { id: "unknown", version: "unknown" }, tokens: attemptSpend(), promptHash };
        save(context, `reply.${name}`, reply);
        return reply;
      }
      if (!weekly && !procedure && !fits()) throw error;
      reply = await ask();
    }
    if (!reply) throw new Error("The model could not start in its private workspace.");
    return reply;
  } finally {
    input.activeCalls?.delete(stage);
    updateActivity(input, subject, reply ? replySummary(reply.text) : "Paused or interrupted");
  }
}

/** One more try at an answer that couldn't be read, when the allowance covers it. Nothing waits for it. */
async function retry(...args: Parameters<typeof call>): Promise<Reply | undefined> {
  try { return await call(...args); }
  catch (error) {
    if (!(error instanceof ModelWaitError && error.reason === "cap")) throw error;
    return undefined;
  }
}

function candidateRef(plan: LearningPlan, candidate: Candidate): SourceRef {
  const { id, hash, link } = candidate;
  if (!candidate.document || !candidate.path) return { id, hash, link };
  const { host, slug } = plan.origin;
  const path = candidate.path.split("/").map(encodeURIComponent).join("/");
  const fragment = link.slice(link.indexOf("#") + 1);
  return { id, hash, link: `https://${host}/${slug}/${host === "gitlab.com" ? "-/" : ""}blob/${plan.head}/${path}#${fragment}` };
}

type PublicationChecks = Pick<GateContext, "checkTree" | "checkIndex">;

async function withPublicationChecks<T>(input: PipelineInput, proposals: readonly Proposal[], areas: readonly string[],
  run: (checked: PublicationChecks) => Promise<T>): Promise<T> {
  const { deps, context } = input;
  const maxFiles = deps.stagedFiles ?? PIPELINE_LIMITS.stagedFiles;
  const scopeGlobs = [...new Set(proposals.flatMap(proposal => proposal.anchors?.scope ?? []))];
  const checks = proposals.flatMap(proposal => proposal.checks ?? []);
  const checkPaths = checks.flatMap(check => {
    if (check.kind === "pattern") return [check.target.scope];
    return "file" in check.target ? [check.target.file] : [];
  });
  const wanted = new Set([...scopeGlobs, ...areas, ...checkPaths].filter(path => deps.tree.has(path)));
  // The gate needs a witness for each glob, while the pattern baselines come
  // from the full pinned scan. Prefer the reviewed files, then small samples.
  const witnesses = scopeGlobs.filter(scope => !deps.tree.has(scope)).map(scope => ({ glob: globToRegExp(scope), left: 4 }));
  for (const path of deps.tree.paths()) {
    if (wanted.has(path)) continue;
    for (const witness of witnesses) {
      if (witness.left > 0 && witness.glob.test(path)) {
        wanted.add(path);
        witness.left--;
      }
    }
    if (witnesses.every(witness => witness.left === 0)) break;
  }
  const literals = checks.flatMap(check => check.kind === "pattern" && check.target.match === "literal" ? [check.target.pattern] : []);
  return deps.tree.withPatternCheckTree(context.writer.location.home, context.job.id, [...wanted], maxFiles, async (checkTree, _staged, unreadRules) => {
    if (unreadRules.length) input.gaps.add("Some rule files could not be read for duplicate checks.");
    const recordDirectory = join(checkTree, ".mex");
    const projectId = "f-" + shortHash(checkTree);
    mkdirSync(indexDirectory(recordDirectory, projectId), { recursive: true });
    registerLiterals(recordDirectory, projectId, literals);
    await buildIndex({ root: checkTree, projectId, recordDirectory, workers: 0 });
    return run({ checkTree, checkIndex: { projectId, recordDirectory } });
  });
}

async function currentCandidates({ deps, gaps }: PipelineInput, candidates: Candidate[]): Promise<Candidate[]> {
  if (!candidates.some(item => item.document)) return candidates;
  const branch = branchScope(await deps.tree.read("AGENTS.md"));
  const stale = new Map<string, boolean>();
  const out: Candidate[] = [];
  for (const item of candidates) {
    if (item.document && item.path) {
      if (!stale.has(item.path)) {
        const raw = await deps.tree.read(item.path);
        stale.set(item.path, raw !== undefined && staleDoc(item.path, raw, branch) !== undefined);
      }
      if (stale.get(item.path)) continue;
    }
    out.push(item);
  }
  if (out.length < candidates.length) gaps.add("Some historical docs were skipped.");
  return out;
}

async function unreadCandidates({ context, plan, deps }: PipelineInput, candidates: Candidate[]): Promise<Candidate[]> {
  if (!candidates.length) return candidates;
  const { writer, job } = context, project = job.project_id!;
  const team = await readTeamCoverage(plan.checkout, plan.head, plan.since);
  const fresh: Candidate[] = [];
  const docs = new Map<string, string | undefined>();
  for (const candidate of candidates) {
    const seen = (ref: SourceRef) => team.read.has(coverageKey(ref)) || sourceRead(writer, project, plan, ref);
    if (seen(candidate)) continue;
    // A legacy full-document receipt covers every passage of that exact revision.
    if (candidate.kind === "doc" && candidate.path) {
      if (!docs.has(candidate.path)) docs.set(candidate.path, await deps.tree.read(candidate.path));
      const raw = docs.get(candidate.path);
      if (raw !== undefined && seen({ ...candidate, id: `doc:${candidate.path}`, hash: sourceDigest(raw), coverage: "full" })) continue;
    }
    fresh.push(candidate);
  }
  return fresh;
}

export const learnedTrialKey = (id: string) => "learning.deep.trial." + id;

function saveTrialReceipt(context: Context, project: string, receipt: { counts: Record<string, number>; entries: TrialEntry[] }): void {
  context.writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
    .run(project, trialReceiptKey(context.job.id), JSON.stringify(receipt));
}

async function writeProcedure(input: PipelineInput, project: string, index: number, sample: ProcedureSample): Promise<number> {
  const { context, plan } = input;
  const name = `procedure.${index}`;
  const previous = load<number>(context, `${name}.done`);
  if (previous !== undefined) return previous;
  const id = producerEntryId("learn-deeper", JSON.stringify([plan.origin, "procedure", sample.roles]));
  if (tombstone(context.writer, project, id) || context.writer.setting(project, learnedRefusalKey(id))
    || snapshotNotes(context.writer, project).files.has(id)) return 0;
  const procedurePrompt = procedureParts(sample.prompt);
  const reply = await call(input, name, promptText(procedurePrompt), "cheap", 0, fixedOf(procedurePrompt));
  const proposal = procedureProposal(sample, reply.text, reply.model, plan);
  if (!proposal) return 0;
  const text = proposal.oneLine ?? proposal.text;
  noteDeepRules(context, [{ id, text, status: "checking" }]);
  let count = 0;
  await withPublicationChecks(input, [proposal], sample.paths, async checked => propose([proposal], {
    projectPath: plan.checkout, home: context.writer.location.home, ...checked,
    validate(gate) {
      const live = gate.db.prepare("SELECT owner,state FROM jobs WHERE id=?").get(context.job.id);
      if (live?.owner !== context.job.owner || live?.state !== "running") throw new Error("Learning lost its job before saving.");
    },
    onAccepted(gate, accepted) {
      count = accepted.length;
      saveDeepRules({ writer: gate, job: context.job }, accepted.length
        ? [{ id, text, status: "question", entryId: accepted[0]!.entryId }]
        : [{ id, text, status: "dropped", reason: "Couldn’t save it as a rule." }]);
      const set = gate.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value");
      for (const item of accepted) {
        const rows = reviewRows(gate, project, context.job.id);
        rows.push({ entryId: item.entryId, claim: item.entry.mex.one_line, label: proposal.label!, support: sample.commits.length,
          reviewers: 0, proven: false, status: "proposed", route: "procedure", signal: "weak", link: proposal.source.ref });
        saveReviewRows(set, project, context.job.id, rows);
        set.run(project, key(context.job, `trial.${item.entryId}`), JSON.stringify({ id: item.entryId, procedure: true }));
        const raw = serializeEntry(item.entry), proof = makeNoteProof(plan, raw, []);
        rememberNote(gate, context.job, item.entryId, undefined, raw);
        rememberSetting(gate, context.job, noteKey(item.entryId), proof);
        set.run(project, noteKey(item.entryId), proof);
      }
      set.run(project, key(context.job, `${name}.done`), JSON.stringify(count));
    },
  }));
  return count;
}


function ensureOwner(input: PipelineInput, writer = input.context.writer): void {
  const { plan, context: { job }, deps } = input;
  const live = writer.db.prepare("SELECT owner,state FROM jobs WHERE id=?").get(job.id);
  const checkout = writer.checkout(plan.checkout);
  if (live?.owner !== job.owner || live?.state !== "running" || !checkout || checkout.project_id !== job.project_id
    || !checkoutOn(checkout, deps.now()) || !automaticWorkEnabled(writer, job.project_id, deps.now())) {
    throw new Error("Learning lost its job before saving.");
  }
}

function cutoff({ context, deps }: PipelineInput): string {
  return observationCutoff(deps.now(), context.writer.setting(context.job.project_id!, "learning.deep.observationDays"));
}

function saveChecked(input: PipelineInput, items: readonly Observation[]): void {
  const { db } = input.context.writer, project = input.context.job.project_id!;
  db.exec("BEGIN IMMEDIATE");
  try {
    ensureOwner(input);
    rememberObservations(input.context.writer, input.context.job, saveObservations(db, project, items, cutoff(input)));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function allCandidates(context: Context, state: PipelineState): Candidate[] {
  const candidates = new Map<string, Candidate>();
  for (let i = 0; i < state.chunks; i++) for (const value of load<Candidate[]>(context, "cand." + i) ?? []) candidates.set(value.id, value);
  return [...candidates.values()];
}

function mergeCandidates(base: readonly Candidate[], extra: readonly Candidate[]): Candidate[] {
  if (!extra.length) return [...base];
  const candidates = new Map<string, Candidate>();
  for (const value of base) candidates.set(value.id, value);
  for (const value of extra) candidates.set(value.id, value);
  return [...candidates.values()];
}

/** One settings value stays a modest chunk. A whole history in one row is read back as one string. */
function saveCandidates(context: Context, state: PipelineState, fresh: readonly Candidate[]): void {
  for (const chunk of chunkCandidates(fresh)) save(context, "cand." + state.chunks++, chunk);
}

const lineKey = (item: PRUnit["lines"][number]) => JSON.stringify([item.candidate, item.line.id]);

async function triage(input: PipelineInput, state: PipelineState, units: readonly PRUnit[],
  candidates: ReadonlyMap<string, Candidate>, name: string, half = false): Promise<Observation[]> {
  const parts = triageParts(units, state.version);
  const prompt = promptText(parts);
  const read = async (suffix: string, optional: boolean, singleAttempt = false) => {
    const result = await (optional ? retry : call)(input, name + suffix, prompt, "cheap", 0, fixedOf(parts), singleAttempt);
    if (!result) return;
    add(state.counts, "tokens.triage", result.tokens);
    add(state.counts, "calls.triage");
    return { parsed: parseTriage(result.text, units, candidates, state.version), lost: result.lost };
  };
  const first = await read("", false);
  const invalid = (result: typeof first) => result?.parsed.response !== "valid";
  const empty = (result: typeof first) => !result?.parsed.observations.length;
  let result = first;
  if (first && !first.lost && !half && nearEmptyTriage(units, first.parsed)) {
    const again = await read(".retry", true, true);
    if (again) {
      add(state.counts, "triage-retried");
      if (again.parsed.observations.length > first.parsed.observations.length) result = again;
    }
  } else {
    if (!first?.lost && invalid(first)) result = await read(".retry", true) ?? first;
    // A very long batch with few items may still need shorter inputs. The halves do not split again.
    if (!half && units.length > 1 && !result?.lost && (invalid(result) || empty(result))
      && renderUnits(units).text.length >= 24_000) {
      add(state.counts, "triage-splits");
      const middle = Math.floor(units.length / 2);
      return [...await triage(input, state, units.slice(0, middle), candidates, name + ".a", true),
        ...await triage(input, state, units.slice(middle), candidates, name + ".b", true)];
    }
  }
  for (const [reason, count] of Object.entries(result?.parsed.drops ?? {})) add(state.counts, "triage-dropped." + reason, count);
  if (invalid(result)) {
    add(state.counts, "triage-dropped." + (result?.parsed.response ?? "no-reply"));
    input.gaps.add("Some PR discussions could not be sorted.");
  }
  return result?.parsed.observations ?? [];
}

interface SavedNorm extends EarlierNorm {
  raw: string;
  entry: ReturnType<typeof parseEntry>;
  proof: ReturnType<typeof learningProof>;
}

function priorNorms(input: PipelineInput): SavedNorm[] {
  const { context: { writer, job }, plan } = input, project = job.project_id!;
  const out: SavedNorm[] = [];
  for (const [id, raw] of snapshotNotes(writer, project).files) {
    try {
      const entry = parseEntry(raw);
      if (!isLearnedEntry(entry.mex)) continue;
      const refused = !!tombstone(writer, project, id) || learnedRefused(writer, project, entry, raw) || entry.mex.status === "retired";
      const proof = learningProof(plan, raw, writer.setting(project, noteKey(id)));
      if (proof || refused) out.push({ id, raw, entry, claim: entry.mex.one_line, refused, proof });
    } catch { /* Malformed entries cannot support a norm. */ }
  }
  return out.sort((a, b) => Number(b.refused) - Number(a.refused) || b.entry.mex.created.localeCompare(a.entry.mex.created));
}

function rememberMetrics(counts: PipelineState["counts"], key: string, drops: Record<string, number>): void {
  for (const [reason, number] of Object.entries(drops)) add(counts, key + "." + reason, number);
}

async function writeDrafts(input: PipelineInput, name: string, counts: PipelineState["counts"], observations: readonly Observation[],
  candidates: readonly Candidate[], prior: readonly EarlierNorm[], legacy: boolean): Promise<Array<Draft & { model: WriterModel }>> {
  const paths = [...input.deps.tree.paths()];
  const map = new Map(candidates.map(candidate => [candidate.id, candidate]));
  const drafts: Array<Draft & { model: WriterModel }> = [];
  const norms = await runStageCalls(packObservations(observations, prior, legacy).map((batch, i) => async stageControl => {
    const parts = normParts(batch, prior, legacy);
    const reply = await call({ ...input, stageControl }, "norm." + name + "." + i, promptText(parts), "best", Math.min(48, Math.ceil(batch.length / 3)), fixedOf(parts));
    return { reply, parsed: parseNorms(reply.text, batch, prior, map, paths, legacy) };
  }), modelParallelism(input));
  for (const { reply, parsed } of norms) {
    add(counts, "tokens.norm", reply.tokens);
    add(counts, "calls.norm");
    rememberMetrics(counts, "norm-dropped", parsed.drops);
    add(counts, "norms", parsed.drafts.length);
    drafts.push(...parsed.drafts.map(draft => ({ ...draft, model: reply.model })));
  }
  const documents = name === "early" ? [] : candidates.filter(candidate => candidate.kind === "doc" && !candidate.document?.consumerUsage);
  const docs = await runStageCalls(packDocumentSources(documents).map((batch, i) => async stageControl => {
    const parts = docsParts(batch);
    const reply = await call({ ...input, stageControl, subject: sourceSubject(batch[0], "Contributor docs") }, "docs." + i, promptText(parts), "best", Math.min(48, batch.length), fixedOf(parts));
    return { reply, parsed: parseDocs(reply.text, batch, paths) };
  }), modelParallelism(input));
  for (const { reply, parsed } of docs) {
    add(counts, "tokens.docs", reply.tokens);
    add(counts, "calls.docs");
    rememberMetrics(counts, "doc-dropped", parsed.drops);
    add(counts, "doc-rules", parsed.drafts.length);
    drafts.push(...parsed.drafts.map(draft => ({ ...draft, model: reply.model })));
  }
  return drafts;
}

async function proveDrafts(input: PipelineInput, name: string, counts: PipelineState["counts"], drafts: Awaited<ReturnType<typeof writeDrafts>>,
  legacy: boolean) {
  const queue: PatternInput[] = drafts.flatMap(({ entry, support, patternable }) => {
    // Preserve the pattern prompts of jobs that may already have paid for them.
    if (entry.route === "pitfall" && input.state.version < PITFALL_PATTERN_VERSION) return [];
    const stop = stoppingType(entry), pairs = evidencePairs(support.members, entry.scope);
    return patternable && stop && pairs.length && !support.earlier ? [{ id: support.key, claim: entry.claim, scope: entry.scope, stop, pairs }] : [];
  });
  const proofs = new Map<string, ProofResult>();
  const context = { tree: input.deps.tree, check: { projectPath: input.plan.checkout }, gaps: input.gaps,
    pinnedPatterns: { structuralFiles: input.deps.stagedFiles ?? PIPELINE_LIMITS.stagedFiles } };
  const patternBatches: PatternInput[][] = [];
  for (let start = 0; start < queue.length; start += PATTERNS_PER_BATCH) patternBatches.push(queue.slice(start, start + PATTERNS_PER_BATCH));
  await runStageCalls(patternBatches.map((list, index) => async () => {
    const stage = "pattern." + name + "." + index * PATTERNS_PER_BATCH;
    const parts = patternParts(list, legacy);
    const reply = await call(input, stage, promptText(parts), "best", list.length, fixedOf(parts));
    add(counts, "calls.pattern");
    add(counts, "tokens.pattern", reply.tokens);
    const { fields, failures } = parsePatterns(reply.text, list, legacy);
    const prove = async (items: PatternInput[], patterns: typeof fields, acceptPartial: boolean) => {
      const pending = items.flatMap(({ id }) => {
        const pattern = patterns.get(id), draft = drafts.find(item => item.support.key === id);
        return pattern && draft ? [{ support: draft.support, entry: { ...draft.entry, ...pattern } }] : [];
      });
      for (const item of pending) {
        const result = await proveEntry(item.entry, item.support, context);
        if (acceptPartial || (result.when.length > 0 && result.when.length === item.entry.when.length)) {
          proofs.set(item.support.key, result);
        }
      }
    };
    await prove(list, fields, true);
    const repairs = list.flatMap(item => {
      const proof = proofs.get(item.id), previous = fields.get(item.id);
      const failure = failures.get(item.id);
      if (failure) return [{ ...item, previous: { failures: [failure] } }];
      if (!proof || proof.dropped || !previous || proof.when.length === previous.when.length) return [];
      // An unsuccessful repair falls back to the original prose draft.
      proofs.delete(item.id);
      return [{ ...item, previous: { fields: previous, failures: proof.failures } }];
    });
    if (repairs.length) {
      const repairParts = patternParts(repairs, legacy);
      const repair = await retry(input, stage + ".repair", promptText(repairParts), "best", repairs.length, fixedOf(repairParts));
      if (repair) {
        add(counts, "calls.pattern-repair");
        add(counts, "tokens.pattern", repair.tokens);
        await prove(repairs, parsePatterns(repair.text, repairs, legacy).fields, false);
      }
    }
  }));
  return Promise.all(drafts.map(async draft => ({
    draft, proof: proofs.get(draft.support.key) ?? await proveEntry(draft.entry, draft.support, context),
  })));
}

async function evaluateDrafts(input: PipelineInput, name: string, counts: PipelineState["counts"],
  rules: GateRule[], earlier: readonly EarlierNorm[], legacy: boolean): Promise<Map<string, GateVerdict>> {
  const verdicts = new Map<string, GateVerdict>();
  if (!rules.length) return verdicts;
  const { context } = input, project = context.job.project_id!;
  const { earlier: compared, drafts, named, ...repository } =
    await collectGateEvidence(input.deps.tree, rules, earlier.filter(rule => !rule.refused));
  let shared = load<Omit<GateEvidence, "earlier" | "drafts" | "named">>(context, "gate.shared");
  if (!shared) {
    const defaults = context.writer.setting(project, DEFAULTS_SETTING) !== "off"
      ? parseDefaultsReport(context.writer.setting(defaultsScope(input.plan.checkout), DEFAULTS_REPORT)) : undefined;
    // Pin the fixed evidence across worker restarts and changes to the checkout's defaults setting.
    shared = { ...repository, defaults: defaultRuleTexts(defaults) };
    save(context, "gate.shared", shared);
  }
  const evidence = { ...shared, earlier: compared, drafts, named };
  await runStageCalls(gateBatches(rules, evidence, legacy, gateRuleLimit(input.state.version)).map((batch, i) => async () => {
    const apply = (text: string, requested: readonly GateRule[]) => {
      const outcome = parseGate(text, requested, evidence, legacy);
      for (const result of outcome.results) if (requested.some(rule => rule.id === result.id)) verdicts.set(result.id, result.verdict);
      return requested.filter(rule => outcome.missing.includes(rule.id) || !verdicts.has(rule.id));
    };
    const stage = "gate." + name + "." + i;
    const parts = gateParts(batch, evidence, legacy);
    const reply = await call(input, stage, promptText(parts), "best", batch.length, fixedOf(parts));
    add(counts, "calls.gate");
    add(counts, "tokens.gate", reply.tokens);
    const missing = reply.lost ? [...batch] : apply(reply.text, batch);
    if (missing.length && !reply.lost) {
      const againParts = gateParts(missing, evidence, legacy);
      const again = await retry(input, stage + ".retry", promptText(againParts), "best", missing.length, fixedOf(againParts));
      if (again) {
        add(counts, "calls.gate");
        add(counts, "tokens.gate", again.tokens);
        if (!again.lost) apply(again.text, missing);
      }
    }
  }));
  for (const rule of rules) add(counts, "gate." + (verdicts.get(rule.id) ?? "missing"));
  return verdicts;
}

const gateDropReason: Record<Exclude<GateVerdict, "keep">, string> = {
  "drop-stale": "The current code contradicts it.",
  "drop-done": "It describes a change that was already made.",
  "drop-vague": "It doesn’t say what to do or when.",
  "drop-tooling": "A tool already checks it.",
  "drop-generic": "It doesn’t describe a rule specific to this repo.",
  "drop-duplicate": "An existing rule already covers it.",
  "drop-no-action": "It doesn’t specify an action.",
  "drop-default": "It’s already a default for this repo.",
  "drop-maintainer": "It applies only to maintainers or a personal setup.",
  "drop-bundled": "It combines several different actions.",
};

function ruleUpdate(draft: Draft, status: DeepRule["status"], reason?: string, entryId?: string): DeepRule {
  return { id: claimHash(draft.entry.claim), text: draft.entry.claim, status, reason, entryId };
}

type DraftToPublish = { routed: Routed; draft: Draft; earlier?: SavedNorm };

async function publishDrafts(input: PipelineInput, name: string, drafts: DraftToPublish[], counts: PipelineState["counts"]): Promise<number> {
  const { context, plan, deps } = input, project = context.job.project_id!;
  const retired = retiredClaimHashes(context.writer, project);
  drafts = drafts.filter(({ routed, draft, earlier }) => {
    if (earlier?.refused || retired.has(claimHash(routed.proposal.oneLine ?? "")) || retired.has(claimHash(routed.proposal.text))) {
      add(counts, "producer-dropped.forgotten");
      return false;
    }
    return !(earlier && draft.support.refused);
  });
  const publications = drafts.filter(item => !item.earlier);
  const proposals = publications.map(item => item.routed.proposal);
  const byId = new Map(publications.map(item => {
    const p = item.routed.proposal;
    return [p.id ?? producerEntryId(p.producer, p.key), item];
  }));
  const current = new Set(allCandidates(context, input.state).map(candidate => candidate.id));
  let saved = 0;
  const areas = publications.flatMap(({ routed }) => [routed.proposal.fix?.path, ...routed.sources.map(member => member.path)]
    .filter((path): path is string => path !== undefined));
  const pinnedPatternCounts = new Map(publications.flatMap(({ routed }) => [...routed.patternCounts]));
  let live: ReadonlyMap<string, string> | undefined;
  const record = (gate: RecordWriter, item: DraftToPublish, entry: ReturnType<typeof parseEntry>, raw: string, prior?: SavedNorm) => {
    const id = entry.mex.id, support = item.draft.support;
    const previous = prior?.proof;
    const originIds = new Map(support.observations.map(observation => [observation.id, observation.source.id]));
    const sources = item.routed.sources.map(candidate => candidateRef(plan, { ...candidate, id: originIds.get(candidate.id) ?? candidate.id }));
    const refs = [...new Map([...(previous?.sources ?? []), ...sources].map(ref => [ref.id, ref])).values()].slice(-8);
    const day = [...item.routed.sources.map(candidate => candidate.at.slice(0, 10)), previous?.evidenceDay ?? ""].sort().at(-1);
    const combined = {
      pulls: [...new Set([...(previous?.support?.pulls ?? []), ...support.pulls])].slice(-256),
      commits: [...new Set([...(previous?.support?.commits ?? []), ...support.commits])].slice(-256),
      reviewers: [...new Set([...(previous?.support?.reviewers ?? []), ...support.reviewerKeys])].slice(-256),
    };
    const upsert = gate.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value");
    // Every durable write outside the run's own rows is journaled, so a cancelled run leaves nothing behind.
    const set = { run: (scope: string, name: string, value: string) => {
      if (!name.startsWith(learningRunPrefix(context.job.id))) rememberSetting(gate, context.job, name, value);
      return upsert.run(scope, name, value);
    } };
    if (!prior) rememberNote(gate, context.job, id, undefined, raw);
    set.run(project, noteKey(id), makeNoteProof(plan, raw, refs, day || undefined, combined));
    saveSourceReads(gate, project, plan, sources, (name, value) => rememberSetting(gate, context.job, name, value));
    const linked = support.observations.map(observation => observation.id);
    rememberObservationLinks(gate, context.job, id, linked);
    supportObservations(gate.db, project, id, linked);
    if (!prior) {
      const groups = networkGroups(entry, item.routed.sources);
      set.run(project, networkProofKey(id), JSON.stringify(groups));
      for (const group of groups) if (group.complete && item.routed.sources.some(source =>
        source.link === group.url && source.hash === group.hash && current.has(originIds.get(source.id) ?? source.id))) {
        set.run(project, networkRowKey(group.url, group.hash), JSON.stringify({ state: "same", at: new Date(deps.now()).toISOString() }));
      }
      if (entry.mex.status === "active") set.run(project, learnedTrialKey(id), "trial");
      const rows = new Map(reviewRows(gate, project, context.job.id).map(row => [row.entryId, row]));
      const proven = item.routed.proven;
      rows.set(id, { entryId: id, claim: entry.mex.one_line, label: entry.mex.source.label ?? "", support: combined.pulls.length,
        reviewers: combined.reviewers.length, proven, status: entry.mex.status,
        route: item.routed.route, signal: combined.pulls.length >= 2 || proven ? "strong" : "weak", link: entry.mex.source.ref });
      saveReviewRows(upsert, project, context.job.id, [...rows.values()]);
      saveDeepRules({ writer: gate, job: context.job }, [ruleUpdate(item.draft,
        entry.mex.status === "proposed" ? "question" : "trial", undefined, id)]);
      add(counts, proven ? "proven" : "prose");
      if (item.routed.route === "code-rule" && support.source !== "docs") {
        add(counts, "code-norms");
        if (proven) add(counts, "proven-code-norms");
      }
      if (entry.mex.status === "proposed") add(counts, "proposed");
      if (item.routed.convertedPitfall) add(counts, "pitfall-as-rule");
      const linter = !proven && item.draft.entry.lint && entry.text.includes("enable `" + item.draft.entry.lint.rule + "`");
      const alternatives = item.draft.entry.alternatives?.filter(item => entry.text.includes("Considered and ruled out: " + item.option + " (")).length;
      const issues = item.routed.sources.filter(source => source.kind === "issue").length;
      if (issues || linter || alternatives || entry.mex.status === "active") set.run(project, key(context.job, "trial." + id),
        JSON.stringify({ id, ...(issues ? { issues } : {}), ...(linter ? { linter: true } : {}),
          ...(alternatives ? { alternatives } : {}), ...(entry.mex.status === "active" ? { learned: true } : {}) }));
    }
    saved++;
  };
  const publish = async (checked: PublicationChecks = {}) =>
    propose(proposals, {
      projectPath: plan.checkout, home: context.writer.location.home, ...checked, pinnedPatternCounts,
      validate(gate) {
        ensureOwner(input, gate);
        if (gate.setting(project, key(context.job, name + ".done"))) throw new Error("Learning already saved this batch.");
        const suppressed = new Set(readObservations(gate.db, project, cutoff(input)).filter(item => item.forgotten).map(item => item.id));
        if (drafts.some(item => item.draft.support.observations.some(observation => suppressed.has(observation.id)))) {
          throw new Error("A supporting observation was forgotten while learning.");
        }
        // The note store is sealed for readers by the time the acceptance callback runs.
        live = drafts.some(item => item.earlier) ? readNotes(gate.location.home, project).files : undefined;
      },
      onAccepted(gate, accepted, results) {
        for (const acceptedEntry of accepted) {
          const selected = byId.get(acceptedEntry.entryId);
          if (selected) record(gate, selected, acceptedEntry.entry, serializeEntry(acceptedEntry.entry));
        }
        for (const selected of drafts) {
          const old = selected.earlier;
          if (!old || live?.get(old.id) !== old.raw || tombstone(gate, project, old.id) || learnedRefused(gate, project, old.entry, old.raw)) continue;
          record(gate, selected, old.entry, old.raw, old);
          add(counts, "support-updates");
        }
        const published = new Set(accepted.map(item => item.entryId));
        const owner = { writer: gate, job: context.job };
        for (const [index, result] of results.entries()) {
          const item = publications[index];
          if (result.status === "dropped") {
            add(counts, "producer-dropped." + result.reason);
            const reason = result.reason === "duplicate-entry" || result.reason === "duplicate-rule-line" ? "An existing rule already covers it."
              : result.reason === "check-fails" ? "It didn’t pass the check against the code."
                : result.reason === "secret" ? "It may contain private text." : "It couldn’t be checked or saved.";
            if (item) saveDeepRules(owner, [ruleUpdate(item.draft, "dropped", reason)]);
          } else if (result.status === "review" && item) {
            saveDeepRules(owner, [ruleUpdate(item.draft, "question", "It conflicts with another rule.")]);
          } else if (result.status === "accepted" && item && !published.has(result.entryId)) {
            saveDeepRules(owner, [ruleUpdate(item.draft, "trial", undefined, result.entryId)]);
          }
        }
        add(counts, "saved", saved);
        counts["proven-share"] = (counts["proven-code-norms"] ?? 0) / Math.max(1, counts["code-norms"] ?? 0);
        const set = gate.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value");
        set.run(project, key(context.job, name + ".done"), JSON.stringify({ saved, counts, gaps: [...input.gaps] }));
      },
    });
  if (proposals.length) await withPublicationChecks(input, proposals, areas, publish);
  else await publish();
  return saved;
}

async function writeWindow(input: PipelineInput, state: PipelineState, name: string, candidates: readonly Candidate[],
  observations: readonly Observation[]): Promise<number> {
  const saved = load<{ saved: number; counts: PipelineState["counts"]; gaps: string[] }>(input.context, name + ".done");
  if (saved) {
    state.counts = { ...saved.counts };
    for (const gap of saved.gaps) input.gaps.add(gap);
    return saved.saved;
  }
  const project = input.context.job.project_id!;
  const stored = readObservations(input.context.writer.db, project, cutoff(input));
  const current = new Set(observations.map(observation => observation.id));
  const eligible = stored.filter(item => !item.forgotten && (!item.normId || current.has(item.id)));
  // Early publication reads only the first batch; the full window may
  // still promote otherwise unsupported one-off observations later.
  const selected = observations.length ? eligible.filter(item => name !== "early" || current.has(item.id)) : [];
  const savedNorms = priorNorms(input);
  const earlier = savedNorms.slice(0, 128).map(({ id, claim, refused }) => ({ id, claim, refused }));
  const counts = { ...state.counts };
  // Version 22 jobs retain their prompt bytes and batch boundaries so paid replies can be recovered.
  const legacy = state.version === 22;
  const drafts = await writeDrafts(input, name, counts, selected, candidates, earlier, legacy);
  const unique = [...new Map(drafts.map(draft => [draft.support.key, draft])).values()];
  noteDeepRules(input.context, unique.map(draft => ruleUpdate(draft, "checking")));
  const proved = await proveDrafts(input, name, counts, unique, legacy);
  const provedKeys = new Set(proved.map(({ draft }) => draft.support.key));
  noteDeepRules(input.context, unique.filter(draft => !provedKeys.has(draft.support.key))
    .map(draft => ruleUpdate(draft, "dropped", "Couldn’t check it against the available evidence.")));
  const queue = proved.flatMap(({ draft, proof }) => {
    const old = savedNorms.find(item => item.id === draft.support.earlier || claimHash(item.claim) === claimHash(draft.entry.claim));
    if (old?.refused) {
      noteDeepRules(input.context, [ruleUpdate(draft, "dropped", "You previously removed this rule.")]);
      add(counts, "producer-dropped.forgotten");
      return [];
    }
    if (old && !draft.support.observations.some(observation => !stored.find(item => item.id === observation.id)?.normId)) {
      noteDeepRules(input.context, [ruleUpdate(draft, "dropped", "An existing rule already covers it.")]);
      return [];
    }
    if (old && input.context.writer.setting(project, learnedWaitingKey(old.id))) draft.support.refused = true;
    const routed = routeEntry(proof, input.plan.origin, draft.model);
    if ("dropped" in routed) {
      noteDeepRules(input.context, [ruleUpdate(draft, "dropped", routed.dropped)]);
      add(counts, "proof-dropped");
      return [];
    }
    const quote = draft.support.source === "docs" && routed.route === "process-rule" ? proof.quotes[0]?.quote : undefined;
    const rule: GateRule = { id: draft.support.key, text: routed.proposal.text, kind: routed.proposal.kind,
      route: routed.route, scope: routed.proposal.anchors?.scope ?? [], source: draft.support.source,
      ...(quote ? { document: { path: routed.proposal.source.ref, quote } } : {}) };
    return [{ draft, proof, old, rule }];
  });
  const verdicts = await evaluateDrafts(input, name, counts, queue.filter(item => !item.old).map(item => item.rule), earlier, legacy);
  const publish = queue.flatMap(item => {
    const verdict = item.old ? "keep" : verdicts.get(item.rule.id);
    if (verdict && verdict !== "keep") {
      noteDeepRules(input.context, [ruleUpdate(item.draft, "dropped", gateDropReason[verdict])]);
      noteDispositions(input.context, item.draft.support.observations.map(({ source }) => ({
        id: source.id, disposition: verdict === "drop-duplicate" ? "duplicate" as const : "dropped" as const, detail: verdict,
      })));
      return [];
    }
    const routed = routeEntry(item.proof, input.plan.origin, item.draft.model, verdict === "keep");
    if ("dropped" in routed) {
      noteDeepRules(input.context, [ruleUpdate(item.draft, "dropped", routed.dropped)]);
      return [];
    }
    if (item.old) noteDeepRules(input.context, [ruleUpdate(item.draft, "dropped", "An existing rule already covers it.")]);
    return [{ draft: { ...item.draft, support: item.proof.cluster }, routed, earlier: item.old }];
  });
  const number = await publishDrafts(input, name, publish, counts);
  state.counts = counts;
  return number;
}

/** The live view names the first pull request of a triage batch. */
function unitSubject(units: readonly PRUnit[], candidates: ReadonlyMap<string, Candidate>): Subject {
  for (const unit of units) for (const line of unit.lines) {
    const candidate = line.candidate === undefined ? undefined : candidates.get(line.candidate);
    if (candidate) return sourceSubject(candidate, "Pull requests");
  }
  return { subject: "Pull requests" };
}

function pendingUnits(context: Context, candidates: readonly Candidate[], version: number): PRUnit[] {
  const sent = new Set(load<string[]>(context, "early.lines") ?? []);
  return reviewUnits(candidates, version).map(unit => ({ ...unit, lines: unit.lines.filter(item => !sent.has(lineKey(item))) }));
}

type FillProgress = { next: number; requests?: number; familiarity?: HarvestCursor["familiarity"]; gaps: string[] };
type FilledThreads = Array<[string, ReviewFillEvidence | null]>;

async function fillScreenReviews(input: PipelineInput, read: Extract<ScreenTake, { kind: "reused" }>,
  progress: FillProgress = { next: 0, gaps: [] }): Promise<boolean> {
  const { context, deps, plan } = input, review = read.review!;
  const checkSnapshot = () => {
    if (deps.reviewCheckedAt?.() !== review.checkedAt) throw new ScreenReviewChanged();
  };
  const filled = new Map<string, ReviewFillEvidence | null>();
  const pending = context.writer.db.prepare("SELECT request FROM jobs WHERE id=?");
  const cursor = read.cursor;
  if (progress.familiarity) cursor.familiarity = progress.familiarity;
  if (progress.requests !== undefined && cursor.run) cursor.run.requests = progress.requests;
  for (let index = 0; index < review.groups; index++) {
    if (context.signal?.aborted) throw new Stopped();
    // A slow forge read should only delay pause or cancel until the current group is saved.
    if (pending.get(context.job.id)?.request) return false;
    checkSnapshot();
    const row = "screen.fill.code." + index;
    let evidence: FilledThreads;
    if (index < progress.next) {
      const saved = load<FilledThreads>(context, row);
      if (!saved) throw new ScreenReviewChanged();
      evidence = saved;
    } else {
      const group = load<ReviewFillGroup>(context, reviewFillGroup(index));
      const result = group && await fillReviewBatch(plan.harvest, group, cursor, { ...deps, signal: context.signal });
      if (!result) throw new ScreenReviewChanged();
      progress = { next: index + 1, requests: cursor.run?.requests, familiarity: cursor.familiarity,
        gaps: mergeGapLines([...progress.gaps, ...result.gaps]) };
      const { db } = context.writer;
      db.exec("BEGIN IMMEDIATE");
      try {
        checkSnapshot();
        save(context, row, result.evidence);
        save(context, REVIEW_FILL_PROGRESS, progress);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      evidence = result.evidence;
    }
    for (const [id, extra] of evidence) filled.set(id, extra);
  }
  checkSnapshot();
  read.candidates = read.candidates.flatMap(candidate => {
    if (candidate.kind !== "review-thread") return [candidate];
    const extra = filled.get(candidate.id);
    if (extra === undefined) throw new ScreenReviewChanged();
    if (extra === null) return [];
    const { code, ...reviewWeights } = extra, weights = { ...candidate.weights, ...reviewWeights };
    return [{ ...candidate, code, weights, signal: candidateSignal(weights, candidate.reviewers) }];
  });
  read.gaps = mergeGapLines([...read.gaps, ...progress.gaps]);
  return true;
}

async function readHarvestWindow(input: PipelineInput, state: PipelineState, prior: Candidate[],
  { reused, quote }: { reused?: Extract<ScreenTake, { kind: "reused" }>; quote?: HarvestDeps["quote"] } = {}): Promise<Candidate[]> {
  const { context, plan, deps } = input, project = context.job.project_id!;
  const batch = await harvestBatch(plan.harvest, state.cursor as HarvestCursor | undefined, {
    ...deps, signal: context.signal, quote, included: reused && !reused.done ? reused.candidates : prior, quoteDone: reused?.done === true,
  });
  if (reused) {
    batch.candidates = [...reused.candidates, ...batch.candidates];
    batch.descriptions = {
      decisions: batch.descriptions.decisions + reused.descriptions.decisions,
      plain: batch.descriptions.plain + reused.descriptions.plain,
    };
    for (const gap of reused.gaps) input.gaps.add(gap);
  }
  for (const gap of batch.gaps) input.gaps.add(gap);
  const current = await currentCandidates(input, batch.candidates);
  const fresh = input.weekly ? await unreadCandidates(input, current) : current;
  if (fresh.length) saveCandidates(context, state, fresh);
  for (const candidate of batch.candidates) add(state.counts, "harvested." + candidate.kind);
  add(state.counts, "covered-sources", current.length - fresh.length);
  add(state.counts, "historical-docs", batch.candidates.length - current.length);
  if (context.writer.setting(project, "learning.prDecisions") === "true") {
    add(state.counts, "trial.pr.followed", batch.descriptions.decisions);
    add(state.counts, "trial.pr.ignored", batch.descriptions.plain);
  }
  state.cursor = batch.cursor;
  state.harvestDone = batch.done;
  return fresh;
}

function countUnits(state: PipelineState, candidates: Candidate[]): void {
  const units = reviewUnits(candidates, state.version);
  state.counts.units = units.length;
  state.counts["pr-units"] = units.filter(unit => unit.header.startsWith("=== PR #")).length;
}

function keepSorted(input: PipelineInput, state: PipelineState, observations: Observation[]): void {
  saveChecked(input, observations);
  save(input.context, "observations." + state.triaged, observations.map(item => item.id));
  for (const observation of observations) add(state.counts, "observations." + observation.sourceKind);
  add(state.counts, "triage-kept", observations.length);
  add(state.counts, "trial.issues", observations.filter(item => item.sourceKind === "issue").length);
  state.triaged++;
}

const streamKey = (job: Context["job"]) => "stream." + job.batch;
type ReadCheckpoint = { state: PipelineState; gaps: string[] };
export function streamedRead(reader: Pick<RecordWriter, "setting">, job: Context["job"]): ReadCheckpoint | undefined {
  const raw = job.project_id && reader.setting(job.project_id, key(job, streamKey(job)));
  return raw ? JSON.parse(raw) as ReadCheckpoint : undefined;
}

function checkJobRequest({ context, plan, deps }: PipelineInput): void {
  const { writer, job, signal } = context;
  const live = writer.db.prepare("SELECT owner,state,request FROM jobs WHERE id=?").get(job.id);
  if (signal?.aborted || live?.request || live?.state !== "running" || live.owner !== job.owner) throw new Stopped();
  const checkout = writer.checkout(plan.checkout);
  if (!checkout || !checkoutOn(checkout, deps.now()) || !automaticWorkEnabled(writer, job.project_id, deps.now())) {
    throw new ModelWaitError("off");
  }
}

type SortResult = { observations: Observation[]; counts: PipelineState["counts"]; gaps: Set<string> };

function sortTask(input: PipelineInput, state: PipelineState, index: number, units: PRUnit[],
  candidates: ReadonlyMap<string, Candidate>) {
  return async (stageControl: StageControl): Promise<SortResult> => {
    checkJobRequest(input);
    const batch = { ...state, counts: {} as PipelineState["counts"] };
    const gaps = new Set<string>();
    const observations = await triage({ ...input, gaps, stageControl, subject: unitSubject(units, candidates) },
      batch, units, candidates, "triage." + index);
    return { observations, counts: batch.counts, gaps };
  };
}

async function sortBatches(input: PipelineInput, state: PipelineState, calls: StageCalls<SortResult>): Promise<void> {
  for (const batch of await runStageCalls(calls, modelParallelism(input))) {
    for (const [name, n] of Object.entries(batch.counts)) add(state.counts, name, n);
    for (const gap of batch.gaps) input.gaps.add(gap);
    keepSorted(input, state, batch.observations);
  }
  state.phase = "write";
}

async function streamHarvest(input: PipelineInput, state: PipelineState): Promise<void> {
  const { context, plan } = input;
  const checkpoint = streamedRead(context.writer, context.job);
  if (checkpoint) {
    Object.assign(state, checkpoint.state);
    for (const gap of checkpoint.gaps) input.gaps.add(gap);
  }
  const saveRead = () => save(context, streamKey(context.job), { state, gaps: [...input.gaps] } satisfies ReadCheckpoint);
  if (!checkpoint) saveRead();
  let candidates = allCandidates(context, state);
  const map = new Map(candidates.map(candidate => [candidate.id, candidate]));
  const first = state.triaged;
  const packedKeys = new Set<string>();
  let unpacked = candidates;
  let open: OpenPack = { batch: [], size: 0 };
  let ready: PRUnit[][] = [];
  const quote = censusQuote(plan.harvest.agent);
  // The first rules still publish before this stream starts. Only sealed packs can
  // be sent early, so the next window can fill the open pack without changing a prompt.
  await sortBatches(input, state, async function* (stopping) {
    let next = first;
    while (!stopping()) {
      checkJobRequest(input);
      const scan = (state.cursor as HarvestCursor | undefined)?.[plan.harvest.mode];
      if (state.harvestDone || (unpacked.length && !scan?.partial.length)) {
        const incoming = unpacked.map(unitKey).filter(key => key !== undefined);
        // The normal walk yields each pull once. A carried read can add to a previous
        // group, so rebuild the packing in that case, as the harvest quote does.
        const regroup = incoming.some(key => packedKeys.has(key));
        if (regroup) {
          open = { batch: [], size: 0 };
          ready = [];
        }
        const packed = packMore(open, pendingUnits(context, regroup ? candidates : unpacked, state.version));
        open = packed.open;
        ready.push(...packed.closed);
        for (const key of incoming) packedKeys.add(key);
        unpacked = [];
        if (state.harvestDone && open.batch.length) ready.push(open.batch);
        state.batches = first + ready.length;
        for (; next < state.batches; next++) {
          if (stopping()) return;
          yield sortTask(input, state, next, ready[next - first]!, map);
        }
      }
      if (state.harvestDone || stopping()) break;
      const fresh = await readHarvestWindow(input, state, candidates, { quote });
      for (const candidate of fresh) map.set(candidate.id, candidate);
      candidates = [...map.values()];
      unpacked.push(...fresh);
      if (state.harvestDone) countUnits(state, candidates);
      // Persist inputs before another model stage can use them. A killed worker
      // resumes here even if the surrounding job batch did not return.
      saveRead();
      updateActivity(input);
    }
  });
}

/** One checkpointed unit. A paid reply has a name tied to the unit and can be reused after a wait. */
export async function runPipelineBatch(input: PipelineInput): Promise<{ state: PipelineState; done: boolean; progress: string; results: number }> {
  const { context, plan, deps } = input, state = structuredClone(input.state), project = context.job.project_id!;
  input.activityState = state;
  input.activeCalls = new Map();
  updateActivity(input);
  const result = (progress: string, results = 0, done = false) => {
    updateActivity(input);
    return { state, done, progress, results };
  };
  switch (state.phase) {
    case "harvest": {
      if (!input.weekly && state.early) {
        await streamHarvest(input, state);
        return result("Sorted " + state.triaged + " batches of source units");
      }
      // The offer already walked these pages. A fresh checkout, window or wait ignores that walk and reads again.
      let reused: Extract<ScreenTake, { kind: "reused" }> | undefined;
      if (!input.weekly && canTakeScreenRead(state)
        && context.writer.setting(project, screenMetaKey(context.job.id)) !== undefined) {
        const fill = load<FillProgress>(context, REVIEW_FILL_PROGRESS);
        const taken = takeScreenRead(context.writer, project, context.job.id, plan, deps.now(), plan.reviewRead ? plan.head : await revision(plan.checkout),
          { reviewCheckedAt: deps.reviewCheckedAt?.(), resumingFill: !!fill });
        if (taken.kind === "fresh") {
          input.gaps.add(taken.why);
          state.counts["read.fresh"] = 1;
        } else if (taken.kind === "reused") {
          if (taken.review) {
            const progress = "Finding the code reviewed in pull requests";
            context.progress?.(progress);
            if (!await fillScreenReviews(input, taken, fill)) return result(progress);
          }
          state.cursor = taken.cursor;
          state.counts["read.reused"] = 1;
          reused = taken;
        }
      }
      const prior = allCandidates(context, state);
      const fresh = await readHarvestWindow(input, state, prior, { reused });
      if (state.harvestDone || !input.weekly && !state.early) {
        const candidates = mergeCandidates(prior, fresh);
        const units = pendingUnits(context, candidates, state.version);
        if (state.harvestDone || units.length >= (deps.firstRules ?? 30)) {
          const planned = state.harvestDone ? packUnits(units) : packUnits(units).slice(0, 1);
          if (state.harvestDone) countUnits(state, candidates);
          planned.forEach((unit, i) => save(context, "triage.units." + (state.triaged + i), unit));
          state.batches = state.triaged + planned.length;
          state.phase = planned.length ? "triage" : state.harvestDone ? "write" : "harvest";
        }
      }
      return result(reused ? REUSED_READ : "Reading reviews, past fixes and docs");
    }
    case "triage": {
      const units = load<PRUnit[]>(context, "triage.units." + state.triaged);
      if (!units) throw new Error("The run's sources were cleared. Start deep analysis again.");
      const candidates = allCandidates(context, state);
      const map = new Map(candidates.map(candidate => [candidate.id, candidate]));
      if (modelParallelism(input) > 1 && state.early && state.harvestDone && state.batches - state.triaged > 1) {
        const calls = [];
        for (let i = state.triaged; i < state.batches; i++) {
          const planned = load<PRUnit[]>(context, "triage.units." + i);
          if (!planned) throw new Error("The run's sources were cleared. Start deep analysis again.");
          calls.push(sortTask(input, state, i, planned, map));
        }
        await sortBatches(input, state, calls);
        return result("Sorted " + state.triaged + " batches of source units");
      }
      input.subject = unitSubject(units, map);
      const observations = await triage(input, state, units, map, "triage." + state.triaged);
      keepSorted(input, state, observations);
      let saved = 0;
      if (!state.early && !input.weekly) {
        if (!state.harvestDone || state.batches > state.triaged) saved = await writeWindow(input, state, "early", candidates, observations);
        save(context, "early.lines", units.flatMap(unit => unit.lines.map(lineKey)));
        state.early = true;
      }
      if (!state.harvestDone) state.phase = "harvest";
      else if (state.triaged >= state.batches) state.phase = "write";
      return result("Sorted " + state.triaged + " batches of source units", saved);
    }
    case "write": {
      const ids = new Set<string>();
      for (let i = 0; i < state.triaged; i++) for (const id of load<string[]>(context, "observations." + i) ?? []) ids.add(id);
      const observations = readObservations(context.writer.db, project, cutoff(input)).filter(item => ids.has(item.id));
      const candidates = allCandidates(context, state);
      const saved = await writeWindow(input, state, "window", candidates, observations);
      state.phase = "finish";
      state.written++;
      return result("Checked the learned rules", saved);
    }
    case "finish": {
      if (plan.procedures && context.writer.setting(project, "learning.procedures") === "true") {
        state.counts["trial.procedures"] ??= 0;
        const existing = load<ProcedureSample[]>(context, "procedures");
        const samples = existing ?? await procedureSamples(context.writer, project, deps.tree);
        if (!existing) save(context, "procedures", samples);
        const index = state.procedures ?? 0, sample = samples[index];
        if (sample) {
          const accepted = await writeProcedure(input, project, index, sample);
          state.procedures = index + 1;
          add(state.counts, "trial.procedures", accepted);
          return result("Checked procedure " + (index + 1) + " of " + samples.length, accepted);
        }
      }
      saveChecked(input, []);
      const prefix = key(context.job, "trial.");
      const entries = context.writer.db.prepare("SELECT value FROM settings WHERE scope=? AND substr(key,1,?)=? ORDER BY key")
        .all(project, prefix.length, prefix).map(row => JSON.parse(String(row.value)) as TrialEntry);
      add(state.counts, "trial.linter", entries.filter(entry => entry.linter).length);
      add(state.counts, "trial.alternatives", entries.reduce((sum, entry) => sum + (entry.alternatives ?? 0), 0));
      state.counts["proven-share"] ??= 0;
      saveTrialReceipt(context, project, { counts: state.counts, entries });
      return result("Done", 0, true);
    }
  }
}
