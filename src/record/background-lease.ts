import { spawn } from "node:child_process";
import { closeSync, openSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { cliEntryPath } from "../hooks/shim/launcher.js";
import { LEARN_KIND } from "../learn-deeper/kind.js";
import { backgroundPreference } from "../settings/values.js";
import { VERSION } from "../version.js";
import { backgroundUninstalled } from "./background-stop.js";
import { openRecord, openRecordReadOnly, type RecordReader, type RecordWriter } from "./index.js";
import { recordLocation, type LocationOptions } from "./location.js";
import { processAlive } from "./owner.js";
import { helperForHome } from "./process-identity.js";

/**
 * The background process's lease, settings and launch: everything a command needs to find,
 * start or stop the process, without the job runner and job kinds the process itself loads.
 * `background.ts` re-exports all of it.
 */

export const BACKGROUND_DEFAULTS = {
  idleMs: 15 * 60_000,
  memoryMb: 1024,
  /** A lease whose heartbeat is older than this is taken over. */
  leaseMs: 15_000,
  heartbeatMs: 3_000,
  pollMs: 1_000,
  /** How long a new process waits for an old one to hand over. */
  takeoverMs: 30_000,
} as const;
export const LOG_LIMIT_BYTES = 1024 * 1024;

export interface BackgroundSettings {
  idleMs: number; memoryMb: number; leaseMs: number; heartbeatMs: number; pollMs: number; takeoverMs: number;
}
export interface LeaseRow { owner: string | null; pid: number | null; version: string | null; started_at: string | null; heartbeat_at: string | null; request: "exit" | null; hub_until: string | null; }

function envNumber(name: string): number | undefined {
  const value = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}
type SettingsReader = Pick<RecordReader, "setting">;
function setting(reader: SettingsReader, key: string): string | undefined { return reader.setting("background", key); }

/** Settings live in record.db (scope `background`); MEX_BACKGROUND_* variables override them for tests. */
export function backgroundSettings(writer?: SettingsReader): BackgroundSettings {
  const minutes = writer ? Number(setting(writer, "idle_minutes")) : NaN;
  const memory = writer ? Number(setting(writer, "memory_mb")) : NaN;
  return {
    idleMs: envNumber("MEX_BACKGROUND_IDLE_MS") ?? (minutes > 0 ? minutes * 60_000 : BACKGROUND_DEFAULTS.idleMs),
    memoryMb: envNumber("MEX_BACKGROUND_MEMORY_MB") ?? (memory > 0 ? memory : BACKGROUND_DEFAULTS.memoryMb),
    leaseMs: envNumber("MEX_BACKGROUND_LEASE_MS") ?? BACKGROUND_DEFAULTS.leaseMs,
    heartbeatMs: envNumber("MEX_BACKGROUND_HEARTBEAT_MS") ?? BACKGROUND_DEFAULTS.heartbeatMs,
    pollMs: envNumber("MEX_BACKGROUND_POLL_MS") ?? BACKGROUND_DEFAULTS.pollMs,
    takeoverMs: envNumber("MEX_BACKGROUND_TAKEOVER_MS") ?? BACKGROUND_DEFAULTS.takeoverMs,
  };
}

/** Global/terminal off and the separate background setting all hold automatic work. */
export function backgroundEnabled(writer?: SettingsReader): boolean {
  return backgroundAllowed(writer) && backgroundPreference(writer) === "on";
}

/** Turning off scheduled work leaves the dashboard and jobs started by a person available. */
export function backgroundAllowed(writer?: SettingsReader, env = process.env): boolean {
  if (env.MEX_OFF === "1" || env.MEX_BACKGROUND === "0") return false;
  return !writer || (writer.setting("global", "enabled") !== "false" && !backgroundUninstalled(writer));
}

export function manualJobs(writer: RecordWriter): Set<string> {
  // Deep analysis was always started explicitly, including jobs queued by older versions.
  const rows = writer.db.prepare(`SELECT id FROM jobs WHERE state IN ('queued','waiting','running')
    AND (kind=? OR request='cancel' OR id IN (SELECT key FROM settings WHERE scope='manual-job'))`).all(LEARN_KIND);
  return new Set(rows.map(row => String(row.id)));
}

export function mayStartHelper(writer: RecordWriter, env = process.env): boolean {
  return backgroundAllowed(writer, env) && (backgroundPreference(writer) === "on"
    || hubWanted(lease(writer), Date.now()) || manualJobs(writer).size > 0);
}

export function hubWanted(row: LeaseRow, now: number): boolean {
  return row.hub_until !== null && Date.parse(row.hub_until) > now;
}

/** A leftover launcher may arrive after purge. Automatic background startup never initializes a record. */
export function backgroundRecordAvailable(options: LocationOptions, env = process.env): boolean {
  const reader = openRecordReadOnly(options);
  if (!reader) return false;
  try { return !reader.diagnostic && backgroundAllowed(reader, env); }
  finally { reader.close(); }
}
/** True inside MEX's own background process (and the agent runs it starts): never trigger MEX from there. */
export function insideBackground(): boolean { return process.env.MEX_BACKGROUND === "1"; }

export const LEASE_QUERY = "SELECT owner,pid,version,started_at,heartbeat_at,request,hub_until FROM background WHERE id=1";
export function lease(writer: RecordWriter): LeaseRow {
  return writer.db.prepare(LEASE_QUERY).get() as unknown as LeaseRow;
}
export function readBackgroundLease(reader: Pick<RecordReader, "get">): LeaseRow | undefined {
  return reader.get<LeaseRow>(LEASE_QUERY);
}
export function leaseLive(row: LeaseRow, settings: Pick<BackgroundSettings, "leaseMs">, at = Date.now(), alive = processAlive): boolean {
  if (!row.owner || !row.heartbeat_at) return false;
  if (row.pid && !alive(row.pid)) return false;
  return at - Date.parse(row.heartbeat_at) < settings.leaseMs;
}

/**
 * A history read can block the helper, and its heartbeats, for this long: the
 * synchronous git call in the history job. Past that, a live pid may belong to
 * an unrelated program, so the command line is checked once.
 */
const HELPER_BLOCK_MS = 120_000;
let heldIdentity: { pid: number; heartbeat: string; at: number; keep: boolean } | undefined;

/**
 * A same-version helper that is still alive keeps this home even when a long
 * git read has blocked its heartbeat. A dead pid, and a different version, do not.
 * A pid that has been quiet longer than that read is kept only when it is this
 * home's helper, or when its command line cannot be read.
 */
export function helperStillRunning(row: LeaseRow, home: string, now = Date.now(), alive = processAlive): boolean {
  if (!row.owner || !row.pid || row.version !== VERSION || row.request === "exit" || !alive(row.pid)) return false;
  const beat = row.heartbeat_at ? Date.parse(row.heartbeat_at) : Number.NaN;
  const quiet = Number.isFinite(beat) ? now - beat : Number.POSITIVE_INFINITY;
  if (quiet <= HELPER_BLOCK_MS || !home) return true;
  const cached = heldIdentity;
  if (cached && cached.pid === row.pid && cached.heartbeat === (row.heartbeat_at ?? "") && now - cached.at < 5_000) return cached.keep;
  const who = helperForHome(row.pid, home, process.argv[1] ?? "", { alive });
  const keep = who === "ours" || who === "unknown";
  heldIdentity = { pid: row.pid, heartbeat: row.heartbeat_at ?? "", at: now, keep };
  return keep;
}

/** A file next to the record that says "jobs are waiting", so any `mex` command can restart the process without opening the database. */
export function pendingMarker(options: LocationOptions = {}): string {
  return join(recordLocation({ ...options, create: false }).home, "jobs-pending");
}
export function markPending(writer: RecordWriter): void {
  try { writeFileSync(join(writer.location.home, "jobs-pending"), ""); } catch { /* best effort */ }
}
export function clearPending(writer: RecordWriter): void {
  try { unlinkSync(join(writer.location.home, "jobs-pending")); } catch { /* already gone */ }
}

// ── Starting it ──

export interface EnsureOptions extends LocationOptions {
  /** The script to run with `__background`; defaults to the running CLI. */
  entry?: string;
  /** Extra arguments after the entry (the CLI passes `__background`). */
  args?: string[];
  /** Start even with no pending work (demos and tests). */
  force?: boolean;
  /** An older dashboard this CLI reached on the recorded helper's port. */
  handover?: { pid: number; version: string };
  env?: NodeJS.ProcessEnv;
}
export type EnsureResult =
  | { started: true; pid: number; replacing?: string }
  | { started: false; reason: "inside-background" | "disabled" | "running" | "starting" | "no-work" | "no-entry" | "failed" };
/** A process spawned less than this long ago counts as starting. */
const STARTING_MS = 10_000;

/**
 * Make sure the background process runs when work is waiting. Returns at once and never
 * waits for the process; safe to call from any command or a session start. Without
 * `force`, `workWaiting` decides; `background.ts` passes its full check.
 */
export function ensureBackground(options: EnsureOptions, workWaiting: (writer: RecordWriter) => boolean): EnsureResult {
  const env = options.env ?? process.env;
  if (!backgroundAllowed(undefined, env)) return { started: false, reason: "disabled" };
  if (insideBackground()) return { started: false, reason: "inside-background" };
  let writer: RecordWriter | undefined;
  try {
    if (!backgroundRecordAvailable(options, env)) return { started: false, reason: "disabled" };
    writer = openRecord({ ...options, existingOnly: true });
    if (!mayStartHelper(writer, env)) return { started: false, reason: "disabled" };
    const settings = backgroundSettings(writer);
    const row = lease(writer);
    // Ask what work is waiting before taking the write lock. That look can open its own transactions.
    if (helperStillRunning(row, writer.location.home) || (leaseLive(row, settings) && row.version === VERSION)) return { started: false, reason: "running" };
    if (!options.force && !workWaiting(writer)) {
      clearPending(writer);
      return { started: false, reason: "no-work" };
    }
    const claimed = claimLaunch(writer, settings, env, options.handover);
    if (claimed.kind !== "go") return { started: false, reason: claimed.kind };
    const launched = launchBackground(writer, options, settings, claimed.at);
    if (!launched.started) return launched;
    return { ...launched, ...(claimed.replacing ? { replacing: claimed.replacing } : {}) };
  } catch {
    return { started: false, reason: "failed" };
  } finally { try { writer?.close(); } catch { /* observation only */ } }
}

export function openLog(home: string): number {
  const file = join(home, "background.log");
  try { if (statSync(file).size > LOG_LIMIT_BYTES) renameSync(file, `${file}.1`); } catch { /* new log */ }
  return openSync(file, "a");
}
/**
 * One timestamped line in the background log from outside the worker, such as a failed review read.
 * Diagnostics must never break the caller, so every failure is swallowed.
 */
export function appendBackgroundLog(home: string, message: string): void {
  let fd: number | undefined;
  try {
    fd = openLog(home);
    writeSync(fd, `${new Date().toISOString()} ${message}
`);
  } catch { /* the home or log may be unwritable */ } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ }
  }
}

