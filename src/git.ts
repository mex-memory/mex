import simpleGit, { type DefaultLogFields, type LogResult, type SimpleGit } from "simple-git";
import { gitMissSentence, runGit, type GitResult } from "./git-run.js";

let _git: SimpleGit | null = null;

export function getGit(cwd?: string): SimpleGit {
  if (!_git || cwd) {
    _git = simpleGit(cwd ?? process.cwd());
  }
  return _git;
}

/** A git read that did not produce a complete answer. The message is what to show. */
export class GitReadError extends Error {
  constructor(message: string) { super(message); this.name = "GitReadError"; }
}

function readError(result: GitResult, didNot: string): GitReadError {
  return new GitReadError(gitMissSentence(result, didNot));
}

function requireOk(result: GitResult, didNot: string): string {
  if (result.kind !== "ok") throw readError(result, didNot);
  return result.stdout;
}

/** A folder that is not a repository has no history. That is an answer, not a read that failed. */
function noRepository(result: GitResult): boolean {
  return result.kind === "exit" && /not a git repository/i.test(result.stderr);
}

/** Days since the file's last commit, or null when it has never been committed or the folder is not a repository. A miss throws. */
export async function daysSinceLastChange(filePath: string, cwd?: string): Promise<number | null> {
  const read = runGit({
    args: ["log", "-1", "--format=%cI", "--", filePath],
    cwd: cwd ?? process.cwd(),
  });
  if (noRepository(read)) return null;
  const stdout = requireOk(read, "check how old this file is");
  const date = stdout.trim();
  if (!date) return null;
  const last = new Date(date);
  if (Number.isNaN(last.getTime())) return null;
  return Math.floor((Date.now() - last.getTime()) / 86_400_000);
}

/**
 * Commits on HEAD after the file's last commit, or null when it has never been committed.
 * One count, not a log we might only partly read. A miss throws.
 */
export async function commitsSinceLastChange(filePath: string, cwd?: string): Promise<number | null> {
  const root = cwd ?? process.cwd();
  const logged = runGit({
    args: ["log", "-1", "--format=%H", "--", filePath],
    cwd: root,
  });
  if (noRepository(logged)) return null;
  const hash = requireOk(logged, "count commits since this file changed").trim();
  if (!hash) return null;
  const count = requireOk(runGit({
    args: ["rev-list", "--count", `${hash}..HEAD`],
    cwd: root, mode: "once", timeoutMs: 10_000,
  }), "count commits since this file changed").trim();
  const parsed = Number.parseInt(count, 10);
  if (Number.isNaN(parsed)) throw new GitReadError(gitMissSentence({ kind: "unanswered", cause: "start", stderr: "" }, "count commits since this file changed"));
  return parsed;
}

/**
 * Commits since a file was last modified that touched any of `paths`.
 *
 * The pathspecs go to `git rev-list --stdin` after `--`, so a file that
 * references hundreds of paths never meets the Windows command-line limit.
 * Ordinary pathspec rules apply: a directory matches everything below it and
 * a path that never existed matches nothing. A miss throws; it is not zero.
 */
export async function commitsTouchingPathsSinceLastChange(
  filePath: string,
  paths: readonly string[],
  cwd?: string
): Promise<number | null> {
  const root = cwd ?? process.cwd();
  if (paths.length === 0) return 0;
  const logged = runGit({
    args: ["log", "-1", "--format=%H", "--", filePath],
    cwd: root,
  });
  if (noRepository(logged)) return null;
  const hash = requireOk(logged, "count commits since this file changed").trim();
  if (!hash) return null;
  const input = ["HEAD", `^${hash}`, "--", ...paths, ""].join("\n");
  const count = requireOk(runGit({
    args: ["rev-list", "--count", "--stdin"],
    cwd: root, input, mode: "once", timeoutMs: 10_000, maxBuffer: 64 * 1024,
  }), "count commits since this file changed").trim();
  const parsed = Number.parseInt(count, 10);
  if (Number.isNaN(parsed)) throw new GitReadError(gitMissSentence({ kind: "unanswered", cause: "start", stderr: "" }, "count commits since this file changed"));
  return parsed;
}

/**
 * The diff of `paths` across the last few commits. An empty string is a real
 * empty diff. A miss throws, so a caller cannot treat it as "nothing changed".
 */
export async function getGitDiff(paths: string[], cwd?: string): Promise<string> {
  const read = runGit({
    args: ["diff", "HEAD~5", "HEAD", "--", ...paths],
    cwd: cwd ?? process.cwd(), mode: "once", timeoutMs: 10_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (noRepository(read)) return "";
  return requireOk(read, "read the recent changes");
}

/** Recent commits. One bounded read; a miss throws instead of hanging or returning a short log. */
export async function getLog(cwd?: string, maxCount = 50): Promise<LogResult> {
  const limited = Number.isFinite(maxCount) && maxCount > 0 ? Math.floor(maxCount) : 50;
  const stdout = requireOk(runGit({
    args: ["log", `-n${limited}`, "--format=%H%x1f%aI%x1f%an%x1f%ae%x1f%D%x1f%B%x1e"],
    cwd: cwd ?? process.cwd(), mode: "once", timeoutMs: 10_000, maxBuffer: 4 * 1024 * 1024,
  }), "read the git log");
  const all: DefaultLogFields[] = [];
  for (const record of stdout.split("\x1e")) {
    const text = record.replace(/^\n/u, "").replace(/\n$/u, "");
    if (!text.trim()) continue;
    const [hash, date, author_name, author_email, refs, body = ""] = text.split("\x1f");
    if (!hash) continue;
    all.push({ hash, date: date ?? "", message: body.split("\n")[0] ?? "", refs: refs ?? "", body, author_name: author_name ?? "", author_email: author_email ?? "" });
  }
  return { all, latest: all[0] ?? null, total: all.length };
}
