import { createInterface } from "node:readline";
import { automaticWorkEnabled, checkoutOn } from "../controls/index.js";
import { nativeBinary } from "../knowledge/check.js";
import { knowledgeProject } from "../knowledge/context.js";
import { CEILING_WAIT, recordedModelSpend } from "../model-runner/consent.js";
import type { ModelSetup } from "../model-runner/index.js";
import { agentName, detectAgents, modelAgent, runnableAgents, type AgentStatus, type RunnableAgent } from "../model-runner/agents.js";
import { ensureBackground, markPending } from "../record/background.js";
import { deferredHarvest, preferredFolders } from "./offer-plan.js";
import { openRecord, openRecordReadOnly, recordLocation, type CheckoutRow, type RecordReader } from "../record/index.js";
import { ownerPid, processAlive, resumeApprovedJob, type JobRow } from "../record/jobs.js";
import { refreshOwnUsage } from "../record/own-usage.js";
import { weeklyRefreshPreference } from "../settings/values.js";
import { detectCaller } from "../repo-start/caller.js";
import { presentAnalysisOffer, renderReviewProgress, type AnalysisAgentRow, type AnalysisAnswer, type AnalysisChoice } from "../repo-start/analysis-screen.js";
import { activityKey, reviewActivity } from "./activity.js";
import { guardPaidKeys, readKey, releaseKeys } from "../repo-start/keys.js";
import { Rich, RICH_MIN_COLUMNS } from "../repo-start/rich.js";
import { screenMode } from "../repo-start/screen.js";
import { startSpinner, type Spinner } from "../repo-start/spinner.js";
import { TerminalBlock } from "../repo-start/select.js";
import { basename } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { ForgeClient, hostToken, SourceError, Stopped } from "./forge.js";
import { checkoutRef, command, GIT_METADATA_MS, PinnedTree, readRemote, type RemoteRead } from "./git.js";
import { learningConfirm, quoteCost, STALE_LEARNING, UNSUPPORTED_ORIGIN } from "./quote.js";
import { hosts } from "./hosts.js";
import { LEARN_COMMAND, LEARN_KIND, Plan, quoteCeiling,
  reviewWindow, type LearningPlan } from "./plan.js";
import { censusLine, censusPhrase, estimateCensus } from "./harvest/estimate.js";
import { procedureEstimate } from "./procedures.js";
import { leftOutLines, mergeGapLines } from "./harvest/evidence.js";
import { previewHarvest, planHarvest, type HarvestCapture } from "./harvest/index.js";
import { harvestClient } from "./pipeline.js";
import { savedCursor } from "./harvest/cursor.js";
import { knownHotPaths } from "./coverage.js";
import { dismissLearning, learningDismissed, queueLearning, saveLearningAgent } from "./queue.js";
import { saveScreenRead } from "./screen-read.js";
import { newestRecentPulls, recentInput, recentReservation } from "./recent-decisions.js";
import { reviewReadNotice, startReviewRead, type ReviewProgress, type ReviewResult, type ReviewRun, type ReviewSnapshot } from "./review-read.js";

/** Shown when the offer cannot become a plan and the failure is not a source error. */
export const OFFER_NOT_PREPARED = "it could not be prepared.";

type Print = (line: string) => void;
type Confirm = (lines: readonly string[], details: readonly string[]) => Promise<AnalysisAnswer>;

interface OfferOptions {
  root: string;
  projectId: string;
  write: Print;
  screenWrite?: Print;
  interactive: boolean;
  modelSetup?: ModelSetup;
  explicit?: boolean;
  dryRun?: boolean;
  sessions?: boolean;
  weekly?: boolean;
  rich?: Rich;
  agent?: string;
  confirm?: Confirm;
  /** Tests: one key at a time, instead of the terminal. */
  read?: () => Promise<string>;
  /** Tests: keys while review history is loading, instead of the terminal. */
  prepareRead?: () => Promise<string>;
  /** Tests: where the rich key line is drawn, instead of the terminal. */
  block?: TerminalBlock;
  reviewRun?: ReviewRun;
  /** A remote setup already resolved. Skips another git lookup. */
  remote?: RemoteRead;
  /** Tests: draw the counting line into a buffer instead of the terminal. */
  captureStatus?: boolean;
}

const COUNTING_LINE = "Counting past fixes and contributor docs";

const count = (n: number) => n.toLocaleString("en-US");
const counted = (n: number, singular: string, plural: string) => `${count(n)} ${n === 1 ? singular : plural}`;

/** EOF and Ctrl+C close the offer without authorizing it. An Enter answer is explicit. */
async function askEnter(lines: readonly string[], details: readonly string[], write: Print): Promise<boolean> {
  for (const line of lines) write(line);
  const prompt = details.length ? "[Enter] Start  [d] Details " : "[Enter] Approve ";
  // Enter here resumes paid work, the same as the confirm screen, so a typed-ahead key must not count.
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
    try {
      write(prompt.trimEnd());
      guardPaidKeys(process.stdin);
      for (;;) {
        const key = await readKey(process.stdin);
        if (key === "quit") return false;
        if (key === "enter" || key === "y" || key === "Y" || key === "space") return true;
        if (key === "d" && details.length) {
          for (const line of details) write(line);
          write(prompt.trimEnd());
          guardPaidKeys(process.stdin);
          continue;
        }
        return false;
      }
    } finally { releaseKeys(process.stdin); }
  }
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const answer = await new Promise<string | undefined>(resolve => {
        const closed = () => resolve(undefined);
        reader.once("close", closed);
        reader.question(prompt, value => {
          reader.removeListener("close", closed); resolve(value);
        });
      });
      if (answer === undefined) return false;
      if (!answer.trim() || /^y(?:es)?$/iu.test(answer.trim())) return true;
      if (answer.trim().toLowerCase() !== "d" || !details.length) return false;
      for (const line of details) write(line);
    }
  } finally { reader.close(); }
}

function latestJob(reader: RecordReader, project: string): JobRow | undefined {
  return reader.get<JobRow>(`SELECT * FROM jobs WHERE kind=? AND project_id=?
    ORDER BY CASE WHEN state IN ('done','done with gaps','cancelled') THEN 1 ELSE 0 END,created_at DESC LIMIT 1`, LEARN_KIND, project);
}

