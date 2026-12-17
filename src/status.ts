/** Read-only machine and checkout status. No refresh, registration or model work. */
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { VERSION } from "./version.js";
import { AGENT_NAMES as NAMES, installationChanges, type InstallRow } from "./install/index.js";
import { MAX_SETTINGS_BYTES, readSnapshot, snapshotBytes } from "./install/files.js";
import { EVENTS, installSettings, object, parseSettings, type Agent } from "./install/settings.js";
import { binaryFileName, selfTestBinary } from "./hooks/shim/binary.js";
import { openHooksReadOnly, openRecordReadOnly, recordLocation, type CheckoutRow, type RecordReader } from "./record/index.js";
import { HOOK_ERROR_CODES, readHookErrors, type HookErrors } from "./record/hook-errors.js";
import { realPath } from "./record/project.js";
import type { LocationOptions } from "./record/location.js";
import { listJobs, ownerPid, processAlive, type JobRow } from "./record/jobs.js";
import { backgroundStatus, describeBackground } from "./record/background.js";
import { modelBudgetSnapshot } from "./model-runner/budget-queue.js";
import { AGENT_SUPPORT_LATER, detectAgents, releaseAgent } from "./model-runner/agents.js";
import { DEFAULT_CAP_BASIS_POINTS } from "./model-runner/budget-policy.js";
import { weightedTokens } from "./model-runner/budget-policy.js";
import { modelWeights } from "./model-runner/budget-prices.js";
import { mexSpendTotals, type Tokens } from "./record/usage.js";
import { cachedVerdicts, type Verdict } from "./knowledge/check.js";
import { knowledgeProject, type KnowledgeOptions } from "./knowledge/context.js";
import { KNOWLEDGE_LIMITS, parseEntry } from "./knowledge/entry.js";
import { containedDirectory, readEntryFile } from "./knowledge/files.js";
import { hintStatus } from "./knowledge/hints.js";
import { DEFAULTS_REPORT, DEFAULTS_SETTING, NO_NATIVE_DEFAULTS, defaultsScope, defaultsSummary, parseDefaultsReport, type DefaultsReport } from "./knowledge/agent-defaults.js";
import { relativeTime } from "./shared/relative-time.js";
import { gitRefusedLongPath, longPathLimitSentence } from "./record/git-checkout.js";
import { runGit } from "./git-run.js";
import type { CodeMapLine } from "./graph/doctor-line.js";
import { BACKGROUND_RESUME, readUsageLimit, usageLimitMessage } from "./learn-deeper/usage-limit.js";
import { Rich } from "./repo-start/rich.js";
import { renderFindings, screenMode, type ScreenMode } from "./repo-start/screen.js";

type Switch = "on" | "off" | "unknown";
export interface AgentStatus { agent: Agent; installed: boolean | null; events: number | null; lastCall?: string; }
export interface KnowledgeStatus { personal: number; team: number; hints: number; checks: Record<Verdict, number> | null; }
export interface StatusView {
  version: string;
  outputLevers?: "on" | "off";
  agentDefaults?: "on" | "off";
  defaultsReport?: DefaultsReport;
  repository: { state: Switch; capture: Switch } | null;
  agents: AgentStatus[];
  agentsComingLater?: string[];
  binary: { state: "native" | "missing" | "unknown"; version?: string };
  hookErrors: HookErrors | null;
  knowledge: KnowledgeStatus | null;
  background: { waiting: number; running: number; lastRun?: { name: string; at: string }; helper?: string } | null;
  modelUse: { runs: number; percent: number | null; capPercent: number; estimated: true } | null;
  /** Latest deep analysis for this repo, or a saved skip. Absent when it was never offered or the record can't be read. */
  deepAnalysis?: string;
  deepAnalysisPaused?: true;
  /** Latest completed file index job for this checkout. */
  fileIndex?: string;
  /** Reason from the latest code map job for this checkout, if it failed. */
  codeMapFailure?: string;
  /** Damaged hook databases the hooks set aside and replaced, newest last. Absent when there are none. */
  hooksSetAside?: { path: string; at: string }[];
  /** Linked review sources no weekly check has read for 60 days: their learned rules are held back. */
  lapsedSources?: number;
}
export interface StatusOptions extends LocationOptions { cwd?: string; env?: NodeJS.ProcessEnv; now?: number; }
function attempt<T>(read: () => T): T | null { try { return read(); } catch { return null; } }

