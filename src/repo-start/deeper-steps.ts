/**
 * Setup after the free step (system-0.9 section 5.3 and 5.4): the learn-deeper offer, then
 * the setup questions while learn deeper runs, then (rich, for a person) the live view of
 * learn deeper until it ends or a key leaves it running in the background. The plain screen
 * runs the same steps with the same engine, so both write the same entries.
 *
 * Learn deeper's engine and quote are learning-03's (learn-deeper/offer.ts); this file only
 * presents them. Nothing here starts paid work for an agent, a script or CI.
 */
import type { RecordLocation } from "../record/location.js";
import type { RuleScan } from "../knowledge/rule-files.js";
import type { RecipesFile } from "./recipes/index.js";
import type { CodeFactsFile } from "./history/job.js";
import { readKey, releaseKeys } from "./keys.js";
import { MARGIN, type Rich, visible, wrapText } from "./rich.js";
import { select, selectSkipped, selectSkippedRest, TerminalBlock } from "./select.js";
import { analysisTime, DETACH_HINT, renderAnalysisActivity, WATCH_HINT, type AnalysisAnswer } from "./analysis-screen.js";
import { readActivity, type DeepActivity } from "../learn-deeper/activity.js";
import { usageLimitMessage, type UsageLimitPause } from "../learn-deeper/usage-limit.js";
import type { ScreenMode } from "./screen.js";
import { renderFindings, renderNotes, wrap } from "./screen.js";
import { readSetupSteps, stepFromRow, type SetupStep } from "./steps.js";
import type { JobRow } from "../record/jobs.js";
import type { AskQuestion, QuestionOutcome } from "./questions/index.js";
import type { Gap } from "./questions/gaps.js";
import { readFactFile, writeFactFile } from "./facts.js";

/** Ctrl+C on a question. Callers exit 130 and do not print the finished screen. */
export class SetupStopped extends Error {
  constructor() { super("Stopped."); this.name = "SetupStopped"; }
}

type Print = (line: string) => void;
type Confirm = (lines: readonly string[], details: readonly string[]) => Promise<AnalysisAnswer>;

export interface DeeperContext {
  root: string;
  projectId: string;
  location: RecordLocation;
  write: Print;
  rich?: Rich;
  mode: ScreenMode;
  /** A person at a terminal; never true for an agent, a script or CI. */
  interactive: boolean;
  agentsUnavailable?: boolean;
  env: NodeJS.ProcessEnv;
  /** Tests: one key at a time for the deep analysis offer, instead of the terminal. */
  read?: () => Promise<string>;
  /** Current window width. Absent in tests, which set `mode.width` instead. */
  columns?: () => number | undefined;
  reviewRun?: import("../learn-deeper/review-read.js").ReviewRun;
  /** The remote lookup started with the early review read, so setup does not start another one. */
  remote?: Promise<import("../learn-deeper/git.js").RemoteRead>;
}

interface AnalysisSnap { step?: SetupStep; started: boolean; setupAhead: boolean }

export async function showAnalysisPause(context: Pick<DeeperContext, "write" | "rich" | "mode" | "location">, pause: UsageLimitPause): Promise<void> {
  const background = await analysisBackgroundRunning(context.location);
  const finding = { state: "attention" as const, text: `Deep analysis: ${usageLimitMessage(pause, background)}`, commands: true };
  for (const line of context.rich ? context.rich.rows([finding]) : renderFindings([finding], context.mode)) context.write(line);
}

function spentTokens(step: SetupStep): boolean {
  const cost = step.cost;
  return cost.uncachedInput + cost.cacheWrite + cost.cacheRead + cost.output > 0;
}

/** A checkpoint, spent tokens, or a progress line means a batch has already run. */
function rowStarted(row: JobRow, step: SetupStep): boolean {
  return Boolean(row.progress) || row.tokens_used > 0 || row.checkpoint !== null || spentTokens(step);
}

/**
 * The learn-deeper row, whether it has already run, and whether file index, code facts,
 * or the code map is queued or running for the same project.
 */
