import { execFileSync } from "node:child_process";
import { gitRefusedLongPath, longPathGitArgs, longPathLimitSentence, openGitCheckout } from "./record/git-checkout.js";

/**
 * How long a cheap git read may take before it counts as unanswered.
 * A loaded machine can miss this for a real repository; the patient mode looks once more.
 */
export const QUICK_MS = 1_500;
/** The one longer look. Not a ceiling for a history walk, which is not restarted. */
export const PATIENT_MS = 10_000;

export type GitCause = "timeout" | "signal" | "start";

export interface GitOk { kind: "ok"; status: 0; stdout: string; stderr: string }
export interface GitExit { kind: "exit"; status: number; stdout: string; stderr: string }
/** Git is not installed. Callers that only ask "is this tracked?" may treat that as no. */
export interface GitMissing { kind: "missing"; stderr: string }
export interface GitUnanswered { kind: "unanswered"; cause: GitCause; stderr: string }
export type GitResult = GitOk | GitExit | GitMissing | GitUnanswered;

export interface RunGitOptions {
  args: string[];
  cwd?: string;
  input?: string;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
  /**
   * `patient` (default): a short look, then one longer look when git does not answer.
   * A command that changes state always gets a single look, whatever the mode (see `gitReadsOnly`).
   * `once`: a single look at `timeoutMs`. Use this for a command that must not be started twice.
   */
  mode?: "patient" | "once";
  /** Bound for `once` and for a write; ignored by a `patient` read. Defaults to `PATIENT_MS`. */
  timeoutMs?: number;
}

/**
 * Shared across one process. `patient` means a longer look already succeeded, so the next
 * cheap read starts there and returns when git returns. `spent` means a longer look still
 * did not answer. The next cheap read gets one look at that same long ceiling, not another
 * short one: a git that is only slow still answers, and a hang is not started twice.
 */
type Pace = "quick" | "patient" | "spent";
let pace: Pace = "quick";

/** Tests start from a process that has not learned anything about git. */
export function resetGitPace(): void { pace = "quick"; }
/** A caller outside this helper (the place check, the project id) already saw a slow answer. */
export function markGitPatient(): void { if (pace === "quick") pace = "patient"; }
/** A caller already used its longer look and git still did not answer. */
export function markGitSpent(): void { pace = "spent"; }

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  return Buffer.isBuffer(value) ? value.toString("utf8") : "";
}

function fatalLine(stderr: string): string {
  const lines = stderr.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0);
  return lines.find(line => /^fatal:/i.test(line)) ?? lines[0] ?? "Git exited with an error.";
}

/** What to print when git did not answer. `didNot` is the action that was skipped. */
export function gitSlowSentence(didNot: string): string {
  return `Git didn't finish, so MEX didn't ${didNot}. Run this again.`;
}

/** What to print when the git program is not there. Distinct from a slow git. */
export function gitMissingSentence(didNot: string): string {
  return `Git isn't available, so MEX didn't ${didNot}. Install Git, then run this again.`;
}

/** What to print when git exited with its own error. The line is git's, unchanged. */
export function gitRefusedSentence(stderr: string, didNot: string): string {
  return `Git said "${fatalLine(stderr)}". MEX didn't ${didNot}. Fix that, then run this again.`;
}

/** The sentence for a result that is not a complete answer. An `ok` result has no sentence. */
export function gitMissSentence(result: GitResult, didNot: string): string {
  if (result.kind === "missing") return gitMissingSentence(didNot);
  if (result.kind === "exit" && gitRefusedLongPath(result.stderr)) return longPathLimitSentence(0);
  if (result.kind === "exit") return gitRefusedSentence(result.stderr, didNot);
  return gitSlowSentence(didNot);
}

/** The same classification `runGit` uses, for a git that was started without `runGit`. */
export function classifyGitError(error: unknown): GitResult {
  return classify(error);
}

function classify(error: unknown): GitResult {
  const err = error as NodeJS.ErrnoException & { status?: number | null; signal?: NodeJS.Signals | null; stderr?: unknown; stdout?: unknown };
  const stderr = textOf(err.stderr);
  const stdout = textOf(err.stdout);
  // Output that does not fit is an answer we refuse to guess past. Looking again will not shrink it.
  if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return { kind: "exit", status: typeof err.status === "number" ? err.status : -1, stdout, stderr: stderr || "fatal: git output was too large to read." };
  }
  // execFileSync puts the exit code in `status`. The async execFile puts it in `code` and leaves `status` unset.
  const status = typeof err.status === "number" ? err.status : typeof err.code === "number" ? err.code : undefined;
  if (err.code === "ETIMEDOUT") return { kind: "unanswered", cause: "timeout", stderr };
  if (err.signal) return { kind: "unanswered", cause: "signal", stderr };
  if (err.code === "ENOENT" && status === undefined) return { kind: "missing", stderr };
  if (status === undefined) return { kind: "unanswered", cause: "start", stderr };
  if (status === 0) return { kind: "ok", status: 0, stdout, stderr };
  return { kind: "exit", status, stdout, stderr };
}

