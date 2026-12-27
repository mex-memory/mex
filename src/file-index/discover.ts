import { execFile } from "node:child_process";
import { readdirSync, readFileSync, type Dirent } from "node:fs";
import { createRequire } from "node:module";
import { join, posix } from "node:path";
import { nestedRepoMatcher } from "../repo-start/nested-repos.js";
import { bindGitCheckout } from "../record/git-checkout.js";

/** Folders never walked when there is no git. `.mex` is MEX's own marker, not the person's code. */
const ALWAYS_SKIPPED = new Set([".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv", ".tox", ".mex"]);

/** Listed but never read: lockfiles, maps and minified bundles. Their reason is `ignored`. */
const NOT_READ = [/(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|go\.sum)$/, /\.min\.(js|css)$/, /\.map$/];

export function skippedByRule(path: string): boolean {
  return NOT_READ.some((pattern) => pattern.test(path));
}

/** The commit at HEAD, or undefined without git or commits. */
function gitText(root: string, args: string[], encoding: "utf8" | "buffer", maxBuffer?: number, timeout?: number, onWarning?: (warning: string) => void): Promise<string> {
  const checkout = bindGitCheckout(root, args);
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, stdout: unknown, stderr: unknown) => {
      let text = "";
      try { text = checkout.rewrite(Buffer.isBuffer(stdout) ? stdout.toString("utf8") : String(stdout ?? "")); }
      finally { checkout.close(); }
      if (error) reject(error);
      else {
        try { onWarning?.(String(stderr ?? "")); resolve(text); }
        catch (cause) { reject(cause); }
      }
    };
    try {
      execFile("git", checkout.args, { windowsHide: true, encoding, maxBuffer, timeout, ...(onWarning && { env: { ...process.env, LC_ALL: "C" } }) }, done);
    } catch (error) { done(error as Error, "", ""); }
  });
}

export async function gitHead(root: string): Promise<string | undefined> {
  try {
    const head = (await gitText(root, ["rev-parse", "--verify", "-q", "HEAD"], "utf8", undefined, 10_000)).trim();
    return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(head) ? head : undefined;
  } catch { return undefined; }
}

export interface Discovered {
  /** Paths relative to the checkout, `/`-separated, sorted. */
  paths: string[];
  via: "git" | "walk";
}

const FOLDER_ERROR = "MEX couldn't read this folder: ";
export class IndexFolderError extends Error {
  constructor(folder: string) {
    super(folder ? FOLDER_ERROR + folder : "MEX couldn't open the repo folder. Check its permissions and try again.");
  }
}
export function skippedFolderFromError(reason: string): string | undefined {
  if (!reason.startsWith(FOLDER_ERROR)) return;
  const path = reason.slice(FOLDER_ERROR.length);
  if (path.length > 150 || path.includes("\\") || /[\x00-\x1f]/u.test(path)
    || path.split("/").some(part => !part || part === "." || part === ".." || part.includes(":"))) return;
  return path;
}

interface DiscoveryOptions { skipped?: readonly string[]; reportUnreadable?: boolean }
function excluded(path: string, options: DiscoveryOptions): boolean {
  return options.skipped?.some(folder => path === folder || path.startsWith(folder + "/")) ?? false;
}

/** Every file in the checkout that git would track or show as untracked, honouring `.gitignore`. */
export async function discoverFiles(root: string, options: DiscoveryOptions = {}): Promise<Discovered> {
  try {
    const warn = options.reportUnreadable ? (stderr: string) => {
      for (const line of stderr.split(/\r?\n/u)) {
        const match = /^warning: could not open directory '(.*)\/': (Permission denied|Operation not permitted)$/u.exec(line);
        if (match && !excluded(match[1]!, options)) throw new IndexFolderError(match[1]!);
      }
    } : undefined;
    const stdout = await gitText(root, ["-c", "core.quotepath=off", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], "buffer", 1 << 30, undefined, warn);
    const nested = nestedRepoMatcher(root);
    const allowed = new Map<string, boolean>([[".", true]]);
    const inside = (directory: string): boolean => {
      const known = allowed.get(directory);
      if (known !== undefined) return known;
      let keep = inside(posix.dirname(directory)) && !excluded(directory, options);
      if (keep && options.reportUnreadable) {
        try { readdirSync(join(root, directory)); }
        catch (error) {
          if (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new IndexFolderError(directory);
          keep = false;
        }
      }
      allowed.set(directory, keep);
      return keep;
    };
    const paths = [...new Set(stdout.split("\0").filter(path => path && !excluded(path, options) && !nested(path) && inside(posix.dirname(path))))].sort();
    return { paths, via: "git" };
  } catch (error) {
    if (error instanceof IndexFolderError) throw error;
    return { paths: walk(root, options), via: "walk" };
  }
}

interface Ignore { add(patterns: string): Ignore; test(path: string): { ignored: boolean; unignored: boolean } }
type IgnoreFactory = () => Ignore;

/** Without git: walk the folder, applying each `.gitignore` to the paths below it. */
export function walk(root: string, options: DiscoveryOptions = {}): string[] {
  const factory = createRequire(import.meta.url)("ignore") as IgnoreFactory | { default: IgnoreFactory };
  const make = typeof factory === "function" ? factory : factory.default;
  const out: string[] = [];
  const visit = (relative: string, rules: Array<{ base: string; ignore: Ignore }>): void => {
    const absolute = relative ? join(root, relative) : root;
    let entries: Dirent[];
    try { entries = readdirSync(absolute, { withFileTypes: true }); }
    catch (error) {
      if (options.reportUnreadable && ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new IndexFolderError(relative);
      return;
    }
    if (relative && entries.some(entry => entry.name === ".git")) return;
    let local = rules;
    try {
      const text = readFileSync(join(absolute, ".gitignore"), "utf8");
      local = [...rules, { base: relative, ignore: make().add(text) }];
    } catch { /* no .gitignore here */ }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      const directory = entry.isDirectory();
      if (excluded(path, options) || directory && ALWAYS_SKIPPED.has(entry.name)) continue;
      if (!directory && !entry.isFile()) continue;
      // As git does: a deeper .gitignore overrides a shallower one, and within
      // one file the last matching rule wins (including `!` re-includes).
      let ignored = false;
      for (const { base, ignore } of local) {
        const inside = base ? path.slice(base.length + 1) : path;
        const verdict = ignore.test(directory ? `${inside}/` : inside);
        if (verdict.ignored) ignored = true;
        else if (verdict.unignored) ignored = false;
      }
      if (ignored) continue;
      if (directory) visit(path, local);
      else out.push(path);
    }
  };
  visit("", []);
  return out.sort();
}