async function openAnalysis(projectId: string, location?: RecordLocation, jobId?: string): Promise<AnalysisSnap> {
  const none: AnalysisSnap = { started: false, setupAhead: false };
  const { openRecordReadOnly } = await import("../record/index.js");
  const reader = openRecordReadOnly(location && { home: location.home });
  try {
    if (!reader) return none;
    let row: JobRow | undefined;
    let step: SetupStep | undefined;
    if (jobId) {
      row = reader.get<JobRow>("SELECT * FROM jobs WHERE id=? AND project_id=? AND kind='learn-deeper'", jobId, projectId);
      if (row) step = stepFromRow(reader, row);
    } else {
      step = readSetupSteps(reader, projectId).find(item => item.kind === "learn-deeper");
      if (step) row = reader.get<JobRow>("SELECT * FROM jobs WHERE id=?", step.jobId);
    }
    const ahead = reader.get<{ ok: number }>(`SELECT 1 AS ok FROM jobs WHERE project_id=? AND kind IN ('file-index','code-facts','graph-build')
      AND state IN ('queued','running') LIMIT 1`, projectId);
    return { step, started: row !== undefined && step !== undefined && rowStarted(row, step), setupAhead: ahead !== undefined };
  } catch { return none; }
  finally { reader?.close(); }
}

/** The learn-deeper step's row now, if this project has one. */
export async function learnDeeperStep(projectId: string, location?: RecordLocation, jobId?: string): Promise<SetupStep | undefined> {
  return (await openAnalysis(projectId, location, jobId)).step;
}

const ACTIVE = new Set(["queued", "running", "waiting"]);
export const isAnalysisActive = (step: SetupStep): boolean => ACTIVE.has(step.state);

/**
 * Offer learn deeper once, after the free results. With no GitHub or GitLab remote there is
 * no review history: say so, $0, no job. A run already queued or running is shown, not
 * offered again.
 */
