import { basename, dirname } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { recordLocation } from "../record/index.js";
import { KnowledgeError } from "./contract.js";
import { knowledgeProject, type KnowledgeOptions } from "./context.js";
import { rankBinary } from "./native-rank.js";
interface Item {
  id: string;
  title: string;
  kind: string;
  level: string;
  action: string;
  detail: string;
  at: string;
  moment: string;
  after: string;
}
interface Event {
  kind: "edit_stop" | "crossing" | "stop_send_back" | "followup_asked";
  rule: string;
  check: string;
  title: string;
  files: string[] | null;
  proof: string[] | null;
  epoch: number;
  subagent?: string;
  at: string;
  outcome: "" | "followed" | "skipped" | "deliberate";
}
export interface SessionSummary {
  session: string;
  agent: string;
  lastSeen: string;
  paused: boolean;
  gave: number;
  withheld: number;
  replaced: number;
  items: Item[];
  events: Event[];
  estimatedFalse: number;
  closedDeliveries: number;
  partial: boolean;
}
/** What `mex what` prints: the session summary and the rows the hook binary worded. */
export interface WhatReport extends SessionSummary {
  ok: true;
  registered: boolean;
  repoOff: boolean;
  globalOff: boolean;
  /** A proposed rule update waits for the person to see its diff in `mex review`. */
  ruleUpdate?: boolean;
  lines: string[];
}
export interface PauseResult {
  ok: boolean;
  action: "pause" | "resume";
  session?: string;
  agent?: string;
  lastSeen?: string;
  changed: boolean;
  paused: boolean;
  repoOff: boolean;
  globalOff: boolean;
  message: string;
}

function checkSession(session: string): void {
  if (session.length > 512 || session.includes("\0")) throw new KnowledgeError("INVALID_SESSION", "That session id isn't valid.");
}

/** Asks the hook binary, the only writer of session records, so the wording is the one hooks use. */
export function askHook(mode: "--what" | "--session-pause" | "--judge-preview", request: Record<string, unknown>, env = process.env, home?: string): unknown {
  const binary = rankBinary(home, env);
  if (!binary) return undefined;
  const result = spawnSync(binary, [mode], {
    input: JSON.stringify(request), encoding: "utf8", windowsHide: true,
    // Leaves room for a first start on Windows, which scans a new executable.
    timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
    env: { ...env, MEX_BACKGROUND: "1" },
  });
  if (result.error || (result.status !== 0 && result.status !== 1)) throw new KnowledgeError("RECORD_UNAVAILABLE", "MEX couldn't read its session record. Try again.");
  try { return JSON.parse(result.stdout); }
  catch { throw new KnowledgeError("RECORD_UNAVAILABLE", "MEX couldn't read its session record. Try again."); }
}

function hooksRecorded(options: KnowledgeOptions): boolean {
  try { return existsSync(recordLocation({ ...options, create: false }).hooks); } catch { return false; }
}

const MISSING_HOOK = "MEX's hook program is missing, so its session record can't be read. Run mex doctor.";

/** The Go projection is shared with offline replay; this command never writes. */
export function surfaces(options: KnowledgeOptions): { surfaces: Array<Record<string, unknown>>; contention?: Record<string,unknown> } {
  const binary = rankBinary();
  if (!binary) throw new Error("The native hook is unavailable. Rebuild MEX.");
  const project = knowledgeProject(options);
  const result = spawnSync(binary, ["--surfaces"], {
    input: JSON.stringify({ project: project.projectId, checkout: project.root }),
    encoding: "utf8", windowsHide: true, timeout: 2000, maxBuffer: 128 * 1024,
    env: { ...process.env, MEX_BACKGROUND: "1" },
  });
  if (result.error || result.status !== 0) throw new Error("The surface ledger is unavailable.");
  return JSON.parse(result.stdout) as { surfaces: Array<Record<string, unknown>>; contention?: Record<string,unknown> };
}
/** Read only: the hook binary never creates or migrates storage for this. */
export function what(options: KnowledgeOptions, session = ""): WhatReport {
  checkSession(session);
  const response = askHook("--what", { cwd: options.projectPath ?? process.cwd(), session }) as (WhatReport | { ok: false; error?: string }) | undefined;
  if (response === undefined) {
    // Sessions are recorded by the same binary: without it, a record from before can't be read.
    if (hooksRecorded(options)) throw new KnowledgeError("HOOK_MISSING", MISSING_HOOK);
    return { ok: true, registered: false, repoOff: false, globalOff: false, session, agent: "", lastSeen: "", paused: false, gave: 0, withheld: 0, replaced: 0,
      items: [], events: [], estimatedFalse: 0, closedDeliveries: 0, partial: false,
      lines: ["No MEX sessions in this checkout yet. Start Claude Code or Codex here and MEX joins in."] };
  }
  if (!response.ok) throw new KnowledgeError("RECORD_UNAVAILABLE", response.error ?? "MEX couldn't read its session record.");
  return response;
}