/** hooks.db.corrupt-<UTC yyyymmdd-hhmmss>: what the Go hook keeps when it replaces a damaged hooks.db. */
const SET_ASIDE = /^hooks\.db\.corrupt-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-\d+)?$/u;
function readSetAside(directory: string): { path: string; at: string }[] {
  const found: { path: string; at: string }[] = [];
  for (const name of readdirSync(directory)) {
    const m = SET_ASIDE.exec(name);
    if (m) found.push({ path: join(directory, name), at: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` });
  }
  return found.sort((a, b) => a.at.localeCompare(b.at) || a.path.localeCompare(b.path));
}
function checkedReader(reader: RecordReader | undefined): RecordReader | undefined {
  if (reader?.diagnostic) { reader.close(); throw new Error("Unreadable record"); }
  return reader;
}

/** Find a checkout by its directory marker or existing registration, without git. */
function checkoutRoot(cwd: string, reader: RecordReader | undefined): { root: string; row?: CheckoutRow } | undefined {
  let current = realPath(cwd);
  while (true) {
    const row = attempt(() => reader?.get<CheckoutRow>("SELECT * FROM checkouts WHERE path=?", current)) ?? undefined;
    if (row || existsSync(join(current, ".git"))) return { root: current, row };
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Inspect the installed handlers, allowing unrelated changes to user settings. */
export function installedAgent(agent: Agent, rows: InstallRow[]): AgentStatus {
  const row = rows.find(row => row.agent === agent && row.key === "file-v1:settings");
  if (!row) return { agent, installed: false, events: 0 };
  const runtime = [...new Set(rows.filter(row => row.key === "file-v1:runtime" && ["mex-hook", "mex-hook.exe", "mex-hook.cjs"].includes(basename(row.path))).map(row => row.path))];
  const profiles = runtime.map(path => parseSettings(installSettings(null, agent, path.endsWith(".cjs") ? { path: "node", args: [path] } : { path, args: [] }, process.platform)));
  const actual = parseSettings(snapshotBytes(readSnapshot(row.path, MAX_SETTINGS_BYTES)));
  let events = 0;
  for (const event of EVENTS[agent]) {
    const handlers = (settings: Record<string, unknown>) => object(settings.hooks) && Array.isArray(settings.hooks[event])
      ? settings.hooks[event].flatMap(group => object(group) && Array.isArray(group.hooks) ? group.hooks : []) : [];
    const wanted = profiles.flatMap(handlers);
    if (handlers(actual).some(handler => wanted.some(item => JSON.stringify(item) === JSON.stringify(handler)))) events++;
  }
  return { agent, installed: events === EVENTS[agent].length, events };
}

function knowledge(options: KnowledgeOptions): KnowledgeStatus {
  const project = knowledgeProject(options);
  const verdicts = cachedVerdicts(options, project.projectId, project.root);
  const counts: Record<Verdict, number> = { held: 0, changed: 0, broken: 0, unknown: 0 };
  let bytes = 0, seen = 0;
  function entries(directory: string, depth = 0): number {
    if (!existsSync(directory)) return 0;
    if (lstatSync(directory).isSymbolicLink()) throw new Error("Redirected store");
    let count = 0;
    for (const child of readdirSync(directory, { withFileTypes: true })) {
      if (++seen > KNOWLEDGE_LIMITS.entries) throw new Error("Store limit");
      const file = join(directory, child.name);
      if (child.isSymbolicLink()) throw new Error("Redirected entry");
      if (child.isDirectory() && depth) { count += entries(file, depth - 1); continue; }
      if (!child.isFile() || !child.name.endsWith(".md") || child.name.startsWith(".")) continue;
      const text = readEntryFile(file);
      if (text === undefined) continue;
      bytes += Buffer.byteLength(text);
      if (bytes > KNOWLEDGE_LIMITS.scanBytes) throw new Error("Store limit");
      const entry = parseEntry(text);
      if (entry.mex.status !== "active" || project.retired.has(entry.mex.id)) continue;
      counts[verdicts?.get(entry.mex.id) ?? "unknown"]++;
      count++;
    }
    return count;
  }
  const personalDir = existsSync(project.location.home) ? containedDirectory(project.location.home, ["projects", project.projectId, "notes"]) : undefined;
  const hintsDir = existsSync(project.location.home) ? containedDirectory(project.location.home, ["projects", project.projectId, "hints"]) : undefined;
  const personal = personalDir ? entries(personalDir) : 0;
  if (existsSync(join(project.root, ".mex")) && lstatSync(join(project.root, ".mex")).isSymbolicLink()) throw new Error("Redirected team store");
  const team = entries(join(project.root, ".mex", "learned"), 1);
  if (hintsDir) entries(hintsDir);
  return { personal, team, hints: hintStatus(options).active, checks: existsSync(project.location.hooks) && !verdicts ? null : counts };
}

export function readStatus(options: StatusOptions = {}): StatusView {
  const now = options.now ?? Date.now(), env = options.env ?? process.env;
  const location = attempt(() => recordLocation({ ...options, create: false }));
  const reader = attempt(() => checkedReader(openRecordReadOnly(options))) ?? undefined;
  const root = attempt(() => checkoutRoot(options.cwd ?? process.cwd(), reader));
  const view: StatusView = { version: VERSION, repository: root ? { state: "unknown", capture: "unknown" } : null,
    agents: [], binary: { state: "unknown" }, hookErrors: location ? readHookErrors(location.directory) : null,
    knowledge: null, background: null, modelUse: null };
  const setAside = location ? attempt(() => readSetAside(location.directory)) : null;
  if (setAside?.length) view.hooksSetAside = setAside;
  try {
    view.outputLevers = (env.MEX_LEVERS === "on" || env.MEX_LEVERS !== "off" && reader?.setting("global", "levers.output") === "on") ? "on" : "off";
    const detected = detectAgents({ env, includeSessions: false }).filter(agent => agent.installed);
    const agentsComingLater = detected.filter(agent => !releaseAgent(agent.id, env)).map(agent => agent.name);
    if (agentsComingLater.length) view.agentsComingLater = agentsComingLater;
    const rows = attempt(() => installationChanges(options));
    for (const agent of ["claude-code", "codex"] as const) {
      view.agents.push((rows && attempt(() => installedAgent(agent, rows))) || { agent, installed: null, events: null });
    }
    view.binary = attempt(() => {
      if (!location) throw new Error("Unknown location");
      const binary = env.MEX_HOOK_BINARY ?? join(location.home, "bin", binaryFileName());
      if (!existsSync(binary)) return { state: "missing" as const };
      const result = selfTestBinary(binary);
      return result.ok ? { state: "native" as const, version: result.version } : { state: "unknown" as const };
    }) ?? { state: "unknown" };
    if (root) {
      view.agentDefaults = root.row && reader?.setting(root.row.project_id, DEFAULTS_SETTING) === "off" ? "off" : "on";
      view.defaultsReport = parseDefaultsReport(reader?.setting(defaultsScope(root.root), DEFAULTS_REPORT));
      if (view.defaultsReport?.unavailable.length) {
        // Older reports can contain names inferred from repository files.
        const installed = new Set(detected.filter(agent => releaseAgent(agent.id, env)).map(agent => agent.name));
        view.defaultsReport.unavailable = view.defaultsReport.unavailable.filter(name => name === NO_NATIVE_DEFAULTS || installed.has(name));
      }
      view.repository = attempt(() => {
        // A missing record is a known unregistered checkout. An unreadable record is unknown.
        if (!reader && location && existsSync(location.record)) throw new Error("Unknown controls");
        const on = !!root.row && (root.row.state === "on" || (root.row.state === "off until" && Date.parse(root.row.off_until ?? "") <= now));
        const globalOn = env.MEX_OFF !== "1" && reader?.setting("global", "enabled") !== "false";
        const capture = reader?.setting("global", "capture.enabled") !== "false" && (!root.row || reader?.setting(root.row.project_id, "capture.enabled") !== "false");
        return { state: on && globalOn ? "on" : "off", capture: capture ? "on" : "off" };
      }) ?? { state: "unknown", capture: "unknown" };
      view.knowledge = attempt(() => knowledge({ ...options, projectPath: root.root }));
      if (root.row && reader) {
        const projectId = root.row.project_id;
        const index = attempt(() => reader.get<{ summary: string }>(
          `SELECT summary FROM job_results WHERE job_id=(
             SELECT id FROM jobs WHERE project_id=? AND kind='file-index' AND state IN ('done','done with gaps')
               AND json_extract(params, '$.checkout')=? ORDER BY finished_at DESC, rowid DESC LIMIT 1
           ) ORDER BY batch DESC LIMIT 1`, projectId, root.root));
        if (index?.summary) view.fileIndex = index.summary;
        const lapsed = attempt(() => lapsedSources(reader, projectId, now));
        if (lapsed) view.lapsedSources = lapsed;
        const deep = attempt(() => deepAnalysisStatus(reader, projectId, now));
        view.deepAnalysis = deep?.text;
        if (deep?.paused) view.deepAnalysisPaused = true;
        const mapJob = attempt(() => reader.get<{ state: string; reason: string | null }>(
          `SELECT state, reason FROM jobs
           WHERE project_id=? AND kind IN ('graph-build','graph-refresh')
             AND json_extract(params, '$.checkout')=? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          projectId, root.root));
        if (mapJob?.state === "failed" && mapJob.reason) view.codeMapFailure = mapJob.reason;
      }
    }
    const hooks = attempt(() => checkedReader(openHooksReadOnly(options)));
    try {
      for (const agent of view.agents) {
        const last = attempt(() => hooks?.get<{ at: string }>("SELECT max(last_seen_at) at FROM sessions WHERE agent=?", agent.agent));
        if (last?.at && Number.isFinite(Date.parse(last.at))) agent.lastCall = last.at;
      }
    } finally { hooks?.close(); }
    if (reader) {
      view.background = attempt(() => {
        const pending = reader.get<{ waiting: number; running: number }>("SELECT count(CASE WHEN state IN ('queued','waiting','paused') THEN 1 END) waiting,count(CASE WHEN state='running' THEN 1 END) running FROM jobs")!;
        const last = reader.get<{ kind: string; at: string }>("SELECT kind,finished_at at FROM jobs WHERE finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1");
        // listJobs owns user-facing job names; a bounded lookup never runs a job.
        const label = last && listJobs(reader, 500).find(job => job.kind === last.kind)?.label;
        const process = backgroundStatus(reader, now);
        const helper = process.running ? describeBackground(process, now) : undefined;
        return { ...pending, ...(last ? { lastRun: { name: label?.startsWith("Unknown job") ? last.kind : label ?? last.kind, at: last.at } } : {}), ...(helper ? { helper } : {}) };
      });
      view.modelUse = attempt(() => {
        const budget = modelBudgetSnapshot(reader, now);
        const spend = mexSpendTotals(reader, new Date(now - 6 * 86_400_000).toISOString(), new Date(now).toISOString());
        const from = new Date(now - 6 * 86_400_000).toISOString().slice(0, 10);
        const through = new Date(now + 86_400_000).toISOString().slice(0, 10);
        const used = reader.all<Tokens & { model: string }>("SELECT model,sum(input) input,sum(cache_write) cache_write,sum(cache_read) cache_read,sum(output) output FROM model_calls WHERE kind='headless' AND ts>=? AND ts<? GROUP BY model", from, through)
          .reduce((sum, row) => sum + weightedTokens(row, modelWeights(row.model, row)), 0);
        return { runs: spend.spend.reduce((sum, row) => sum + row.calls, 0), percent: budget.ownUsageReadable && budget.lastSevenUnits > 0 ? 100 * used / budget.lastSevenUnits : null,
          capPercent: DEFAULT_CAP_BASIS_POINTS / 100, estimated: true as const };
      });
    } else if (location && !existsSync(location.record)) {
      view.background = { waiting: 0, running: 0 };
      view.modelUse = { runs: 0, percent: null, capPercent: DEFAULT_CAP_BASIS_POINTS / 100, estimated: true };
    }
    return view;
  } finally { reader?.close(); }
}