export async function offerLearnDeeper(context: DeeperContext, confirm?: Confirm): Promise<SetupStep | undefined> {
  const beforeSnap = await openAnalysis(context.projectId, context.location);
  const before = beforeSnap.step;
  if (before?.usageLimit) {
    await showAnalysisPause(context, before.usageLimit);
    return before;
  }
  const { readRemote, command, revision, PinnedTree, GIT_METADATA_MS } = await import("../learn-deeper/git.js");
  const quiet = context.rich ? (line: string) => {
    // One quiet line: the command name stays highlighted and the rest is dim.
    if (/^Deep analysis (?:not started|skipped(?: for now)?) · /u.test(line) || line.startsWith("Deep analysis: skipped · ")) {
      for (const out of context.rich!.text([context.rich!.commands(line)])) context.write(out);
      return;
    }
    const state = /^Deep analysis:? (?:started|queued|is already)/u.test(line) ? "ok" : /^Deep analysis later/u.test(line) ? "attention" : "background";
    for (const out of context.rich!.rows([{ state, text: line }])) context.write(out);
  } : context.write;
  let remote = await (context.remote ?? readRemote(context.root));
  if (!remote.ok) remote = await readRemote(context.root);
  if (!remote.ok) {
    quiet("Deep analysis couldn't read the Git remote. Run `mex learn` to try again.");
    return undefined;
  }
  if (!remote.repo) {
    const seen = readFactFile<{ version: number }>(context.location, context.projectId, "no-remote.json");
    if (seen) {
      quiet("Deep analysis: still nothing to analyse; no GitHub or GitLab remote.");
      return undefined;
    }
    const { docKind, documentPathKind } = await import("../learn-deeper/harvest/documents.js");
    const head = await revision(context.root);
    const [count, revertCount, tree] = head ? await Promise.all([
      command(context.root, "git", ["rev-list", "--count", head], undefined, 64 << 10, GIT_METADATA_MS),
      command(context.root, "git", ["rev-list", "--count", "--regexp-ignore-case", "--grep=^Revert \"", "--grep=This reverts commit ", head], undefined, 64 << 10, GIT_METADATA_MS),
      PinnedTree.open(context.root, head),
    ]) : [await command(context.root, "git", ["rev-list", "--count", "--all"], undefined, 64 << 10, GIT_METADATA_MS), undefined, undefined] as const;
    const commits = count === undefined ? undefined : Number(count.trim());
    const reverts = revertCount === undefined ? commits === 0 ? 0 : undefined : Number(revertCount.trim());
    let docs: number | undefined = commits === 0 ? 0 : undefined;
    if (tree) {
      docs = 0;
      // Ambiguous Markdown needs a heading check. Keep the free setup read bounded.
      let remaining = 32;
      for (const path of tree.paths()) {
        const kind = documentPathKind(path);
        if (kind === "doc" || kind === "adr") { docs++; continue; }
        if (kind !== "heading") continue;
        if (!remaining--) { if (!docs) docs = undefined; break; }
        if (docKind(path, await tree.read(path))) docs++;
      }
    }
    const empty = reverts === 0 && docs === 0;
    const details = [
      "no GitHub or GitLab remote, so no pull requests or reviews",
      ...(reverts === 0 ? [commits === 1 ? "1 commit, so no reverted fixes" : commits === 0 ? "no commits, so no reverted fixes"
        : commits === undefined ? "no reverted fixes found" : `${commits.toLocaleString("en-US")} commits, with no reverted fixes`] : []),
      ...(docs === 0 ? ["no contributor docs (CONTRIBUTING.md, docs/, decision records)"] : []),
    ];
    const intro = "Deep analysis learns your team's rules from pull-request reviews and discussions, PR descriptions, reverted fixes and contributor docs.";
    const next = "Once it's on GitHub or GitLab with some history, run `mex learn`. Nothing was spent.";
    const rich = context.rich;
    const widthNow = context.columns?.() ?? context.mode.width;
    if (widthNow && widthNow > 0) context.mode.width = widthNow;
    quiet(`Deep analysis: ${empty ? "nothing to analyse in this repo yet" : "needs a GitHub or GitLab remote"}`);
    if (rich) {
      const indent = `${MARGIN}${" ".repeat(17)}`;
      const width = Math.max(20, (context.mode.width ?? rich.columns()) - visible(indent) - 1);
      for (const line of wrapText(`${intro}${empty ? " This repo has none of them:" : ""}`, width)) context.write(indent + rich.dim(line));
      for (const detail of details) {
        const mark = `${indent}${rich.paint("bad", "✗")} `;
        const parts = wrapText(detail, Math.max(20, (context.mode.width ?? rich.columns()) - visible(mark)));
        context.write(mark + rich.dim(parts[0] ?? ""));
        for (const extra of parts.slice(1)) context.write(`${indent}  ${rich.dim(extra)}`);
      }
      for (const line of wrapText(rich.commands(next), width)) context.write(indent + line);
    } else {
      const width = context.mode.width;
      for (const line of wrap(`${intro}${empty ? " This repo has none of them:" : ""}`, width, 2)) context.write(line);
      for (const detail of details) for (const line of wrap(`  - ${detail}`, width, 4)) context.write(line);
      for (const line of wrap(next, width, 2)) context.write(line);
    }
    try { writeFactFile(context.location, context.projectId, "no-remote.json", { version: 1 }); } catch { /* the next run may say it again */ }
    return undefined;
  }
  if (before && isAnalysisActive(before)) {
    const activity = readActivity(context.location, before.jobId);
    const line = stepLine(before, { started: beforeSnap.started || activity !== null, setupAhead: beforeSnap.setupAhead });
    quiet(`Deep analysis: ${line} · run \`mex\` in this repo to watch it`);
    return before;
  }
  if (context.agentsUnavailable) return undefined;
  const { offerLearning } = await import("../learn-deeper/offer.js");
  await offerLearning({
    root: context.root, projectId: context.projectId, write: quiet, interactive: context.interactive,
    screenWrite: context.write, rich: context.rich, confirm: context.interactive ? confirm : undefined,
    reviewRun: context.reviewRun, remote,
    ...(context.read ? { read: context.read } : {}),
  });
  const after = await learnDeeperStep(context.projectId, context.location);
  return after && (after.jobId !== before?.jobId || isAnalysisActive(after)) ? after : undefined;
}

async function analysisBackgroundRunning(location: RecordLocation): Promise<boolean> {
  const [{ openRecordReadOnly }, { backgroundStatus }] = await Promise.all([
    import("../record/index.js"), import("../record/background.js"),
  ]);
  let reader: ReturnType<typeof openRecordReadOnly>;
  try {
    reader = openRecordReadOnly({ home: location.home });
    const status = reader && backgroundStatus(reader);
    return !!(status?.running && status.enabled && !status.hold);
  } catch { return false; }
  finally { reader?.close(); }
}

