import { execFileSync, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

/** What a pid is, for a stop that must not signal a process it cannot name. */
export interface ProcessIdentity {
  kind: "gone" | "mex" | "other" | "unknown";
  /** The executable name, short enough to show. Never a full path. */
  name?: string;
  /** Set when the process still looks alive but its command could not be read. */
  reason?: "timeout" | "unreadable";
}

export type CommandLookup =
  | { status: "ok"; command: string }
  | { status: "gone" }
  | { status: "timeout" }
  | { status: "unreadable" };

export interface ProcessLookup {
  alive?(pid: number): boolean;
  read?(pid: number): Promise<CommandLookup>;
}

const LOOKUP_MS = 5_000;
const TREE_LIMIT = 50;

/**
 * MEX's own helper (`__background`), the code-map worker, or this install's CLI.
 * A recorded pid whose command is none of these has been reused.
 */
export function isMexCommand(command: string): boolean {
  const text = command.replaceAll("\0", " ");
  if (text.includes("__background")) return true;
  // The script name, not a folder that merely contains those letters.
  if (/(?:^|[\s\\/])graph-candidate(?:\.js)?(?:"|'|\s|$)/u.test(text) && /(?:^|[\s\\/"])node(?:\.exe)?(?:"|'|\s|$)/iu.test(text)) return true;
  const entry = process.argv[1];
  return !!entry && text.toLowerCase().includes(entry.toLowerCase());
}

/** The program name only. A quoted path may contain spaces; the folder is never shown. */
function displayName(command: string): string {
  const trimmed = command.trim();
  let token = "";
  if (trimmed.startsWith("\"")) {
    const end = trimmed.indexOf("\"", 1);
    token = end > 1 ? trimmed.slice(1, end) : trimmed.slice(1);
  } else token = trimmed.split(/\s/u)[0] ?? "";
  const base = token.split(/[\\/]/u).pop() ?? token;
  return base.slice(0, 60) || "unknown";
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: no such process. EPERM: it exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Name a pid, or say it is gone. A slow lookup is not proof the process is still
 * the one that was recorded: when it has exited by the time the lookup finishes,
 * the result is gone.
 */
export async function identifyProcess(pid: number, lookup: ProcessLookup = {}): Promise<ProcessIdentity> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { kind: "gone" };
  const alive = lookup.alive ?? processIsAlive;
  const read = lookup.read ?? ((target: number) => readCommand(target, LOOKUP_MS));
  if (!alive(pid)) return { kind: "gone" };
  let looked: CommandLookup;
  try {
    looked = await read(pid);
  } catch {
    return alive(pid) ? { kind: "unknown", reason: "unreadable" } : { kind: "gone" };
  }
  // Exited during the lookup, including when the first probe still said alive.
  if (!alive(pid) || looked.status === "gone") return { kind: "gone" };
  if (looked.status === "timeout") return { kind: "unknown", reason: "timeout" };
  if (looked.status !== "ok" || !looked.command.trim()) return { kind: "unknown", reason: "unreadable" };
  const name = displayName(looked.command);
  return isMexCommand(looked.command) ? { kind: "mex", name } : { kind: "other", name };
}

function readCommand(pid: number, timeoutMs: number): Promise<CommandLookup> {
  if (process.platform === "linux") return Promise.resolve(linuxCommand(pid));
  if (process.platform === "win32") {
    const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${Math.trunc(pid)}' -ErrorAction SilentlyContinue; if ($null -eq $p) { 'GONE' } else { $p.CommandLine }`;
    return runCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], timeoutMs);
  }
  return runCommand("ps", ["-p", String(pid), "-o", "args="], timeoutMs);
}

/** A zombie is not holding files. An empty cmdline is not a name. */
function linuxCommand(pid: number): CommandLookup {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    if (state === "Z") return { status: "gone" };
    const command = readFileSync(`/proc/${pid}/cmdline`).toString("utf8").replaceAll("\0", " ").trim();
    return command ? { status: "ok", command } : { status: "unreadable" };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { status: "gone" } : { status: "unreadable" };
  }
}

function runCommand(command: string, args: readonly string[], timeoutMs: number): Promise<CommandLookup> {
  return new Promise(resolve => {
    let output = "";
    let timedOut = false;
    let settled = false;
    const finish = (result: CommandLookup) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(command, args, {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        env: { ...process.env, LC_ALL: "C" },
      });
    } catch {
      finish({ status: "unreadable" });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (output.length < 8_192) output += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish({ status: "unreadable" });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) { finish({ status: "timeout" }); return; }
      const text = output.trim();
      if (text === "GONE" || (code !== 0 && !text)) { finish({ status: "gone" }); return; }
      finish(text ? { status: "ok", command: text } : { status: "unreadable" });
    });
  });
}

/**
 * Stop pid and the jobs it started. On Windows, killing the parent leaves the
 * code-map worker running, so the tree goes together. A process that is already
 * gone is success.
 */
export function endProcessTree(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: LOOKUP_MS, windowsHide: true, stdio: "ignore" });
      return;
    } catch (error) {
      const status = (error as { status?: number | null }).status;
      if (status === 128) return;
      try { process.kill(pid, "SIGKILL"); return; }
      catch (killError) {
        if ((killError as NodeJS.ErrnoException).code === "ESRCH") return;
        throw killError;
      }
    }
  }
  for (const child of descendants(pid)) {
    if (child <= 1 || child === process.pid) continue;
    try { process.kill(child, "SIGKILL"); } catch { /* already gone */ }
  }
  try { process.kill(-pid, "SIGKILL"); }
  catch {
    try { process.kill(pid, "SIGKILL"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
}

function descendants(parent: number): number[] {
  const children = parentMap();
  if (!children) return [];
  const out: number[] = [];
  const seen = new Set<number>([parent]);
  const walk = (pid: number) => {
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child) || out.length >= TREE_LIMIT) continue;
      seen.add(child);
      walk(child);
      out.push(child);
    }
  };
  walk(parent);
  return out;
}

function parentMap(): Map<number, number[]> | undefined {
  if (process.platform === "linux") {
    const map = new Map<number, number[]>();
    let entries: string[];
    try { entries = readdirSync("/proc"); } catch { return map; }
    for (const entry of entries) {
      if (!/^\d+$/u.test(entry)) continue;
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const parent = Number(fields[1]);
        const pid = Number(entry);
        map.set(parent, [...map.get(parent) ?? [], pid]);
      } catch { /* exited while listing */ }
    }
    return map;
  }
  try {
    const output = execFileSync("ps", ["-ax", "-o", "pid=,ppid="], {
      encoding: "utf8", timeout: 2_000, maxBuffer: 1 << 20, windowsHide: true,
    });
    const map = new Map<number, number[]>();
    for (const line of output.split(/\n/u)) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const parent = Number(match[2]);
      map.set(parent, [...map.get(parent) ?? [], pid]);
    }
    return map;
  } catch {
    return undefined;
  }
}
