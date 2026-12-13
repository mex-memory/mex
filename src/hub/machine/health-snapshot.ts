import type { MachineHealth } from "@mex/hub-contracts/machine";
import { statfsSync } from "node:fs";
import { homedir, platform as osPlatform, arch } from "node:os";
import { diagnoseAgentHooks, GUARD_NAMES, GUARDED_AGENTS } from "../../install/hook-diagnosis.js";
import { readHookGuardRecords } from "../../install/hook-guard.js";
import { detectAgents } from "../../model-runner/agents.js";
import { backgroundStatus } from "../../record/background.js";
import { lastRecordBackupAttempt } from "../../record/backups.js";
import { recordDatabaseHealth } from "../../record/health.js";
import { HOOK_ERROR_CODES, hookErrorEscalations, readHookErrors } from "../../record/hook-errors.js";
import { openRecordReadOnly } from "../../record/index.js";
import { recordLocation, type LocationOptions } from "../../record/location.js";
import { pathWarning } from "./agents-snapshot.js";
import { machinePath } from "./machine-projects.js";

export interface HealthOptions extends LocationOptions {
  env?: NodeJS.ProcessEnv;
  now: () => number;
  version: string;
  entry?: string;
  userHome?: string;
}

const WEEK_MS = 7 * 86_400_000;
const LOW_DISK_BYTES = 1_000_000_000;

/** Codes that come from the database health check, in the words `mex doctor` prints. */
const RECORD_CODES: ReadonlyArray<readonly [string, string, string]> = [
  ["RECORD_DB_MISSING", "MEX’s database is missing", "Restore a daily copy, or run mex to start a new one"],
  ["RECORD_DB_BUSY", "MEX’s database was busy", "Nothing. Try again shortly"],
  ["RECORD_DB_NEWER", "A newer MEX wrote the database", "Update MEX: npm i -g mex-agent"],
  ["RECORD_DB_UNREADABLE", "MEX can’t read its database, or it failed its check", "Restore the latest daily copy"],
  ["RECORD_RESTORE_PENDING", "A database restore was interrupted", "Restore the same copy again to finish it"],
];
/** Codes the agent hook checks give. */
const HOOK_CAUSES: ReadonlyArray<readonly [string, string, string]> = [
  ["not-installed", "MEX’s hooks aren’t in this agent’s settings", "Open Agents and press Repair, or run mex install"],
  ["settings-rewritten", "The agent’s settings were rewritten and MEX’s hooks went with them", "MEX puts them back by itself. If asked, choose Put back"],
  ["settings-syntax", "The agent’s settings file has a mistake on one line", "Fix that line; MEX never overwrites a broken file"],
  ["settings-home-moved", "The agent’s settings folder moved", "Open Agents and press Repair"],
  ["command-unavailable", "The mex command the hooks call is gone or moved", "Open Agents and press Repair"],
  ["settings-permission", "MEX isn’t allowed to write the agent’s settings", "Check the file’s permissions, then Repair"],
  ["powershell-blocked", "Windows PowerShell blocks Codex’s hook script", "Follow the policy fix on the Agents page"],
  ["settings-protected", "MEX couldn’t safely check the agent’s settings", "Review the file, then Repair"],
  ["hooks-edited", "MEX’s hook lines were edited by hand", "Open Agents and press Repair to put them back"],
  ["managed-hooks-only", "Your organization allows only its own hooks", "MEX can’t change this. Ask your admin"],
  ["repo-hooks-disabled", "This repo’s own settings turn all hooks off", "Undo that setting in the repo to use MEX there"],
  ["agent-hooks-disabled", "The agent’s hooks switch is off", "Turn hooks back on in the agent"],
  ["codex-approval-required", "Codex waits for you to approve MEX’s hooks", "In Codex, run /hooks, or open Review hooks in the app"],
];
/** Codes the dashboard's own actions return. */
const PAGE_CODES: ReadonlyArray<readonly [string, string, string]> = [
  ["INVALID_VALUE", "That value can’t be saved", "Choose one of the values offered"],
  ["REVISION_CONFLICT", "The setting changed somewhere else first", "Look at the new value and change it again"],
  ["JOB_STILL_RUNNING", "Work for this repo is still stopping", "Try again in a minute"],
  ["UNSAFE_PATH", "MEX kept a folder it couldn’t safely delete", "Remove it by hand"],
  ["RECORD_BUSY", "MEX was busy and couldn’t save", "Try again"],
  ["MEX_REMOVED", "MEX was removed from this computer", "Type mex in a terminal to bring it back"],
  ["UNINSTALL_CONFLICT", "Some files changed since MEX wrote them, so uninstall left them", "Run mex uninstall in a terminal to finish"],
  ["RESTORE_FAILED", "A daily copy of the database couldn’t be restored", "Run mex doctor backups in a terminal"],
  ["REPO_NOT_FOUND", "That repo isn’t set up with MEX any more", "Reload the page"],
];