/**
 * The code map line for `mex doctor`: a running or queued map job, else the
 * status the Hub's Health reads. Undefined outside a checkout. Never builds.
 */
export async function readCodeMap(options: StatusOptions = {}): Promise<CodeMapLine | undefined> {
  const reader = attempt(() => checkedReader(openRecordReadOnly(options))) ?? undefined;
  let root: ReturnType<typeof checkoutRoot> | null, building = false, queued = false;
  try {
    root = attempt(() => checkoutRoot(options.cwd ?? process.cwd(), reader));
    if (!root) return undefined;
    const projectId = root.row?.project_id;
    const jobs = projectId && attempt(() => reader?.all<Pick<JobRow, "state" | "owner">>(
      "SELECT state,owner FROM jobs WHERE project_id=? AND kind IN ('graph-build','graph-refresh') AND state IN ('queued','running')", projectId));
    if (jobs) {
      queued = jobs.length > 0;
      building = jobs.some(job => {
        const pid = job.state === "running" && job.owner ? ownerPid(job.owner) : undefined;
        return pid !== undefined && processAlive(pid);
      });
    }
  } finally { reader?.close(); }
  if (!root) return undefined;
  // One cheap read. A path git refuses is not a missing code map, and a
  // checkout git can use is left to the map line.
  const blocked = gitPathBlocked(root.root);
  if (blocked) return blocked;
  const { readCodeMapLine } = await import("./graph/doctor-line.js");
  if (queued && !building) return { state: "queued", detail: "waiting to build (mex jobs)" };
  return readCodeMapLine(root.root, building);
}

