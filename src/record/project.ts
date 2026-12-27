import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { markGitPatient, markGitSpent } from "../git-run.js";
import { gitRefusedLongPath, longPathLimitSentence, withGitCheckout } from "./git-checkout.js";

export function shortHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
}
export function absolutePath(path: string): string {
  const absolute = resolve(path);
  // Full Unicode lowercasing differs across runtimes and can change a valid filename.
  return process.platform === "win32" ? absolute.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : absolute;
}
export function realPath(path: string): string { return absolutePath(realpathSync.native(path)); }

/**
 * The checkout key the record stores. Two spellings of one folder (drive-letter
 * case, `Users` versus `users`) are the same key. A path that is not there yet
 * is only normalized, not resolved.
 */
export function checkoutKey(path: string): string {
  try { return realPath(path); } catch { return absolutePath(path); }
}
/**
 * A path as a person should read it. Windows paths are compared lowercased inside MEX;
 * the native real path gives back the folder names as they are on disk.
 */
export function displayPath(path: string): string {
  if (process.platform !== "win32") return path;
  try { return realpathSync.native(path); } catch { return path; }
}
/**
 * Git's own diagnosis, whitespace trimmed and nothing else rewritten.
 * The path inside the line stays the way Git printed it.
 */
export function gitFatalLine(stderr: string): string {
  const lines = stderr.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0);
  return lines.find(line => /^fatal:/i.test(line)) ?? lines[0] ?? "Git exited with an error.";
}
export interface ProjectIdentity {
  id: string;
  kind: "git" | "folder" | "unknown";
  rootPath: string;
  provisional?: "unborn" | "shallow";
  /** Set when `kind` is `unknown`: git did not answer, or it answered with its own error. */
  reason?: "unanswered" | "refused";
  /** Git's first fatal line when `reason` is `refused`. Shown unchanged. */
  detail?: string;
}
/** Answers a caller already has from git for this directory: its top level and whether the clone is shallow. */
export interface KnownRepository { top?: string; shallow?: boolean; }
export type GitRunner = (directory: string, args: string[], timeoutMs?: number) => string;
const QUICK_MS = 1500;
/**
 * One walk of the whole history. A 35,000-commit repository can take most of a
 * second while idle, so a short bound would report a different id under load.
 * Not restarted: a second walk would throw away the first.
 */
export const ROOT_LOOKUP_MS = 10_000;
const runGit: GitRunner = (directory, args, timeoutMs = QUICK_MS) => withGitCheckout(directory, (checkout) =>
  checkout.rewrite(execFileSync("git", ["-C", checkout.path, ...args], {
    encoding: "utf8", timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  })).trim());

interface GitFailure { code?: string; status?: number | null; signal?: string | null; stderr: string }
function gitFailure(error: unknown): GitFailure {
  const err = error as NodeJS.ErrnoException & { status?: number | null; signal?: NodeJS.Signals | null; stderr?: unknown };
  const stderr = typeof err.stderr === "string" ? err.stderr : Buffer.isBuffer(err.stderr) ? err.stderr.toString("utf8") : "";
  return { code: err.code, status: err.status, signal: err.signal ?? null, stderr };
}
/** A thrown Error with no errno and no exit, including a stand-in for a missing git program. */
function plainFailure(error: unknown): boolean {
  const err = gitFailure(error);
  return error instanceof Error && !err.code && typeof err.status !== "number" && !err.signal;
}
function notAWorkTree(error: unknown): boolean {
  const err = gitFailure(error);
  if (err.code === "ENOENT" && typeof err.status !== "number") return true;
  return /not a git repository|must be run in a work tree/i.test(err.stderr);
}
/** The failure rev-list prints for a branch that has no commit yet. Other fatals are not that. */
function missingHead(error: unknown): boolean {
  return /ambiguous argument 'HEAD'|unknown revision or path not in the working tree/i.test(gitFailure(error).stderr);
}
/** Timeout, a signal, or a failed start. An answered exit is not this. */
function didNotAnswer(error: unknown): boolean {
  if (plainFailure(error) || notAWorkTree(error)) return false;
  const err = gitFailure(error);
  if (err.code === "ETIMEDOUT" || err.signal) return true;
  return typeof err.status !== "number";
}
function folderId(rootPath: string, provisional?: "unborn" | "shallow"): ProjectIdentity {
  return { id: `f-${shortHash(rootPath)}`, kind: "folder", rootPath, ...(provisional ? { provisional } : {}) };
}
/** No id. The object has no `id`, so it cannot be stored as a folder by mistake. */
function unknownId(rootPath: string, error: unknown): ProjectIdentity {
  if (didNotAnswer(error)) return { kind: "unknown", rootPath, reason: "unanswered" } as ProjectIdentity;
  return { kind: "unknown", rootPath, reason: "refused", detail: gitFatalLine(gitFailure(error).stderr) } as ProjectIdentity;
}
function settled(rootPath: string, error: unknown): ProjectIdentity {
  if (notAWorkTree(error) || plainFailure(error)) return folderId(rootPath);
  return unknownId(rootPath, error);
}
/**
 * A cheap lookup. One longer look when git does not answer, so a loaded machine still gets
 * the real root. A history walk is not sent here: restarting it would throw away the first.
 */