function once(options: RunGitOptions, timeoutMs: number): GitResult {
  const target = gitTarget(options);
  // A short path, and every path on Linux and macOS, is used as given.
  // Git for Windows cannot enter a folder past 260 characters, so that
  // checkout is reached through a short junction and the real path is put back.
  if (!target || process.platform !== "win32" || target.dir.length < 260) return runOnce(options, timeoutMs);
  const checkout = openGitCheckout(target.dir);
  let args = options.args.slice();
  let cwd = options.cwd;
  if (target.argIndex !== undefined) {
    args[target.argIndex] = checkout.path;
  } else {
    // The junction is only a -C argument. Git for Windows rejects it as the process folder.
    args = ["-C", checkout.path, ...args];
  }
  if (cwd && cwd.length >= 260) cwd = undefined;
  args = [...longPathGitArgs(target.dir, checkout.path), ...args];
  try {
    return rewriteResult(runOnce({ ...options, args, cwd }, timeoutMs), checkout.rewrite);
  } finally {
    checkout.close();
  }
}

/** The directory git will enter: an explicit -C, otherwise the process folder. */
function gitTarget(options: RunGitOptions): { dir: string; argIndex?: number } | undefined {
  for (let i = 0; i < options.args.length - 1; i++) {
    if (options.args[i] === "-C" && options.args[i + 1]) return { dir: options.args[i + 1]!, argIndex: i + 1 };
  }
  if (options.cwd) return { dir: options.cwd };
  return undefined;
}

function rewriteResult(result: GitResult, rewrite: (text: string) => string): GitResult {
  if (result.kind === "ok" || result.kind === "exit") {
    return { ...result, stdout: rewrite(result.stdout), stderr: rewrite(result.stderr) };
  }
  if (result.kind === "missing" || result.kind === "unanswered") return { ...result, stderr: rewrite(result.stderr) };
  return result;
}

function runOnce(options: RunGitOptions, timeoutMs: number): GitResult {
  try {
    const stdout = execFileSync("git", options.args, {
      cwd: options.cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: options.maxBuffer ?? 1024 * 1024,
      windowsHide: true,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.input === undefined ? {} : { input: options.input }),
    });
    return { kind: "ok", status: 0, stdout, stderr: "" };
  } catch (error) {
    return classify(error);
  }
}

/** Git's own options before the subcommand that take the next argument as their value. */
const VALUED_GLOBALS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--exec-path"]);

/** Subcommands that only read: running one twice can't change the repository. */
const READ_ONLY = new Set([
  "rev-parse", "symbolic-ref", "ls-files", "ls-tree", "cat-file", "log", "show", "diff", "diff-tree", "diff-index",
  "diff-files", "status", "check-ignore", "check-attr", "var", "rev-list", "merge-base", "for-each-ref", "show-ref",
  "grep", "blame", "describe", "name-rev", "count-objects", "ls-remote", "version",
]);

function subcommand(args: readonly string[]): { name: string; rest: readonly string[] } | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) return { name: arg, rest: args.slice(i + 1) };
    if (VALUED_GLOBALS.has(arg)) i++;
  }
  return undefined;
}

/**
 * Whether running these arguments a second time is safe. A command that changes
 * state (a branch, a worktree, a commit, a push) may have finished its change
 * before it was killed, so a second run fails or does it twice. Anything not
 * known to be a read counts as a write.
 */
export function gitReadsOnly(args: readonly string[]): boolean {
  const command = subcommand(args);
  if (!command) return false;
  const { name, rest } = command;
  if (READ_ONLY.has(name)) {
    // `symbolic-ref <name> <ref>` sets it; `symbolic-ref -d` deletes it.
    if (name === "symbolic-ref") return !rest.some(arg => arg === "-d" || arg === "--delete") && rest.filter(arg => !arg.startsWith("-")).length <= 1;
    return true;
  }
  if (name === "hash-object") return !rest.includes("-w");
  if (name === "worktree") return rest[0] === "list";
  if (name === "remote") return rest.length === 0 || rest[0] === "-v" || rest[0] === "get-url" || rest[0] === "show";
  if (name === "config") return rest.some(arg => ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(arg));
  return false;
}

/**
 * Run git and say whether it answered. A timeout, a killed process, or a failed start is
 * `unanswered` — never a stand-in for "not tracked", "not a repo", or an empty result.
 * Only a read gets the second look: a write that did not answer is never started again.
 */
export function runGit(options: RunGitOptions): GitResult {
  if ((options.mode ?? "patient") === "once") return once(options, options.timeoutMs ?? PATIENT_MS);
  // One look at the long ceiling. A slow write still finishes; a hung one is reported, not repeated.
  if (!gitReadsOnly(options.args)) return once(options, options.timeoutMs ?? PATIENT_MS);
  if (pace === "spent") {
    // One look, long enough for a slow git. A hang costs this once and is not started again.
    const result = once(options, PATIENT_MS);
    if (result.kind !== "unanswered") pace = "patient";
    return result;
  }
  const firstMs = pace === "patient" ? PATIENT_MS : QUICK_MS;
  const first = once(options, firstMs);
  if (first.kind !== "unanswered") return first;
  if (firstMs === PATIENT_MS) {
    pace = "spent";
    return first;
  }
  const second = once(options, PATIENT_MS);
  if (second.kind === "unanswered") {
    pace = "spent";
    return second;
  }
  pace = "patient";
  return second;
}