function gitPathBlocked(directory: string): CodeMapLine | undefined {
  const result = runGit({ args: ["rev-parse", "--is-inside-work-tree"], cwd: directory, mode: "once", timeoutMs: 1_500 });
  if (result.kind === "exit" && gitRefusedLongPath(result.stderr)) {
    return { state: "broken", detail: longPathLimitSentence(directory.length), plain: true };
  }
  return undefined;
}

export function statusProblems(view: StatusView, now = Date.now()): string[] {
  const problems: string[] = [];
  for (const agent of view.agents) {
    if (agent.installed === false) problems.push(`${NAMES[agent.agent]} hooks missing or incomplete: run mex install`);
    if (agent.installed === null) problems.push(`${NAMES[agent.agent]} hooks unknown: run mex install --dry-run`);
  }
  if (view.binary.state !== "native") problems.push(`Hook binary ${view.binary.state === "missing" ? "missing" : "unknown"}: run mex install`);
  if (view.repository?.state === "unknown") problems.push("Repo controls unknown: run mex on to turn MEX on here");
  if (view.repository && !view.knowledge) problems.push("Knowledge unknown: run mex check for details");
  if (view.knowledge && !view.knowledge.checks) problems.push("Cached checks unknown: run mex check for details");
  if (!view.background || !view.modelUse) problems.push("Background records unknown: run mex jobs --json for details");
  if (view.lapsedSources) problems.push(lapsedSourcesLine(view.lapsedSources));
  const late = lateHookErrors(view.hookErrors, now, view.hooksSetAside);
  if (late.length > 0) {
    problems.push(`${late.length} hook error${late.length === 1 ? "" : "s"} in the last 7 days, since ${hookErrorDate(late[0]!.at)}: see the list above; if they repeat, run mex install and report the details`);
  }
  return problems;
}

