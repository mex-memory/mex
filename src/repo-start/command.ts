/**
 * Bare `mex` (and `mex setup`): the yes for this repository.
 *
 * Install hooks, register the checkout and its worktrees, hide `.mex/` through
 * git's exclude file, run the free local reads, queue background work, and
 * show the first screen. No network, no model, no repository command; the
 * only git commands are read-only and bounded.
 */
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { relativeTime } from "../shared/relative-time.js";
import type { CheckoutRow, RecordWriter } from "../record/index.js";
import { detectCaller, type Caller } from "./caller.js";
import { UnresolvedProject } from "../record/project.js";
import { longPathLimitSentence } from "../record/git-checkout.js";
import { classifyPlace, displayPath, gitRefusedLine, type Place, type PlaceGit } from "./place.js";
import { renderDone, renderFindings, renderHeader, renderNotes, renderNext, screenMode, wrap, type Finding, type ScreenMode } from "./screen.js";
import { Rich, RichStep, RICH_MIN_COLUMNS } from "./rich.js";
import type { AnalysisAnswer } from "./analysis-screen.js";
import { releaseKeys } from "./keys.js";
import { SetupStopped, type DeeperContext } from "./deeper-steps.js";
import { readActivity, readOutcome } from "../learn-deeper/activity.js";
import { USAGE_LIMIT_WAIT } from "../learn-deeper/usage-limit.js";
import { USAGE_WINDOW_WAIT } from "../model-runner/budget-queue.js";
import { readBoundedTextFile } from "../knowledge/files.js";
import type { RuleScan } from "../knowledge/rule-files.js";
import type { NativeAgent } from "../knowledge/agents-in-use.js";
import { AGENT_SUPPORT_LATER, detectAgents, releaseAgent, type AgentId, type AgentStatus } from "../model-runner/agents.js";
import type { PluginAgent } from "../install/index.js";
import type { Agent } from "../install/settings.js";
import { clearEarlyHeader, headerAlreadyDrawn } from "./early-header.js";
import { stillRunningLine, type FinishJob } from "./finish.js";
import type { SetupStep } from "./steps.js";
import type { AskQuestion } from "./questions/index.js";
import type { CodeFactsFile } from "./history/job.js";

/** Test-only: kill the process at a step boundary to prove each one leaves a clean state. */
export const KILL_AT_VARIABLE = "MEX_REPO_START_KILL_AT";
export const KILL_POINTS = ["installed", "registered", "hidden", "queued", "free-step", "facts", "waiting"] as const;
/** How long `mex` waits for its own work before leaving it to the background process. */
export const WAIT_CAP_MS = { person: 10 * 60_000, other: 100_000 } as const;
export type KillPoint = typeof KILL_POINTS[number];

export interface RepoStartOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Lines go here; defaults to stdout. */
  write?: (line: string) => void;
  /** Milliseconds since command start; defaults to the process clock. */
  elapsed?: () => number;
  caller?: Caller;
  /** Defaults to MEX_INSTALL_AUTO; tests and the background process skip hook installation. */
  install?: boolean;
  /** `--folder`: the yes for a folder that isn't a git repo, without the question. */
  folder?: boolean;
  /** Whether questions may be asked; defaults to true only for a person at a terminal. */
  interactive?: boolean;
  /** An agent opening the dashboard may run free setup without starting or resuming deep analysis. */
  freeOnly?: boolean;
  ask?: (lines: readonly string[], details?: readonly string[]) => Promise<AnalysisAnswer>;
  /** Tests: one key at a time for the deep analysis offer, instead of the terminal. */
  read?: () => Promise<string>;
  /** `--no-wait`: leave the file index and git history to the background process. Waiting is the default. */
  wait?: boolean;
  /** How long to wait before handing the work on; defaults to WAIT_CAP_MS for the caller. */
  waitCapMs?: number;
  /** Tests: answer the setup questions without a terminal. */
  answer?: AskQuestion;
  /** Tests: the rich screen into `write`, without a terminal. */
  forceRich?: boolean;
  /** Tests: wrap to this width even when stdout is not a terminal. */
  columns?: number;
  /** Tests: treat this directory as the home folder, so a refusal can be checked without the real one. */
  home?: string;
  /** Tests: git answers. A timeout must not wait on a real git. */
  git?: PlaceGit;
}
export interface RepoStartResult {
  exitCode: number;
  place: Place["kind"];
  projectId?: string;
  /** True when MEX is on here after this run. */
  turnedOn: boolean;
  /** A folder without git that only a person can turn on. */
  folderQuestion?: true;
  /** A paid offer that is due; agents and scripts only print its command. */
  offer?: { question: string; estimate: string; command: string };
  /** Stopped waiting with work still running in this process: the caller exits now, and the background process takes over. */
  exitNow?: true;
}