/** What the question screen needs from a setup question or a rule question. */
export type Askable = Pick<Gap, "question" | "details" | "choices"> & Partial<Pick<Gap, "title" | "suggested" | "type">> & {
  /** Where the cursor starts when nothing is suggested; without it, on "Skip this question". */
  start?: string;
};

/** The terminal asker for setup and rule questions: Enter takes the focused row, `s` skips it, `S` skips the rest. */
export function terminalAsker(context: Pick<DeeperContext, "write" | "rich" | "mode" | "read">): (gap: Askable, index: number, total: number) => ReturnType<AskQuestion> {
  return async (gap, index, total) => {
    const rich = context.rich;
    const more = index + 1 < total;
    const hint = `↑↓ choose · Enter confirm · s skip${more ? " · S skip the rest" : ""}`;
    const choices = gap.choices.map(choice => ({
      value: choice.key, label: rich?.codeTint(choice.label) ?? choice.label,
      ...(choice.key === gap.suggested ? { note: "suggested" } : {}),
    }));
    const body = [...gap.details, ...(gap.title && gap.type !== "rule-conflict" ? [gap.question] : [])].filter(Boolean);
    const indent = `${MARGIN}      `;
    const text = rich
      ? body.flatMap(line => wrapText(rich.codeTint(line), Math.max(20, (context.mode.width ?? 100) - indent.length - 1)).map(part => indent + part))
      : body.map(line => `  ${line}`);
    const menu = [
      ...choices,
      { value: "skip", label: "Skip this question" },
      ...(more ? [{ value: "skip-all", label: "Skip the rest" }] : []),
    ];
    const settings = {
      rich: rich ?? null, focus: gap.suggested ? Math.max(0, choices.findIndex(c => c.value === gap.suggested))
        : gap.start && choices.some(c => c.value === gap.start) ? choices.findIndex(c => c.value === gap.start) : choices.length,
      title: [questionTitle(gap, index, total, rich), ...text, ""],
      hint, plainHint: hint, skip: true as const,
      ...(context.read ? { read: context.read, ...(rich ? { columns: () => 80, rows: () => 24 } : {}) } : {}),
      // Rich redraws on the real terminal. A test reader, and plain mode, go through the screen writer.
      ...(rich && !context.read ? {} : { write: (menu: string) => {
        for (const line of menu.split(/\r?\n/u)) if (line) context.write(line);
      } }),
    };
    // `skipRest: true` has to be a literal so `S` can return the second skip, not only `s`.
    const chosen = more ? await select(menu, { ...settings, skipRest: true }) : await select(menu, settings);
    if (chosen === selectSkippedRest || chosen === "skip-all") return "skip-all";
    if (chosen === selectSkipped || chosen === "skip") return "skip";
    // A key reader, or a real terminal, returns null for Ctrl+C. A pipe with no reader is a skip.
    if (chosen == null) {
      if (context.read || process.stdin.isTTY === true) throw new SetupStopped();
      return "skip";
    }
    return chosen;
  };
}

export function questionTitle(gap: Pick<Gap, "question"> & { title?: string }, index: number, total: number, rich?: Rich): string {
  const count = `${index + 1} of ${total}`;
  const title = gap.title ?? gap.question;
  return rich ? `${MARGIN}${rich.cmd(count)}  ${rich.bold(rich.codeTint(title))}` : `${count}  ${title}`;
}

export interface QuestionsStepInput extends DeeperContext {
  scan?: RuleScan;
  recipes?: RecipesFile;
  facts?: CodeFactsFile;
  /** Tests: answer without a terminal. */
  ask?: AskQuestion;
  observeChecks?: import("../knowledge/gate.js").GateContext["observeChecks"];
  /** Learn deeper is running, so the section says the questions are asked meanwhile. */
  learning: boolean;
}
export interface QuestionsStepResult { asked: number; saved: number; waiting: number; resolvedConflicts?: string[]; }

/**
 * The setup questions: asked only of a person, only for real gaps, at most five. For anyone
 * else the count is said once, so a person can answer them at the next `mex` in a terminal.
 */