function showJob(job: JobRow, write: Print): void {
  if (job.state === "running") {
    const pid = job.owner ? ownerPid(job.owner) : undefined;
    if (pid === undefined || (pid !== process.pid && !processAlive(pid))) {
      write("Deep analysis: interrupted. The background process will check saved work when it starts. Run `mex jobs` to check progress.");
      return;
    }
  }
  write(`Deep analysis: ${job.state} · ${job.reason ?? job.progress ?? "see `mex jobs`"}`);
}

function configuredAgent(reader: RecordReader | undefined, project: string): string | undefined {
  return reader?.setting(project, "learning.agent") ?? reader?.setting("global", "learning.agent");
}

/** The read-only rule check currently supports the Claude Code and Codex tool runners. */
export function chooseAgent(project: string): "claude" | "codex" | undefined {
  const reader = openRecordReadOnly();
  try {
    const selected = configuredAgent(reader, project);
    const available = runnableAgents(detectAgents()).filter(status => status.id === "claude-code" || status.id === "codex");
    const agent = available.find(status => status.id === selected) ?? available[0];
    if (agent?.id === "claude-code" || agent?.id === "codex") return modelAgent(agent.id);
  } finally { reader?.close(); }
}

function saveAgent(agent: AgentStatus, scope: string): void {
  const writer = openRecord();
  try {
    saveLearningAgent(writer.db, scope, agent.id);
  } finally { writer.close(); }
}

/** Remembered per project so a later bare `mex` does not offer deep analysis again. */
const SKIPPED_LINE = "Deep analysis skipped · nothing spent · `mex learn` starts it any time";
const SKIPPED_LATER = "Deep analysis: skipped · `mex learn` starts it any time";
const SKIPPED_FOR_NOW = "Deep analysis skipped for now · `mex learn` starts it any time";
const NOT_STARTED = "Deep analysis not started · `mex learn` starts it any time";

/** Agents with a model runner that this version does not offer for deep analysis. */
const LATER_AGENTS = ["cursor", "antigravity", "gemini", "copilot", "opencode", "kiro", "devin"] as const;
export const COMING_SOON = "Deep analysis runs with Claude Code and Codex.";

export function comingSoonAgent(id: string): boolean {
  return (LATER_AGENTS as readonly string[]).includes(id);
}

function planCost(id: "claude" | "codex"): string {
  // The CLI uses the signed-in Codex or Claude Code account. Subscription or API usage depends on the client.
  return id === "codex" ? "uses your Codex account" : "uses your Claude Code account";
}

/** Selectable rows are Claude Code and Codex. An installed one that cannot run stays, greyed. */
export function analysisRows(statuses: readonly AgentStatus[]): AnalysisAgentRow[] {
  const offer = statuses.filter(status => (status.id === "claude-code" || status.id === "codex") && status.installed);
  const runnable = offer.filter(status => status.runner.ok).sort((a, b) => b.sessions7d - a.sessions7d);
  const most = runnable[0] && runnable[0].sessions7d > 0 && (runnable.length < 2 || runnable[0].sessions7d > runnable[1]!.sessions7d)
    ? runnable[0].id : undefined;
  const order = [...runnable, ...offer.filter(status => !status.runner.ok)];
  return order.map(status => {
    const cost = planCost(status.id === "codex" ? "codex" : "claude");
    return {
      id: status.id, name: status.name, cost: status.runner.ok ? cost : "",
      disabled: !status.runner.ok,
      note: status.runner.ok ? `${cost}${status.id === most ? " · you use it most" : ""}` : status.runner.reason,
    };
  });
}

const CONTINUE_READ = "The next `mex` continues the read.";

const RUNS_IN_BACKGROUND = "It runs in the background with your agent, so you can keep working.";

/**
 * Two or three short sentences. With a GitHub read (`omitted` set): what was read, and how many pull requests had
 * nothing from people. `pending`: the read is still going and the analysis finishes it first.
 */
export function offerIntroduction(name: string, pulls: number, read: number, other: readonly string[],
  options: { bots?: number; weekly?: boolean; omitted?: number; upstream?: string; pending?: boolean; coverage?: string; host?: string } = {}): string {
  const say = (text: string) => options.coverage ? text.replace(" Deep analysis ", ` ${options.coverage} Deep analysis `) : text;
  const where = options.upstream ? ` in the parent repo, ${options.upstream},` : "";
  const local = other.length ? ` MEX also checked ${new Intl.ListFormat("en").format(other)}.` : "";
  const forge = options.host === "gitlab.com" ? "GitLab" : "GitHub";
  const one = options.host === "gitlab.com" ? "merge request" : "pull request";
  const many = options.host === "gitlab.com" ? "merge requests" : "pull requests";
  if (options.pending) {
    return say(`If you start deep analysis, MEX will finish reading the review history${where} on ${forge} in the background. Deep analysis will use what it reads to find your team's rules.`);
  }
  if (options.omitted !== undefined) {
    const lead = `MEX read ${counted(read, one, many)}${where} with comments or descriptions from people`;
    const empty = options.omitted ? `; ${count(options.omitted)} more had only bot comments or nothing to read.` : ".";
    return say(`${lead}${empty}${local} Deep analysis turns them into the rules your team keeps repeating. ${RUNS_IN_BACKGROUND}`);
  }
  const whose = `${name}'${name.endsWith("s") ? "" : "s"}`;
  const extra = other.length ? `, plus ${new Intl.ListFormat("en").format(other)}` : "";
  const bots = options.bots ?? 0;
  const people = bots > 0 ? ` from people (${counted(bots, "opened by a bot was", "opened by bots were")} skipped)` : "";
  const partial = pulls > 0 && read > 0 && read < pulls;
  const lead = partial
    ? `MEX read the newest ${count(read)} of ${whose} ${many}${bots > 0 ? " from people" : ""}, with their reviews and discussions${extra}${bots > 0 ? `, and skipped ${counted(bots, "opened by a bot", "opened by bots")}` : ""}.`
    : pulls > 0
      ? `MEX read ${whose} ${counted(read > 0 ? read : pulls, one, many)}${people}, with ${(read > 0 ? read : pulls) === 1 ? "its" : "their"} reviews and discussions${extra}.`
      : bots > 0
        ? `MEX read ${whose} history${extra}, and skipped ${counted(bots, one, many)} opened by bots.`
        : `MEX read ${whose} history${extra}.`;
  if (partial) return say(`${lead} ${CONTINUE_READ} Deep analysis turns them into the rules your team keeps repeating, in the background with your agent.`);
  return say(`${lead} Deep analysis turns them into the rules your team keeps repeating. ${RUNS_IN_BACKGROUND}`);
}

