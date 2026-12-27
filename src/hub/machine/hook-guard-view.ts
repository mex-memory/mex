import type { MachineHookGuard, MachineHookGuardNeed, MachineHookProblems } from "@mex/hub-contracts/machine";
import { homedir } from "node:os";
import { GUARD_NAMES, type HookDiagnosis } from "../../install/hook-diagnosis.js";
import { currentGuardRecords, type HookGuardNeed } from "../../install/hook-guard.js";
import type { GuardAgent } from "../../install/hook-policy.js";
import { HOOK_DAY_MS, HOOK_ERROR_CODES, hookErrorEscalations, readHookErrors } from "../../record/hook-errors.js";
import { recordLocation, type LocationOptions } from "../../record/location.js";

export const HOOK_WEEK_MS = 7 * HOOK_DAY_MS;
const AGENTS: readonly GuardAgent[] = ["claude-code", "codex"];

/** Causes only the person, their agent or their administrator can change. MEX never edits around them. */
const OUTSIDE_MEX = new Set(["managed-hooks-only", "repo-hooks-disabled", "agent-hooks-disabled", "codex-approval-required",
  "codex-hook-disabled", "codex-approval-unknown",
  "settings-syntax", "settings-permission", "settings-protected", "powershell-blocked"]);

export function fixableByMex(code: string): boolean {
  return !OUTSIDE_MEX.has(code);
}

export interface HookViewOptions extends LocationOptions {
  env?: NodeJS.ProcessEnv;
  userHome?: string;
  entry?: string;
  version?: string;
  platform?: NodeJS.Platform;
}

function tilde(text: string, user: string): string {
  if (!user || user.length < 3) return text;
  return text.split(user).join("~");
}

/** What the person pastes into a bug report. Only the problem, never settings contents; the home folder becomes ~. */
export function hookBugReport(need: Pick<HookGuardNeed, "agent" | "code" | "message" | "errorCode" | "path" | "line" | "at">,
  options: Pick<HookViewOptions, "version" | "platform" | "userHome">): string {
  const user = options.userHome ?? homedir();
  const lines = [
    "MEX hook problem",
    `Agent: ${GUARD_NAMES[need.agent]}`,
    `Code: ${need.errorCode ? `${need.code}/${need.errorCode}` : need.code}`,
    `What happened: ${need.message}`,
    `First seen: ${need.at}`,
    `MEX version: ${options.version ?? "unknown"}`,
    `System: ${options.platform ?? process.platform} ${process.arch}, Node ${process.version}`,
  ];
  if (need.path) lines.push(`Settings file: ${need.path}${need.line ? `, line ${need.line}` : ""}`);
  return tilde(lines.join("\n"), user).slice(0, 8192);
}

function needView(need: HookGuardNeed, options: HookViewOptions): MachineHookGuardNeed {
  return {
    ...need, fixable: fixableByMex(need.code),
    ...(need.actions.includes("copy-bug-report") ? { bugReport: hookBugReport(need, options) } : {}),
  };
}

/**
 * The dashboard's read of the hook guard: restores for Activity and open questions for "needs you".
 * Read-only; the background process and `mex` commands run the checks.
 */
export function readHookGuardView(options: HookViewOptions, codex?: HookDiagnosis | null): MachineHookGuard {
  try {
    const records = currentGuardRecords(options, codex);
    return {
      activity: records.activity.slice(0, 64).map(({ id, agent, at, events, message }) => ({ id, agent, at, events, message })),
      needsYou: records.needsYou.slice(0, 32).map(need => needView(need, options)),
    };
  } catch { return { activity: [], needsYou: [] }; }
}

/**
 * Hook problems this week, one row per agent and code: plain meaning, what to do, how often, when last.
 * The agent card counts them; Settings > Health lists them. Only real problems escalate (see hookErrorEscalations).
 */
export function readHookProblems(options: LocationOptions & { now?: number }): MachineHookProblems {
  const now = options.now ?? Date.now();
  const since = now - HOOK_WEEK_MS;
  const errors = readHookErrors(recordLocation({ ...options, create: false }).directory);
  const seen = new Map<string, { agent: GuardAgent; code: string; times: Set<number> }>();
  const add = (agent: string, code: string, at: string) => {
    if (!AGENTS.includes(agent as GuardAgent)) return;
    const time = Date.parse(at);
    if (!Number.isFinite(time) || time <= since || time > now) return;
    const key = agent + "\0" + code;
    const row = seen.get(key) ?? { agent: agent as GuardAgent, code, times: new Set<number>() };
    row.times.add(time);
    seen.set(key, row);
  };
  for (const event of errors?.recent ?? []) add(event.agent, event.code ?? (event.kind === "busy" ? "locked" : event.kind), event.at);
  for (const agent of AGENTS) {
    for (const [code, times] of Object.entries(errors?.lastThree?.[agent] ?? {})) for (const at of times) add(agent, code, at);
  }
  const escalated = new Set(AGENTS.flatMap(agent => hookErrorEscalations(errors, agent, now).map(({ code }) => agent + "\0" + code)));
  const problems = [...seen.entries()].map(([key, { agent, code, times }]) => {
    const known = HOOK_ERROR_CODES.find(([name]) => name === code);
    return {
      agent, code,
      meaning: known?.[1] ?? "mex could not finish a hook's work",
      fix: known?.[2] ?? "If it repeats, report the details",
      count: times.size,
      lastAt: new Date(Math.max(...times)).toISOString(),
      escalated: escalated.has(key),
    };
  }).sort((a, b) => b.lastAt.localeCompare(a.lastAt) || a.code.localeCompare(b.code)).slice(0, 64);
  return { since: new Date(since).toISOString(), problems };
}

export function problemsThisWeek(problems: MachineHookProblems, agent: GuardAgent): number {
  return problems.problems.filter(problem => problem.agent === agent).length;
}
