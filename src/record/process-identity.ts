import { execFileSync, spawn } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** What a pid is, for a stop that must not signal a process it cannot name. */
export interface ProcessIdentity {
  kind: "gone" | "mex" | "other" | "unknown";
  /** The executable name, short enough to show. Never a full path. */
  name?: string;
  /** Set when the process still looks alive but its command could not be read. */
  reason?: "timeout" | "unreadable";
}

export type CommandLookup =
  | { status: "ok"; command: string; image?: string }
  | { status: "gone" }
  | { status: "timeout" }
  | { status: "unreadable" };

export interface ProcessLookup {
  alive?(pid: number): boolean;
  read?(pid: number): Promise<CommandLookup>;
}

export const LOOKUP_MS = 5_000;
// The machine list starts PowerShell and reads every process. A cold start on
// a small Windows runner does not finish inside one pid lookup, and uninstall
// then stops before it restores anything. One pid lookup stays at LOOKUP_MS.
export const PROCESS_LIST_MS = 30_000;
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

function readCommand(pid: number, timeoutMs: number, verifyImage = false): Promise<CommandLookup> {
  if (process.platform === "linux") return Promise.resolve(linuxCommand(pid, verifyImage));
  if (process.platform === "win32") {
    const fields = verifyImage ? "$p.Name; $p.CommandLine" : "$p.CommandLine";
    const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${Math.trunc(pid)}' -ErrorAction SilentlyContinue; if ($null -eq $p) { 'GONE' } else { ${fields} }`;
    const result = runCommand("powershell.exe", windowsPowerShellArgs(script), timeoutMs);
    if (!verifyImage) return result;
    return result.then(value => {
      if (value.status !== "ok") return value;
      const [image, command] = value.command.split(/\r?\n/u, 2);
      return command ? { status: "ok", image, command } : { status: "unreadable" };
    });
  }
  const command = runCommand("ps", ["-ww", "-p", String(pid), "-o", "args="], timeoutMs);
  if (!verifyImage) return command;
  return Promise.all([command, runCommand("ps", ["-ww", "-p", String(pid), "-o", "comm="], timeoutMs)])
    .then(([args, image]) => {
      if (args.status !== "ok") return args;
      return image.status === "ok" ? { ...args, image: image.command } : image;
    });
}

/** A zombie is not holding files. An empty cmdline is not a name. */
function linuxCommand(pid: number, preserveArgs = false): CommandLookup {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    if (state === "Z") return { status: "gone" };
    const argv = readFileSync(`/proc/${pid}/cmdline`).toString("utf8");
    const command = preserveArgs ? argv : argv.replaceAll("\0", " ").trim();
    const image = preserveArgs ? readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/u, "") : undefined;
    return command ? { status: "ok", command, image } : { status: "unreadable" };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { status: "gone" } : { status: "unreadable" };
  }
}

/** For signaling: prove the Node image and exact helper invocation for this install and home. */
export async function identifyBackgroundHelper(pid: number, home: string, entry: string, timeoutMs: number,
  lookup: ProcessLookup & { platform?: NodeJS.Platform } = {},
): Promise<ProcessIdentity["kind"]> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || !entry) return "unknown";
  const alive = lookup.alive ?? processIsAlive;
  if (!alive(pid)) return "gone";
  const read = lookup.read ?? ((target: number) => readCommand(target, timeoutMs, true));
  let looked: CommandLookup;
  try { looked = await read(pid); }
  catch { return alive(pid) ? "unknown" : "gone"; }
  if (!alive(pid) || looked.status === "gone") return "gone";
  if (looked.status !== "ok" || !looked.command) return "unknown";
  return isBackgroundInvocation(looked, home, entry, lookup.platform ?? process.platform) ? "mex" : "other";
}