export function partialReadLine(read: number, found: number, _weekly = true, host?: string): string | undefined {
  if (read > 0 && read < found) {
    const one = host === "gitlab.com" ? "merge request" : "pull request";
    const many = host === "gitlab.com" ? "merge requests" : "pull requests";
    return `Read ${counted(read, one, many)}. ${CONTINUE_READ}`;
  }
  return undefined;
}

/** Nobody waits on the read screen longer than this. */
export const READ_WAIT_MS = 60_000;
const RATE_AFTER_MS = 3000;
// Measured on novu and Hono once their list is in. Use it until the first batch is saved.
const INITIAL_PULLS_PER_MS = 4 / 1000;
const QUIET_MS = 300;

/**
 * Wait for the read on the deep analysis screen. Resolves with the result when it ends, or undefined to hand the
 * rest to the analysis job (`handoff`): when what is left will clearly take more than a minute, or after a minute.
 */
export async function waitForReview(run: ReviewRun, draw: (progress: ReviewProgress) => void, handoff: boolean,
  signal: AbortSignal, now = Date.now): Promise<ReviewResult | undefined> {
  // A read that ends within a moment (done, saved, or no sign-in) goes straight on without drawing anything.
  const quick = await Promise.race([run.result, delay(QUIET_MS, undefined)]);
  if (quick) return quick;
  const start = now();
  let first: { at: number; done: number } | undefined;
  for (;;) {
    // A completed early read goes straight to the offer without drawing a frame.
    const result = await Promise.race([run.result, delay(0, undefined)]);
    if (result || signal.aborted) return result ?? { kind: "stopped" };
    const { total, done = 0, access, shared } = run.progress;
    if (handoff && !access && now() - start >= READ_WAIT_MS) return { kind: shared ? "shared" : "slow" };
    if (handoff && access) {
      if (total !== undefined) first ??= { at: now(), done };
      const spent = first ? now() - first.at : 0, rate = first && spent > 0 ? (done - first.done) / spent : 0;
      const long = total !== undefined && spent >= RATE_AFTER_MS && (total - done) / (rate || INITIAL_PULLS_PER_MS) > READ_WAIT_MS;
      if (long || now() - start >= READ_WAIT_MS) return undefined;
    }
    draw(run.progress);
    const next = await Promise.race([run.result, delay(250, undefined)]);
    if (next) return next;
  }
}

function analysisChoice(answer: AnalysisAnswer): AnalysisChoice {
  if (answer === true || answer === "start") return "start";
  if (answer === "skip") return "skip";
  return "closed";
}

/** A missing or unreadable setting is not a skip, so the offer shows. */
function savedSkip(reader: RecordReader, project: string): boolean {
  try { return learningDismissed(reader, project); }
  catch { return false; }
}

/** False when the record cannot be written. The next `mex` offers again. */
function saveSkip(project: string): boolean {
  try {
    const writer = openRecord();
    try {
      dismissLearning(writer, project);
      return true;
    } finally { writer.close(); }
  } catch { return false; }
}

function decline(choice: AnalysisChoice, project: string, write: Print): void {
  if (choice === "skip") write(saveSkip(project) ? SKIPPED_LINE : SKIPPED_FOR_NOW);
  else write(NOT_STARTED);
}

/** True when this project has a saved deep-analysis skip. An unreadable record counts as no skip. */
export function deepAnalysisWasSkipped(projectId: string): boolean {
  try {
    const reader = openRecordReadOnly();
    try { return !!reader && savedSkip(reader, projectId); }
    finally { reader?.close(); }
  } catch { return false; }
}

export function setAnalysisAgent(value: string, projectPath?: string): string {
  const agent = detectAgents({ includeSessions: false }).find(status => status.id === value);
  if (!agent) throw new Error(`Unknown agent "${value}". Use an agent id shown by \`mex learn --help\`.`);
  const project = projectPath ? knowledgeProject({ projectPath }) : undefined;
  if (project) {
    const reader = openRecordReadOnly();
    try {
      if (!reader?.get("SELECT 1 FROM checkouts WHERE path=? AND project_id=?", project.root, project.projectId)) {
        throw new Error("Run `mex` here to register this repo first.");
      }
    } finally { reader?.close(); }
  }
  saveAgent(agent, project?.projectId ?? "global");
  return agent.name;
}

/** Refresh usage windows so the offer can say when the agent's window needs to reset. */
function refreshUsageForQuote(): void {
  try {
    const writer = openRecord();
    try { refreshOwnUsage(writer, { maxBytes: 512 << 10, maxFiles: 12, maxDiscoveryEntries: 256 }); }
    finally { writer.close(); }
  } catch { /* A usage reading failure leaves the reset notice off. */ }
}