export async function questionsStep(input: QuestionsStepInput): Promise<QuestionsStepResult> {
  const { pendingGaps, runSetupQuestions } = await import("./questions/index.js");
  let gaps: Gap[];
  try { gaps = pendingGaps(input); } catch { return { asked: 0, saved: 0, waiting: 0 }; }
  if (!gaps.length) return { asked: 0, saved: 0, waiting: 0 };
  if (!input.interactive && !input.ask) return { asked: 0, saved: 0, waiting: gaps.length };
  const { write, rich } = input;
  const title = `${gaps.length === 1 ? "1 QUICK QUESTION" : `${gaps.length} QUICK QUESTIONS`}`;
  if (rich) for (const line of rich.section(title, input.learning ? "deep analysis keeps running meanwhile" : undefined)) write(line);
  else write(`${gaps.length === 1 ? "1 quick question" : `${gaps.length} quick questions`}${input.learning ? " (deep analysis keeps running meanwhile)" : ""}`);
  const ask = input.ask ?? terminalAsker(input);
  let skippedRestAt: number | undefined;
  const show = (outcome: QuestionOutcome, index: number) => {
    if (skippedRestAt !== undefined && index > skippedRestAt) return;
    const text = outcome.status === "skipped" ? skippedRestAt === index ? "skipped the rest" : "skipped · asked again only if the files change" : outcome.line;
    const state = outcome.status === "saved" || outcome.status === "noted" ? "ok" : outcome.status === "skipped" ? "skipped" : "attention";
    if (rich) {
      write(questionTitle(outcome.gap, index, gaps.length, rich));
      write(`      ${rich.answered(state, rich.codeTint(text))}`);
    }
    else for (const line of renderFindings([{ state: state === "skipped" ? "background" : state, text }], input.mode)) write(line);
    write("");
  };
  const result = await runSetupQuestions({
    ...input,
    ask: async (gap, index, total) => {
      const answer = await ask(gap, index, total);
      if (answer === "skip-all") skippedRestAt = index;
      return answer;
    },
    onOutcome: show,
  });
  const resolvedConflicts = result.outcomes.flatMap(outcome => outcome.gap.type === "rule-conflict" && outcome.status === "saved" ? [outcome.gap.subject] : []);
  return { asked: result.asked, saved: result.outcomes.filter(outcome => outcome.status === "saved").length, waiting: 0, ...(resolvedConflicts.length ? { resolvedConflicts } : {}) };
}

const SETUP_WAIT = "starts after the code map and other setup work";

/**
 * What the live view shows for a step. Between batches a job is queued again; that is not
 * the setup wait. The setup sentence is only for a job that has not started while the file
 * index, code facts, or code map is queued or running.
 */
export function stepLine(step: SetupStep, options?: { started?: boolean; setupAhead?: boolean }): string {
  if (step.state === "waiting" || (step.state === "queued" && step.error)) return step.error ?? "waiting";
  if (step.state === "queued" && !options?.started) return options?.setupAhead ? SETUP_WAIT : "starting…";
  return step.progress?.message ?? "running";
}

function analysisFrame(step: SetupStep, activity: DeepActivity | null, options: {
  root: string; rich?: Rich; width?: number; started: boolean; setupAhead: boolean;
}): { lines: string[]; stage: string } {
  const line = stepLine(step, options);
  // A memory hold is why the job is sitting there. The stage spinner would say it is still moving.
  const paused = step.state === "queued" && Boolean(step.error);
  // A job can have a review count from the offer before its first turn. Show the setup wait if there is work ahead.
  const shown = activity !== null && !paused && (options.started || step.state !== "queued" || !options.setupAhead) ? activity : null;
  const status = step.state === "waiting" ? line : undefined;
  const between = step.state === "queued" && options.started;
  const label = step.state === "waiting" || (step.state === "queued" && !options.started)
    ? line : step.progress?.message ?? "running";
  // Plain mode prints only when this key changes, so a batch boundary must not look like a new stage.
  const readProgress = shown?.review ?? shown?.reading;
  const bucket = readProgress?.total ? Math.floor(12 * (readProgress.done ?? 0) / readProgress.total)
    : Math.floor((readProgress?.done ?? 0) / 25);
  const readStep = shown?.review ? `reviews:${shown.review.listed ?? ""}:${shown.review.waitingUntil ?? ""}` : shown?.reading?.unit ?? "";
  const stage = shown ? `${shown.stage}:${status ?? ""}:${readStep}:${readProgress?.total ?? ""}:${bucket}`
    : `${between ? "running" : step.state}:${label.replace(/\d[\d,]*/gu, "")}`;
  const lines = shown
    ? [...(options.rich ? [""] : []), ...renderAnalysisActivity(options.root, shown, { rich: options.rich, status, width: options.width })]
    : options.rich
      ? [...options.rich.section("DEEP ANALYSIS"), ...options.rich.text([line, options.rich.commands(WATCH_HINT)])]
      : [`Deep analysis · ${line}`];
  return { lines, stage };
}