export function healthCodes(): MachineHealth["codes"] {
  return [...HOOK_ERROR_CODES, ...RECORD_CODES, ...HOOK_CAUSES, ...PAGE_CODES].map(([code, meaning, action]) => ({ code, meaning, action }));
}

function plainAction(action: string): string {
  return action.replace(/\.$/u, "");
}

const codeWords = new Map(HOOK_ERROR_CODES.map(([code, meaning, action]) => [code, { meaning, action }]));
const causeWords = new Map(HOOK_CAUSES.map(([code, meaning, action]) => [code, { meaning, action }]));

function agentName(id: string): string {
  return Object.hasOwn(GUARD_NAMES, id) ? GUARD_NAMES[id as keyof typeof GUARD_NAMES] : id;
}

/** The same shape as `GET /api/v1/hook-problems` on the Agents page, so the two readers join at merge. */
export interface HookProblems {
  since: string;
  problems: Array<{ agent: "claude-code" | "codex"; code: string; meaning: string; fix: string; count: number; lastAt: string; escalated: boolean }>;
}
const HOOK_AGENTS = ["claude-code", "codex"] as const;

/** Hook problems this week, one row per agent and code, from the hook error file. Only real problems escalate. */
export function readHookProblems(options: LocationOptions & { now?: number }): HookProblems {
  const now = options.now ?? Date.now();
  const since = now - WEEK_MS;
  const errors = readHookErrors(recordLocation({ ...options, create: false }).directory);
  const seen = new Map<string, { agent: typeof HOOK_AGENTS[number]; code: string; times: Set<number> }>();
  const add = (agent: string, code: string, at: string) => {
    if (!(HOOK_AGENTS as readonly string[]).includes(agent)) return;
    const time = Date.parse(at);
    if (!Number.isFinite(time) || time <= since || time > now) return;
    const key = agent + "\0" + code;
    const row = seen.get(key) ?? { agent: agent as typeof HOOK_AGENTS[number], code, times: new Set<number>() };
    row.times.add(time);
    seen.set(key, row);
  };
  for (const event of errors?.recent ?? []) add(event.agent, event.code ?? (event.kind === "busy" ? "locked" : event.kind), event.at);
  for (const agent of HOOK_AGENTS) {
    for (const [code, times] of Object.entries(errors?.lastThree?.[agent] ?? {})) for (const at of times) add(agent, code, at);
  }
  const escalated = new Set(HOOK_AGENTS.flatMap(agent => hookErrorEscalations(errors, agent, now).map(({ code }) => agent + "\0" + code)));
  const problems = [...seen.entries()].map(([key, { agent, code, times }]) => {
    const words = codeWords.get(code);
    return {
      agent, code, meaning: words?.meaning ?? "MEX could not finish a hook's work", fix: words?.action ?? "If it repeats, report the details",
      count: times.size, lastAt: new Date(Math.max(...times)).toISOString(), escalated: escalated.has(key),
    };
  }).sort((a, b) => b.lastAt.localeCompare(a.lastAt) || a.code.localeCompare(b.code)).slice(0, 64);
  return { since: new Date(since).toISOString(), problems };
}