export async function offerLearning(options: OfferOptions): Promise<void> {
  const { root, projectId, write } = options;
  if (process.env.MEX_OFF === "1") return;
  if (options.sessions) {
    // Past-session learning has its own deferred bucket (D7): learn deeper reads reviews, past fixes and docs.
    write("Past-session learning isn't available yet. Run `mex learn` without --sessions to learn from reviews, past fixes and docs.");
    return;
  }
  const reader = openRecordReadOnly();
  if (!reader) return;
  let plan: LearningPlan;
  // The reading line below is also named screen. This is the walk handed to the job.
  let kept: HarvestCapture | undefined;
  let keptReviewAt: number | undefined;
  let pendingReview: ReviewRun["progress"] | undefined;
  let ownReview: ReviewRun | undefined;
  let gitlabClient: ForgeClient | undefined;
  try {
    const checkout = reader.get<CheckoutRow>("SELECT state,off_until FROM checkouts WHERE path=? AND project_id=?", root, projectId);
    if (!checkout || !checkoutOn(checkout) || reader.setting("global", "enabled") === "false") {
      if (options.explicit) write("Deep analysis later: MEX is off here. Run `mex on` to turn it back on.");
      return;
    }
    const window = options.reviewRun?.window ?? reviewWindow();
    const old = options.dryRun ? undefined : latestJob(reader, projectId);
    if (old && (!options.explicit || !["done", "done with gaps", "cancelled"].includes(old.state))) {
      if (options.explicit || !["done", "done with gaps", "cancelled"].includes(old.state)) showJob(old, write);
      else if (old.state !== "cancelled") write("Deep analysis already ran. Run `mex learn` to start it again.");
      return;
    }
    // A saved skip replaces the offer. No quote, no keys, nothing queued. Explicit `mex learn` still offers.
    if (!options.dryRun && !options.explicit && savedSkip(reader, projectId)) {
      write(SKIPPED_LATER);
      return;
    }
    let remote = options.remote ?? await readRemote(root);
    // The lookup that ran during indexing can time out. One more try after that work.
    if (!remote.ok && !options.remote) remote = await readRemote(root);
    if (!remote.ok) {
      write("Deep analysis couldn't read the Git remote. Run `mex learn` to try again.");
      return;
    }
    if (remote.ambiguous) {
      if (options.explicit) write("Deep analysis found more than one GitHub or GitLab remote. Keep origin or a single review remote.");
      return;
    }
    if (remote.unsupported) {
      if (options.explicit) write(`Deep analysis: ${UNSUPPORTED_ORIGIN}`);
      return;
    }
    if (!remote.repo) {
      if (options.explicit) write("Deep analysis needs a GitHub or GitLab remote.");
      return;
    }
    const repo = remote.repo;
    const remoteName = remote.name ?? "origin";
    if (!options.dryRun && !options.interactive) { write(`To approve learning from reviews and docs, run \`${LEARN_COMMAND}\` in a terminal.`); return; }
    // Test suites can disable the offer without changing what scripts are told.
    // An injected confirm or key reader is the test asking to see the offer.
    if (process.env.MEX_SETUP_BACKGROUND_AGENTS === "0" && !options.confirm && !options.read && !options.dryRun) return;
    const agents = detectAgents();
    if (options.agent && comingSoonAgent(options.agent)) { write(COMING_SOON); return; }
    // Gemini CLI and Copilot CLI have runners, but this version offers only Claude Code and Codex.
    const available = runnableAgents(agents).filter(status => status.id === "claude-code" || status.id === "codex");
    const preferred = options.agent ?? configuredAgent(reader, projectId);
    let selected = available.find(status => status.id === preferred) ?? available[0];
    if (!options.dryRun && options.agent && selected?.id !== options.agent) {
      const unavailable = agents.find(status => status.id === options.agent);
      const why = unavailable && !unavailable.runner.ok ? unavailable.runner.reason : "its CLI was not found";
      write(`Deep analysis can't run through ${unavailable?.name ?? options.agent}: ${why}.`);
      return;
    }
    if (!options.dryRun && (!selected || !nativeBinary())) {
      write(selected
        ? "Deep analysis later: MEX's native checker isn't installed. Reinstall MEX, then run `mex learn`."
        : "Deep analysis runs through an agent's command-line tool. Install Claude Code or Codex, then run `mex learn`.");
      if (!selected) for (const status of agents) {
        if ((status.id === "claude-code" || status.id === "codex") && status.installed && !status.runner.ok) write(`${status.name}: ${status.runner.reason}.`);
      }
      return;
    }
    // A preview without an installed runner uses Codex, which has measured learning runs.
    let agent: LearningPlan["agent"] = selected?.id === "claude-code" ? "claude-code" : "codex";
    const checkedOut = await checkoutRef(root);
    const head = checkedOut?.head;
    if (!checkedOut || !head) { write("Deep analysis later: the current Git revision couldn't be read."); return; }
    // A live window can be stamped before setup finishes. A frozen window predates the process's real start.
    const until = Date.parse(window.until);
    if (until < performance.timeOrigin) {
      const date = await command(root, "git", ["show", "-s", "--format=%cI", head, "--"], undefined, 64 << 10, GIT_METADATA_MS);
      const committed = Date.parse(date?.trim() ?? "");
      if (!Number.isFinite(committed)) { write("Deep analysis later: Git couldn't read the current commit date."); return; }
      if (committed > until) {
        write("Deep analysis later: the current Git commit is newer than the learning window. Use a checkout from within the window.");
        return;
      }
    }
    const tree = await PinnedTree.open(root, head);
    if (!tree) { write("Deep analysis later: Git couldn't list the files in the current revision."); return; }
    const github = repo.host === "github.com";
    let reviewRun = github ? options.reviewRun ?? (ownReview = startReviewRead(root, projectId, window, process.env, remote)) : undefined;
    // GitLab merge requests are not read in this version. One project lookup still names a private repo.
    const forge = github ? undefined : (gitlabClient = new ForgeClient(repo, await hostToken(root, repo)));
    const prep = new AbortController();
    if (forge) forge.signal = prep.signal;
    let prepChoice: AnalysisChoice | undefined;
    let prepFinished = false;
    const screen = options.screenWrite ?? write;
    let counting: Spinner | undefined;
    const endCounting = async () => {
      const current = counting;
      counting = undefined;
      if (!current) return;
      if (options.captureStatus) await delay(30);
      const painted = current.output();
      await current.stop();
      if (options.captureStatus && painted.includes(COUNTING_LINE)) screen(painted);
    };
    // A dry run stays one plain progress line. Rich is only for the gap labels.
    const live = options.rich && !options.dryRun ? options.block ?? (process.stdout.isTTY ? new TerminalBlock() : undefined) : undefined;
    let shown = false;
    let seenPulls = 0;
    // What the read will cover: pull requests found, less the ones skipped before reading them. Unknown until a count arrives.
    let foundPulls: number | undefined;
    let botPulls = 0;
    let readingNow: "reviews" | "past fixes" | "docs" | undefined;
    const showProgress = (progress?: { done: number; total: number; bots?: number; reading?: "reviews" | "past fixes" | "docs" }) => {
      if (progress?.reading) readingNow = progress.reading;
      if (progress) { foundPulls = progress.total; seenPulls = progress.done; botPulls = progress.bots ?? botPulls; }
      const view = progress ? { ...progress, reading: readingNow } : readingNow ? { reading: readingNow } : undefined;
      if (live && options.rich) { live.draw(renderReviewProgress(view, { rich: options.rich, host: repo.host })); return; }
      if (shown) return;
      shown = true;
      // Plain mode stays one line, so the count is not redrawn onto it.
      screen(renderReviewProgress(undefined, {})[0]!);
    };
    // GitLab is not read here, so there is no progress line and no sign-in prompt for a read that will not happen.
    const readPrep = options.prepareRead ?? (options.interactive && !options.dryRun && !options.confirm && !options.read
      ? () => readKey(process.stdin, prep.signal) : undefined);
    const watching = readPrep ? (async () => {
      while (!prepFinished && !prep.signal.aborted) {
        const key = await readPrep();
        if (prepFinished || prep.signal.aborted) return;
        // Skip belongs on the offer. Esc and Ctrl+C still close with no decision.
        if (key === "quit") { prepChoice = "closed"; reviewRun?.stop(); prep.abort(); return; }
      }
    })() : undefined;
    let access: Awaited<ReturnType<typeof hosts[typeof repo.host]["access"]>> | undefined;
    let harvest: Awaited<ReturnType<typeof previewHarvest>> | undefined;
    let snapshot: ReviewSnapshot | undefined;
    let preview: HarvestCapture | undefined;
    let deferred = false;
    try {
      const follow = (run: ReviewRun) => waitForReview(run, progress => {
        if (live && options.rich) live.draw(renderReviewProgress(progress, { rich: options.rich, host: repo.host }));
        else if (!shown) {
          shown = true;
          screen(renderReviewProgress(progress)[0]!);
        }
      }, !options.dryRun, prep.signal);
      if (reviewRun) {
        let result = await follow(reviewRun);
        if (prepChoice) { decline(prepChoice, projectId, write); return; }
        // The early read can miss a GitHub repo when its own lookup fails under load.
        // This offer already resolved one, so read again instead of ending with nothing.
        if (result && (result.kind === "none" || result.kind === "unread")) {
          reviewRun.stop();
          reviewRun = ownReview = startReviewRead(root, projectId, window, process.env, remote);
          result = await follow(reviewRun);
          if (prepChoice) { decline(prepChoice, projectId, write); return; }
        }
        live?.clear();
        if (result) {
          const notice = reviewReadNotice(result);
          if (notice) write(notice);
          if (result.kind !== "ready") return;
          snapshot = result.snapshot;
          access = snapshot.access;
        } else {
          access = reviewRun.progress.access;
          deferred = true;
        }
      } else if (forge) {
        access = await hosts[repo.host].access(forge);
      }
      if (!access) {
        write("Deep analysis couldn't read this repository. Run `mex learn` to try again.");
        return;
      }
      // GitLab review mining comes in 0.9.1; its repos still learn from local history and contributor docs.
      const issues = reader.setting(projectId, "learning.deep.issues") === "true";
      const cursor = savedCursor(reader, projectId, access.source);
      const capture: HarvestCapture = { at: "", done: false, candidates: [], cursor: { sources: {} }, gaps: [],
        descriptions: { decisions: 0, plain: 0 }, ...(snapshot ? { reviewFill: [] } : {}) };
      // GitHub quotes the review text here. The job fills in code and reviewer familiarity from the saved rows.
      const reviewClient = reviewRun?.client;
      const signal = reviewRun ? AbortSignal.any([prep.signal, reviewRun.signal]) : prep.signal;
      const sourceClient = github ? reviewClient : forge;
      if (sourceClient && !deferred) sourceClient.signal = signal;
      const harvestDeps = { client: sourceClient && !deferred ? harvestClient(sourceClient, access.source) : undefined, tree,
        signal, onProgress: github ? undefined : showProgress, censusOnly: github,
        ...(snapshot ? { reviewItems: snapshot.items, recentHeaders: snapshot.recentHeaders, savedChange: (key: string) => snapshot?.rows.get(key) } : {}) };
      // The read has stopped moving. Counting local fixes is the gap before the offer, and part of that
      // count does not yield. A colour screen keeps one spinner line moving from a child process.
      // A plain screen prints the same words once: it never redraws.
      if (!options.dryRun && (options.captureStatus || (process.stdout.isTTY === true && !process.env.VITEST))) {
        if (options.rich) {
          live?.clear();
          counting = startSpinner({ capture: options.captureStatus === true, ascii: screenMode().ascii });
          counting.update(`\r\x1b[2K\0 ${COUNTING_LINE}`);
          await delay(0);
        } else screen(COUNTING_LINE);
      }
      const scanned = await planHarvest({ checkout: root, head, source: access.source, agent, ...window, issues, recentDecisions: true, budget: "unlimited", remoteName }, harvestDeps, cursor);
      if (!deferred) await endCounting();
      if (deferred) {
        harvest = deferredHarvest(scanned);
      } else {
        const knownPaths = await knownHotPaths(tree, scanned.inventory.hotPaths, recordLocation({ create: false }).home, projectId);
        harvest = await previewHarvest(scanned, { ...harvestDeps, knownPaths }, cursor, capture);
        preview = capture;
        if (capture.at && (!github || snapshot)) {
          kept = capture;
          keptReviewAt = snapshot?.checkedAt;
        }
      }
      if (!prepChoice && access && harvest) refreshUsageForQuote();
      if (snapshot) {
        seenPulls = snapshot.items.length;
        foundPulls = seenPulls;
      }
    } catch (error) {
      // A skip or close aborts the read. That is a decision, not a failed quote.
      if (!(prepChoice || error instanceof Stopped)) throw error;
    } finally {
      await endCounting();
      prepFinished = true;
      prep.abort();
      live?.clear();
      if (watching && !options.prepareRead) await watching;
      // The wait used its own key reader. End it before the offer, or before the next question, reads a key.
      if (!options.prepareRead && !options.read) releaseKeys(process.stdin);
    }
    if (prepChoice || !access || !harvest) {
      decline(prepChoice ?? "closed", projectId, write);
      return;
    }
    const issues = reader.setting(projectId, "learning.deep.issues") === "true";
    // `harvest` is reassigned when the runner changes. Closures keep a binding that stays defined.
    let current = harvest;
    const census = current.census!;
    // A recent decision can be the only work, even with no ordinary review
    // or document batches. Use the same evidence and reservation as previewHarvest.
    const cursor = preview?.cursor;
    const pullsRead = cursor?.recentPulls ?? [];
    const prompt = preview && current.recentDecisions && recentInput(pullsRead, preview.candidates, current.until, true, true, true).prompt;
    const reserveRecent = current.recentDecisions && (prompt || cursor?.recentRefs?.length || cursor?.recentLocal?.length);
    // A saved coordinate can require a reread before we have a prompt. Skip
    // expired or already loaded PRs. Contributor docs alone only supply context.
    const pendingDecision = () => {
      if (!reserveRecent) return false;
      const since = reviewWindow(new Date(current.until)).since;
      if (cursor?.recentLocal?.some(ref => ref.source !== "doc" && ref.point.at >= since && ref.point.at < current.until)) return true;
      const seen = new Set(pullsRead.map(pull => pull.point.id));
      return newestRecentPulls([...pullsRead, ...(cursor?.recentRefs ?? [])], current.until)
        .some(pull => !pull.reverted && !seen.has(pull.point.id));
    };
    // Changing agents reprices the same work without changing coverage.
    const inventoryFor = (chosen: LearningPlan["agent"]) => {
      if (deferred) return deferredHarvest(current, chosen);
      const { total, ceiling } = estimateCensus(census, chosen);
      const recent = reserveRecent
        ? recentReservation(chosen, prompt || undefined) : { estimate: 0, ceiling: 0 };
      return { ...current, agent: chosen, estimate: total + recent.estimate, ceiling: ceiling + recent.ceiling };
    };
    const pulls = snapshot?.listed ?? current.inventory.bands.reduce((sum, band) => sum + (band.source === "issue" ? 0 : band.count), 0);
    const closedIssues = current.inventory.bands.reduce((sum, band) => sum + (band.source === "issue" ? band.count : 0), 0);
    const local = current.inventory.local;
    const fixes = local.revert.length + local.cause.length;
    const docs = local.adr.length + local.doc.length;
    const procedures = reader.setting(projectId, "learning.procedures") === "true";
    const hasSources = deferred || census.triageBatches > 0 || census.docBatches > 0 || procedures || !!prompt || pendingDecision();
    const forecast = () => {
      const extra = procedures ? procedureEstimate(agent) : 0;
      return {
        estimate: hasSources ? Math.max(1, current.estimate + extra) : 0,
        gaps: deferred ? [] : mergeGapLines(current.gaps).map(gap => gap.slice(0, 180)).slice(0, 12),
      };
    };
    let { estimate, gaps } = forecast();
    const quote = [censusLine(census)];
    const gitlabUnread = repo.host === "gitlab.com" && !snapshot;
    const gitlabNote = "GitLab merge requests aren't read in this version.";
    const sources = gitlabUnread
      ? [
          gitlabNote,
          ...(fixes || docs ? [`Counted ${counted(fixes, "revert or past fix", "reverts and past fixes")}, and ${counted(docs, "doc or decision record", "docs and decision records")}.`] : []),
          ...(issues ? [`Counted ${counted(closedIssues, "closed issue", "closed issues")} for the issues trial.`] : []),
        ]
      : [
          `Counted ${counted(pulls, "merged or closed pull request", "merged or closed pull requests")}, ${counted(fixes, "revert or past fix", "reverts and past fixes")}, and ${counted(docs, "doc or decision record", "docs and decision records")}.`,
          ...(issues ? [`Counted ${counted(closedIssues, "closed issue", "closed issues")} for the issues trial.`] : []),
        ];
    const dimLabel = options.rich ? (label: string) => options.rich!.dim(label) : undefined;
    const omitted = snapshot ? pulls - seenPulls : undefined;
    const upstream = snapshot && snapshot.access.source.slug.toLowerCase() !== repo.slug.toLowerCase() ? snapshot.access.source.slug : undefined;
    const readOptions = { omitted, upstream, pending: deferred };
    // The same counts on the dry run, the offer and the no-sources note.
    const readLine = snapshot && `Read ${counted(seenPulls, "pull request", "pull requests")}${upstream ? ` in the parent repo, ${upstream},` : ""} with comments or descriptions from people${omitted ? `; ${count(omitted)} more had only bot comments or nothing to read` : ""}.`;
    if (options.dryRun) {
      if (procedures) quote.push("A full run can also check up to five procedures within your automatic allowance.");
      write(snapshot || current.inventory.bands.length
        ? "Deep analysis dry run. Read review history and local Git history. No model calls were made."
        : "Deep analysis dry run. Read local Git history. No model calls were made.");
      if (!selected && hasSources) write("Install Codex or Claude Code to start analysis.");
      // The same count the offer screen shows, so a dry run says how far the read got and what it skipped.
      const reached = readLine ? [readLine] : seenPulls > 0 || botPulls > 0
        ? [`Read ${seenPulls < pulls ? "the newest " : ""}${counted(seenPulls, "pull request", "pull requests")}${botPulls ? ` and skipped ${counted(botPulls, "pull request", "pull requests")} opened by bots` : ""}.`]
        : [];
      for (const line of [...quote, ...sources, ...reached, ...leftOutLines(current.gaps, dimLabel)]) write(line);
      return;
    }
    if (!hasSources) {
      if (gitlabUnread) {
        write("Deep analysis can't read GitLab merge requests in this version, so there is nothing to learn from here yet. Nothing was spent.");
        return;
      }
      write("Deep analysis found no sources to learn from here · $0, nothing started.");
      if (readLine && snapshot?.listed) write(readLine);
      for (const line of [...quote, ...sources, ...leftOutLines(current.gaps, dimLabel)]) write(line);
      return;
    }
    const name = basename(root);
    const otherSources = [
      ...(local.revert.length ? [counted(local.revert.length, "reverted fix", "reverted fixes")] : []),
      ...(local.cause.length ? [counted(local.cause.length, "past fix", "past fixes")] : []),
      ...(docs ? [counted(docs, "contributor doc", "contributor docs")] : []),
      ...(closedIssues ? [counted(closedIssues, "closed issue", "closed issues")] : []),
    ];
    const found = foundPulls ?? pulls;
    const persistedWeeklyOff = weeklyRefreshPreference(reader, projectId) === "off";
    const weekly = options.weekly !== false && !persistedWeeklyOff;
    const coverage = current.gaps.find(gap => gap.startsWith("Analyses ") || gap.startsWith("Some pull requests with comments from people were left out"));
    const introduction = offerIntroduction(name, found, seenPulls, otherSources, { bots: botPulls, host: repo.host, ...(coverage ? { coverage } : {}), ...readOptions });
    const screenWrite = options.screenWrite ?? write;
    const rows = analysisRows(agents);
    const reprice = (id: LearningPlan["agent"]) => {
      if (id === agent) return;
      agent = id;
      current = inventoryFor(agent);
      ({ estimate, gaps } = forecast());
    };
    const detailRows = (): ReadonlyArray<readonly [string, string]> => {
      const caveat = partialReadLine(seenPulls, found, weekly, repo.host);
      const requestOne = repo.host === "gitlab.com" ? "merge request" : "pull request";
      const requestMany = repo.host === "gitlab.com" ? "merge requests" : "pull requests";
      const reads = deferred ? "review history from the last 18 months, finishing the read first"
        : caveat ?? `${(found ? [`${counted(found, requestOne, requestMany)} (reviews, discussions, descriptions)`, ...otherSources] : otherSources).join(", ")} · last 18 months`;
      const sourceSlug = access.source.slug;
      const parent = snapshot?.parent === true || reviewRun?.progress.parent === true;
      const sourceLabel = parent
        ? `${access.source.host} ${sourceSlug}, immediate parent of fork ${repo.slug} on remote ${remoteName}`
        : `${access.source.host} ${sourceSlug} on remote ${remoteName}`;
      const revisionLabel = checkedOut.detached ? `detached ${head}` : `${checkedOut.branch} at ${head}`;
      const cost = quoteCost(agent === "codex" ? "codex" : "claude-code", deferred, repo.host);
      return [
        ["Checkout", root],
        ["Revision", revisionLabel],
        ["Source", sourceLabel],
        ["History", `${window.since} to ${window.until}`],
        ["What it reads", reads],
        ...(deferred ? [] : [["What it found", censusPhrase(census)] as const]),
        ["Limits", deferred ? "History covers the last 18 months. GitHub reviews are read after you start." : "History covers the last 18 months."],
        ["Refresh", persistedWeeklyOff ? "Weekly refresh is off for this repository."
          : weekly ? "Weekly refresh stays on after this run." : "This run does not schedule a weekly refresh."],
        ["Agent", `${agentName(agent)} · ${planCost(agent === "codex" ? "codex" : "claude")}`],
        ["Cost", cost],
        ["Rules", "each is checked against the code, then goes live in your sessions · rules your agents keep ignoring are dropped · nothing is shared"],
        ["Stop it", "`mex cancel` at any time"],
      ];
    };
    const noticeLines = (): string[] => {
      const lines: string[] = [];
      if (gitlabUnread) lines.push("GitLab merge requests aren't read in this version.");
      if (access.visibility === "private") lines.push("Review and doc excerpts from this private repo will be sent to your selected agent account. Start only if your organization allows it.");
      lines.push(learningConfirm(repo.host, weekly));
      return lines;
    };
    let choice: AnalysisChoice;
    if (options.confirm) {
      const notices = noticeLines();
      const consent = detailRows().filter(([label]) => label === "Checkout" || label === "Revision" || label === "Source" || label === "Refresh")
        .map(([label, value]) => `${label}: ${value}`);
      choice = analysisChoice(await options.confirm([introduction, ...consent, ...notices], detailRows().map(([label, value]) => `${label}: ${value}`)));
    } else {
      const preferredId = selected?.id ?? preferred;
      const picked = await presentAnalysisOffer({
        rich: options.rich, write: screenWrite, introduction, notices: noticeLines, rows, comingSoon: COMING_SOON,
        focus: Math.max(0, rows.findIndex(row => row.id === preferredId)),
        details: index => { reprice(rows[index]!.id === "codex" ? "codex" : "claude-code"); return detailRows(); },
        consent: () => detailRows().filter(([label]) => label === "Checkout" || label === "Revision" || label === "Source" || label === "Refresh"),
        confirmNote: learningConfirm(repo.host, weekly),
        onFocus: index => { reprice(rows[index]!.id === "codex" ? "codex" : "claude-code"); },
        ...(options.block ? { block: options.block } : {}),
        ...(options.read ? { read: options.read } : {}),
      });
      if (picked.choice !== "start") {
        decline(picked.choice, projectId, write);
        return;
      }
      const chosen = rows[picked.index]!;
      const status = agents.find(item => item.id === chosen.id);
      if (!status || !status.runner.ok) { decline("closed", projectId, write); return; }
      selected = status as RunnableAgent;
      reprice(status.id === "codex" ? "codex" : "claude-code");
      choice = "start";
    }
    if (choice !== "start") {
      decline(choice, projectId, write);
      return;
    }
    const againRemote = await readRemote(root);
    const again = await checkoutRef(root);
    if (!againRemote.ok || againRemote.ambiguous || againRemote.unsupported || againRemote.repo?.host !== repo.host || againRemote.repo.slug !== repo.slug
      || (againRemote.name ?? "origin") !== remoteName || !again || again.head !== head
      || !!again.detached !== !!checkedOut.detached || again.branch !== checkedOut.branch) {
      write(`${STALE_LEARNING} Run \`${LEARN_COMMAND}\` to review a new quote.`);
      return;
    }
    if (!options.confirm && selected) saveAgent(selected, projectId);
    const setup = options.modelSetup ?? "mixed";
    // The job reads, or tops up, the reviews itself as soon as it starts. A finished read still holds the
    // one-reader lock for the rest of setup, so give it up here, or the job waits behind the live view.
    if (deferred && reviewRun) pendingReview = { ...reviewRun.progress };
    reviewRun?.stop();
    plan = Plan.parse({ checkout: root, head, origin: repo, source: access.source, visibility: access.visibility, agent,
      ...(checkedOut.branch ? { branch: checkedOut.branch } : { detached: true as const }), remoteName,
      setup, ...window, preferred: preferredFolders(projectId, root), pulls: [], docs: [], sessions: [], refresh: weekly,
      gaps, estimate, ceiling: "unlimited", harvest: current,
      ...(github ? { reviewRead: true } : {}),
      ...(procedures ? { procedures: true } : {}) });
  } catch (error) {
    write(`Deep analysis later: ${error instanceof SourceError ? error.message : OFFER_NOT_PREPARED} Run \`${LEARN_COMMAND}\` to try again.`);
    return;
  } finally {
    reader.close();
    if (ownReview) {
      ownReview.stop();
      await ownReview.result;
      await ownReview.closed;
    }
    await ownReview?.client?.close();
    await gitlabClient?.close();
    releaseKeys();
  }

  await import("./job.js");
  const writer = openRecord();
  try {
    const current = writer.checkout(root);
    if (current?.path !== root || current.project_id !== projectId || !checkoutOn(current) || !automaticWorkEnabled(writer, projectId)) {
      write("Deep analysis later: MEX is off here or the checkout registration changed."); return;
    }
    const queued = queueLearning(writer, projectId, plan, (db, id, createdAt) => {
        if (pendingReview) {
          db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)")
            .run(projectId, activityKey(id), JSON.stringify(reviewActivity(plan.agent, createdAt, pendingReview)));
        }
        if (!kept?.at) return;
        saveScreenRead(db, projectId, id, {
          version: 1, at: kept.at, head: plan.head, origin: plan.origin, since: plan.since, until: plan.until,
          done: kept.done, gaps: kept.gaps, descriptions: kept.descriptions, cursor: kept.cursor,
          ...(keptReviewAt !== undefined ? { review: { checkedAt: keptReviewAt, groups: kept.reviewFill?.length ?? 0 } } : {}),
        }, kept.candidates, kept.reviewFill);
    });
    const started = ensureBackground({ home: writer.location.home });
    write(queued.existing ? "Deep analysis is already queued or running. See `mex jobs`."
      : `Deep analysis: ${!started.started && started.reason === "disabled" ? "queued · run `mex jobs run` to continue" : `started with ${agentName(plan.agent)} · in the background`}`);
  } finally { writer.close(); }
}