/** Below this, Node cannot load the worker, so a memory stop would kill the next process before it can run. */
const HEAP_FLOOR_MB = 256;

/**
 * The helper starts in the canonical record home. A relative `MEX_HOME` would then
 * name a different folder, so purge could miss the launcher's alias. Resolve a
 * nonempty relative value against the launcher cwd and keep the requested spelling.
 */
function launchEnvironment(options: EnsureOptions): NodeJS.ProcessEnv {
  const source = options.env ?? process.env;
  const env: NodeJS.ProcessEnv = {
    ...source,
    MEX_BACKGROUND: "1",
    ...(options.home ? { MEX_RECORD_HOME: options.home } : {}),
  };
  const configured = source.MEX_HOME;
  if (typeof configured === "string") {
    const relative = configured.trim();
    if (relative && !isAbsolute(relative)) env.MEX_HOME = resolve(process.cwd(), relative);
  }
  return env;
}

/** The default helper arguments, with this home on the command line so another home is a different command. */
function launchArgs(args: string[] | undefined, home: string): string[] {
  const chosen = args ?? ["__background"];
  if (chosen.length === 1 && chosen[0] === "__background") return ["__background", home];
  return chosen;
}

/**
 * Reserve the start before the process exists. Two commands can both see a free
 * lease; the write lock lets only one of them launch.
 */
