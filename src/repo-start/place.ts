import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { markGitPatient, markGitSpent } from "../git-run.js";
import { gitRefusedLongPath, withGitCheckout } from "../record/git-checkout.js";
import { absolutePath, gitFatalLine, realPath } from "../record/project.js";
export { displayPath } from "../record/project.js";

/**
 * Where `mex` runs. Only read-only, bounded git commands; nothing is created.
 *
 * - `git`: inside a work tree. `root` is its top level, `excludeFile` the
 *   repository's shared `info/exclude` (the same file for every worktree), and
 *   `commonDir` the `.git` folder every worktree shares.
 * - `folder`: git ran and said this is not a work tree, or git is not installed.
 *   Turning it on needs a question (a later step).
 * - `unanswered`: git did not answer (too slow, stopped, or it failed to start).
 *   One longer look, then stop. Nothing is turned on or off.
 * - `git-error`: git ran and refused for some other reason, such as dubious
 *   ownership. Running again will not help until that is fixed, so there is
 *   no longer look. Nothing is turned on or off.
 * - `path-too-long`: git refused because the checkout path is past the Windows
 *   limit. Nothing is turned on or off, and there is no longer look.
 * - `refused`: the home folder, a folder above it, or a drive root. Hooks fire
 *   in every session below such a folder, so MEX never turns on there.
 */
export type Place =
  | { kind: "git"; root: string; excludeFile: string; shallow: boolean; commonDir: string }
  | { kind: "folder"; root: string }
  | { kind: "unanswered"; root: string }
  | { kind: "git-error"; root: string; detail: string }
  | { kind: "path-too-long"; root: string; length: number }
  | { kind: "refused"; root: string; reason: "home" | "above-home" | "drive-root" };

/** What to print when git exited with its own error. `detail` is git's line, unchanged. */
export function gitRefusedLine(detail: string, didNot: string, next: string): string {
  return `Git said "${detail}". MEX didn't ${didNot}. Fix that, then ${next}.`;
}

/** `timeoutMs` is the bound for this attempt. Fakes may ignore it. */
export type PlaceGit = (directory: string, args: string[], timeoutMs?: number) => string;

const QUICK_MS = 1500;
/** A loaded machine can miss the short bound for a real repo. One longer look, then stop. */
const RETRY_MS = 10_000;
const REV_PARSE = ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-path", "info/exclude", "--is-shallow-repository", "--git-common-dir"];

const runGit: PlaceGit = (directory, args, timeoutMs = QUICK_MS) => withGitCheckout(directory, (checkout) =>
  checkout.rewrite(execFileSync("git", ["-C", checkout.path, ...args], {
    encoding: "utf8", timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  })).trim());

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  return Buffer.isBuffer(value) ? value.toString("utf8") : "";
}

/**
 * Git said this is not a work tree, or there is no git program.
 * A missing program is a folder: `mex --folder` must still turn a notes folder on.
 * A timeout, a signal, or a failed start leaves the place unanswered.
 * Any other exit is git's own error: quote it, and do not look again.
 */
function folderFailure(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException & { status?: number | null; signal?: NodeJS.Signals | null; stderr?: unknown; stdout?: unknown };
  if (err.code === "ETIMEDOUT" || err.signal) return false;
  if (err.code === "ENOENT" && typeof err.status !== "number") return true;
  if (typeof err.status !== "number") return false;
  if (/not a git repository|must be run in a work tree/i.test(textOf(err.stderr))) return true;
  return /^false(?:\r?\n|$)/.test(textOf(err.stdout));
}

/**
 * Git exited and the failure is not "this is not a work tree".
 * Undefined when git did not answer, so the caller may look once more.
 */
function answeredGitError(error: unknown): string | undefined {
  const err = error as NodeJS.ErrnoException & { status?: number | null; signal?: NodeJS.Signals | null; stderr?: unknown };
  if (err.code === "ETIMEDOUT" || err.signal || typeof err.status !== "number") return undefined;
  return gitFatalLine(textOf(err.stderr));
}

function within(base: string, path: string): boolean {
  const rel = relative(base, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The home folder, any folder above it, or a filesystem root. */
export function refusedReason(path: string, home: string): "home" | "above-home" | "drive-root" | undefined {
  if (dirname(path) === path) return "drive-root";
  if (path === home) return "home";
  if (within(path, home)) return "above-home";
  return undefined;
}

function workTree(start: string, output: string): { root: string; excludeFile: string; shallow: boolean; commonDir: string } | undefined {
  // One git process for every answer: each start costs tens of milliseconds on Windows.
  // Outside a work tree (a bare repository, inside .git) --show-toplevel fails, and so does the call.
  const [inside, top, exclude, isShallow, common] = output.split(/\r?\n/u);
  if (inside !== "true" || !top || !exclude || !common) return undefined;
  return {
    root: realPath(top),
    // Both relative to the directory git ran in. Spelled like `root` (Windows paths are compared
    // lowercased), so every worktree names the same exclude file.
    excludeFile: absolutePath(resolve(start, exclude)),
    commonDir: absolutePath(resolve(start, common)),
    shallow: isShallow === "true",
  };
}

export function classifyPlace(directory: string = process.cwd(), options: { git?: PlaceGit; home?: string; attempts?: number; rememberPace?: boolean } = {}): Place {
  const git = options.git ?? runGit;
  const start = realPath(directory);
  let home: string;
  try { home = realPath(options.home ?? homedir()); } catch { home = resolve(options.home ?? homedir()); }
  const blocked = refusedReason(start, home);
  if (blocked) return { kind: "refused", root: start, reason: blocked };
  // The header takes one short look. Setup retries once when git does not answer.
  const attempts = Math.max(1, options.attempts ?? 2);
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const found = workTree(start, git(start, REV_PARSE, attempt === 0 ? QUICK_MS : RETRY_MS));
      if (attempt > 0 && options.rememberPace !== false) markGitPatient();
      if (!found) return { kind: "folder", root: start };
      const reason = refusedReason(found.root, home);
      if (reason) return { kind: "refused", root: found.root, reason };
      return { kind: "git", ...found };
    } catch (error) {
      if (gitRefusedLongPath(textOf((error as { stderr?: unknown }).stderr))) {
        return { kind: "path-too-long", root: start, length: start.length };
      }
      if (folderFailure(error)) return { kind: "folder", root: start };
      const detail = answeredGitError(error);
      // An answered refusal will fail the same way on a longer look.
      if (detail !== undefined) return { kind: "git-error", root: start, detail };
    }
  }
  // The longer look was used and git still did not answer. Later cheap reads should not each wait it out.
  if (attempts > 1 && options.rememberPace !== false) markGitSpent();
  return { kind: "unanswered", root: start };
}