/** Update only prepared.ceiling when it still holds the previously authorized finite limit. */
function checkpointWithRaisedPreparedCeiling(checkpoint: string | null, previous: number, next: number): string | undefined {
  if (checkpoint === null) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(checkpoint); }
  catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const prepared = (parsed as { prepared?: unknown }).prepared;
  if (!prepared || typeof prepared !== "object" || Array.isArray(prepared)) return undefined;
  if ((prepared as { ceiling?: unknown }).ceiling !== previous) return undefined;
  return JSON.stringify({
    ...(parsed as Record<string, unknown>),
    prepared: { ...(prepared as Record<string, unknown>), ceiling: next },
  });
}

async function raiseCeiling(root: string, project: string, write: Print,
  approve?: (lines: readonly string[], details: readonly string[]) => Promise<boolean>): Promise<void> {
  const reader = openRecordReadOnly();
  let job: JobRow | undefined;
  try { job = reader && latestJob(reader, project); } finally { reader?.close(); }
  if (!job || job.state !== "waiting" || job.reason !== CEILING_WAIT) {
    write("There's no learning job waiting for a higher ceiling here."); return;
  }
  const plan = Plan.parse(JSON.parse(job.params));
  if (plan.ceiling === "unlimited") {
    write("This analysis has no preset limit to raise."); return;
  }
  const writer = openRecord();
  let spent: number;
  try { spent = recordedModelSpend(writer, job.id); } finally { writer.close(); }
  const harvestCeiling = plan.harvest?.ceiling;
  // Recover the original estimate from the saved floor(1.5 × estimate) so
  // repeated raises still add the original allowance, including procedures.
  const increment = typeof harvestCeiling === "number" && Number.isSafeInteger(harvestCeiling) && harvestCeiling >= 0
    ? quoteCeiling(Math.ceil(harvestCeiling / 1.5) + (plan.procedures ? procedureEstimate(plan.agent) : 0))
    : quoteCeiling(plan.estimate);
  const ceiling = Math.max(spent, plan.ceiling) + increment;
  const lines = [`Allow Deep analysis to use more of your ${agentName(plan.agent)} plan?`,
    "This adds another allowance the size of the original run and resumes from the saved batch."];
  // Tests pass approve so this never reads the terminal. Enter here resumes paid work.
  if (!(approve ? await approve(lines, []) : await askEnter(lines, [], write))) return;
  await import("./job.js");
  const current = openRecord();
  try {
    if (current.checkout(root)?.project_id !== project) throw new Error(`The checkout registration changed. Run \`${LEARN_COMMAND}\` to start it again.`);
    const params = JSON.stringify({ ...plan, ceiling });
    const checkpoint = checkpointWithRaisedPreparedCeiling(job.checkpoint, plan.ceiling, ceiling);
    const resumed = resumeApprovedJob(current, job.id, {
      state: "waiting", params: job.params, reason: CEILING_WAIT, checkpoint: job.checkpoint,
    }, params, checkpoint);
    if (resumed.state !== "queued" || resumed.params !== params
      || resumed.checkpoint !== (checkpoint ?? job.checkpoint)) {
      throw new Error("The learning job changed. Review a new ceiling.");
    }
    markPending(current);
    ensureBackground({ home: current.location.home });
    write("Ceiling approved. See `mex jobs` for progress.");
  } finally { current.close(); }
}