/** Health's problem list: hook problems this week plus what the hook guard needs from the person. */
export function readHealthProblems(options: LocationOptions & { env?: NodeJS.ProcessEnv }, now: number): MachineHealth["problems"] {
  const problems = new Map<string, MachineHealth["problems"][number]>();
  for (const row of readHookProblems({ ...options, now }).problems) {
    problems.set(row.code + "\n" + row.agent, { code: row.code, agent: agentName(row.agent), meaning: row.meaning, action: plainAction(row.fix), times: row.count, last: row.lastAt });
  }
  let guard;
  try { guard = readHookGuardRecords({ ...options, now }); } catch { guard = { needsYou: [], activity: [] }; }
  for (const need of guard.needsYou) {
    const key = need.code + "\n" + need.agent;
    if (problems.has(key)) continue;
    const words = causeWords.get(need.code);
    problems.set(key, { code: need.errorCode ?? need.code, agent: agentName(need.agent), meaning: (need.message || words?.meaning || "MEX’s hooks need a look").slice(0, 512),
      action: words?.action ?? (need.actions.includes("put-back") ? "Choose Put back or Leave off on Home" : "Open Agents and press Repair"), times: 1, last: need.at });
  }
  return [...problems.values()].sort((a, b) => (b.last ?? "").localeCompare(a.last ?? "")).slice(0, 32);
}

export function readDatabaseHealth(options: LocationOptions): MachineHealth["database"] {
  const location = recordLocation({ ...options, create: false });
  const health = recordDatabaseHealth(options);
  if (health.readable) {
    let copies: string[] = [];
    try { copies = (health as { copies?: Array<{ date: string }> }).copies?.map(copy => copy.date) ?? []; } catch { /* none */ }
    return { readable: true, copies };
  }
  return {
    readable: false, code: health.code, message: health.message, path: location.record,
    copies: health.copies.map(copy => copy.date).slice(0, 16), ...(health.pendingRestore ? { pendingRestore: health.pendingRestore } : {}),
  };
}