/** Test-only: a short wait, to prove a run that stops waiting hands its work on. */
function testWaitCap(env: NodeJS.ProcessEnv): number | undefined {
  const value = Number(env.MEX_TEST_WAIT_CAP_MS);
  return env.MEX_TEST_WAIT_CAP_MS !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function killAt(point: KillPoint, env: NodeJS.ProcessEnv): void {
  if (env[KILL_AT_VARIABLE] === point) process.kill(process.pid, "SIGKILL");
}

const MEMORY_NAMES = { "claude-code": "Claude Code", codex: "Codex" } as const;
function list(names: string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split(/\r?\n/u)[0]!.slice(0, 200);
}

/** The Agents row when hook install fails. A lock held by another setup is said in plain words. */
export function agentInstallNote(error: unknown): string {
  const detail = message(error);
  if (/^Artifact lock \S+ is held by live process \d+\.$/u.test(detail)) {
    return "Agents: another MEX is still setting up this repo. Wait for it to finish, then run `mex` again.";
  }
  return `Agents: hooks weren't installed · ${detail} (\`mex install\` shows the details).`;
}

interface HookSummary {
  note?: string; notices: string[]; details?: string[]; agents?: Array<Agent | PluginAgent>; names?: string[];
  installedAgents?: AgentId[];
  /** The hooks are the Node fallback, which only fails open: nothing reaches an agent. */
  off?: boolean;
  /** The native hook was slow to start. That is not a reason to reinstall. */
  slow?: boolean;
  /** No supported agent's command-line tool is installed. */
  absent?: boolean;
}
export function agentHookLines(statuses: readonly Pick<AgentStatus, "id" | "name" | "installed" | "hooks">[], hooked: readonly string[], env = process.env): string[] {
  const later: string[] = [], install: string[] = [];
  for (const status of statuses) {
    if (!status.installed || hooked.includes(status.id)) continue;
    if (!releaseAgent(status.id, env) || status.hooks === "none") later.push(status.name);
    else install.push(`${status.name} found · run mex install to add hooks`);
  }
  return [...(later.length ? [`${list(later)} ${AGENT_SUPPORT_LATER}`] : []), ...install];
}

async function installHooks(env: NodeJS.ProcessEnv): Promise<HookSummary> {
  const delay = Number(env.MEX_TEST_HOOK_DELAY_MS);
  if (Number.isFinite(delay) && delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  let installedAgents: AgentId[] | undefined;
  try {
    const detected = detectAgents({ env, includeSessions: false });
    installedAgents = detected.filter(agent => agent.installed && releaseAgent(agent.id, env)).map(agent => agent.id);
    const { installAgents, AGENT_NAMES } = await import("../install/index.js");
    // A settings folder is enough for hooks: the VS Code extension and the desktop apps read the same
    // settings and have no command on PATH. Only deep analysis needs the command-line tool, and it says so.
    const withHooks = detected.filter(agent => agent.installed && agent.hooks === "supported");
    const result = await installAgents({
      env, available: id => withHooks.some(agent => agent.id === id),
      ...(env.MEX_TEST_CLI_ENTRY ? { entry: env.MEX_TEST_CLI_ENTRY } : {}),
    });
    const details = agentHookLines(detected, result.agents, env);
    if (!result.agents.length) return { note: "Agents: no supported agent found. Open Claude Code or Codex, then run mex.", notices: result.notices, details, absent: true, installedAgents };
    const where = result.agents.map(agent => AGENT_NAMES[agent]);
    const slow = result.runnerProblem === "timeout";
    const off = result.runner === "node" && !slow;
    return {
      agents: result.agents, names: where, off, slow, details, installedAgents,
      // Said on every run while it lasts: the person can't see it any other way.
      note: slow ? `Agents: ${list(where)} · MEX's hook is still starting. Run mex again in a moment.`
        : off ? `Agents: ${list(where)} · MEX's native hook is missing, so nothing reaches them yet.`
          : `Agents: ${list(where)} · hooks installed in your user settings`,
      // The trust and timing notices matter when hooks first change; repeat runs stay quiet.
      notices: result.notices.filter(notice => notice.startsWith("Review ")
        || result.changes.length > 0 && !/native hook is missing|still starting/u.test(notice)),
    };
  } catch (error) {
    return { note: agentInstallNote(error), notices: [], installedAgents };
  }
}

interface NotesFound { count: number; agents: string[]; }
export async function readAgentMemory(root: string): Promise<NotesFound | undefined> {
  try {
    const { refreshHints, hintStatus } = await import("../knowledge/hints.js");
    const refreshed = refreshHints({ projectPath: root });
    const agents = (Object.keys(MEMORY_NAMES) as Array<keyof typeof MEMORY_NAMES>)
      .filter(agent => refreshed.agents[agent] !== undefined && refreshed.agents[agent] !== "missing")
      .map(agent => MEMORY_NAMES[agent]);
    return { count: hintStatus({ projectPath: root }).active, agents };
  } catch { return undefined; }
}

/** Read the repo's rule files (knowledge-05) and save their scan; the line names `mex rules` when some need review. */
export function ruleFindings(cache: RuleScan, root: string, resolved: readonly string[] = []): Finding[] {
  if (cache.note && cache.files.length === 0) return [{ state: "attention", text: cache.note }];
  const review = cache.review.filter(item =>
    item.kind === "stale" || item.kind === "conflict" && !resolved.includes([...item.paths, item.heading].join("\n")));
  const stale = review.filter(item => item.kind === "stale").length;
  const details = review.slice(0, 3).map(item => {
    const locations = item.paths.map(path => {
      try {
        const lines = readBoundedTextFile(join(root, path), 1024 * 1024)?.split(/\r?\n/u) ?? [];
        // Review owns the diagnosis; this lookup only locates its existing message in the file.
        const command = /Names the command "([^"]+)"/u.exec(item.message)?.[1];
        const ref = /Mentions (.+), which doesn't exist/u.exec(item.message)?.[1];
        const index = lines.findIndex(line => command ? line.includes(command) : ref ? line.includes(ref) : item.heading ? line.replace(/^#+\s*/u, "").trim() === item.heading : line.trim() !== "");
        return index >= 0 ? `${path}:${index + 1}` : path;
      } catch { return path; }
    });
    const reason = item.message.replace(/^Names the command "([^"]+)", which the repo doesn't define\.$/u, "`$1`: command is not defined")
      .replace(/^Mentions (.+), which doesn't exist\.$/u, "`$1`: file not found");
    return `${locations.join(", ")}  ${reason}`;
  });
  if (review.length > 3) details.push(`… and ${review.length - 3} more: mex rules`);
  return [
    ...(review.length ? [{ state: "attention" as const, text: `${review.length} ${review.length === 1 ? "line in your rule files" : "lines in your rule files"} ${stale === review.length ? review.length === 1 ? "is out of date" : "are out of date" : stale ? "are out of date or disagree" : review.length === 1 ? "disagrees" : "disagree"}`, details }] : []),
    // Name a few files, not all of them: a repo with 25 rule files is a wall of paths.
    { state: "ok", text: `${cache.files.length} rule ${cache.files.length === 1 ? "file" : "files"} read (${[...cache.files].sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path)).slice(0, 3).map(file => file.path).join(", ")}${cache.files.length > 3 ? `, and ${cache.files.length - 3} more` : ""})${review.length ? "" : "; they agree"}` },
  ];
}

export async function readRules(root: string, listing?: Promise<{ files: string[]; note?: string }>, resolved: readonly string[] = []): Promise<{ files: number; conflicts: number; findings: Finding[]; scan: RuleScan } | undefined> {
  try {
    const { refreshRuleFiles } = await import("../knowledge/rule-cache.js");
    const cache = refreshRuleFiles({ projectPath: root }, new Date(), await listing);
    const conflicts = cache.review.filter(item => item.kind === "conflict" && !resolved.includes([...item.paths, item.heading].join("\n"))).length;
    return { files: cache.files.length, conflicts, findings: ruleFindings(cache, root, resolved), scan: cache };
  } catch { return undefined; }
}

/** Read recipes and save recipes.json; a failure leaves the line out rather than stopping the screen. */
export async function readRecipes(root: string, projectId: string, env: NodeJS.ProcessEnv) {
  try {
    const [{ scanRecipes }, { nativeBinary }, { recordLocation }, { writeFactFile }, { disabledWorkflows }] = await Promise.all([
      import("./recipes/index.js"), import("../knowledge/check.js"), import("../record/location.js"), import("./facts.js"), import("../learn-deeper/workflows.js"),
    ]);
    const location = recordLocation();
    const file = scanRecipes({ root, binary: nativeBinary(env), projectId, recordDirectory: location.directory, disabledWorkflows: await disabledWorkflows(root, projectId) });
    writeFactFile(location, projectId, "recipes.json", file);
    return file;
  } catch { return undefined; }
}

/** Ask a yes/no question on the terminal; anything but y or yes is no. */
export async function askYesNo(lines: readonly string[], write: (line: string) => void): Promise<boolean> {
  const { createInterface } = await import("node:readline");
  for (const line of lines.slice(0, -1)) write(line);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>(resolve => {
      rl.question(`${lines.at(-1)} `, resolve);
      rl.once("close", () => resolve(""));
    });
    return /^\s*y(es)?\s*$/iu.test(answer);
  } finally { rl.close(); }
}

function hookAttention(hooks: HookSummary): Finding[] {
  return hooks.note && (hooks.off || hooks.slow) ? [{ state: "attention", text: hooks.note }] : [];
}

/**
 * After a learning run: the rules it is sure of stay live with one row and no keys, and a few doubtful
 * ones are asked within what is left of this run's five questions. Returns the learned rules now live.
 */
async function reviewAfterAnalysis(context: DeeperContext, jobId: string | undefined, shown: number, notes: string[]): Promise<number | undefined> {
  try {
    const { settleLearned } = await import("./rule-questions.js");
    const settled = await settleLearned({ ...context, shown, ...(context.read ? { keys: context.read } : {}) });
    if (settled) {
      if (settled.note) notes.push(settled.note);
      return settled.live;
    }
    if (jobId) return readOutcome(context.location, jobId)?.keptAutomatically;
  } catch { /* the questions wait for the next mex in a terminal */ }
}

export async function runRepoStart(options: RepoStartOptions = {}): Promise<RepoStartResult> {
  let read: import("../learn-deeper/review-read.js").ReviewRun | undefined;
  // Ctrl+C ends MEX at once, as it always did. Every page and pull request the read finished is already saved,
  // and a lock left by an ended process is taken over by the next one. A step that handles Ctrl+C itself (the
  // wait for background work) still gets it; only the read stops then.
  const stop = { asked: false };
  const interrupt = () => {
    stop.asked = true;
    read?.stop();
    if (process.listenerCount("SIGINT") > 0) return;
    void Promise.race([read?.result, delay(1000)]).finally(() => process.exit(130));
  };
  try {
    return await runSetup(options, run => {
      read = run;
      process.prependOnceListener("SIGINT", interrupt);
    }, stop);
  } finally {
    process.removeListener("SIGINT", interrupt);
    // Stop the read, then drop what it still holds, so a finished screen is a finished process.
    read?.stop();
    try { await read?.result; }
    finally {
      await read?.closed;
      await read?.client?.close();
      releaseKeys();
    }
  }
}

async function runSetup(options: RepoStartOptions,
  keepRead: (run: import("../learn-deeper/review-read.js").ReviewRun) => void,
  stop: { asked: boolean } = { asked: false }): Promise<RepoStartResult> {
  const env = options.env ?? process.env;
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const elapsed = options.elapsed ?? (() => performance.now());
  const caller = options.caller ?? detectCaller({ env });
  // Only a person at a terminal is ever asked; agents and scripts get the exact command.
  const interactive = options.interactive ?? caller === "person";
  // Yes/no questions take only an explicit start. A deep-analysis skip must not count as yes.
  const confirm = options.ask ?? ((lines: readonly string[]) => askYesNo(lines, write));
  const ask = async (lines: readonly string[]) => {
    const answer = await confirm(lines);
    return answer === true || answer === "start";
  };
  const mode = screenMode({ env });
  // A person at a colour terminal wide enough gets the live, rich screen; everyone else the plain one.
  const rich = options.forceRich ? new Rich(env, 100) : mode.color && !mode.ascii && caller === "person" && !options.write && process.stdout.isTTY === true
    && (mode.width ?? 0) >= RICH_MIN_COLUMNS ? new Rich(env, Math.min(mode.width ?? 100, 110)) : undefined;
  const step = rich ? new RichStep(rich, options.forceRich ? write : undefined) : undefined;
  const live = <T>(label: string, work: () => Promise<T> | T): Promise<T> => step ? step.run(label, work) : Promise.resolve().then(work);
  const install = options.install ?? (env.MEX_INSTALL_AUTO !== "0" && env.MEX_BACKGROUND !== "1");
  let headerShown = false;
  const widthNow = (): number | undefined => {
    if (options.columns && options.columns > 0) return options.columns;
    if (process.stdout.isTTY && process.stdout.columns > 0) return process.stdout.columns;
    return mode.width;
  };
  const fit = (): ScreenMode => {
    const width = widthNow();
    if (width && width > 0) mode.width = width;
    return mode;
  };
  const say = (text: string) => { for (const line of wrap(text, widthNow(), 0)) write(line); };
  const showHeader = (repoName: string) => {
    if (headerShown) return;
    headerShown = true;
    // The process entry already wrote this line, before the command bundle loaded.
    if (headerAlreadyDrawn()) { clearEarlyHeader(); return; }
    if (rich) for (const line of rich.header(repoName)) write(line);
    else for (const line of renderHeader({ name: repoName }, fit())) write(line);
  };
  if (rich && process.stdout.isTTY && !options.forceRich && !options.columns) {
    const fallback = rich.columns();
    rich.columns = () => {
      const live = process.stdout.columns;
      return live && live > 0 ? live : fallback;
    };
  }

  // Name the place before anything slow. A refusal or a "no" stays one sentence: setup is not starting.
  const place = classifyPlace(options.cwd ?? process.cwd(), {
    ...(options.home ? { home: options.home } : {}),
    ...(options.git ? { git: options.git } : {}),
  });
  if (place.kind === "refused") {
    say(place.reason === "drive-root"
      ? `MEX doesn't turn on at a drive root (${displayPath(place.root)}). Run \`mex\` inside a project folder.`
      : `MEX doesn't turn on in your home folder or above it (${displayPath(place.root)}); its hooks would cover every session below. Run \`mex\` inside a project folder.`);
    return { exitCode: 1, place: place.kind, turnedOn: false };
  }
  if (place.kind === "unanswered") {
    write(`Git didn't answer for ${displayPath(place.root)}, so MEX didn't change anything here. Run \`mex\` again.`);
    return { exitCode: 1, place: place.kind, turnedOn: false };
  }
  if (place.kind === "git-error") {
    write(gitRefusedLine(place.detail, "change anything here", "run `mex` again"));
    return { exitCode: 1, place: place.kind, turnedOn: false };
  }
  if (place.kind === "path-too-long") {
    write(longPathLimitSentence(place.length));
    return { exitCode: 1, place: place.kind, turnedOn: false };
  }

  if (place.kind === "folder") {
    const { FOLDER_COMMAND, FOLDER_QUESTION } = await import("./folder.js");
    // A folder already turned on needs no question.
    const { openRecordReadOnly } = await import("../record/index.js");
    const reader = openRecordReadOnly();
    let known = false;
    try { known = !!reader?.get("SELECT 1 AS found FROM checkouts WHERE path=?", place.root); } finally { reader?.close(); }
    if (!known && !options.folder) {
      if (!interactive) {
        write(`${displayPath(place.root)} isn't a git repo, so MEX didn't turn it on. To turn it on for this folder, run: ${FOLDER_COMMAND}`);
        return { exitCode: 0, place: place.kind, turnedOn: false, folderQuestion: true };
      }
      if (!await ask(FOLDER_QUESTION)) {
        write("MEX stays off here.");
        return { exitCode: 0, place: place.kind, turnedOn: false };
      }
    }
  }

  // Setup is going ahead. The header lands before the record opens and before hook installation.
  showHeader(basename(displayPath(place.root)));
  const { openRecord } = await import("../record/index.js");

  // Hooks only after setup is going ahead. A refusal or a "no" must not write them.
  let hooks: HookSummary = { notices: [] };
  if (install) {
    if (step) hooks = await step.run("Checking your agents", () => installHooks(env));
    else {
      if (caller === "person") write("Checking your agents…");
      hooks = await installHooks(env);
    }
  }
  killAt("installed", env);

  // A merged upgrade branch records itself in the repo's config: its checkouts are 0.9 repos.
  if (place.kind === "git" && (await import("../upgrade/marker.js")).legacyPending(place.root)) {
    const { completedUpgrade } = await import("../upgrade/run.js");
    const done = await Promise.resolve().then(() => completedUpgrade({ projectPath: place.root })).catch(() => undefined);
    if (!done) {
      const { upgradeSetupLines } = await import("../upgrade/cleanup-plan.js");
      const notices = [...(hooks.note ? [hooks.note] : []), ...(hooks.details ?? []), ...hooks.notices];
      const lines = [...notices, ...upgradeSetupLines(place.root)];
      for (const line of rich ? rich.notes(lines) : renderNotes(lines, fit())) write(line);
      return { exitCode: 0, place: place.kind, turnedOn: false };
    }
  }

  const findings: Finding[] = [];
  let shown = 0, commandsSaved = false;
  /** Rich: print the findings added since the last step, as the run goes. */
  const showNew = () => { if (!rich) return; for (const line of rich.rows(findings.slice(shown))) write(line); shown = findings.length; };
  const notes: string[] = [];
  const finishJobs: FinishJob[] = [];
  const waiting = options.wait !== false;
  let learning: string | undefined;
  let rebuildRules = false;
  // What the free step read, for the setup questions.
  let ruleScan: RuleScan | undefined, recipesFile: Awaited<ReturnType<typeof readRecipes>>;
  let settledConflicts: string[] = [];
  let ruleSources: readonly string[] | undefined;
  let writer: RecordWriter | undefined = openRecord();
  let projectId: string, checkout: CheckoutRow, hidden = false;
  const git = place.kind === "git";
  const shallow = place.kind === "git" && place.shallow;
  let reviewRun: import("../learn-deeper/review-read.js").ReviewRun | undefined;
  let remoteRead: Promise<import("../learn-deeper/git.js").RemoteRead> | undefined;
  try {
    let turnedOn: { projectId: string; checkout: CheckoutRow; note?: string };
    try {
      if (place.kind === "git") {
        const { turnOnRepository } = await import("./turn-on.js");
        turnedOn = turnOnRepository(writer, place.root, options.git, { top: place.root, shallow: place.shallow, commonDir: place.commonDir });
      } else {
        const { turnOnFolder } = await import("./folder.js");
        turnedOn = turnOnFolder(writer, place.root);
      }
    } catch (error) {
      if (error instanceof UnresolvedProject) {
        write(error.message);
        return { exitCode: 1, place: place.kind, turnedOn: false };
      }
      throw error;
    }
    projectId = turnedOn.projectId; checkout = turnedOn.checkout;
    if (turnedOn.note) notes.push(turnedOn.note);
    killAt("registered", env);
    learning = writer.setting("global", "learning.statements");
    const { checkoutOn } = await import("../controls/index.js");
    if (!checkoutOn(checkout)) {
      write(`MEX is off for this ${git ? "repo" : "folder"}${checkout.state === "off until" ? ` until ${checkout.off_until}` : ""}. Run \`mex on\` to turn it back on.`);
      return { exitCode: 0, place: place.kind, projectId, turnedOn: false };
    }
    const { automaticWorkEnabled } = await import("../controls/index.js");
    const automatic = automaticWorkEnabled(writer, projectId);

    if (place.kind === "git") {
      const { ensureExcludeBlock, REPO_START_BLOCK, REPO_START_LINES } = await import("./exclude.js");
      try {
        ensureExcludeBlock(writer, place.excludeFile, REPO_START_BLOCK, REPO_START_LINES);
        hidden = true;
      } catch (error) {
        findings.push({ state: "attention", text: `Couldn't hide .mex/ in git's exclude file: ${message(error)}` });
      }
    } else {
      const { writeFolderMarker } = await import("./folder.js");
      try { writeFolderMarker(writer, checkout.path, projectId); } catch { /* the marker only helps a later reattach */ }
    }
    killAt("hidden", env);

    const atTerminal = interactive && process.stdin.isTTY;
    const usageWait = git && automatic && !options.freeOnly ? writer.db.prepare(`SELECT id FROM jobs
      WHERE project_id=? AND kind='learn-deeper' AND state='waiting' AND reason IN (?,?) LIMIT 1`)
      .get(projectId, USAGE_LIMIT_WAIT, USAGE_WINDOW_WAIT) as { id: string } | undefined : undefined;
    if (git && automatic && (atTerminal || usageWait)) {
      const [{ learnDeeperStep, watchLearnDeeper, isAnalysisActive, showAnalysisPause }, { recordLocation }, { readFactFile }] = await Promise.all([
        import("./deeper-steps.js"), import("../record/location.js"), import("./facts.js"),
      ]);
      const location = recordLocation();
      const job = await learnDeeperStep(projectId, location, usageWait?.id);
      if (job && (isAnalysisActive(job) || usageWait)) {
        const { ensureBackground } = await import("../record/background.js");
        const background = ensureBackground({ home: location.home, env });
        const context = { root: checkout.path, projectId, location, write, rich, mode: fit(), interactive, env, columns: widthNow };
        let current = job;
        const workerAvailable = background.started || background.reason === "running" || background.reason === "starting";
        const runHere = !workerAvailable && caller === "person" && interactive && waiting
          && ["disabled", "no-entry", "failed"].includes(background.reason);
        if ((usageWait && (workerAvailable || runHere)) || (runHere && job.state === "queued")) {
          // When there is no worker, this invocation can continue the already approved job.
          const { ownerId, requeueReadyJobs, runOneBatch } = await import("../record/jobs.js");
          const moved = job.state === "waiting" && requeueReadyJobs(writer, job.jobId);
          if (runHere && (moved || job.state === "queued")) {
            const owner = ownerId("foreground");
            const only = new Set([job.jobId]);
            const stop = new AbortController();
            const interrupt = () => stop.abort();
            process.once("SIGINT", interrupt);
            try {
              while (await runOneBatch(writer, owner, { only, signal: stop.signal }) === "ran") { /* stop at a wait or the end */ }
            } finally { process.removeListener("SIGINT", interrupt); }
            if (stop.signal.aborted) return { exitCode: 130, place: place.kind, projectId, turnedOn: true };
          }
          current = await learnDeeperStep(projectId, location, job.jobId) ?? job;
        }
        writer.close();
        writer = undefined;
        const name = basename(displayPath(checkout.path));
        const setup = readFactFile<{ version: number; last_run: string; found?: { recipes?: number } }>(location, projectId, "setup.json");
        const age = setup ? relativeTime(setup.last_run) : undefined;
        const status = { state: "ok" as const, text: `Set up ${age ?? "earlier"}` };
        showHeader(name);
        for (const line of rich ? rich.rows([status]) : renderFindings([status], fit())) write(line);
        const activity = readActivity(location, current.jobId);
        if (current.state === "running" && activity) {
          const resume = { state: "background" as const, text: `Deep analysis: running with ${activity.agent} · picking up the live view` };
          for (const line of rich ? rich.rows([resume]) : renderFindings([resume], mode)) write(line);
        }
        if (!atTerminal && current.usageLimit) await showAnalysisPause(context, current.usageLimit);
        const watched = atTerminal && isAnalysisActive(current) ? await watchLearnDeeper(context, current.jobId) : current;
        if (!watched || isAnalysisActive(watched)) return { exitCode: 0, place: place.kind, projectId, turnedOn: true };
        const after = [...hooks.notices, ...(hooks.details ?? []), ...(hooks.absent && hooks.note ? [hooks.note] : [])];
        const learned = await reviewAfterAnalysis(context, watched.jobId, 0, after);
        for (const line of rich ? rich.notes(after) : renderNotes(after, mode)) write(line);
        const summary = (rich ?? new Rich()).summary({ name, ms: elapsed(), commandsSaved: !!setup?.found?.recipes, findings: hookAttention(hooks), learned, hooksOff: hooks.off, agentsUnavailable: hooks.absent });
        const resumed = { learning, agents: hooks.names, hooksOff: hooks.off, hooksSlow: hooks.slow, agentsUnavailable: hooks.absent, folder: !git };
        if (rich) {
          for (const line of [...rich.next(resumed), ...rich.end(summary, !git)]) write(line);
        } else {
          for (const line of renderNext({ short: false, ...resumed, summary: summary.map(stripVTControlCharacters) }, fit())) write(line);
        }
        return { exitCode: 0, place: place.kind, projectId, turnedOn: true };
      }
    }
    // Start the free read ahead of the local indexing, after giving an approved run first use of its saved sources.
    if (git && automatic && !hooks.absent && caller === "person" && atTerminal && process.stdout.isTTY) {
      const [{ startReviewRead }, { readRemote }] = await Promise.all([
        import("../learn-deeper/review-read.js"), import("../learn-deeper/git.js"),
      ]);
      remoteRead = readRemote(checkout.path);
      reviewRun = startReviewRead(checkout.path, projectId, undefined, env, remoteRead);
      keepRead(reviewRun);
    }
    if (!automaticWorkEnabled(writer, projectId)) {
      findings.push({ state: "attention", text: "MEX is off everywhere, so nothing was read or queued. `mex on --all` turns it back on." });
    } else {
      rebuildRules = true;
      // The rule-file scan's file list walks the whole tree for untracked files; start it now so
      // it runs while recipes are read.
      const { listRepositoryFilesAsync } = await import("../knowledge/rule-files.js");
      const listing = listRepositoryFilesAsync(checkout.path);
      const { queueIndexBuild } = await import("../file-index/command.js");
      finishJobs.push({ id: queueIndexBuild(writer, projectId, checkout.path), kind: "file-index" });
      // Queued after the index, so layer rules can read its imports.
      if (git && !shallow) {
        const { queueJob } = await import("../record/background.js");
        finishJobs.push({ id: queueJob(writer, { kind: "code-facts", projectId, params: { checkout: checkout.path } }).job.id, kind: "code-facts" });
      }
      // The code map, last: it finishes here on a small repo and in the background on a big one.
      // Queued only when this build has the kind (graph-03), so a build without it shows no step.
      // A folder without git gets one too: the map reads files, not history.
      {
        await import("../record/job-kinds.js");
        const [{ jobKind }, { queueJob }] = await Promise.all([import("../record/jobs.js"), import("../record/background.js")]);
        if (jobKind("graph-build")) {
          finishJobs.push({ id: queueJob(writer, { kind: "graph-build", projectId, params: { checkout: checkout.path } }).job.id, kind: "graph-build", smallOnly: true });
        }
      }
      killAt("queued", env);
      writer.close(); writer = undefined;
      if (rich) showNew();

      // The free step: local reads only, no network, no model, no repository command.
      const recipes = await live("Reading package files", () => readRecipes(checkout.path, projectId, env));
      recipesFile = recipes;
      let recipeFinding: Finding | undefined;
      if (recipes) {
        const { recipeSummary } = await import("./recipes/index.js");
        const summary = recipeSummary(recipes);
        recipeFinding = { state: "ok", text: git ? summary.line : summary.line.replace("this repo", "this folder") };
        findings.push(recipeFinding);
        for (const note of summary.notes.slice(0, 3)) findings.push({ state: "attention", text: note });
      }
      // The commands are saved as soon as they are read. No model or repo command runs.
      if (recipes) {
        await live(hooks.absent || hooks.off ? "Saving repo commands" : "Saving commands for your agents", async () => {
          try {
            const { saveSetupRecipes } = await import("./recipe-entries.js");
            const saved = saveSetupRecipes(recipes, { projectPath: checkout.path, env });
            if (saved.saved && saved.saved === saved.selected && !saved.incomplete && recipeFinding) {
              commandsSaved = true;
              if (!hooks.absent && !hooks.off) recipeFinding.text += saved.capped ? ` · your agents get the first ${saved.saved} from now on` : " · your agents get these from now on";
            }
            if (saved.incomplete && !hooks.off) findings.push({ state: "attention", text: "Some commands could not be saved. Run mex again to retry." });
          } catch {
            if (!hooks.off) findings.push({ state: "attention", text: "Commands could not be saved. Run mex again to retry." });
          }
        });
      }
      showNew();
      const { recordLocation: rulesHome } = await import("../record/location.js");
      const { settledRuleConflicts } = await import("./questions/answers.js");
      settledConflicts = settledRuleConflicts(rulesHome(), projectId);
      const rules = await live("Reading rule files", () => readRules(checkout.path, listing, settledConflicts));
      ruleSources = (await listing).files;
      if (rules && (rules.files > 0 || rules.scan.note)) findings.push(...rules.findings);
      ruleScan = rules?.scan;
      showNew();
      const memory = hooks.absent ? undefined : await live("Reading your agents' memory", () => readAgentMemory(checkout.path));
      if (memory && memory.count > 0) {
        findings.push({ state: "ok", text: `${memory.count} ${memory.count === 1 ? "note" : "notes"} from your ${list(memory.agents) || "agents'"} memory, offered to your agents as hints` });
      }
      killAt("free-step", env);
      // These reads just ran: a session starting now need not ask for them again.
      try {
        const [{ stampSetupRefresh }, { recordLocation }] = await Promise.all([import("./refresh.js"), import("../record/location.js")]);
        stampSetupRefresh(recordLocation().directory, checkout.path);
      } catch { /* without the stamp the next session start asks once more */ }
      if (shallow) findings.push({ state: "attention", text: "Git history: skipped, this is a shallow clone (`git fetch --unshallow` to add it)" });
      // Waiting, the results take these lines' place once the work is done.
      if (!waiting) {
        if (shallow) findings.push({ state: "background", text: "The file index: in the background (`mex jobs`)" });
        else if (git) findings.push({ state: "background", text: "Git history and the file index: in the background (`mex jobs`)" });
        else findings.push({ state: "background", text: "The file index: in the background (`mex jobs`); no git history here" });
      }
      showNew();

      const { recordLocation } = await import("../record/location.js");
      const { writeFactFile } = await import("./facts.js");
      try {
        writeFactFile(recordLocation(), projectId, "setup.json", {
          version: 1, last_run: new Date().toISOString(), checkout: checkout.path, ms: Math.round(elapsed()), caller,
          commands_saved: commandsSaved,
          found: {
            packages: new Set(recipes?.recipes.map(recipe => recipe.package) ?? []).size, recipes: recipes?.recipes.length ?? 0,
            rule_files: rules?.files ?? 0, rule_conflicts: rules?.conflicts ?? 0, hints: memory?.count ?? 0,
          },
          exclude: { file: place.kind === "git" ? place.excludeFile : null, block: hidden },
        });
      } catch { /* the screen doesn't depend on its record */ }
      if (!git || shallow) {
        try {
          const { skippedFacts } = await import("./history/job.js");
          writeFactFile(recordLocation(), projectId, "code-facts.json", skippedFacts(shallow ? "shallow clone" : "no git"));
        } catch { /* readers treat a missing file as nothing found */ }
      }
      killAt("facts", env);
    }
  } finally { writer?.close(); }

  if (stop.asked) {
    for (const job of finishJobs) {
      const finding = { state: "background" as const, text: stillRunningLine(job.kind) };
      for (const line of rich ? rich.rows([finding]) : renderFindings([finding], fit())) write(line);
    }
    if (finishJobs.length) { try { (await import("../record/background.js")).ensureBackground(); } catch { /* the next command starts it */ } }
    return { exitCode: 130, place: place.kind, projectId, turnedOn: true, exitNow: true };
  }
  notes.push(...hooks.notices);
  const name = basename(displayPath(checkout.path));
  if (rich) {
    // The header went out before the slow work. Print anything found since, including a turned-off checkout.
    if (!headerShown && !shown && !rebuildRules) showHeader(name);
    showNew();
  } else {
    if (!headerShown) for (const line of renderHeader({ name }, fit())) write(line);
    if (mode.color) write("");
    if (caller === "person" && process.stdout.isTTY) for (const line of renderNotes(["Found"], fit())) write(line);
    for (const line of renderFindings(findings, fit())) write(line);
  }
  const later: Finding[] = [];

  let exitNow = false, exitCode = 0;
  if (waiting && finishJobs.length) {
    const { finishWork } = await import("./finish.js");
    // Ctrl+C while waiting stops the wait, not the work: the background process takes it over.
    let onInterrupt: (() => void) | undefined;
    const interrupt = new Promise<void>(resolve => { onInterrupt = resolve; });
    const handler = () => onInterrupt?.();
    process.once("SIGINT", handler);
    const finishWriter = openRecord();
    try {
      const finished = await finishWork({
        writer: finishWriter, projectId, jobs: finishJobs, mode: fit(), live: mode.color, folder: !git,
        capMs: options.waitCapMs ?? testWaitCap(env) ?? (caller === "person" ? WAIT_CAP_MS.person : WAIT_CAP_MS.other),
        interrupt, onFirstProgress: () => killAt("waiting", env),
      });
      later.push(...finished.findings);
      for (const line of rich ? rich.rows(finished.findings) : renderFindings(finished.findings, fit())) write(line);
      exitNow = finished.handedOff;
      if (finished.interrupted) exitCode = 130;
    } finally {
      process.removeListener("SIGINT", handler);
      finishWriter.close();
    }
  }
  if (exitCode === 130 || stop.asked) return { exitCode: 130, place: place.kind, projectId, turnedOn: true, exitNow: true };
  if (hooks.note && (rebuildRules || hooks.absent || hooks.details?.length)) {
    const agents = [{
      state: hooks.agents?.length && !hooks.off && !hooks.slow && !hooks.absent ? "ok" : "attention", text: hooks.note,
      details: hooks.details?.map(line => rich?.dim(line) ?? line),
    }] satisfies Finding[];
    for (const line of rich ? rich.rows(agents) : renderFindings(agents, mode)) write(line);
  }

  // A test offer in the registry takes the place of deep analysis.
  const { dueOffer } = await import("./offers.js");
  const context = { projectId, root: checkout.path };
  const offer = exitCode || options.freeOnly ? undefined : dueOffer(context);
  const proceed = !exitCode && !exitNow && git && rebuildRules;
  let learnJob: SetupStep | undefined, answers = 0, shownQuestions = 0, resolvedConflicts: string[] = [];
  if (proceed) {
    const [{ offerLearnDeeper, questionsStep }, { recordLocation }, { readFactFile }] = await Promise.all([
      import("./deeper-steps.js"), import("../record/location.js"), import("./facts.js")]);
    const location = recordLocation();
    const deeper = { root: checkout.path, projectId, location, write, rich, mode, interactive, env, read: options.read, reviewRun, remote: remoteRead, columns: widthNow, agentsUnavailable: hooks.absent };
    if (!offer && !options.freeOnly) {
      try { learnJob = await offerLearnDeeper(deeper, options.ask); }
      catch (error) {
        const reason = message(error).replace(/[. ]+$/u, "") || "something went wrong";
        const line = `Deep analysis couldn't start: ${reason}. Run \`mex learn\` to try again.`;
        if (rich) for (const out of rich.rows([{ state: "attention", text: line }])) write(out);
        else write(line);
      }
    }
    try {
      const facts = readFactFile<CodeFactsFile>(location, projectId, "code-facts.json");
      const asked = await questionsStep({ ...deeper, scan: ruleScan, recipes: recipesFile, facts, ask: options.answer, learning: !!learnJob, agentsUnavailable: hooks.absent || hooks.off });
      answers = asked.saved;
      shownQuestions = asked.asked;
      resolvedConflicts = asked.resolvedConflicts ?? [];
      if (asked.waiting) notes.push(`${asked.waiting === 1 ? "1 setup question waits" : `${asked.waiting} setup questions wait`} for you: run \`mex\` in a terminal to answer.`);
    } catch (error) {
      if (error instanceof SetupStopped || stop.asked) return { exitCode: 130, place: place.kind, projectId, turnedOn: true, exitNow: true };
      /* questions never stop the screen */
    }
  }
  if (rebuildRules) {
    try {
      const label = hooks.absent ? "Saving repo rules" : "Updating your agents' rule files";
      if (!step && caller === "person") write(label);
      const rebuilt = await live(label, async () => {
        const [{ rebuildNative }, { NATIVE_AGENTS }] = await Promise.all([import("../knowledge/native.js"), import("../knowledge/agents-in-use.js")]);
        // Agents without native rule files (OpenCode) get theirs from their adapters.
        const agents = hooks.agents?.filter((agent): agent is NativeAgent => (NATIVE_AGENTS as readonly string[]).includes(agent));
        return rebuildNative({ projectPath: checkout.path, env }, {
          agents, setupDefaults: { installedAgents: hooks.installedAgents, listed: ruleSources },
        });
      });
      if (rebuilt.defaults) {
        // A row like the others, so a person sees what was added to their agents' rules and how to remove it.
        const { defaultsSummary, defaultsSwitch } = await import("../knowledge/agent-defaults.js");
        const row = [{
          state: rebuilt.defaults.enabled ? "ok" : "background", text: defaultsSummary(rebuilt.defaults, !hooks.absent),
          details: hooks.absent ? [] : [rich?.dim(defaultsSwitch(rebuilt.defaults)) ?? defaultsSwitch(rebuilt.defaults)],
        }] satisfies Finding[];
        for (const line of rich ? rich.rows(row) : renderFindings(row, mode)) write(line);
      }
      if (rebuilt.deferred) {
        const { queueNativeRebuild } = await import("../knowledge/native-queue.js");
        if (!queueNativeRebuild(checkout.path)) throw new Error("rebuild was not queued");
        if (!hooks.absent) notes.push("A session is running here. Your agents get the commands after it ends.");
      }
    } catch (error) {
      notes.push(`Rule files could not be rebuilt: ${message(error).replace(/\.$/u, "")}. Run mex again to retry.`);
    }
  }
  let learned: number | undefined;
  if (!exitNow) {
    const { recordLocation } = await import("../record/location.js");
    const deeper = { root: checkout.path, projectId, location: recordLocation(), write, rich, mode, interactive, env, read: options.read, columns: widthNow };
    if (learnJob && interactive && process.stdin.isTTY) {
      const { watchLearnDeeper, isAnalysisActive } = await import("./deeper-steps.js");
      const watched = await watchLearnDeeper(deeper, learnJob.jobId);
      if (!watched || isAnalysisActive(watched)) return { exitCode, place: place.kind, projectId, turnedOn: true };
    }
    learned = await reviewAfterAnalysis(deeper, learnJob?.jobId, shownQuestions, notes);
  }
  if (stop.asked || exitCode === 130) return { exitCode: 130, place: place.kind, projectId, turnedOn: true, exitNow: true };
  for (const line of rich ? rich.notes(notes) : renderNotes(notes, fit())) write(line);
  const short = caller !== "person" || !process.stdout.isTTY;
  const settled = [...new Set([...settledConflicts, ...resolvedConflicts])];
  const outstanding = ruleScan && settled.length
    ? [...findings.filter(finding => !/^\d+ lines? in your rule files/u.test(finding.text)), ...ruleFindings(ruleScan, checkout.path, settled)]
    : findings;
  let analysisSkipped = false;
  if (!exitNow && !learnJob && (rich || !short)) {
    try { analysisSkipped = (await import("../learn-deeper/offer.js")).deepAnalysisWasSkipped(projectId); }
    catch { /* an unreadable record leaves the summary unchanged */ }
  }
  const closing = !exitNow && (rich || !short) ? (rich ?? new Rich()).summary({
    name, ms: elapsed(), commandsSaved, findings: [...outstanding, ...later, ...hookAttention(hooks)], answers, learned, hooksOff: hooks.off, agentsUnavailable: hooks.absent,
    ...(analysisSkipped ? { analysisSkipped: true } : {}),
  }) : undefined;
  const followed = { learning, agents: hooks.names, hooksOff: hooks.off, hooksSlow: hooks.slow, agentsUnavailable: hooks.absent, folder: !git };
  if (rich) {
    for (const line of rich.next(followed)) write(line);
    if (closing) for (const line of rich.end(closing, !git)) write(line);
  } else {
    for (const line of renderNext({ short, ...followed, summary: closing?.map(stripVTControlCharacters) }, fit())) write(line);
    if (!closing && waiting && finishJobs.length && !exitNow && !learnJob) for (const line of renderDone(elapsed(), fit())) write(line);
  }
  const ended = exitNow ? { exitNow: true as const } : {};
  if (!offer) return { exitCode, place: place.kind, projectId, turnedOn: true, ...ended };
  const summary = { question: offer.question, estimate: offer.estimate, command: offer.command };
  if (!interactive) {
    write(`${offer.question} (${offer.estimate}). Nothing paid was started; to start it, run: ${offer.command}`);
    return { exitCode: 0, place: place.kind, projectId, turnedOn: true, offer: summary, ...ended };
  }
  if (await ask([`${offer.question} ${offer.estimate}. [y/n]`])) write(await offer.start(context));
  else write(`Not started. \`${offer.command}\` starts it later.`);
  return { exitCode: 0, place: place.kind, projectId, turnedOn: true, offer: summary, ...ended };
}
