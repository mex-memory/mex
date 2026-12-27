import { cliEntryPath } from "../hooks/shim/launcher.js";
import type { RecordWriter } from "./index.js";
import { ownerPid } from "./owner.js";
import { commandMatchesHome, commandProgramName, endProcessTree, identifyProcess, listProcessCommands, type ProcessIdentity, type ProcessList } from "./process-identity.js";

export type { ProcessIdentity } from "./process-identity.js";

export function backgroundUninstalled(record: Pick<RecordWriter, "setting">): boolean {
  return record.setting("background", "uninstalled") === "true";
}

export interface BackgroundProcess {
  signal(pid: number, signal: 0 | "SIGKILL"): void;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Tests name the pid. Production reads the command line. */
  identify?(pid: number): Promise<ProcessIdentity>;
  /** Kill this pid and the jobs it started. Tests record the signal instead. */
  stopTree?(pid: number): void;
  /** Every process command line, once. Absent in tests that only name the recorded pid. */
  listOwned?(): Promise<ProcessList>;
}

const localProcess: BackgroundProcess = {
  signal: (pid, signal) => { process.kill(pid, signal); },
  now: () => performance.now(),
  sleep: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  identify: (pid) => identifyProcess(pid),
  stopTree: (pid) => endProcessTree(pid),
  listOwned: () => listProcessCommands(),
};

const GRACE_MS = 3_000;
const KILL_WAIT_MS = 2_000;
const POLL_MS = 50;

interface Held { owner: string; pid: number | null; heartbeat_at: string | null }
interface NamedPid { pid: number; name?: string }

/** Disable admission, then wait for MEX's own helper and jobs to exit before any file is restored. */
export async function stopBackground(writer: RecordWriter, maxLeaseAgeMs: number,
  child: BackgroundProcess = localProcess): Promise<string | undefined> {
  // One list, before any change. A slow list is not proof that no helper is running.
  const listed = child.listOwned ? await child.listOwned() : undefined;
  if (listed && !listed.ok) return listRefusal(listed.reason);

  const held = readHeld(writer);
  const jobs = jobPids(writer, held?.pid ?? null);
  // One bound for every lookup: a slow check must not run once per process.
  const [heldIdentity, jobLooks] = await Promise.all([
    held?.pid && held.pid !== process.pid ? identifyPid(child, held.pid) : undefined,
    Promise.all(jobs.map(async (pid) => ({ pid, identity: await identifyPid(child, pid) }))),
  ]);

  // Decide before writing. A refusal leaves the flag unset and every file as it was.
  if (held?.pid && held.pid !== process.pid && heldIdentity?.kind === "unknown" && !recent(held.heartbeat_at, maxLeaseAgeMs)) {
    return refusal(held.pid, heldIdentity);
  }
  for (const job of jobLooks) {
    if (job.identity.kind === "unknown") return refusal(job.pid, job.identity);
  }

  const stopHeld = !!held?.pid && held.pid !== process.pid && !!heldIdentity
    && (heldIdentity.kind === "mex" || heldIdentity.kind === "unknown");
  const handled = new Set<number>([process.pid, ...(held?.pid ? [held.pid] : []), ...jobs]);
  const entry = cliEntryPath() ?? "";
  for (const row of listed?.ok ? listed.processes : []) {
    if (handled.has(row.pid) || row.pid === process.pid || row.pid <= 1) continue;
    if (!commandMatchesHome(row.command, entry, writer.location.home)) continue;
    const message = await killListed(child, row.pid, commandProgramName(row.command));
    if (message) return message;
  }
  if (stopHeld && held?.pid) {
    const message = await stopOwned(writer, child, held, heldIdentity?.name);
    if (message) return message;
  } else {
    markUninstalled(writer);
    if (held) {
      clearLease(writer, held.owner, held.pid);
      const taken = leaseFree(writer);
      if (taken) return taken;
    }
  }

  for (const job of jobLooks) {
    if (job.identity.kind !== "mex") continue;
    const message = await killPid(child, { pid: job.pid, name: job.identity.name });
    if (message) return message;
  }
  return;
}

function readHeld(writer: RecordWriter): Held | undefined {
  const row = writer.db.prepare("SELECT owner,pid,heartbeat_at FROM background WHERE id=1").get() as Held | undefined;
  return row?.owner ? row : undefined;
}

function recent(heartbeat: string | null, maxLeaseAgeMs: number): boolean {
  const at = Date.parse(String(heartbeat));
  return Number.isFinite(at) && Math.abs(Date.now() - at) < maxLeaseAgeMs + GRACE_MS;
}

function jobPids(writer: RecordWriter, skip: number | null): number[] {
  const rows = writer.db.prepare("SELECT owner FROM jobs WHERE state='running' AND owner IS NOT NULL").all() as Array<{ owner: string }>;
  const pids: number[] = [];
  for (const row of rows) {
    const pid = ownerPid(row.owner);
    if (!pid || pid === skip || pid === process.pid || pids.includes(pid)) continue;
    pids.push(pid);
  }
  return pids;
}

async function identifyPid(child: BackgroundProcess, pid: number): Promise<ProcessIdentity> {
  if (child.identify) {
    try { return await child.identify(pid); }
    catch { return { kind: "unknown", reason: "unreadable" }; }
  }
  // A test double that only answers signal 0: alive is unnamed, ESRCH is gone.
  try { child.signal(pid, 0); return { kind: "unknown" }; }
  catch (error) {
    const code = errorCode(error);
    if (code === "ESRCH") return { kind: "gone" };
    if (code === "EPERM") return { kind: "unknown", reason: "unreadable" };
    throw error;
  }
}