function ask(git: GitRunner, directory: string, args: string[], timeoutMs: number): string {
  try { return git(directory, args, timeoutMs); }
  catch (error) {
    if (timeoutMs !== QUICK_MS || !didNotAnswer(error)) throw error;
    try {
      const answer = git(directory, args, ROOT_LOOKUP_MS);
      markGitPatient();
      return answer;
    } catch (again) {
      if (didNotAnswer(again)) markGitSpent();
      throw again;
    }
  }
}

export class UnresolvedProject extends Error {
  readonly reason: "unanswered" | "refused";
  constructor(project: ProjectIdentity, didNot = "record it") {
    super(unresolvedSentence(project, didNot));
    this.name = "UnresolvedProject";
    this.reason = project.reason === "refused" ? "refused" : "unanswered";
  }
}
/** What to print when a project id cannot be known. `didNot` is the action that was skipped. */
export function unresolvedSentence(project: ProjectIdentity, didNot: string): string {
  if (project.reason === "refused" && project.detail && gitRefusedLongPath(project.detail)) {
    return longPathLimitSentence(project.rootPath.length);
  }
  if (project.reason === "refused") {
    const line = project.detail && project.detail.trim().length > 0 ? project.detail : "Git exited with an error.";
    return `Git said "${line}". MEX didn't ${didNot}. Fix that, then run \`mex\` again.`;
  }
  return `Git didn't finish reading this repo's history, so MEX didn't ${didNot}. Run \`mex\` again.`;
}

/**
 * The real top level. The folder itself when git says this is not a work tree, or git is not installed.
 * A timeout is not that: the directory may be a subdirectory of the repository.
 */
export function repositoryRoot(directory: string, git: GitRunner = runGit): string {
  let rootPath = realPath(directory);
  try {
    const top = ask(git, rootPath, ["rev-parse", "--show-toplevel"], QUICK_MS).split(/\r?\n/u)[0];
    if (top) rootPath = realPath(top);
  } catch (error) {
    if (notAWorkTree(error) || plainFailure(error)) return rootPath;
    throw new UnresolvedProject(unknownId(rootPath, error), "use this folder as the repo");
  }
  return rootPath;
}

/**
 * Shallow and unborn repositories cannot prove their historical root: use a folder id.
 * A timeout or an answered git error is not a folder id. Callers must not store it.
 */
export function projectIdentity(directory: string, git: GitRunner = runGit, known: KnownRepository = {}): ProjectIdentity {
  let rootPath = realPath(directory);
  try {
    // One git process for both answers, or none when the caller has them: each start costs tens of
    // milliseconds on Windows.
    const [top, shallow] = known.top !== undefined && known.shallow !== undefined
      ? [known.top, known.shallow ? "true" : "false"]
      : ask(git, rootPath, ["rev-parse", "--show-toplevel", "--is-shallow-repository"], QUICK_MS).split(/\r?\n/u);
    if (!top) throw new Error("git printed no top level");
    rootPath = realPath(top);
    if (shallow === "true") return folderId(rootPath, "shallow");
  } catch (error) {
    return settled(rootPath, error);
  }
  try {
    const roots = git(rootPath, ["rev-list", "--max-parents=0", "HEAD"], ROOT_LOOKUP_MS).split(/\s+/)
      .filter((hash) => /^[0-9a-f]{40,64}$/.test(hash)).sort();
    if (roots.length) return { id: `g-${shortHash(roots[0])}`, kind: "git", rootPath };
  } catch (error) {
    // An unborn branch fails at once. A timeout, or any other fatal, must not be read as that.
    if (didNotAnswer(error) || !missingHead(error)) return unknownId(rootPath, error);
    try {
      const ref = ask(git, rootPath, ["symbolic-ref", "--quiet", "HEAD"], QUICK_MS);
      const refs = ask(git, rootPath, ["for-each-ref", "--format=%(refname)", "--", ref], QUICK_MS).split(/\r?\n/);
      if (ref.startsWith("refs/heads/") && !refs.includes(ref)) return folderId(rootPath, "unborn");
    } catch (follow) {
      return settled(rootPath, follow);
    }
    return settled(rootPath, error);
  }
  return folderId(rootPath);
}