function isBackgroundInvocation(looked: Extract<CommandLookup, { status: "ok" }>, home: string, entry: string, platform: NodeJS.Platform): boolean {
  const [, ...args] = commandTokens(looked.command);
  const image = looked.image?.split(/[\\/]/u).pop();
  if (!(platform === "win32" ? /^node\.exe$/iu : /^node$/u).test(image ?? "")) return false;
  const first = /^--max-old-space-size=\d+$/u.test(args[0] ?? "") ? 1 : 0;
  if (args.length === first + 3 && args[first + 1] === "__background"
    && pathKey(args[first]!) === pathKey(entry) && pathKey(args[first + 2]!) === pathKey(home)) return true;
  if (platform !== "darwin") return false;
  // macOS ps flattens argv, including paths containing spaces. Compare the whole invocation.
  for (const node of [process.execPath, "node"]) {
    const prefix = `${node} `;
    if (!looked.command.startsWith(prefix)) continue;
    const invocation = looked.command.slice(prefix.length).replace(/^--max-old-space-size=\d+ /u, "");
    if (invocation === `${entry} __background ${home}`) return true;
  }
  return false;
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
      if (text === "GONE") { finish({ status: "gone" }); return; }
      if (code !== 0) { finish({ status: "unreadable" }); return; }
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

/** Quote-aware argv. A NUL-separated command is already one argument per field. */
export function commandTokens(command: string): string[] {
  if (command.includes("\0")) return command.split("\0").filter((token) => token.length > 0);
  const tokens: string[] = [];
  let current = "";
  let quote: "\"" | "'" | undefined;
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    if (char === "\"" || char === "'") { quote = char; continue; }
    if (char === " " || char === "\t" || char === "\n" || char === "\r") {
      if (current) { tokens.push(current); current = ""; }
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

function pathKey(value: string): string {
  const text = resolve(value);
  return process.platform === "win32" ? text.replaceAll("/", "\\").toLowerCase() : text;
}

/**
 * This install's helper for this home. The home and the CLI path must be whole
 * arguments: a longer path that only begins with the home belongs to someone else.
 * A code-map worker counts only when its path is that install's and the home is named.
 */
export function commandMatchesHome(command: string, entry: string, home: string): boolean {
  if (!entry || !home || !isMexCommand(command)) return false;
  const tokens = new Set(commandTokens(command).map(pathKey));
  if (!tokens.has(pathKey(home))) return false;
  if (tokens.has(pathKey(entry))) return true;
  return tokens.has(pathKey(join(dirname(entry), "graph-candidate.js")));
}

export function commandProgramName(command: string): string {
  return displayName(command);
}

/**
 * Whether pid is this install's helper for home. A lookup that does not answer
 * is unknown: the caller keeps the lease rather than starting a second helper.
 * `read` is for tests. The real lookup is synchronous and only used when a
 * heartbeat has already been quiet for longer than one blocked git read.
 */
export function helperForHome(pid: number, home: string, entry = process.argv[1] ?? "", lookup: { alive?: (pid: number) => boolean; read?: (pid: number) => CommandLookup } = {}): "ours" | "other" | "unknown" | "gone" {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !home) return "gone";
  const alive = lookup.alive ?? processIsAlive;
  if (!alive(pid)) return "gone";
  const read = lookup.read ?? ((target: number) => readCommandSync(target));
  let looked: CommandLookup;
  try { looked = read(pid); }
  catch { return alive(pid) ? "unknown" : "gone"; }
  if (!alive(pid) || looked.status === "gone") return "gone";
  if (looked.status !== "ok" || !looked.command.trim()) return "unknown";
  return commandMatchesHome(looked.command, entry, home) ? "ours" : "other";
}

function readCommandSync(pid: number, timeoutMs = LOOKUP_MS): CommandLookup {
  if (process.platform === "linux") return linuxCommand(pid);
  if (process.platform === "win32") {
    const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${Math.trunc(pid)}' -ErrorAction SilentlyContinue; if ($null -eq $p) { 'GONE' } else { $p.CommandLine }`;
    return runCommandSync("powershell.exe", windowsPowerShellArgs(script), timeoutMs);
  }
  return runCommandSync("ps", ["-p", String(pid), "-o", "args="], timeoutMs);
}

function runCommandSync(command: string, args: readonly string[], timeoutMs: number): CommandLookup {
  try {
    const output = execFileSync(command, args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const text = output.trim();
    if (!text || text === "GONE") return { status: "gone" };
    return { status: "ok", command: text };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { status?: number | null; stdout?: unknown };
    if (err.code === "ETIMEDOUT") return { status: "timeout" };
    const text = typeof err.stdout === "string" ? err.stdout.trim() : "";
    if (text === "GONE" || (typeof err.status === "number" && err.status !== 0 && !text)) return { status: "gone" };
    return { status: "unreadable" };
  }
}

export interface ListedProcess { pid: number; command: string }
export type ProcessList = { ok: true; processes: ListedProcess[] } | { ok: false; reason: "timeout" | "unreadable" };

/** One look at every process command line. A slow or unreadable look is not an empty machine. */
export function listProcessCommands(): Promise<ProcessList> {
  if (process.platform === "linux") return Promise.resolve(linuxProcessList());
  if (process.platform === "win32") return Promise.resolve(listWindowsProcessCommands());
  return Promise.resolve(readPsList());
}

// Read only the two required fields. Buffer the CIM query before emitting rows
// so a provider error cannot turn a partial list into permission to uninstall.
const windowsListScript = `
$ErrorActionPreference = 'Stop'
foreach ($p in (Get-CimInstance Win32_Process -Property ProcessId,CommandLine)) {
  $line = $p.CommandLine
  if ($null -eq $line -or $line -eq '') { continue }
  $bytes = [System.Text.Encoding]::Unicode.GetBytes([string]$line)
  [Console]::WriteLine(('{0} {1}' -f $p.ProcessId, [Convert]::ToBase64String($bytes)))
}`;

function windowsSnapshot(): string {
  return execFileSync("powershell.exe", windowsPowerShellArgs(windowsListScript), {
    encoding: "utf8", timeout: PROCESS_LIST_MS, maxBuffer: 8_000_000, windowsHide: true,
  });
}

export function listWindowsProcessCommands(snapshot = windowsSnapshot): ProcessList {
  // Cold CIM startup can exceed the first deadline on Windows ARM. Discard
  // all output from a failed attempt and retry only a timeout, once.
  for (let attempt = 0; ; attempt++) {
    try {
      return decodeWindowsList(snapshot());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ETIMEDOUT") return { ok: false, reason: "unreadable" };
      if (attempt === 1) return { ok: false, reason: "timeout" };
    }
  }
}

function linuxProcessList(): ProcessList {
  let entries: string[];
  try { entries = readdirSync("/proc"); }
  catch { return { ok: false, reason: "unreadable" }; }
  const processes: ListedProcess[] = [];
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    try {
      const command = readFileSync(`/proc/${entry}/cmdline`);
      if (command.length) processes.push({ pid, command: command.toString("utf8") });
    } catch { /* exited while listing */ }
  }
  return { ok: true, processes };
}

/** Arguments for an inline script. Bypass lets it run where the shell policy is Restricted. */
export function windowsPowerShellArgs(script: string): string[] {
  return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script];
}

function readPsList(): ProcessList {
  try {
    const output = execFileSync("ps", ["-axww", "-o", "pid=,command="], {
      encoding: "utf8", timeout: LOOKUP_MS, maxBuffer: 8_000_000, windowsHide: true,
    });
    return decodePsList(output);
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stdout?: unknown };
    if (err.code === "ETIMEDOUT") return { ok: false, reason: "timeout" };
    const output = typeof err.stdout === "string" ? err.stdout : "";
    if (output.trim()) return decodePsList(output);
    return { ok: false, reason: "unreadable" };
  }
}

function decodeWindowsList(output: string): ProcessList {
  const processes: ListedProcess[] = [];
  for (const line of output.split(/\r?\n/u)) {
    const match = /^(\d+) ([A-Za-z0-9+/=]+)$/u.exec(line.trim());
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    try {
      const command = Buffer.from(match[2]!, "base64").toString("utf16le");
      if (command) processes.push({ pid, command });
    } catch { /* one unreadable line is not the whole list */ }
  }
  // At least the PowerShell process doing the lookup should be visible.
  return processes.length ? { ok: true, processes } : { ok: false, reason: "unreadable" };
}

function decodePsList(output: string): ProcessList {
  const processes: ListedProcess[] = [];
  for (const line of output.split(/\n/u)) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (!match || !match[2]?.trim()) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    processes.push({ pid, command: match[2].trim() });
  }
  return { ok: true, processes };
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