export function readHealth(options: HealthOptions): MachineHealth {
  const env = options.env ?? process.env;
  const now = options.now();
  const location = recordLocation({ ...options, create: false });
  const database = readDatabaseHealth(options);
  const checks: MachineHealth["checks"] = [];
  let background: ReturnType<typeof backgroundStatus> | undefined;
  if (database.readable) {
    const reader = openRecordReadOnly(options);
    try { background = reader && !reader.diagnostic ? backgroundStatus(reader, now) : undefined; } catch { background = undefined; } finally { reader?.close(); }
  }
  checks.push(background?.running
    ? { id: "background", state: "ok", text: "MEX is running in the background" }
    : background && !background.enabled
      ? { id: "background", state: "warn", text: "Background work is off, so only what you start runs", action: { label: "Turn it on", href: "/settings/general" } }
      : { id: "background", state: "warn", text: "MEX isn’t running in the background", action: { label: "Start it", command: "mex" } });
  checks.push(database.readable
    ? { id: "database", state: "ok", text: "Its database reads and writes fine" }
    : { id: "database", state: "fail", text: "MEX can’t read its database", action: { label: "Restore a copy", href: "/settings/health" } });
  let installed: Set<string>;
  try { installed = new Set(detectAgents({ env, includeSessions: false }).filter(agent => agent.installed).map(agent => agent.id)); }
  catch { installed = new Set(); }
  for (const agent of GUARDED_AGENTS) {
    if (!installed.has(agent)) continue;
    const name = GUARD_NAMES[agent];
    let diagnosis;
    try { diagnosis = diagnoseAgentHooks(agent, { ...options, env, userHome: options.userHome, entry: options.entry }); } catch { diagnosis = undefined; }
    const href = "/settings/agents/" + agent;
    if (!diagnosis || diagnosis.inPlace === null) checks.push({ id: agent, state: "warn", text: `${name}’s hooks couldn’t be checked`, action: { label: "Open Agents", href } });
    else if (diagnosis.cause?.code === "codex-approval-required") checks.push({ id: agent, state: "warn", text: `${name}’s hooks wait for your approval`, action: { label: "How to approve", href } });
    else if (diagnosis.inPlace && !diagnosis.cause) checks.push({ id: agent, state: "ok", text: `${name}’s hooks are in place` });
    else checks.push({ id: agent, state: "fail", text: `${name}’s hooks need a repair${diagnosis.cause ? ": " + (causeWords.get(diagnosis.cause.code)?.meaning ?? diagnosis.cause.message) : ""}`.slice(0, 512),
      action: { label: "Repair", href } });
  }
  const warning = pathWarning(options.entry, env);
  checks.push(warning
    ? { id: "path", state: "warn", text: "Another mex comes first on your PATH, so your agents may call an older one", action: { label: "See the order", href: "/settings/agents" } }
    : { id: "path", state: "ok", text: `The mex your agents call is this one (${options.version})` });
  try {
    const stat = statfsSync(location.home);
    const free = Number(stat.bavail) * Number(stat.bsize);
    const gb = Math.max(0, Math.floor(free / 1_000_000_000));
    checks.push(free < LOW_DISK_BYTES
      ? { id: "disk", state: "warn", text: "Disk space is low, so setup and daily copies may stop", action: { label: "Free some space", href: "/settings/storage" } }
      : { id: "disk", state: "ok", text: `Enough disk space (${gb} GB free)` });
  } catch { /* A drive that can't report its space is left out. */ }
  try {
    const last = lastRecordBackupAttempt(options);
    if (last && last.result !== "created") checks.push({ id: "backup", state: "warn", text: `The last daily copy of the database didn’t finish (${last.date})` });
  } catch { /* Copies are listed with the database. */ }
  return {
    checkedAt: new Date(now).toISOString(), database, checks: checks.slice(0, 16),
    problems: readHealthProblems({ ...options, env }, now), codes: healthCodes(),
    ...(warning ? { pathWarning: { paths: warning.paths } } : {}),
  };
}

/** Plain text for a bug report: versions, checks and codes. No file contents, notes or full paths. */
export function bugReport(health: MachineHealth, options: { version: string; home: string; env?: NodeJS.ProcessEnv }): string {
  const user = homedir();
  const scrub = (text: string) => {
    let out = text;
    for (const [path, name] of [[options.home, "<MEX folder>"], [user, "~"]] as const) {
      if (path && machinePath(path)) out = out.split(path).join(name);
    }
    // Any other absolute path keeps only its last part.
    return out.replace(/(?:[A-Za-z]:\\|\/)(?:[^\s:"']+[\\/])+([^\s\\/:"']+)/gu, "…/$1");
  };
  const lines = [
    "MEX bug report",
    `Version: ${options.version} · ${osPlatform()} ${arch()} · Node ${process.versions.node}`,
    `Database: ${health.database.readable ? "readable" : health.database.code ?? "unreadable"}`,
    "",
    "Checks:",
    ...health.checks.map(check => `  ${check.state === "ok" ? "ok  " : check.state === "warn" ? "warn" : "fail"} ${scrub(check.text)}`),
    "",
    health.problems.length ? "Problems this week:" : "Problems this week: none",
    ...health.problems.map(problem => `  ${problem.code}${problem.agent ? " · " + problem.agent : ""} · ${problem.times} ${problem.times === 1 ? "time" : "times"}${problem.last ? " · last " + problem.last : ""}`),
    "",
    `Checked at ${health.checkedAt}`,
  ];
  return lines.join("\n");
}