function claimLaunch(writer: RecordWriter, settings: BackgroundSettings, env: NodeJS.ProcessEnv, handover?: EnsureOptions["handover"]):
  { kind: "go"; at: string; replacing?: string } | { kind: "running" | "starting" | "disabled" } {
  writer.db.exec("BEGIN IMMEDIATE");
  try {
    if (!mayStartHelper(writer, env)) { writer.db.exec("COMMIT"); return { kind: "disabled" }; }
    const row = lease(writer);
    if (helperStillRunning(row, writer.location.home) || (leaseLive(row, settings) && row.version === VERSION)) {
      writer.db.exec("COMMIT");
      return { kind: "running" };
    }
    const spawned = writer.db.prepare("SELECT spawned_at FROM background WHERE id=1").get() as { spawned_at: string | null };
    // The claim is written before the process exists, so a second start in this window does not launch another helper.
    if (spawned.spawned_at && Date.now() - Date.parse(spawned.spawned_at) < STARTING_MS) {
      writer.db.exec("COMMIT");
      return { kind: "starting" };
    }
    let replacing: string | undefined;
    if (leaseLive(row, settings) || (row.owner && handover && row.pid === handover.pid && row.version === handover.version)) {
      // Version handshake: ask the old process to finish its batch and hand over.
      writer.db.prepare("UPDATE background SET request='exit' WHERE id=1 AND owner=?").run(row.owner);
      replacing = row.version ?? "unknown";
    }
    const at = new Date().toISOString();
    writer.db.prepare("UPDATE background SET spawned_at=? WHERE id=1").run(at);
    writer.db.exec("COMMIT");
    return { kind: "go", at, ...(replacing ? { replacing } : {}) };
  } catch (error) {
    try { writer.db.exec("ROLLBACK"); } catch { /* closed */ }
    throw error;
  }
}