function markUninstalled(writer: RecordWriter): void {
  writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES('background','uninstalled','true')").run();
}

function clearLease(writer: RecordWriter, owner: string, pid: number | null): void {
  if (pid === null) {
    writer.db.prepare(`UPDATE background SET owner=NULL,pid=NULL,heartbeat_at=NULL,request=NULL,spawned_at=NULL
      WHERE id=1 AND owner=? AND pid IS NULL`).run(owner);
    return;
  }
  writer.db.prepare(`UPDATE background SET owner=NULL,pid=NULL,heartbeat_at=NULL,request=NULL,spawned_at=NULL
    WHERE id=1 AND owner=? AND pid=?`).run(owner, pid);
}

function leaseFree(writer: RecordWriter): string | undefined {
  const row = writer.db.prepare("SELECT owner FROM background WHERE id=1").get() as { owner: string | null } | undefined;
  return row?.owner == null ? undefined : "Another background process started while MEX was stopping the first one. Run mex uninstall again.";
}

/** Ask the recorded helper to leave, then stop it if it is still the process we named. */
async function stopOwned(writer: RecordWriter, child: BackgroundProcess, held: Held, name?: string): Promise<string | undefined> {
  const pid = held.pid!;
  const requested = requestExit(writer, held.owner);
  // The row moved on. Do not signal whatever holds it now.
  if (requested && requested.pid !== pid) return leaseFree(writer);
  try {
    if (!await waitGone(child, pid, GRACE_MS)) {
      if (child.identify) {
        const again = await identifyPid(child, pid);
        // Exited, or the pid was reused, during the wait. Killing it would hit the wrong process.
        if (again.kind === "gone" || again.kind === "other") {
          clearLease(writer, held.owner, pid);
          return leaseFree(writer);
        }
        name = again.name ?? name;
      }
      const stopped = await forceStop(child, pid, name);
      if (stopped) return stopped;
    }
  } catch {
    return `MEX couldn't stop process ${pid}. Check permissions and retry uninstall.`;
  }
  clearLease(writer, held.owner, pid);
  return leaseFree(writer);
}

async function killPid(child: BackgroundProcess, target: NamedPid): Promise<string | undefined> {
  try {
    if (await waitGone(child, target.pid, GRACE_MS)) return;
    if (child.identify) {
      const again = await identifyPid(child, target.pid);
      if (again.kind === "gone" || again.kind === "other") return;
      target = { pid: target.pid, name: again.name ?? target.name };
    }
    return await forceStop(child, target.pid, target.name);
  } catch {
    return `MEX couldn't stop process ${target.pid}. Check permissions and retry uninstall.`;
  }
}

async function forceStop(child: BackgroundProcess, pid: number, name?: string): Promise<string | undefined> {
  try { treeStop(child, pid); }
  catch (error) {
    if (errorCode(error) !== "ESRCH") return `MEX couldn't stop process ${pid}. Check permissions and retry uninstall.`;
  }
  if (await waitGone(child, pid, KILL_WAIT_MS)) return;
  const who = name ? `, ${name}` : "";
  return `MEX's background process is still running (process ${pid}${who}). End it, then run mex uninstall again.`;
}

function treeStop(child: BackgroundProcess, pid: number): void {
  if (child.stopTree) child.stopTree(pid);
  else child.signal(pid, "SIGKILL");
}

function waitGone(child: BackgroundProcess, pid: number, ms: number): Promise<boolean> {
  const gone = () => {
    try { child.signal(pid, 0); return false; }
    catch (error) {
      const code = errorCode(error);
      if (code === "ESRCH") return true;
      if (code === "EPERM") return false;
      throw error;
    }
  };
  return (async () => {
    const deadline = child.now() + ms;
    while (!gone()) {
      const left = deadline - child.now();
      if (left <= 0) return false;
      await child.sleep(Math.min(POLL_MS, left));
    }
    return true;
  })();
}

function requestExit(writer: RecordWriter, owner: string): Held | undefined {
  // The flag and the exit request commit together. A different owner is left untouched.
  writer.db.exec("BEGIN IMMEDIATE");
  try {
    writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES('background','uninstalled','true')").run();
    const row = writer.db.prepare(`UPDATE background SET request='exit' WHERE id=1 AND owner=?
      RETURNING owner,pid,heartbeat_at`).get(owner) as Held | undefined;
    writer.db.exec("COMMIT");
    return row;
  } catch (error) {
    writer.db.exec("ROLLBACK");
    throw error;
  }
}

async function killListed(child: BackgroundProcess, pid: number, name: string): Promise<string | undefined> {
  try {
    if (await waitGone(child, pid, 0)) return;
    return await forceStop(child, pid, name);
  } catch {
    return `MEX couldn't stop process ${pid}. Check permissions and retry uninstall.`;
  }
}

function listRefusal(reason: "timeout" | "unreadable"): string {
  if (reason === "timeout") {
    return "MEX couldn't list background processes (the check took too long). Stop them if they are still running, then run mex uninstall again.";
  }
  return "MEX couldn't list background processes. Stop them if they are still running, then run mex uninstall again.";
}

function refusal(pid: number, identity: ProcessIdentity): string {
  if (identity.reason === "timeout") {
    return `MEX couldn't check process ${pid} (the check took too long). Stop that process if it is MEX, then run mex uninstall again.`;
  }
  const name = identity.name ? ` (${identity.name})` : "";
  return `Process ${pid}${name} is still running, and MEX couldn't confirm it is the background process. Stop that process if it is MEX, then run mex uninstall again.`;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}