/** A week of hook errors makes a problem; older ones are only listed. */
const HOOK_ERROR_WINDOW_MS = 7 * 86_400_000;

/**
 * The non-busy errors the file still holds from the last week, oldest first.
 * A damaged hook database the hooks have since replaced is fixed: its errors
 * are listed, not a problem.
 */
function lateHookErrors(errors: HookErrors | null, now: number, setAside: StatusView["hooksSetAside"] = []): HookErrors["recent"] {
  const replaced = setAside.length ? Date.parse(setAside[setAside.length - 1]!.at) : -Infinity;
  const fixed = (error: HookErrors["recent"][number]) => Date.parse(error.at) <= replaced && /not a database|malformed/iu.test(error.detail);
  return errors ? errors.recent.filter(error => error.kind !== "busy" && !fixed(error) && now - Date.parse(error.at) <= HOOK_ERROR_WINDOW_MS) : [];
}

/** One plain line: the hooks replaced a damaged hook database, and where the old one is kept. */
function setAsideLine(setAside: NonNullable<StatusView["hooksSetAside"]>): string {
  const last = setAside[setAside.length - 1]!;
  const more = setAside.length > 1 ? ` (${setAside.length} times; the older copies are beside it)` : "";
  return `MEX's hook database was damaged, so on ${hookErrorDate(last.at)} MEX moved it to ${last.path} and started a fresh one${more}. Your notes were not affected; delete the old file when you no longer need it.`;
}