function claimSpawnSlot(writer: RecordWriter): string | "starting" {
  writer.db.exec("BEGIN IMMEDIATE");
  try {
    const spawned = writer.db.prepare("SELECT spawned_at FROM background WHERE id=1").get() as { spawned_at: string | null };
    if (spawned.spawned_at && Date.now() - Date.parse(spawned.spawned_at) < STARTING_MS) {
      writer.db.exec("COMMIT");
      return "starting";
    }
    const at = new Date().toISOString();
    writer.db.prepare("UPDATE background SET spawned_at=? WHERE id=1").run(at);
    writer.db.exec("COMMIT");
    return at;
  } catch (error) {
    try { writer.db.exec("ROLLBACK"); } catch { /* closed */ }
    throw error;
  }
}

function releaseClaim(writer: RecordWriter, at: string): void {
  try { writer.db.prepare("UPDATE background SET spawned_at=NULL WHERE id=1 AND spawned_at=?").run(at); }
  catch { /* the next start waits out this short claim */ }
}

export function launchBackground(writer: RecordWriter, options: EnsureOptions, settings: BackgroundSettings, claimedAt?: string): EnsureResult {
  const entry = cliEntryPath(options.entry ?? process.argv[1]);
  if (!entry || !mayStartHelper(writer, options.env)) {
    if (claimedAt) releaseClaim(writer, claimedAt);
    return { started: false, reason: entry ? "disabled" : "no-entry" };
  }
  let at = claimedAt;
  if (!at) {
    const claimed = claimSpawnSlot(writer);
    if (claimed === "starting") return { started: false, reason: "starting" };
    at = claimed;
  }
  let logFd: number | undefined;
  try {
    logFd = openLog(writer.location.home);
    // The RSS cap can be lower than this floor. The worker still stops as soon as it is over that cap.
    const heapMb = Math.max(settings.memoryMb, HEAP_FLOOR_MB);
    const child = spawn(process.execPath, [`--max-old-space-size=${heapMb}`, entry, ...launchArgs(options.args, writer.location.home)], {
      detached: true, windowsHide: true, stdio: ["ignore", logFd, logFd],
      // Never the folder `mex` ran in: on Windows a process's working folder can't be deleted or renamed.
      cwd: writer.location.home,
      env: launchEnvironment(options),
    });
    child.on("error", () => { /* reported through the lease never appearing */ });
    child.unref();
    if (!child.pid) { releaseClaim(writer, at); return { started: false, reason: "failed" }; }
    writer.db.prepare("UPDATE background SET spawned_at=? WHERE id=1 AND spawned_at=?").run(new Date().toISOString(), at);
    return { started: true, pid: child.pid };
  } catch {
    releaseClaim(writer, at);
    return { started: false, reason: "failed" };
  } finally { if (logFd !== undefined) try { closeSync(logFd); } catch { /* already closed */ } }
}