export async function runLearnCommand(options: {
  raiseCeiling?: boolean; modelSetup?: string; dryRun?: boolean; sessions?: boolean; weekly?: boolean; agent?: string;
  /** Tests: answer the ceiling question without reading the terminal. */
  approveCeiling?: (lines: readonly string[], details: readonly string[]) => Promise<boolean>;
}): Promise<void> {
  const project = knowledgeProject({ projectPath: process.cwd() });
  const person = detectCaller() === "person";
  const interactive = !options.dryRun && person;
  if (options.modelSetup !== undefined && !["mixed", "best-only"].includes(options.modelSetup)) throw new Error("Use --model-setup mixed or --model-setup best-only.");
  const reader = openRecordReadOnly();
  try {
    if (!reader?.get("SELECT 1 FROM checkouts WHERE path=? AND project_id=?", project.root, project.projectId)) throw new Error("Run `mex` here to register this repo first.");
  } finally { reader?.close(); }
  if (options.raiseCeiling) {
    if (options.dryRun || options.sessions !== undefined || options.weekly === false || options.agent) throw new Error("Use --raise-ceiling by itself to approve a higher limit for the waiting job.");
    if (!interactive && !options.approveCeiling) { console.log("Run `mex learn --raise-ceiling` in a terminal to review and approve a new limit."); return; }
    await raiseCeiling(project.root, project.projectId, console.log, options.approveCeiling);
  } else {
    if (options.agent !== undefined && comingSoonAgent(options.agent)) {
      console.log(COMING_SOON);
      return;
    }
    if (options.agent !== undefined) {
      if (options.dryRun) throw new Error("Set the agent without --dry-run, or use the existing setting for a preview.");
      const name = setAnalysisAgent(options.agent, project.root);
      if (!interactive) console.log(`Deep analysis agent set to ${name} for this repo.`);
    }
    const mode = screenMode();
    const rich = person && !mode.plain && !mode.ascii && (mode.width ?? 100) >= RICH_MIN_COLUMNS ? new Rich(process.env, Math.min(mode.width ?? 100, 100)) : undefined;
    await offerLearning({ root: project.root, projectId: project.projectId, write: console.log, interactive, rich, agent: options.agent,
      modelSetup: options.modelSetup as ModelSetup | undefined, explicit: true, dryRun: options.dryRun, sessions: options.sessions, weekly: options.weekly });
  }
}