/** Pauses or resumes MEX for one agent session, as typing `mex pause` or `mex resume` in it does. */
interface ExactPause {
  home: string;
  project: string;
  agent: string;
  env?: NodeJS.ProcessEnv;
}

export function setSessionPause(paused: boolean, options: KnowledgeOptions, session?: string): PauseResult;
export function setSessionPause(paused: boolean, options: KnowledgeOptions, session: string, target: ExactPause): Promise<PauseResult>;
export function setSessionPause(paused: boolean, options: KnowledgeOptions, session = "", target?: ExactPause): PauseResult | Promise<PauseResult> {
  checkSession(session);
  const request = { cwd: options.projectPath ?? process.cwd(), session, paused };
  if (target) {
    const { home, project, agent, env } = target;
    if (!session) throw new KnowledgeError("INVALID_SESSION", "Choose a session first.");
    const binary = rankBinary(home, env);
    if (!binary) throw new KnowledgeError("HOOK_MISSING", "MEX’s hook program is missing. Run mex doctor.");
    return new Promise((resolve, reject) => {
      const unavailable = () => reject(new KnowledgeError("RECORD_UNAVAILABLE", "MEX couldn’t save the session change. Try again."));
      const child = execFile(binary, ["--session-pause-exact"], {
        encoding: "utf8", windowsHide: true, timeout: 10_000, maxBuffer: 16_384,
        env: { ...env ?? process.env, MEX_BACKGROUND: "1" },
      }, (error, stdout) => {
        if (error && error.code !== 1) return unavailable();
        try {
          const result = JSON.parse(stdout) as PauseResult;
          if (typeof result.ok !== "boolean" || (result.ok && (result.session !== session || result.agent !== agent))) return unavailable();
          resolve(result);
        } catch { unavailable(); }
      });
      child.stdin?.on("error", unavailable);
      child.stdin?.end(JSON.stringify({ ...request, exact: { home, project, agent } }));
    });
  }
  const response = askHook("--session-pause", request) as PauseResult | undefined;
  if (response === undefined) throw new KnowledgeError("HOOK_MISSING", MISSING_HOOK.replace("its session record can't be read", "no session can be " + (paused ? "paused" : "resumed")));
  return response;
}

/** Best effort, explicit action only. Go remains the sole hooks.db writer. */
export function noteProbe(id: string, kind: "opened" | "wrong", options: KnowledgeOptions,
  detail?: { invocation: string }): boolean {
  try {
    const p = knowledgeProject(options);
    const env = options.env ?? process.env;
    if (basename(p.location.home) !== ".mex") return false;
    const binary = rankBinary(p.location.home, options.env);
    if (!binary) return false;
    const result = spawnSync(binary, ["--probe"], {
      input: JSON.stringify({
        entry: id,
        kind,
        // A report names its session. Codex puts that id on the thread, not MEX_SESSION_ID.
        session: env.MEX_SESSION_ID || (detail ? env.CODEX_THREAD_ID : "") || "",
        project: p.projectId,
        checkout: p.root,
        ...(detail ? { detail, invocation: detail.invocation } : {}),
      }),
      encoding: "utf8",
      windowsHide: true,
      // Explicit reports have a bounded native database budget. Leave room for process startup.
      timeout: detail ? 10_000 : 2000,
      maxBuffer: 16384,
      env: {
        ...env,
        MEX_HOME: dirname(p.location.home),
        MEX_BACKGROUND: "1"
      }
    });
    return result.status === 0 && JSON.parse(result.stdout).ok === true;
  } catch { return false; }
}