/**
 * The live view for a person at a terminal. It shows progress until the job finishes or
 * hits a usage limit. Any key leaves it with the background process.
 */
export async function watchLearnDeeper(context: DeeperContext, jobId: string, options: {
  pollMs?: number; capMs?: number;
  activity?: (location: RecordLocation, id: string) => DeepActivity | null;
  /** A caller that already owns the terminal. A person uses the process terminal. */
  input?: NodeJS.ReadStream;
  block?: TerminalBlock;
} = {}): Promise<SetupStep | undefined> {
  const { rich, write } = context;
  const input = options.input ?? process.stdin;
  if (!context.interactive || !input.isTTY) return undefined;
  await import("../record/job-kinds.js");
  const read = options.activity ?? readActivity;
  const live = options.block ?? (rich ? new TerminalBlock() : undefined);
  let left = false;
  let previous: string | undefined;
  const stop = new AbortController();
  const leave = readKey(input, stop.signal).then(() => { left = true; });
  const startedAt = Date.now();
  let step: SetupStep | undefined;
  try {
    for (;;) {
      const snap = await openAnalysis(context.projectId, context.location, jobId);
      step = snap.step;
      if (!step || !isAnalysisActive(step) || step.usageLimit) break;
      const activity = read(context.location, jobId);
      const frame = analysisFrame(step, activity, {
        root: context.root, rich, width: context.columns?.() ?? (rich ? undefined : context.mode.width),
        setupAhead: snap.setupAhead, started: snap.started || (activity !== null && !activity.review),
      });
      if (live) live.draw(frame.lines);
      else if (previous !== frame.stage) {
        for (const line of frame.lines.flatMap(line => wrap(line, context.mode.width, 2))) write(line);
        if (previous === undefined) write(WATCH_HINT);
        previous = frame.stage;
      }
      await Promise.race([new Promise(resolve => setTimeout(resolve, options.pollMs ?? 500)), leave]);
      if (left || Date.now() - startedAt > (options.capMs ?? 60 * 60_000)) break;
    }
  } finally { stop.abort(); live?.clear(); await leave; releaseKeys(input); }
  if (rich) write("");
  if (step?.usageLimit) {
    await showAnalysisPause(context, step.usageLimit);
  } else if (!step || isAnalysisActive(step)) {
    const status = "Deep analysis keeps running in the background";
    if (rich) {
      for (const line of rich.rows([{ state: "background", text: status }])) write(line);
      write(`${MARGIN}${" ".repeat(17)}${rich.commands(DETACH_HINT)}`);
    } else { write(status); write(DETACH_HINT); }
  } else {
    const ok = step.state === "done" || step.state === "done with gaps";
    const duration = ok && step.finishedAt ? ` · ${analysisTime(step.startedAt, Date.parse(step.finishedAt))}` : "";
    const finding = { state: ok ? "ok" as const : "attention" as const,
      text: `Deep analysis: ${ok && step.summary ? step.summary : step.error ?? step.state}${duration}` };
    for (const line of rich ? rich.rows([finding]) : renderFindings([finding], context.mode)) write(line);
  }
  return step;
}

/** One quiet note for agents and scripts when questions wait for a person. */
export function waitingNote(waiting: number, mode: ScreenMode): string[] {
  if (!waiting) return [];
  return renderNotes([`${waiting === 1 ? "1 setup question waits" : `${waiting} setup questions wait`} for you: run \`mex\` in a terminal to answer.`], mode);
}
