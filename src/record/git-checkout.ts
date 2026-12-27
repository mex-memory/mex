import { lstatSync, mkdtempSync, rmdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

/**
 * Git for Windows cannot enter a folder past this length (`fatal: cannot
 * change to ... Filename too long`), including a `\\?\` path. Node can.
 * A directory junction under the temp folder is a short name for the same
 * folder. Git's output then names the junction; callers must map it back
 * before the junction is removed.
 */
const WINDOWS_PATH_LIMIT = 260;

/** Git refused because a path is past the Windows limit. All three messages contain this. */
export function gitRefusedLongPath(stderr: string): boolean {
  return /filename too long/i.test(stderr);
}

/**
 * What to tell the person. The length is the folder they are in. A shorter
 * folder whose git still says the path is too long does not claim that
 * shorter length is past the limit.
 */
export function longPathLimitSentence(length: number): string {
  const fact = length >= WINDOWS_PATH_LIMIT
    ? `its path is ${length} characters, past the Windows limit of ${WINDOWS_PATH_LIMIT}`
    : `a path is past the Windows limit of ${WINDOWS_PATH_LIMIT} characters`;
  return `Git can't work in this folder: ${fact}. Move the checkout to a shorter path, such as C:\\src\\<name>, and run \`mex\` again.`;
}

export interface GitCheckout {
  /** Pass this to `git -C`. Never use it as a child process's working folder. */
  path: string;
  rewrite(text: string): string;
  close(): void;
}

const unchanged: GitCheckout = {
  path: "",
  rewrite: (text) => text,
  close() {},
};

function plain(directory: string): GitCheckout {
  return { path: directory, rewrite: unchanged.rewrite, close: unchanged.close };
}

/** The work tree that contains directory, when one is visible as `.git`. */
function workTreeRoot(directory: string): string | undefined {
  let current = directory;
  for (;;) {
    try {
      const stat = lstatSync(join(current, ".git"));
      if (stat.isDirectory() || stat.isFile() || stat.isSymbolicLink()) return current;
    } catch { /* this folder is not a work tree root */ }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A short `-C` path for directory, or directory itself when no junction is
 * needed or one cannot be created. `close` removes only the junction.
 */
export function openGitCheckout(directory: string): GitCheckout {
  if (process.platform !== "win32" || directory.length < WINDOWS_PATH_LIMIT) return plain(directory);
  let parent: string | undefined;
  let link: string | undefined;
  try {
    const root = workTreeRoot(directory) ?? directory;
    parent = mkdtempSync(join(tmpdir(), "mex-git-"));
    link = join(parent, "r");
    symlinkSync(root, link, "junction");
    const rel = relative(root, directory);
    const inside = rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
    const nested = inside && rel !== "" ? join(link, rel) : link;
    // A subdirectory whose path under the junction is still too long would
    // make git answer about the work tree root instead of that directory.
    if (nested.length >= WINDOWS_PATH_LIMIT) {
      const made = link;
      const dir = parent;
      link = undefined;
      parent = undefined;
      rmdirSync(made);
      rmdirSync(dir);
      return plain(directory);
    }
    const from = [link, link.replaceAll("\\", "/")];
    const to = [root, root.replaceAll("\\", "/")];
    return {
      path: nested,
      rewrite(text: string): string {
        let out = text;
        for (let i = 0; i < from.length; i++) {
          const replacement = to[i]!;
          out = out.replace(new RegExp(escapeRegExp(from[i]!), "gi"), () => replacement);
        }
        return out;
      },
      close() {
        try { rmdirSync(link!); } catch { /* already removed */ }
        try { rmdirSync(parent!); } catch { /* not empty: do not follow the junction */ }
      },
    };
  } catch {
    if (link) try { rmdirSync(link); } catch { /* already removed */ }
    if (parent) try { rmdirSync(parent); } catch { /* not empty: do not follow the junction */ }
    return plain(directory);
  }
}

function replaceText(target: object, key: string, rewrite: (text: string) => string): void {
  const current = (target as Record<string, unknown>)[key];
  if (typeof current !== "string") return;
  const next = rewrite(current);
  if (next === current) return;
  // A timeout error's message is a getter. Callers read stderr for git's line.
  try { (target as Record<string, unknown>)[key] = next; } catch { /* leave the original text */ }
}

/** Put the real checkout path back into a git failure before it is shown. */
export function rewriteGitError(error: unknown, rewrite: (text: string) => string): void {
  if (!error || typeof error !== "object") return;
  replaceText(error, "message", rewrite);
  replaceText(error, "stderr", rewrite);
  replaceText(error, "stdout", rewrite);
}

/**
 * `git -C` arguments for a checkout. The child cwd is never the checkout:
 * Windows cannot start a process whose working folder is past 260 characters,
 * and that failure is an unhandled socket error, not a git exit.
 */
/**
 * Git config for a checkout past the Windows limit. Git resolves a junction
 * back to the real path. Older Git for Windows accepts that when
 * `core.longpaths` is on. Current Git for Windows still refuses; callers
 * recognise that message and stop. A short path is left unchanged so callers
 * that match the exact arguments still see what they passed.
 */
export function longPathGitArgs(directory: string, checkoutPath: string): string[] {
  if (process.platform !== "win32") return [];
  if (checkoutPath === directory && directory.length < WINDOWS_PATH_LIMIT) return [];
  return ["-c", "core.longpaths=true"];
}

export function bindGitCheckout(directory: string, args: string[]): { args: string[]; rewrite: (text: string) => string; close: () => void } {
  const checkout = openGitCheckout(directory);
  return {
    args: [...longPathGitArgs(directory, checkout.path), "-C", checkout.path, ...args],
    rewrite: (text) => checkout.rewrite(text),
    close: () => checkout.close(),
  };
}

export function withGitCheckout<T>(directory: string, run: (checkout: GitCheckout) => T): T {
  const checkout = openGitCheckout(directory);
  try {
    return run(checkout);
  } catch (error) {
    rewriteGitError(error, checkout.rewrite);
    throw error;
  } finally {
    checkout.close();
  }
}