function hookErrorDate(at: string): string {
  return new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** Code rows for doctor. Null when the file has no codes, so an older file keeps the kind summary. */
function hookErrorCodeLines(errors: HookErrors): string[] | null {
  if (!errors.codes) return null;
  const coded = Object.values(errors.codes).reduce((sum, count) => sum + count, 0);
  if (coded === 0) return null;
  const lines: string[] = [];
  if (errors.total > coded) lines.push(`  ${errors.total - coded} earlier, recorded before these codes`);
  const known = new Set<string>();
  for (const [code, meaning, action] of HOOK_ERROR_CODES) {
    const count = errors.codes[code];
    if (!count) continue;
    known.add(code);
    lines.push(`  ${code}: ${count} since ${hookErrorDate(errors.codeSince?.[code] ?? errors.first)} · ${meaning}. ${action}`);
  }
  for (const [code, count] of Object.entries(errors.codes)) {
    if (!count || known.has(code)) continue;
    lines.push(`  ${code}: ${count} since ${hookErrorDate(errors.codeSince?.[code] ?? errors.first)} · MEX could not finish a hook's work. If it repeats, report the details`);
  }
  return lines;
}

/** Must match the evaluator's lapse (native/check/learning.go LinkLapse). */
const LINK_LAPSE_MS = 60 * 86_400_000;

/** Linked review sources whose last successful read is older than the lapse. */
function lapsedSources(reader: RecordReader, projectId: string, now: number): number {
  const row = reader.get<{ count: number }>(`SELECT count(*) count FROM settings WHERE scope=? AND key GLOB 'learning.deep.url.*'
    AND json_valid(value) AND json_extract(value,'$.state')='same' AND json_extract(value,'$.at')<?`, projectId, new Date(now - LINK_LAPSE_MS).toISOString());
  return row?.count ?? 0;
}

/** Why learned rules are held back, and what brings them back. */
export function lapsedSourcesLine(count: number): string {
  return `${count} learned ${count === 1 ? "rule source has" : "rule sources have"} not been checked on GitHub for 60 days, so MEX holds those rules back. Check that \`gh auth status\` works here; MEX checks them again at its next background run.`;
}

/** One line for this repo. A thrown read means the record is unusable, so the caller prints nothing. */
function deepAnalysisStatus(reader: RecordReader, projectId: string, now: number): { text: string; paused?: true } | undefined {
  const job = reader.get<Pick<JobRow, "kind" | "state" | "reason" | "checkpoint" | "updated_at" | "finished_at">>(
    "SELECT kind, state, reason, checkpoint, updated_at, finished_at FROM jobs WHERE kind='learn-deeper' AND project_id=? ORDER BY created_at DESC LIMIT 1", projectId);
  if (job) {
    const pause = readUsageLimit(job);
    if (pause) return { text: `Deep analysis: ${usageLimitMessage(pause)}`, paused: true };
    const when = relativeTime(job.finished_at ?? job.updated_at, now);
    return { text: when ? `Deep analysis: ${job.state} · ${when}` : `Deep analysis: ${job.state}` };
  }
  return reader.setting(projectId, "learning.deep.skipped") === undefined ? undefined
    : { text: "Deep analysis: skipped · mex learn starts it any time" };
}

function ago(at: string, now: number): string {
  return relativeTime(at, now) ?? "earlier";
}
export function formatStatus(view: StatusView, options: { doctor?: boolean; now?: number; ascii?: boolean; codeMap?: CodeMapLine; rich?: Rich; mode?: ScreenMode } = {}): string {
  const now = options.now ?? Date.now(), lines: string[] = [];
  if (view.repository) lines.push(`MEX ${view.version} · ${view.repository.state} in this repo · capture ${view.repository.capture}`, "");
  lines.push(view.outputLevers === "on" ? "Output levers on" : "Output levers off; turn on: mex config set levers.output on", "");
  if (view.agentDefaults) lines.push(
    `Agent defaults ${view.agentDefaults}. Change with mex config set agent.defaults ${view.agentDefaults === "on" ? "off" : "on"}.`,
    ...(view.repository?.state === "on" && view.defaultsReport?.enabled ? [defaultsSummary(view.defaultsReport)] : []), "");
  lines.push("Agents");
  for (const agent of view.agents) lines.push(`  ${agent.installed ? "✓" : "!"} ${NAMES[agent.agent]}: ${agent.installed === null ? "unknown" : agent.installed ? `hooks installed (${agent.events} events)` : `hooks not installed or incomplete (${agent.events} events)`}${agent.lastCall ? ` · last call ${ago(agent.lastCall, now)}` : ""}${agent.agent === "codex" && agent.installed ? " · trust them once in Codex (/hooks, or Review hooks in the app)" : ""}`);
  for (const name of view.agentsComingLater ?? []) lines.push(`  ${name} ${AGENT_SUPPORT_LATER}`);
  lines.push(`  ${view.binary.state === "native" ? "✓" : "!"} Hook binary ${view.binary.state === "native" ? `${view.binary.version || "unknown version"} (native)` : view.binary.state}`);
  const errors = view.hookErrors;
  const late = lateHookErrors(errors, now, view.hooksSetAside);
  if (errors && (options.doctor ? errors.total > 0 : late.length > 0)) {
    const since = hookErrorDate(errors.first);
    if (options.doctor) {
      const coded = hookErrorCodeLines(errors);
      if (coded) lines.push("", `Hook errors: ${errors.total} since ${since} · your agents kept working`, ...coded);
      else {
        const counts = Object.entries(errors.counts)
          .filter(([, count]) => count > 0)
          .map(([kind, count]) => `${count} ${kind}${kind === "busy" ? " (a locked database; expected under load)" : ""}`);
        lines.push("", `Hook errors: ${errors.total} since ${since} (${counts.join(", ")}) · your agents kept working`);
      }
      for (const error of errors.recent.slice(-5).reverse()) {
        const time = new Date(error.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
        const text = stripVTControlCharacters(`${error.agent} ${error.event}  ${error.code ?? error.kind}  ${error.detail}`)
          .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ").trimEnd();
        lines.push(`  ${hookErrorDate(error.at)} ${time}  ${text}`);
      }
    } else {
      lines.push("", `Hook errors: ${late.length} in the last 7 days · see mex doctor for details`);
    }
  }
  if (options.doctor && view.hooksSetAside?.length) lines.push("", setAsideLine(view.hooksSetAside));
  if (view.repository) {
    lines.push("", "Knowledge here");
    const k = view.knowledge;
    lines.push(k ? `  ${k.personal} personal notes · ${k.team} team entries · ${k.hints} hints from agent memory` : "  unknown");
    if (k) lines.push(k.checks ? `  Checks (cached): ${k.checks.held} hold · ${k.checks.changed} changed (sent as a pointer) · ${k.checks.broken} broken (held back) · ${k.checks.unknown} not checked yet` : "  Checks: unknown");
    if (view.lapsedSources) lines.push(`  ! ${lapsedSourcesLine(view.lapsedSources)}`);
    if (view.deepAnalysis && view.deepAnalysisPaused) {
      const finding = { state: "attention" as const, text: view.deepAnalysis, commands: true };
      lines.push(...(options.rich ? options.rich.rows([finding]) : renderFindings([finding], options.mode ?? { plain: true, ascii: !!options.ascii, color: false, width: undefined })));
    } else if (view.deepAnalysis) lines.push(view.deepAnalysis);
  }
  if (view.fileIndex) lines.push("", `File index: ${view.fileIndex}`);
  if (view.codeMapFailure) lines.push("", `! Last code map job failed. ${view.codeMapFailure}`);
  if (options.codeMap) lines.push("", options.codeMap.plain ? `! ${options.codeMap.detail}` : `${options.codeMap.state === "fresh" ? "✓" : "!"} Code map: ${options.codeMap.detail}`);
  lines.push("", "Background");
  const b = view.background, u = view.modelUse;
  lines.push(b ? `  ${b.waiting ? `${b.waiting} ${b.waiting === 1 ? "job" : "jobs"} waiting` : "No jobs waiting"}${b.running ? ` · ${b.running} running` : ""} · last run: ${b.lastRun ? `${b.lastRun.name}, ${ago(b.lastRun.at, now)}` : "none recorded"}` : "  Jobs: unknown");
  if (b?.helper) lines.push(`  ${b.helper}`);
  lines.push(u ? `  Model use for MEX this week: ${u.runs} runs, ${u.percent === null ? "share of your usage unknown" : `${u.percent.toFixed(1)}% of your usage (estimate)`} (cap ${u.capPercent}%)` : "  Model use: unknown");
  if (options.doctor) {
    const problems = statusProblems(view, now);
    lines.push("", "Problems", ...(problems.length ? problems.map(problem => `  ✗ ${problem}`) : ["  No recorded problems."]));
    if (view.agents.some(agent => agent.agent === "codex" && agent.installed && !agent.lastCall)) lines.push("  Codex hook trust is unknown: open Codex, run /hooks.");
  }
  lines.push("", view.repository ? 'Next: mex note "<fact>" adds a note · mex off turns MEX off here' : "Next: run mex in a repo to turn MEX on there");
  const text = lines.join("\n");
  return options.ascii ? text.replace(/·/gu, "-").replace(/✓/gu, "ok").replace(/✗/gu, "!") : text;
}
export async function runStatus(options: { json?: boolean; doctor?: boolean } = {}): Promise<void> {
  const view = readStatus(), problems = options.doctor ? statusProblems(view) : undefined;
  if (view.deepAnalysis && view.deepAnalysisPaused && view.repository?.state === "on") {
    const { backgroundStatus } = await import("./record/background.js");
    const status = attempt(() => {
      const reader = openRecordReadOnly();
      try { return reader && backgroundStatus(reader); }
      finally { reader?.close(); }
    });
    if (status?.enabled && status.running && !status.hold) view.deepAnalysis += BACKGROUND_RESUME;
  }
  // Only doctor inspects the code map; status stays a read of records.
  const codeMap = options.doctor ? await readCodeMap() : undefined;
  const mode = screenMode();
  const rich = !mode.plain && !mode.ascii ? new Rich(process.env, Math.min(mode.width ?? 100, 100)) : undefined;
  console.log(options.json ? JSON.stringify({ ...view, ...(problems ? { problems } : {}), ...(codeMap ? { codeMap } : {}) }, null, 2)
    : formatStatus(view, { ...options, codeMap, mode, rich, ascii: !process.stdout.isTTY || process.env.TERM === "dumb" }));
  if (problems?.length) process.exitCode = 1;
}
