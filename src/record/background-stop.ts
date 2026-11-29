import type { RecordWriter } from "./index.js";
import { ownerPid } from "./jobs.js";

export function backgroundUninstalled(record: Pick<RecordWriter, "setting">): boolean {
  return record.setting("background", "uninstalled") === "true";
}

export interface BackgroundProcess {
  signal(pid: number, signal: 0 | "SIGKILL"): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

const localProcess: BackgroundProcess = {
  signal: (pid, signal) => { process.kill(pid, signal); },
  now: () => performance.now(),
  sleep: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
};

const GRACE_MS = 3_000;
const KILL_WAIT_MS = 2_000;
const POLL_MS = 50;

/** Disable admission, then wait for the recorded owner to release its lease and exit. */
export async function stopBackground(writer: RecordWriter, maxLeaseAgeMs: number,
  child: BackgroundProcess = localProcess): Promise<string | undefined> {
  const request = requestExit(writer);
  if (!request) return;
  const { owner, pid } = request;
  if (!pid || pid === process.pid || !owner.startsWith("background:") || ownerPid(owner) !== pid) {
    return "The background process has an invalid lease. MEX could not confirm it stopped.";
  }

  const lease = writer.db.prepare("SELECT owner,pid,heartbeat_at FROM background WHERE id=1");
  const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
  const gone = () => {
    try { child.signal(pid, 0); return false; }
    catch (error) {
      if (errorCode(error) === "ESRCH") return true;
      if (errorCode(error) === "EPERM") return false;
      throw error;
    }
  };
  const wait = async (ms: number): Promise<boolean> => {
    const deadline = child.now() + ms;
    while (!gone()) {
      const left = deadline - child.now();
      if (left <= 0) return false;
      await child.sleep(Math.min(POLL_MS, left));
    }
    return true;
  };
  try {
    if (!await wait(GRACE_MS)) {
      const current = lease.get();
      const heartbeat = Date.parse(String(request.heartbeat_at));
      const recent = Number.isFinite(heartbeat) && Math.abs(Date.now() - heartbeat) < maxLeaseAgeMs + GRACE_MS;
      // The grace period may outlast the lease heartbeat. Require the same
      // owner and evidence it was recently active before targeting its PID.
      if (current?.owner !== owner || current.pid !== pid || (!recent && current.heartbeat_at === request.heartbeat_at)) {
        return `Cannot verify the background process (PID ${pid}). Retry uninstall after it exits.`;
      }
      try { child.signal(pid, "SIGKILL"); }
      catch (error) { if (errorCode(error) !== "ESRCH") throw error; }
      if (!await wait(KILL_WAIT_MS)) return `Background process (PID ${pid}) is still running. Retry uninstall after it exits.`;
    }
  } catch {
    return `Cannot stop background process (PID ${pid}). Check permissions and retry uninstall.`;
  }
  writer.db.prepare(`UPDATE background SET owner=NULL,pid=NULL,heartbeat_at=NULL,request=NULL,spawned_at=NULL
    WHERE id=1 AND owner=? AND pid=?`).run(owner, pid);
  return lease.get()?.owner == null ? undefined : "Another background process took the lease. Retry uninstall.";
}

function requestExit(writer: RecordWriter): { owner: string; pid: number | null; heartbeat_at: string | null } | undefined {
  // Capture the owner before the uninstall flag can make it drop the lease.
  writer.db.exec("BEGIN IMMEDIATE");
  try {
    writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES('background','uninstalled','true')").run();
    const row = writer.db.prepare(`UPDATE background SET request='exit' WHERE id=1 AND owner IS NOT NULL
      RETURNING owner,pid,heartbeat_at`).get() as ReturnType<typeof requestExit>;
    writer.db.exec("COMMIT");
    return row;
  } catch (error) {
    writer.db.exec("ROLLBACK");
    throw error;
  }
}
