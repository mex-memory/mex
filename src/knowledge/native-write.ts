/**
 * Writes the planned native files. MEX only writes and removes files it
 * generated and nobody edited since; local files are hidden through git's
 * exclude file. The coordinator defers background writes between sessions.
 */
import { createHash } from "node:crypto";
import { gitSlowSentence, runGit, type GitResult } from "../git-run.js";
import { existsSync, lstatSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { containedDirectory, readBoundedTextFile } from "./files.js";
import { KnowledgeError } from "./contract.js";
import { absolutePath, realPath } from "../record/project.js";
import type { NativePlan, Sharing } from "./native-plan.js";
import { GENERATED_MARK } from "./rule-files.js";
import { changeNativeFile, EXCLUDE_END, EXCLUDE_START, excludeBeforeBlock, journalOwnsNativeFile, nativeExcludeBlock } from "./native-journal.js";
import { equalSnapshot, readSnapshot, snapshotBytes, type Snapshot } from "../install/files.js";
import type { RecordReader, RecordWriter } from "../record/index.js";
import {
  canonicalExcludeLine, decodePatternLine, exactExcludePath, generatedIgnoreHides, generatedScopeIgnore,
  gitExcludePath, gitRoot, isSafeRel, personalAgentsState, personalAgentsStillHidden, personalAgentsStillOwned, personalPathPresence, rawSha256,
  readGeneratedScopeIgnore, readRegularBytes, scopedIgnoreContained, sharesGitExclude, spelledPersonalPath,
} from "./personal-exclude-fast.js";

/** What MEX generated, with the hash it wrote, so a person's edit is never overwritten or deleted. */
export interface NativeManifest { version: 1; files: Record<string, string>; checkouts?: Record<string, Record<string, string>>; }
export const SHARED_MANIFEST = ".mex/native.json";
export const LOCAL_MANIFEST = "native-local.json";

export interface NativeWrite {
  written: string[]; unchanged: string[]; removed: string[];
  /** Generated files a person edited: left alone. */
  kept: string[];
  notes: string[];
}

const hash = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const rawHashFile = (path: string): string | undefined => {
  const bytes = readRegularBytes(path, 1024 * 1024);
  return bytes ? rawSha256(bytes) : undefined;
};
const namedScopedRule = (path: string) => posix.basename(path).startsWith("mex-local-area-");

export function readNativeManifest(path: string): NativeManifest {
  return parseManifest(readText(path));
}

function parseManifest(text: string | undefined): NativeManifest {
  if (text === undefined) return { version: 1, files: {} };
  try {
    const parsed = JSON.parse(text) as NativeManifest;
    if (parsed.version !== 1 || !parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) throw new Error();
    if (parsed.checkouts && (typeof parsed.checkouts !== "object" || Array.isArray(parsed.checkouts) || Object.keys(parsed.checkouts).length > 256)) throw new Error();
    for (const files of [parsed.files, ...Object.values(parsed.checkouts ?? {})]) {
      if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error();
      for (const [name, wrote] of Object.entries(files)) {
        assertNativePath(name);
        if (typeof wrote !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(wrote)) throw new Error();
      }
    }
    return parsed;
  } catch { throw new KnowledgeError("UNSAFE_NATIVE", "The generated-file manifest is invalid; its files were kept for review."); }
}

function assertNativePath(path: string): void {
  const agents = posix.basename(path) === "AGENTS.md";
  const generated = agents || /^\.claude\/rules\/mex[\w-]*\.md$/u.test(path) || /^\.github\/instructions\/mex[\w-]*\.instructions\.md$/u.test(path);
  // Moved personal AGENTS.md files keep the folder name the person chose, including spaces and Unicode.
  const safe = agents ? isSafeRel(path) : path.split("/").every(part => /^[A-Za-z0-9._-]+$/u.test(part) && part !== "." && part !== "..");
  if (!generated || !safe) throw new KnowledgeError("UNSAFE_NATIVE", "A generated file has an unsafe path.");
}

type NativeChange = {
  path: string;
  before: Snapshot;
  after: Snapshot;
  kind: "file" | "exclude";
  guard?: () => void;
  unrecorded?: true;
};

/** Collect the very operations the writer would perform, including Git
 * protection and manifests. The overlay supplies the intermediate exclude
 * bytes to the same writer without publishing them during a preview. */
export class NativeWritePreview {
  readonly changes: NativeChange[] = [];
  #latest = new Map<string, Snapshot>();
  #applyChecks: Array<(writer: RecordWriter) => void> = [];
  #watched = new Map<string, Snapshot>();

  snapshot(path: string): Snapshot {
    return this.#latest.get(path) ?? readSnapshot(path, 1024 * 1024);
  }

  /** Remember disk bytes a later apply still depends on, even when this preview does not rewrite them. */
  watch(path: string) {
    if (!this.#watched.has(path)) this.#watched.set(path, readSnapshot(path, 1024 * 1024));
  }

  beforeApply(check: (writer: RecordWriter) => void) {
    this.#applyChecks.push(check);
  }

  add(path: string, before: Snapshot, after: Snapshot, kind: NativeChange["kind"], guard?: () => void, unrecorded?: true) {
    if (equalSnapshot(before, after)) return;
    const previous = [...this.changes].reverse().find(change => change.path === path);
    // releaseHidden and the final cleanup can name the same scoped ignore.
    // Keep the first deletion; a second queue used to fail the preview.
    if (previous && equalSnapshot(previous.after, after) && equalSnapshot(this.snapshot(path), after)) return;
    this.changes.push({ path, before, after, kind, guard, unrecorded });
    this.#latest.set(path, after);
  }

  apply(writer: RecordWriter) {
    // Recheck hide, ignore, and linked-worktree prerequisites against disk
    // before any queued write, including an exclude install.
    for (const check of this.#applyChecks) check(writer);
    // Check all original bytes and modes before starting, then the writer
    // checks again at each individual replacement.
    const checked = new Set<string>();
    for (const [path, before] of this.#watched) {
      checked.add(path);
      if (!equalSnapshot(readSnapshot(path, 1024 * 1024), before)) {
        throw new KnowledgeError("UNSAFE_NATIVE", "A rule file changed after it was checked.");
      }
    }
    for (const { path, before } of this.changes) {
      if (checked.has(path)) continue;
      checked.add(path);
      if (!equalSnapshot(readSnapshot(path, 1024 * 1024), before)) {
        throw new KnowledgeError("UNSAFE_NATIVE", "A rule file changed after it was checked.");
      }
    }
    for (const { path, before, after, kind, guard, unrecorded } of this.changes) {
      const applyGuard = () => {
        guard?.();
        if (after.data === null && path.replace(/\\/gu, "/").endsWith("/.gitignore")) {
          const current = readSnapshot(path, 1024 * 1024);
          if (current.data === null) return;
          if (!equalSnapshot(current, before)) {
            throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
          }
          const root = gitRoot(dirname(path));
          const rel = root ? relative(root, path).split(sep).join("/") : undefined;
          if (!root || !rel || tracked(root, rel) !== false) {
            throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
          }
        }
      };
      changeNativeFile(unrecorded ? undefined : writer, path, before, after, kind, applyGuard);
    }
  }
}

function scopeIgnoreReady(root: string, agentsPath: string): boolean {
  if (!scopedIgnoreContained(root, agentsPath)) return false;
  try { return existingParent(root, scopeIgnorePath(agentsPath)) !== undefined; }
  catch { return false; }
}

function ownedIgnoreBytes(root: string, agentsPath: string, originalPath = agentsPath): Set<string> {
  return new Set([generatedScopeIgnore(root, agentsPath), generatedScopeIgnore(root, originalPath)]);
}

function writeExact(writer: RecordWriter | undefined, path: string, before: string | undefined, after: string | undefined,
  beforeWrite?: () => void, preview?: NativeWritePreview, unrecorded?: true): void {
  const current = preview?.snapshot(path) ?? readSnapshot(path, 1024 * 1024);
  if (current.data !== (before === undefined ? null : Buffer.from(before).toString("base64"))) {
    throw new KnowledgeError("UNSAFE_NATIVE", "A generated file changed while MEX was rebuilding it.");
  }
  const next = { data: after === undefined ? null : Buffer.from(after).toString("base64"), mode: current.data === null ? 0o644 : current.mode };
  if (preview) preview.add(path, current, next, "file", beforeWrite, unrecorded);
  else changeNativeFile(writer, path, current, next, "file", beforeWrite);
}

/** Create the parent folders of a repo path, refusing links and junctions. */
function parentOf(root: string, path: string): string {
  const parts = path.split("/").slice(0, -1);
  return parts.length ? containedDirectory(root, parts, true)! : root;
}

function readText(path: string): string | undefined {
  return readBoundedTextFile(path, 1024 * 1024);
}

/** Walk a generated-rule parent, allowing the folder names a person can move to. */
function containedNativeDirectory(root: string, parts: string[]): string | undefined {
  if (parts.some(part => !part || part === "." || part === ".." || part.includes("/") || part.includes("\\") || part.includes("\0"))) {
    throw new KnowledgeError("UNSAFE_NATIVE", "A generated file has an unsafe path.");
  }
  let current = root;
  const base = realPath(root);
  for (const part of parts) {
    current = join(current, part);
    let stat;
    try { stat = lstatSync(current); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const actual = realPath(current), within = relative(base, actual);
    if (!stat.isDirectory() || stat.isSymbolicLink() || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)
      || actual !== absolutePath(current)) throw new KnowledgeError("UNSAFE_NATIVE", "A generated file has an unsafe path.");
  }
  return current;
}

function existingParent(root: string, path: string): string | undefined {
  const parts = path.split("/").slice(0, -1);
  if (!parts.length) return root;
  return posix.basename(path) === "AGENTS.md" || posix.basename(path) === ".gitignore"
    ? containedNativeDirectory(root, parts) : containedDirectory(root, parts);
}

const literalPathspec = (path: string) => process.platform === "win32" ? `:(literal,icase)${path}` : `:(literal)${path}`;

/** Git may check a shared LF blob out as CRLF on a teammate's machine.
 * Require a complete conversion, the exact recorded LF content, the same
 * regular file in the index and Git's CRLF policy. Unknown stays protected.
 * Keep using the original bytes for the journal and the final race check. */
function convertedSharedFile(root: string, path: string, current: string, wrote: string | undefined): string | undefined {
  if (!wrote || !current.includes(GENERATED_MARK) || !current.includes("\r\n")) return;
  const lf = current.replace(/\r\n/gu, "\n");
  if (lf.includes("\r") || lf.replace(/\n/gu, "\r\n") !== current || hash(lf) !== wrote) return;
  const index = runGit({ args: ["-C", root, "ls-files", "--stage", "--eol", "-z", "--", literalPathspec(path)], maxBuffer: 64 * 1024 });
  if (index.kind !== "ok") return;
  const match = /^100(?:644|755) ([0-9a-f]{40}|[0-9a-f]{64}) 0\ti\/lf +w\/crlf +attr\/([^\t]*)\t([^\0]+)\0$/u.exec(index.stdout);
  if (!match || match[3] !== path) return;
  const blob = createHash(match[1]!.length === 40 ? "sha1" : "sha256")
    .update("blob " + Buffer.byteLength(lf) + "\0").update(lf).digest("hex");
  if (match[1] !== blob) return;
  const policy = match[2]!.trim();
  if (/^(?:text(?:=auto)? )?eol=crlf$/u.test(policy)) return lf;
  if (policy && policy !== "text" && policy !== "text=auto") return;
  const config = runGit({ args: ["-C", root, "config", "--get", "core.autocrlf"], maxBuffer: 256 });
  return config.kind === "ok" && config.stdout.trim().toLowerCase() === "true" ? lf : undefined;
}

/** Git's "not a repository" answer means the path is untracked. A missing Git
 * program means untracked in a folder outside any checkout, and unknown inside one. */
function untrackedWithoutGit(root: string, result: GitResult): boolean | undefined {
  if (result.kind === "exit" && result.status === 128 && /not a git repository/i.test(result.stderr)) return false;
  if (result.kind === "missing") return gitRoot(root) ? undefined : false;
  return undefined;
}

/** True when git says the path is tracked, false when it says not, undefined when git did not answer.
 * In a repository, missing or unknown Git leaves tracking unknown. */
function tracked(root: string, path: string): boolean | undefined {
  const result = runGit({ args: ["-C", root, "ls-files", "--error-unmatch", "--", literalPathspec(path)], maxBuffer: 64 * 1024 });
  if (result.kind === "ok") return true;
  if (result.kind === "exit" && result.status === 1) return false;
  return untrackedWithoutGit(root, result);
}

/**
 * One `ls-files` for every path. Listed paths are tracked. A folder that is not
 * a repository is untracked. A missing Git program is untracked outside a checkout
 * and unknown inside one. Anything unanswered stays unknown, which must not be treated as free to delete.
 */
function trackMany(root: string, paths: readonly string[]): Map<string, boolean | undefined> {
  const out = new Map<string, boolean | undefined>();
  const unique = [...new Set(paths)];
  const fold = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const batches: string[][] = [];
  let batch: string[] = [];
  let length = root.length + 32;
  for (const path of unique) {
    const spec = literalPathspec(path);
    if (batch.length && length + spec.length + 1 > 6_000) { batches.push(batch); batch = []; length = root.length + 32; }
    batch.push(path);
    length += spec.length + 1;
  }
  if (batch.length) batches.push(batch);
  for (const group of batches) {
    const result = runGit({ args: ["-C", root, "ls-files", "-z", "--", ...group.map(literalPathspec)], maxBuffer: 1024 * 1024 });
    if (result.kind === "ok" || (result.kind === "exit" && result.status === 1)) {
      const listed = new Set<string>();
      for (const name of result.stdout.split(/\0|\r?\n/u)) {
        if (!name) continue;
        for (let path = name; path && path !== "."; path = posix.dirname(path)) listed.add(fold(path));
      }
      for (const path of group) out.set(path, listed.has(fold(path)));
    } else {
      const known = untrackedWithoutGit(root, result);
      for (const path of group) out.set(path, known);
    }
  }
  return out;
}

function gitPath(root: string, name: string): string | undefined {
  const result = runGit({ args: ["-C", root, "rev-parse", "--git-path", name], maxBuffer: 4096 });
  if (result.kind !== "ok") return undefined;
  const path = result.stdout.trim();
  return path ? (path.startsWith("/") || /^[A-Za-z]:/u.test(path) ? path : join(root, path)) : undefined;
}

/** git's per-clone exclude file (worktrees share it). */
export function excludeFile(root: string): string | undefined {
  return gitPath(root, "info/exclude");
}

/** The literal paths in the generated personal rules block. */
export function localRuleExcludePaths(text: string): Set<string> {
  const lines = text.split(/\r?\n/u);
  const start = lines.indexOf(EXCLUDE_START);
  const end = lines.indexOf(EXCLUDE_END, start + 1);
  return new Set(start < 0 || end < 0 ? [] : lines.slice(start + 1, end));
}

function indexRevision(index: string): string | undefined {
  try {
    const stat = statSync(index, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : undefined; }
}

function localTracking(root: string, paths: ReadonlySet<string>): (path: string) => boolean | undefined {
  const check = (path: string) => tracked(root, path);
  // Paths are preflighted ASCII. Keep the command comfortably inside Windows' command-line limit.
  const args = [...paths].map(literalPathspec);
  if (!paths.size || args.reduce((length, arg) => length + arg.length + 1, root.length) > 24_000) return check;
  const index = gitPath(root, "index");
  if (!index) return check;
  const revision = indexRevision(index);
  if (revision === undefined) return check;
  const fold = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const matches = new Set<string>();
  const listed = runGit({ args: ["-C", root, "ls-files", "-z", "--", ...args], mode: "once", timeoutMs: 10_000, maxBuffer: 1024 * 1024 });
  if (listed.kind === "unanswered") return () => undefined;
  if (listed.kind !== "ok") return check;
  // Like --error-unmatch on a single path, a tracked descendant counts as a match.
  for (const name of listed.stdout.split("\0")) {
    for (let path = name; path && path !== "."; path = posix.dirname(path)) {
      matches.add(fold(path));
    }
  }
  // Git can stage a file during a rebuild. Recheck against the current index before touching it.
  return path => indexRevision(index) === revision ? matches.has(fold(path)) : check(path);
}

/** A scoped AGENTS.md normally travels with its own directory ignore file.
 * Other personal rule files, and a scoped AGENTS.md whose folder already has
 * a Git ignore file, are listed by exact path. A bare `AGENTS.md` pattern is
 * never written: it would hide a file of that name the person adds later. */
function excludePatterns(path: string): string[] {
  const name = posix.basename(path);
  if (namedScopedRule(path)) return [name];
  const line = canonicalExcludeLine(path);
  return line ? [line] : [];
}

/** Exact paths and the unique basenames of named local rules. A bare name, a
 * re-include, or an unescaped glob would hide a file MEX did not write. */
export function allowedExcludeLine(line: string): boolean {
  if (!line || line === "AGENTS.md" || line.startsWith("!") || line.startsWith("#") || line.includes("\0") || line.includes("\n") || line.includes("\r")) return false;
  if (!line.includes("/")) return /^[A-Za-z0-9._-]+$/u.test(line);
  return exactExcludePath(line) !== undefined;
}

/** Replace MEX's block in this exclude file. `file` is the path Git uses, so
 * uninstall restores the same file the rule writer journaled. */
export function writeExcludeBlockAt(file: string, patterns: readonly string[], writer?: RecordReader | RecordWriter, preview?: NativeWritePreview): boolean {
  const before = preview?.snapshot(file) ?? readSnapshot(file, 1024 * 1024);
  const current = snapshotBytes(before)?.toString("latin1") ?? "";
  const found = nativeExcludeBlock(current);
  const lines = [...new Set(patterns.filter(allowedExcludeLine))].sort();
  // The rest of the file is kept byte for byte. Pattern lines are UTF-8, so a
  // folder name outside Latin-1 still matches the path Git has.
  const blockText = lines.length ? `${EXCLUDE_START}\n${lines.join("\n")}\n${EXCLUDE_END}\n` : "";
  const block = Buffer.from(blockText, "utf8").toString("latin1");
  let next = found ? current.slice(0, found.index) + block + current.slice(found.index + found[0].length)
    : current + (block && current && !current.endsWith("\n") ? "\n" : "") + block;
  let restoreAbsent = false;
  if (!block && found) {
    const original = excludeBeforeBlock(writer, file);
    const originalText = original && snapshotBytes(original)?.toString("latin1");
    if (originalText && !originalText.endsWith("\n") && next === originalText + "\n") next = originalText;
    restoreAbsent = original?.data === null && next === "";
  }
  if (next === current) return true;
  if (!existsSync(dirname(file))) return false;
  const after = { data: restoreAbsent ? null : Buffer.from(next, "latin1").toString("base64"), mode: before.mode };
  if (preview) preview.add(file, before, after, "exclude");
  else changeNativeFile(writer as RecordWriter | undefined, file, before, after, "exclude");
  return true;
}

export function setExcluded(root: string, paths: string[], writer?: RecordReader | RecordWriter, preview?: NativeWritePreview): boolean {
  const file = excludeFile(root);
  if (!file) return false;
  return writeExcludeBlockAt(file, [...new Set(paths.flatMap(excludePatterns))].sort(), writer, preview);
}

const scopedAgents = (path: string) => path.endsWith("/AGENTS.md");
const scopeIgnorePath = (path: string) => posix.join(posix.dirname(path), ".gitignore");
const localClaudeRule = (path: string) => path === ".claude/rules/mex-local.md" || /^\.claude\/rules\/mex-local-[\w.-]+\.md$/u.test(path);
const personalLocalPath = (path: string) => path === "AGENTS.md" || scopedAgents(path) || localClaudeRule(path);

function scopeIgnore(root: string, path: string): string {
  return generatedScopeIgnore(root, path);
}

function localAgentsOwned(root: string, path: string, digest: string | undefined): boolean {
  return !!digest && personalLocalPath(path) && personalAgentsStillOwned(root, path, digest);
}

/** Latest journal bytes, generated marker, and a regular file. A symlink, edit, or other digest is not ownership. */
export function journalOwnsCurrentPersonalFile(reader: RecordReader | RecordWriter | undefined, root: string, path: string): boolean {
  if (!reader || !personalLocalPath(path)) return false;
  try {
    if (!existingParent(root, path)) return false;
    const full = join(root, ...path.split("/"));
    const bytes = readRegularBytes(full, 1024 * 1024);
    if (!bytes?.includes(GENERATED_MARK)) return false;
    const text = bytes.toString("utf8");
    return Buffer.from(text, "utf8").equals(bytes) && journalOwnsNativeFile(reader, full, text);
  } catch { return false; }
}

function previewText(preview: NativeWritePreview | undefined, path: string): string | undefined {
  if (!preview) return readText(path);
  const snap = preview.snapshot(path);
  return snap.data === null ? undefined : snapshotBytes(snap)?.toString("utf8");
}

/** Stop a MEX-owned scoped ignore from hiding a file that is no longer ours.
 * Authored or tracked ignore files stay. The AGENTS.md itself is never deleted here. */
export function releaseGeneratedScopeIgnore(root: string, agentsPath: string, expected: string, writer?: RecordReader | RecordWriter, preview?: NativeWritePreview, originalPath = agentsPath): boolean {
  if (!scopedAgents(agentsPath) || !scopeIgnoreReady(root, agentsPath)) return false;
  if (!ownedIgnoreBytes(root, agentsPath, originalPath).has(expected)) return false;
  const ignore = scopeIgnorePath(agentsPath);
  if (tracked(root, ignore) !== false) return false;
  const full = join(root, ...ignore.split("/"));
  let current: string | undefined;
  try { current = previewText(preview, full); } catch { return false; }
  if (current === undefined) return preview !== undefined;
  if (current !== expected) return false;
  writeExact(writer as RecordWriter | undefined, full, current, undefined, () => {
    if (!scopeIgnoreReady(root, agentsPath) || tracked(root, ignore) !== false) {
      throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
    }
    let now: string | undefined;
    try { now = readText(full); } catch { throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use."); }
    if (now !== expected) throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
  }, preview);
  return true;
}

/** After a folder rename, point the generated ignore marker at the new AGENTS.md path. */
export function retargetGeneratedScopeIgnore(root: string, agentsPath: string, originalPath: string, writer?: RecordReader | RecordWriter, preview?: NativeWritePreview): boolean {
  if (!scopedAgents(agentsPath) || agentsPath === originalPath || !scopeIgnoreReady(root, agentsPath)) return false;
  const current = readGeneratedScopeIgnore(root, agentsPath);
  if (!current) return false;
  const next = scopeIgnore(root, agentsPath);
  const original = generatedScopeIgnore(root, originalPath);
  if (current === next) return false;
  if (current !== original) return false;
  const ignore = scopeIgnorePath(agentsPath);
  if (tracked(root, ignore) !== false) return false;
  const full = join(root, ...ignore.split("/"));
  writeExact(writer as RecordWriter | undefined, full, current, next, () => {
    if (!scopeIgnoreReady(root, agentsPath) || tracked(root, ignore) !== false) {
      throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
    }
    let now: string | undefined;
    try { now = readText(full); } catch { throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use."); }
    if (now !== original) throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
  }, preview);
  return true;
}

/** True when this folder already has a Git ignore file MEX did not write. Leave that file alone. */
function unownedScopeIgnore(root: string, path: string, isTracked: (path: string) => boolean | undefined): boolean {
  const ignore = scopeIgnorePath(path);
  if (isTracked(ignore) !== false) return true;
  try {
    const current = readText(join(root, ...ignore.split("/")));
    return current !== undefined && current !== scopeIgnore(root, path);
  } catch { return false; }
}

function excludeLists(root: string, path: string): boolean {
  const file = excludeFile(root);
  if (!file) return false;
  const text = snapshotBytes(readSnapshot(file, 1024 * 1024))?.toString("latin1") ?? "";
  const lines = (nativeExcludeBlock(text)?.[0].split(/\r?\n/u) ?? []).map(decodePatternLine);
  const exact = canonicalExcludeLine(path);
  if (exact && lines.includes(exact)) return true;
  const name = posix.basename(path);
  return lines.includes(name) && namedScopedRule(path);
}

type GitIgnoreState = "ignored" | "visible" | "unknown";

/** One check-ignore answer for direct writes and preview. `runGit` keeps a
 * checkout past 260 characters reachable; a miss must not look like ignored.
 * `visible` means Git would show the file. `unknown` means Git did not answer.
 * Preview runs before the planned exclude line is on disk, so a miss can still
 * be hidden. A working-tree `.gitignore` negation, or an authored exclude
 * suffix after MEX's block, still wins over that line. An info/exclude
 * negation whose verbose line is unambiguously earlier than the planned block
 * loses to that later hide. A lower-priority global negation does not win.
 * Unresolved exclude location stays visible. Direct writes honor Git as answered. */
function gitIgnoreState(root: string, path: string, plannedExclude = false): GitIgnoreState {
  const result = runGit({
    args: ["-C", root, "check-ignore", "-v", "-z", "--stdin", "--no-index"], input: path + "\0",
    mode: "once", maxBuffer: 4096, timeoutMs: 2_000,
  });
  if (result.kind !== "ok" && !(result.kind === "exit" && result.status === 1)) return "unknown";
  const [source, lineText, pattern] = result.stdout.split("\0");
  const negated = !!pattern?.startsWith("!");
  if (result.kind === "ok" && !negated) return "ignored";
  if (!plannedExclude) return "visible";
  if (!negated) return "ignored";
  const from = (source ?? "").replace(/\\/gu, "/");
  if (!from || posix.basename(from) === ".gitignore") return "visible";
  if (from === "info/exclude" || from.endsWith("/info/exclude")) {
    return plannedExcludeBeatsNegation(root, lineText) ? "ignored" : "visible";
  }
  return "ignored";
}

/** 1-based line of `index` in exclude text. Git reports the same numbering. */
function excludeLineNumber(text: string, index: number): number {
  let line = 1;
  const end = Math.min(Math.max(index, 0), text.length);
  for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** True when a planned MEX hide would be a later info/exclude rule than this
 * verbose match. An existing block is replaced in place; a missing block is
 * appended after every current pattern. Unreadable or unnumbered matches stay
 * false so the planned hide check fails closed. */
function plannedExcludeBeatsNegation(root: string, lineText: string | undefined): boolean {
  if (!/^[1-9][0-9]*$/u.test(lineText ?? "")) return false;
  const line = Number(lineText);
  const file = gitExcludePath(root);
  if (!file) return false;
  try {
    const text = snapshotBytes(readSnapshot(file, 1024 * 1024))?.toString("latin1") ?? "";
    const found = nativeExcludeBlock(text);
    if (found) return line < excludeLineNumber(text, found.index);
    return !!text && line <= excludeLineNumber(text, text.length);
  } catch { return false; }
}

function hiddenFromGit(root: string, path: string): boolean {
  const state = gitIgnoreState(root, path);
  if (state === "ignored") return true;
  if (state === "visible") return false;
  // Unknown may fall back to exclude only when nothing authored can override that line.
  return !hideOverridePossible(root, path) && excludeLists(root, path);
}

/** True when a working-tree `.gitignore` on the way to this path could override exclude.
 * The normal case with no such file skips Git. A symlink or unreadable parent still asks Git. */
function workingTreeIgnorePresent(root: string, rel: string): boolean {
  const parts = rel.split("/").slice(0, -1);
  let current = root;
  for (let i = 0; i <= parts.length; i++) {
    try {
      const ignore = lstatSync(join(current, ".gitignore"));
      if (ignore.isFile() || ignore.isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") return true;
    }
    if (i === parts.length) break;
    current = join(current, parts[i]!);
    try {
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
      return true;
    }
  }
  return false;
}

/** Authored lines after MEX's exclude block are later Git rules and can unhide a
 * listed path. Comments and blank lines cannot. A link or unreadable exclude
 * cannot prove the suffix is absent. Lines before the block lose to MEX's later
 * exact hides, so the default checkout with no suffix still skips Git. */
function authoredExcludeCanOverride(root: string): boolean {
  const file = gitExcludePath(root);
  if (!file) return !!gitRoot(root);
  try {
    const text = snapshotBytes(readSnapshot(file, 1024 * 1024))?.toString("latin1") ?? "";
    const found = nativeExcludeBlock(text);
    if (!found) return false;
    for (const raw of text.slice(found.index + found[0].length).split(/\r?\n/u)) {
      if (raw && !raw.startsWith("#")) return true;
    }
    return false;
  } catch { return true; }
}

function hideOverridePossible(root: string, path: string): boolean {
  return workingTreeIgnorePresent(root, path) || authoredExcludeCanOverride(root);
}

function personalHideState(root: string, path: string, preview: boolean, fallback: boolean): GitIgnoreState | undefined {
  if (!fallback && !hideOverridePossible(root, path)) return undefined;
  return gitIgnoreState(root, path, preview);
}

function gitignoreShowNote(path: string): string {
  return path === "AGENTS.md" || scopedAgents(path)
    ? `${path} was left out. This folder's .gitignore includes AGENTS.md, so Git would show the personal rule.`
    : `${path} was left out. Git would show the personal rule.`;
}

function protectScope(root: string, path: string, isTracked: (path: string) => boolean | undefined, writer?: RecordWriter, preview?: NativeWritePreview): boolean {
  const ignore = scopeIgnorePath(path);
  if (isTracked(ignore) !== false) return false;
  // parentOf would create this leaf before the journaled write, so a new folder
  // would look like one that already existed and uninstall would keep it.
  existingParent(root, path);
  const full = join(root, ...ignore.split("/"));
  let current: string | undefined;
  try { current = readText(full); } catch { return false; }
  const desired = scopeIgnore(root, path);
  if (current === undefined) writeExact(writer, full, undefined, desired, undefined, preview);
  return current === undefined || current === desired;
}

function unprotectScope(root: string, path: string, isTracked: (path: string) => boolean | undefined, writer?: RecordWriter, preview?: NativeWritePreview): void {
  const ignore = scopeIgnorePath(path);
  if (isTracked(ignore) !== false) return;
  const full = join(root, ...ignore.split("/"));
  const owned = scopeIgnore(root, path);
  let current: string | undefined;
  try { current = preview ? previewText(preview, full) : readText(full); } catch { return; }
  if (current === owned) writeExact(writer, full, current, undefined, () => {
    if (!scopeIgnoreReady(root, path) || isTracked(ignore) !== false || existsSync(join(root, path))) {
      throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
    }
    let now: string | undefined;
    try { now = readText(full); } catch { throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use."); }
    if (now !== owned) throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
  }, preview);
}

export interface WriteOptions {
  root: string;
  /** Where the local manifest lives: the project's folder in the MEX home. */
  projectDirectory?: string;
  /** Write and clean up only these files; the others' manifest is left alone. */
  only?: Sharing;
  /** Tracked copies of legacy learned rules require a reviewed shared update. */
  preserveTrackedLearned?: boolean;
  writer?: RecordWriter;
  siblingCheckouts?: readonly string[];
  preview?: NativeWritePreview;
  reader?: RecordReader;
}

const MAX_WORKTREES = 256;

type ListedWorktree = { path: string; bare: boolean; prunable: boolean };

function checkoutGitDir(root: string): "none" | "present" | "unknown" {
  try { lstatSync(join(root, ".git")); return "present"; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "none" : "unknown";
  }
}

function absoluteWorktreePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(path);
}

/** Worktree records from `git worktree list --porcelain -z`. Incomplete, quoted,
 * or oversized listings stay unknown so a missing peer cannot be treated as absent. */
function parseWorktreeListZ(porcelain: string): ListedWorktree[] | undefined {
  if (!porcelain.includes("\0")) return undefined;
  const records: string[][] = [];
  let current: string[] = [];
  for (const raw of porcelain.split("\0")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line) {
      if (current.length) { records.push(current); current = []; }
      continue;
    }
    current.push(line);
  }
  if (current.length) records.push(current);
  if (!records.length || records.length > MAX_WORKTREES) return undefined;
  const listed: ListedWorktree[] = [];
  for (const lines of records) {
    const head = lines[0];
    if (!head?.startsWith("worktree ")) return undefined;
    const path = head.slice("worktree ".length);
    if (!path || path.startsWith("\"") || path.includes("\uFFFD") || !absoluteWorktreePath(path)) return undefined;
    listed.push({
      path,
      bare: lines.includes("bare"),
      prunable: lines.some(line => line === "prunable" || line.startsWith("prunable ")),
    });
  }
  return listed;
}

function gitCommonDir(root: string): string | undefined {
  const file = gitExcludePath(root);
  return file ? dirname(dirname(file)) : undefined;
}

function worktreesFolder(common: string): "none" | "present" | "unknown" {
  try {
    const stat = lstatSync(join(common, "worktrees"));
    if (stat.isSymbolicLink() || !stat.isDirectory()) return "unknown";
    return "present";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "none" : "unknown";
  }
}

/** Git's linked worktrees for this checkout. Skip the Git start when the common
 * dir has no worktrees folder. Unknown means Git did not finish a complete list. */
function listLinkedWorktrees(root: string): { kind: "none" | "listed"; worktrees: ListedWorktree[] } | { kind: "unknown" } {
  const gitDir = checkoutGitDir(root);
  if (gitDir === "none") return { kind: "none", worktrees: [] };
  if (gitDir === "unknown") return { kind: "unknown" };
  const common = gitCommonDir(root);
  if (!common) return { kind: "unknown" };
  const folder = worktreesFolder(common);
  if (folder === "none") return { kind: "none", worktrees: [] };
  if (folder === "unknown") return { kind: "unknown" };
  const result = runGit({ args: ["-C", root, "worktree", "list", "--porcelain", "-z"], maxBuffer: 4 * 1024 * 1024 });
  if (result.kind !== "ok") return { kind: "unknown" };
  const worktrees = parseWorktreeListZ(result.stdout);
  return worktrees ? { kind: "listed", worktrees } : { kind: "unknown" };
}

type SiblingInspect = { kind: "self" | "missing" | "unrelated" | "unknown" } | { kind: "peer"; real: string };

function inspectSibling(root: string, checkout: string): SiblingInspect {
  try {
    const stat = lstatSync(checkout);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { kind: "unknown" };
    const real = realPath(checkout);
    if (real === root) return { kind: "self" };
    if (!sharesGitExclude(root, real)) return { kind: "unrelated" };
    return { kind: "peer", real };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing" } : { kind: "unknown" };
  }
}

/** Known siblings plus Git's actual linked worktrees. Only real checkouts that
 * share this exclude file are later inspected. Invalid listed paths and unproved
 * peers make discovery unknown. Unrelated repositories stay unread. */
function siblingCheckoutRoots(root: string, known: readonly string[]): { roots: string[]; unknown: boolean } {
  const roots = new Set<string>();
  let unknown = false;
  for (const checkout of known) {
    const found = inspectSibling(root, checkout);
    if (found.kind === "peer") roots.add(found.real);
    else if (found.kind === "unknown") unknown = true;
  }
  const listed = listLinkedWorktrees(root);
  if (listed.kind === "unknown") return { roots: [...roots], unknown: true };
  if (listed.kind === "listed") {
    for (const worktree of listed.worktrees) {
      if (worktree.bare) continue;
      const found = inspectSibling(root, worktree.path);
      if (found.kind === "self") continue;
      if (found.kind === "peer") { roots.add(found.real); continue; }
      if (worktree.prunable && found.kind === "missing") continue;
      unknown = true;
    }
  }
  return { roots: [...roots], unknown };
}

// Linked worktrees share Git's exclude file. Keep the paths still owned by the
// other checkout even when removing all local rules from this one.
function provenSiblingCheckouts(root: string, checkouts: readonly string[]): string[] {
  return checkouts.filter(checkout => {
    try { return realPath(checkout) !== root && sharesGitExclude(root, checkout); }
    catch { return false; }
  });
}

function siblingManifestFiles(manifest: NativeManifest, checkout: string): Record<string, string> | undefined {
  return manifest.checkouts?.[checkout] ?? Object.entries(manifest.checkouts ?? {}).find(([key]) => {
    try { return realPath(key) === realPath(checkout); } catch { return false; }
  })?.[1];
}

/** A stale sibling receipt is not an edit when that checkout's latest journal still proves the current generated bytes. */
function siblingPersonalState(reader: RecordReader | RecordWriter | undefined, checkout: string, path: string, digest: string): ReturnType<typeof personalAgentsState> {
  const state = personalAgentsState(checkout, path, digest);
  if (state === "edited" && journalOwnsCurrentPersonalFile(reader, checkout, path)) return "owned";
  return state;
}

function siblingStillPrivate(root: string, manifest: NativeManifest, checkouts: readonly string[], path: string, reader?: RecordReader | RecordWriter): boolean {
  if (!personalLocalPath(path)) return false;
  for (const checkout of provenSiblingCheckouts(root, checkouts)) {
    const digest = siblingManifestFiles(manifest, checkout)?.[path];
    if (!digest) continue;
    const state = siblingPersonalState(reader, checkout, path, digest);
    if (state === "unknown") return true;
    if ((state === "owned" || state === "case") && !generatedIgnoreHides(checkout, path, path)) return true;
  }
  return false;
}

/** Presence of an unregistered linked-worktree path. Do not read that file. */
function siblingPathKind(checkout: string, path: string): "absent" | "present" | "unknown" {
  try {
    const resolved = realPath(checkout);
    if (path !== "AGENTS.md") {
      const parent = existingParent(resolved, path);
      if (!parent) return personalPathPresence(resolved, path) === "absent" ? "absent" : "unknown";
    }
    return personalPathPresence(resolved, path);
  } catch { return "unknown"; }
}

/** Receipt for this path, including a case-only spelling already on disk. */
function siblingReceipt(manifest: NativeManifest, checkout: string, path: string): { path: string; digest: string } | undefined {
  const files = siblingManifestFiles(manifest, checkout);
  if (!files) return undefined;
  if (files[path]) return { path, digest: files[path]! };
  const spelled = spelledPersonalPath(checkout, path);
  if (spelled && spelled !== path && files[spelled]) return { path: spelled, digest: files[spelled]! };
  return undefined;
}

/** A linked worktree already has a person's file at this path: no receipt, or a
 * receipt whose bytes were edited. A generated marker alone is not ownership. */
function siblingBlocksSharedHide(root: string, manifest: NativeManifest, checkouts: readonly string[], path: string, reader?: RecordReader | RecordWriter): boolean {
  if (!personalLocalPath(path)) return false;
  for (const checkout of provenSiblingCheckouts(root, checkouts)) {
    const receipt = siblingReceipt(manifest, checkout, path);
    if (receipt) {
      const state = siblingPersonalState(reader, checkout, receipt.path, receipt.digest);
      if (state === "owned" || state === "case" || state === "missing") continue;
      return true;
    }
    if (siblingPathKind(checkout, path) !== "absent") return true;
  }
  return false;
}

function existingProtectedCopy(root: string, path: string, digest: string | undefined): boolean {
  if (!digest || !personalLocalPath(path)) return false;
  const state = personalAgentsState(root, path, digest);
  // Keep a hide that already protects this copy. Do not add a new shared line.
  return (state === "owned" || state === "case" || state === "unknown") && personalAgentsStillHidden(root, path);
}

/** One worktree discovery for paths a heal might newly hide. Unknown listing
 * blocks every add so a shared exclude cannot conceal an unseen checkout. */
export function evaluateAddedSharedHides(root: string, projectDirectory: string | undefined, paths: readonly string[], reader?: RecordReader | RecordWriter): {
  unknown: boolean;
  blocked: ReadonlySet<string>;
} {
  const unique = [...new Set(paths.filter(path => path === "AGENTS.md" || path.endsWith("/AGENTS.md")))];
  if (!unique.length) return { unknown: false, blocked: new Set() };
  let manifest: NativeManifest = { version: 1, files: {} };
  if (projectDirectory) {
    try { manifest = readNativeManifest(join(projectDirectory, LOCAL_MANIFEST)); }
    catch { return { unknown: true, blocked: new Set(unique) }; }
  }
  let resolved: string;
  try { resolved = realPath(root); }
  catch { return { unknown: true, blocked: new Set(unique) }; }
  const discovered = siblingCheckoutRoots(resolved, Object.keys(manifest.checkouts ?? {}));
  if (discovered.unknown) return { unknown: true, blocked: new Set(unique) };
  const blocked = new Set<string>();
  for (const path of unique) {
    if (siblingBlocksSharedHide(resolved, manifest, discovered.roots, path, reader)) blocked.add(path);
  }
  return { unknown: false, blocked };
}

function siblingExclusions(root: string, manifest: NativeManifest, checkouts: readonly string[], reader?: RecordReader | RecordWriter): string[] {
  const peers = provenSiblingCheckouts(root, checkouts).filter(checkout => Object.keys(manifest.checkouts?.[checkout] ?? {}).length);
  const others = new Set<string>();
  for (const checkout of peers) {
    try {
      for (const [name, digest] of Object.entries(manifest.checkouts![checkout] ?? {})) {
        if (personalLocalPath(name)) {
          const state = siblingPersonalState(reader, checkout, name, digest);
          // A known edit in the linked checkout must stay visible unless another checkout still needs the shared hide.
          if (state === "edited") continue;
        }
        others.add(name);
      }
    } catch { /* the other checkout might have been removed */ }
  }
  return [...others];
}

function recordedPathGone(root: string, name: string): boolean {
  try { return !existsSync(join(root, ...name.split("/"))); }
  catch { return false; }
}

function sharedManifestPaths(root: string): Set<string> | undefined {
  try {
    if (!existingParent(root, SHARED_MANIFEST)) return new Set();
    const text = readText(join(root, SHARED_MANIFEST));
    return text === undefined ? new Set() : new Set(Object.keys(parseManifest(text).files));
  } catch { return undefined; }
}

function localRuleCandidate(name: string): boolean {
  return scopedAgents(name) || namedScopedRule(name);
}

function containedRuleParent(root: string, name: string): boolean {
  try {
    if (name.split("/").some(part => part.toLowerCase() === ".git") || name.includes("\uFFFD")
      || process.platform === "win32" && name.includes("\\")) return false;
    const full = join(root, ...name.split("/"));
    return realPath(dirname(full)) === absolutePath(dirname(full));
  } catch { return false; }
}

/** Only a unique original-to-destination match with local-manifest or generated
 * scoped ownership is removed. Ambiguous copies stay, including shared files. */
function removeMovedRules(root: string, before: Record<string, string>, planned: Set<string>, result: NativeWrite, preview?: NativeWritePreview): string[] {
  const missing = Object.entries(before).filter(([name]) => localRuleCandidate(name) && recordedPathGone(root, name));
  if (!missing.length) return [];
  const byHash = new Map<string, string[]>();
  for (const [name, digest] of missing) {
    const key = posix.basename(name) + ":" + digest;
    byHash.set(key, [...byHash.get(key) ?? [], name]);
  }
  const list = (args: string[], allowEmpty = false) => {
    const listed = runGit({
      args: ["-C", root, "ls-files", "-z", ...args, "--",
        ":(glob)**/AGENTS.md", ":(glob)**/.gitignore", ":(glob)**/mex-local-area-*.md"],
      maxBuffer: 256 * 1024,
    });
    if (listed.kind === "ok" || allowEmpty && listed.kind === "exit" && listed.status === 1) return listed.stdout.split("\0");
    return undefined;
  };
  // Unknown is not an empty tree: a slow git must not delete a rule that may still be here.
  const ignored = list(["--others", "--ignored", "--exclude-standard"]);
  const loose = list(["--others", "--exclude-standard"]);
  const cached = list([], true);
  if (!ignored || !loose || !cached) return missing.map(([name]) => name);
  const shared = sharedManifestPaths(root);
  if (!shared) return missing.map(([name]) => name);
  const names = [...ignored, ...loose, ...cached];
  const byIgnore = new Map(missing.filter(([name]) => scopedAgents(name)).map(([name]) => [scopeIgnore(root, name), name]));
  const candidates = [...new Set(names.filter(Boolean).map(name =>
    posix.basename(name) === ".gitignore" ? posix.join(posix.dirname(name), "AGENTS.md") : name))]
    .filter(name => localRuleCandidate(name) && !planned.has(name) && !Object.hasOwn(before, name) && !shared.has(name));
  const known = trackMany(root, candidates.flatMap(name => scopedAgents(name) ? [name, scopeIgnorePath(name)] : [name]));
  type Claim = {
    dest: string; owner: string; current: string | undefined; currentHash: string | undefined;
    ignoredBy: string | undefined; ignoreOwner: boolean; edited: boolean;
  };
  const claims: Claim[] = [];
  const ambiguous = new Set<string>();
  for (const name of candidates) {
    try {
      if (!containedRuleParent(root, name)) continue;
      const full = join(root, ...name.split("/"));
      const ignore = join(dirname(full), ".gitignore");
      const ignoredBy = scopedAgents(name) ? readText(ignore) : undefined;
      const ignoreOwner = ignoredBy === undefined ? undefined : byIgnore.get(ignoredBy);
      const current = readText(full);
      const currentHash = current === undefined ? undefined : rawHashFile(full) ?? hash(current);
      const hashOwners = current?.includes(GENERATED_MARK) && currentHash
        ? byHash.get(posix.basename(name) + ":" + currentHash) ?? [] : [];
      if (hashOwners.length > 1) {
        hashOwners.forEach(path => ambiguous.add(path));
        result.kept.push(name);
        continue;
      }
      let owner = ignoreOwner;
      if (owner && hashOwners.length === 1 && hashOwners[0] !== owner) {
        ambiguous.add(owner);
        ambiguous.add(hashOwners[0]!);
        result.kept.push(name);
        continue;
      }
      // A heal retargets the generated ignore to the new folder. Ownership still
      // needs the unique local-manifest hash, never a guess from one vanished folder.
      if (!owner && hashOwners.length === 1 && ignoredBy && scopedAgents(name)
        && (ignoredBy === scopeIgnore(root, name) || ignoredBy === scopeIgnore(root, hashOwners[0]!))) {
        owner = hashOwners[0];
      }
      if (!owner && hashOwners.length === 1 && (!ignoredBy || !ignoredBy.startsWith("# mex: personal rules "))) {
        owner = hashOwners[0];
      }
      if (!owner) {
        if (hashOwners.length === 1) {
          ambiguous.add(hashOwners[0]!);
          result.kept.push(name);
        }
        continue;
      }
      if (current === undefined && !ignoreOwner && ignoredBy !== scopeIgnore(root, name)) continue;
      const edited = current !== undefined && (currentHash !== before[owner] || !current.includes(GENERATED_MARK));
      claims.push({ dest: name, owner, current, currentHash, ignoredBy, ignoreOwner: !!ignoreOwner, edited });
    } catch {
      result.kept.push(name);
    }
  }
  const byOwner = new Map<string, Claim[]>();
  const byDest = new Map<string, Claim[]>();
  for (const claim of claims) {
    byOwner.set(claim.owner, [...byOwner.get(claim.owner) ?? [], claim]);
    byDest.set(claim.dest, [...byDest.get(claim.dest) ?? [], claim]);
  }
  const retry = new Set<string>(ambiguous);
  const resolved = new Set<string>();
  const plannedActions: Array<Claim & { action: "delete" | "unhide" | "conflict" }> = [];
  for (const claim of claims) {
    const owners = byDest.get(claim.dest) ?? [];
    const dests = byOwner.get(claim.owner) ?? [];
    if (ambiguous.has(claim.owner) || owners.length !== 1 || dests.length !== 1) {
      retry.add(claim.owner);
      if (!result.kept.includes(claim.dest)) result.kept.push(claim.dest);
      continue;
    }
    const fileTracked = known.get(claim.dest);
    const ownsIgnore = !!(claim.ignoredBy && (claim.ignoreOwner || claim.ignoredBy === scopeIgnore(root, claim.dest)
      || claim.ignoredBy === scopeIgnore(root, claim.owner)));
    const ignoreTracked = ownsIgnore ? known.get(scopeIgnorePath(claim.dest)) : false;
    if (fileTracked !== false || ignoreTracked !== false) {
      retry.add(claim.owner);
      plannedActions.push({ ...claim, action: "conflict" });
      continue;
    }
    if (claim.edited) {
      plannedActions.push({ ...claim, action: "unhide" });
      continue;
    }
    if (claim.current !== undefined && claim.currentHash !== before[claim.owner]) {
      retry.add(claim.owner);
      plannedActions.push({ ...claim, action: "conflict" });
      continue;
    }
    plannedActions.push({ ...claim, action: "delete" });
  }
  for (const claim of plannedActions) {
    const full = join(root, ...claim.dest.split("/"));
    const ignore = join(dirname(full), ".gitignore");
    try {
      if (claim.action === "conflict") {
        result.kept.push(claim.dest);
        continue;
      }
      if (claim.action === "unhide") {
        if (claim.ignoredBy && (claim.ignoreOwner || claim.ignoredBy === scopeIgnore(root, claim.dest)
          || claim.ignoredBy === scopeIgnore(root, claim.owner))) {
          writeExact(undefined, ignore, claim.ignoredBy, undefined, preview ? () => {
            if (tracked(root, scopeIgnorePath(claim.dest)) !== false) {
              throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
            }
          } : undefined, preview, true);
        }
        result.kept.push(claim.dest);
        resolved.add(claim.owner);
        continue;
      }
      if (claim.current !== undefined) {
        writeExact(undefined, full, claim.current, undefined, preview ? () => {
          if (tracked(root, claim.dest) !== false) throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule was added to Git.");
        } : undefined, preview, true);
        result.removed.push(claim.dest);
      }
      if (claim.ignoredBy && (claim.ignoreOwner || claim.ignoredBy === scopeIgnore(root, claim.dest)
        || claim.ignoredBy === scopeIgnore(root, claim.owner))) {
        writeExact(undefined, ignore, claim.ignoredBy, undefined, preview ? () => {
          if (tracked(root, scopeIgnorePath(claim.dest)) !== false || existsSync(full)) {
            throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
          }
        } : undefined, preview, true);
      }
      resolved.add(claim.owner);
    } catch {
      retry.add(claim.owner);
    }
  }
  for (const [name] of missing) {
    if (resolved.has(name) || retry.has(name)) continue;
    if (!existsSync(join(root, posix.dirname(name)))) {
      result.notes.push(`If you moved ${name} out of this repo, delete that generated file there. MEX can't remove files outside this repo.`);
    }
  }
  return [...retry];
}

function journaledNativeFile(writer: RecordWriter, root: string, name: string): boolean {
  const rows = writer.db.prepare("SELECT path FROM installs WHERE key=? LIMIT ?")
    .all("native-v1:file", 16_384) as Array<{ path: string }>;
  for (const row of rows) {
    const rel = relative(root, row.path);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
    if (rel.split(sep).join("/") === name) return true;
  }
  return false;
}

/** Exact local-manifest ownership for a healed destination the journal never
 * wrote. Original journaled paths keep before/after restore semantics. */
function removeHealedRecordedRules(writer: RecordWriter, root: string, recorded: Record<string, string>, result: NativeWrite): string[] {
  const names = Object.keys(recorded).filter(name => name === "AGENTS.md" || localRuleCandidate(name));
  const present = names.filter(name => !recordedPathGone(root, name) && !journaledNativeFile(writer, root, name));
  if (!present.length) return [];
  const shared = sharedManifestPaths(root);
  if (!shared) return present;
  const known = trackMany(root, present.flatMap(name => scopedAgents(name) ? [name, scopeIgnorePath(name)] : [name]));
  const kept: string[] = [];
  for (const name of present) {
    if (shared.has(name)) continue;
    const digest = recorded[name]!;
    const full = join(root, ...name.split("/"));
    try {
      if (!containedRuleParent(root, name) && name !== "AGENTS.md") { kept.push(name); continue; }
      const current = readText(full);
      if (current === undefined) continue;
      const currentHash = rawHashFile(full) ?? hash(current);
      const fileTracked = known.get(name);
      if (fileTracked !== false) { kept.push(name); continue; }
      const ignore = scopedAgents(name) ? scopeIgnorePath(name) : undefined;
      const ignoredBy = ignore ? readText(join(root, ...ignore.split("/"))) : undefined;
      const ownsIgnore = ignoredBy === scopeIgnore(root, name);
      if (ownsIgnore && tracked(root, ignore!) !== false) { kept.push(name); continue; }
      if (currentHash !== digest || !current.includes(GENERATED_MARK)) {
        if (ownsIgnore) {
          writeExact(undefined, join(root, ...ignore!.split("/")), ignoredBy, undefined, () => {
            if (tracked(root, ignore!) !== false) {
              throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
            }
          }, undefined, true);
        }
        kept.push(name);
        continue;
      }
      writeExact(undefined, full, current, undefined, () => {
        if (tracked(root, name) !== false) throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule was added to Git.");
      }, undefined, true);
      result.removed.push(name);
      if (ownsIgnore && !existsSync(full)) {
        writeExact(undefined, join(root, ...ignore!.split("/")), ignoredBy, undefined, () => {
          if (tracked(root, ignore!) !== false || existsSync(full)) {
            throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
          }
        }, undefined, true);
      }
    } catch { kept.push(name); }
  }
  return kept;
}

/** Apply a plan. Shared files go to the working tree; local ones too, hidden from git. */
export function writeNative(plan: NativePlan, options: WriteOptions): NativeWrite {
  // A checkout root may use the OS's ordinary alias (/var on macOS). Resolve
  // that anchor once; containedDirectory still refuses redirected descendants.
  const root = realPath(options.root);
  const { preview, writer } = options;
  const reader = options.reader ?? writer;
  const result: NativeWrite = { written: [], unchanged: [], removed: [], kept: [], notes: [...plan.notes] };
  const manifestPath: Record<Sharing, string | undefined> = {
    shared: join(root, SHARED_MANIFEST),
    local: options.projectDirectory ? join(options.projectDirectory, LOCAL_MANIFEST) : undefined,
  };
  for (const sharing of options.only ? [options.only] : ["shared", "local"] as const) {
    const files = plan.files.filter(f => f.sharing === sharing);
    const manifestFile = manifestPath[sharing];
    if (!manifestFile) {
      if (files.length) result.notes.push("Local rule files need MEX set up on this machine; skipped.");
      continue;
    }
    const currentManifest = sharing === "shared" && !existingParent(root, SHARED_MANIFEST) ? undefined : readText(manifestFile);
    const manifest = parseManifest(currentManifest);
    const perCheckout = sharing === "local" && options.siblingCheckouts !== undefined;
    const before = perCheckout ? { files: manifest.checkouts?.[root] ?? manifest.files } : manifest;
    const knownSiblings = options.siblingCheckouts ?? Object.keys(manifest.checkouts ?? {});
    const discovered = sharing === "local" ? siblingCheckoutRoots(root, knownSiblings) : { roots: [...knownSiblings], unknown: false };
    // Unknown worktree discovery must not rewrite excludes or delete owned files.
    if (sharing === "local" && discovered.unknown) {
      result.notes.push("Personal rule files were left unchanged. Git didn't finish listing linked worktrees.");
      continue;
    }
    const siblingRoots = discovered.roots;
    const elsewhere = perCheckout ? siblingExclusions(root, manifest, siblingRoots, reader) : [];
    // Preflight both planned output and old cleanup paths. A manifest never
    // authorizes following a link, traversing outside, or touching other files.
    const paths = new Set([...Object.keys(before.files), ...files.map(f => f.path)]);
    for (const path of paths) {
      assertNativePath(path);
      if (existingParent(root, path)) readText(join(root, ...path.split("/")));
    }
    const local = sharing === "local";
    const oldExclude = local ? excludeFile(root) : undefined;
    const previousExclude = oldExclude
      ? snapshotBytes(preview?.snapshot(oldExclude) ?? readSnapshot(oldExclude, 1024 * 1024))?.toString("latin1") ?? ""
      : "";
    const previousBlock = oldExclude ? nativeExcludeBlock(previousExclude) : undefined;
    const listed = new Set((previousBlock?.[0] ?? "").split(/\r?\n/u).map(decodePatternLine));
    const needsExclude = (path: string) => {
      if (!scopedAgents(path)) return true;
      const line = canonicalExcludeLine(path);
      return line !== undefined && listed.has(line);
    };
    const isTracked = local ? localTracking(root, new Set([...paths, ...[...paths].filter(scopedAgents).map(scopeIgnorePath)])) : undefined;
    const learnedIds = (text: string | undefined) => new Set(text ? [...text.matchAll(/<!--\s*(?:mex:)?(mx_deep[a-z0-9]+)\s*-->/gu)].map(match => match[1]!) : []);
    // A committed generated file can carry a learned rule the person shared.
    // Leave that file alone only when this write would remove one of those ids.
    const dropsLearned = (path: string, current: string | undefined, next: string | undefined) => {
      if (local || !options.preserveTrackedLearned || !current?.includes(GENERATED_MARK) || tracked(root, path) === false) return false;
      const kept = learnedIds(next);
      for (const id of learnedIds(current)) if (!kept.has(id)) return true;
      return false;
    };
    const fallbackScopes = new Set<string>();
    const protectedScopes = new Set<string>();
    const released = new Set<string>();
    // Filled as this write records ownership. A later exclude pass must judge
    // the current checkout against these hashes, not the pre-write manifest.
    const after: NativeManifest = { version: 1, files: {} };
    if (isTracked) for (const path of paths) {
      if (scopedAgents(path) && unownedScopeIgnore(root, path, isTracked)) fallbackScopes.add(path);
    }
    if (local) for (const path of paths) {
      if (!personalLocalPath(path)) continue;
      const digest = before.files[path];
      if (!digest || !existingParent(root, path)) continue;
      try {
        const full = join(root, ...path.split("/"));
        const current = readText(full);
        if (current === undefined) continue;
        const state = personalAgentsState(root, path, digest);
        if (state === "unknown") continue;
        if (!localAgentsOwned(root, path, digest) && !journalOwnsCurrentPersonalFile(reader, root, path)) released.add(path);
      } catch { /* unreadable is unknown: keep the current hide */ }
    }
    const digestInCheckout = (checkout: string, path: string) => {
      if (checkout !== root) return manifest.checkouts?.[checkout]?.[path];
      // Preview still sees the bytes on disk. Use the planned hash only after a real write.
      if (preview && Object.hasOwn(before.files, path)) return before.files[path];
      return Object.hasOwn(after.files, path) ? after.files[path] : before.files[path];
    };
    const editedInCheckout = (checkout: string, path: string) => {
      const digest = digestInCheckout(checkout, path);
      if (!digest || !personalLocalPath(path) || personalAgentsState(checkout, path, digest) !== "edited") return false;
      // A stale manifest must not unhide the current generated bytes the journal still proves.
      return !journalOwnsCurrentPersonalFile(reader, checkout, path);
    };
    const siblingNeedsHide = (path: string) => siblingStillPrivate(root, manifest, siblingRoots, path, reader);
    const worktreeScopeIgnoreSafe = (path: string) =>
      !!isTracked && scopedAgents(path) && !fallbackScopes.has(path) && !unownedScopeIgnore(root, path, isTracked);
    const refusedShared = new Set<string>();
    const keptSharedConflict = new Set<string>();
    const protectedCopy = (path: string, digest: string | undefined) =>
      existingProtectedCopy(root, path, digest)
      || (personalLocalPath(path) && journalOwnsCurrentPersonalFile(reader, root, path) && personalAgentsStillHidden(root, path));
    if (local) for (const path of paths) {
      if (!siblingBlocksSharedHide(root, manifest, siblingRoots, path, reader)) continue;
      if (worktreeScopeIgnoreSafe(path)) continue;
      if (protectedCopy(path, before.files[path])) keptSharedConflict.add(path);
      else refusedShared.add(path);
    }
    const sharedEditConflict = (path: string) => siblingNeedsHide(path) && (
      editedInCheckout(root, path)
      || provenSiblingCheckouts(root, siblingRoots).some(checkout => editedInCheckout(checkout, path))
    );
    const notedConflict = new Set<string>();
    const noteSharedConflict = (path: string) => {
      if (notedConflict.has(path)) return;
      if (keptSharedConflict.has(path) || sharedEditConflict(path)) {
        notedConflict.add(path);
        result.notes.push(`${path} is still hidden because a linked worktree keeps a personal rule at that path. Change or remove the edited copy, or give each folder its own Git ignore, then run mex again.`);
      }
    };
    const noteAuthoredSibling = (path: string) => {
      if (notedConflict.has(path)) return;
      notedConflict.add(path);
      result.notes.push(`${path} was not written. A linked worktree already has that file, and Git's shared exclude would hide it.`);
    };
    const personalExcludePaths = (names: Iterable<string>) => [
      ...elsewhere.filter(path => !refusedShared.has(path)
        && (keptSharedConflict.has(path) || siblingNeedsHide(path) || !siblingBlocksSharedHide(root, manifest, siblingRoots, path, reader))
        && (needsExclude(path) || siblingNeedsHide(path) || keptSharedConflict.has(path))),
      ...[...names].filter(path => {
        if (refusedShared.has(path)) return false;
        if (keptSharedConflict.has(path)) { noteSharedConflict(path); return true; }
        if (siblingBlocksSharedHide(root, manifest, siblingRoots, path, reader) && !worktreeScopeIgnoreSafe(path)) return false;
        if (siblingNeedsHide(path)) { noteSharedConflict(path); return true; }
        return !released.has(path) && !protectedScopes.has(path) && !editedInCheckout(root, path)
          && (needsExclude(path) || fallbackScopes.has(path));
      }),
    ];
    if (local && !setExcluded(root, personalExcludePaths(paths), reader, preview)) {
      if (files.length) result.notes.push("Couldn't hide local rule files; personal files were not written.");
      continue;
    }
    const planned = new Set(files.map(f => f.path));
    for (const name of local ? removeMovedRules(root, before.files, planned, result, preview) : []) {
      // Keep the ownership proof so a later rebuild can finish the cleanup.
      after.files[name] = before.files[name];
    }
    for (const file of files) {
      if (isTracked) {
        const flag = isTracked(file.path);
        if (flag !== false) {
          result.kept.push(file.path);
          result.notes.push(flag
            ? `${file.path} is tracked; personal rules were not written.`
            : gitSlowSentence(`write ${file.path}`));
          continue;
        }
      }
      if (keptSharedConflict.has(file.path)) noteSharedConflict(file.path);
      if (refusedShared.has(file.path)) {
        noteAuthoredSibling(file.path);
        if (protectedCopy(file.path, before.files[file.path])) {
          result.kept.push(file.path);
          after.files[file.path] = before.files[file.path]!;
          continue;
        }
        planned.delete(file.path);
        if (before.files[file.path]) after.files[file.path] = before.files[file.path];
        continue;
      }
      // parentOf would create this leaf, and then a folder that was already there
      // would look the same as one this write created. Check existing ancestors
      // only; the journaled write claims the leaf when it is the call that creates it.
      existingParent(root, file.path);
      const full = join(root, ...file.path.split("/"));
      const current = readText(full);
      const currentDigest = current === undefined ? undefined : rawHashFile(full) ?? hash(current);
      const releaseHidden = () => {
        if (!local || !personalLocalPath(file.path)) return;
        if (scopedAgents(file.path)) releaseGeneratedScopeIgnore(root, file.path, scopeIgnore(root, file.path), writer, preview);
        if (siblingNeedsHide(file.path) || keptSharedConflict.has(file.path)) { noteSharedConflict(file.path); return; }
        released.add(file.path);
      };
      if (current !== undefined && !current.includes(GENERATED_MARK)) {
        result.notes.push(`${file.path} is yours; not written.`);
        releaseHidden();
        continue;
      }
      const converted = !local && current !== undefined && current !== file.text
        ? convertedSharedFile(root, file.path, current, before.files[file.path]) : undefined;
      if (current !== file.text && converted !== file.text && dropsLearned(file.path, current, file.text)) {
        result.kept.push(file.path);
        result.notes.push(`${file.path} has tracked learned rules. Update it through shared knowledge review.`);
        if (before.files[file.path]) after.files[file.path] = before.files[file.path];
        continue;
      }
      if (current !== undefined && current !== file.text && converted === undefined && currentDigest !== before.files[file.path]
        && !journalOwnsCurrentPersonalFile(reader, root, file.path)) {
        result.kept.push(file.path);
        if (before.files[file.path]) after.files[file.path] = before.files[file.path];
        releaseHidden();
        continue;
      }
      if (isTracked && scopedAgents(file.path) && !fallbackScopes.has(file.path)) {
        if (protectScope(root, file.path, isTracked, writer, preview)) protectedScopes.add(file.path);
        else if (unownedScopeIgnore(root, file.path, isTracked)) {
          fallbackScopes.add(file.path);
          if (!setExcluded(root, personalExcludePaths(paths), reader, preview)) {
            fallbackScopes.delete(file.path);
            result.notes.push(`${file.path} needs its own Git ignore file; personal rules were not written.`);
            planned.delete(file.path);
            continue;
          }
        } else {
          result.notes.push(`${file.path} needs its own Git ignore file; personal rules were not written.`);
          planned.delete(file.path);
          continue;
        }
      }
      // A negation in a working-tree .gitignore beats exclude. Writing the file would show it in Git.
      // Unknown is not hidden and not visible: keep an existing copy, and do not write a new one.
      const hide = local && !protectedScopes.has(file.path)
        ? personalHideState(root, file.path, !!preview, fallbackScopes.has(file.path))
        : undefined;
      if (hide === "visible" || hide === "unknown") {
        const owned = protectedCopy(file.path, before.files[file.path])
          || (current !== undefined && !!before.files[file.path] && current.includes(GENERATED_MARK)
            && (currentDigest === before.files[file.path] || hash(current) === before.files[file.path]));
        const unknown = hide === "unknown";
        if (owned && (keptSharedConflict.has(file.path) || unknown)) {
          result.kept.push(file.path);
          result.notes.push(unknown
            ? gitSlowSentence(`check whether Git hides ${file.path}`)
            : gitignoreShowNote(file.path));
          after.files[file.path] = before.files[file.path]!;
          continue;
        }
        result.notes.push(unknown
          ? gitSlowSentence(`check whether Git hides ${file.path}`)
          : gitignoreShowNote(file.path));
        planned.delete(file.path);
        continue;
      }
      if (current === file.text || converted === file.text) result.unchanged.push(file.path);
      else {
        writeExact(writer, full, current, file.text, isTracked && (preview || scopedAgents(file.path) || local && personalLocalPath(file.path)) ? () => {
          if (isTracked(file.path) !== false || (scopedAgents(file.path) && (protectedScopes.has(file.path)
            ? readText(join(root, scopeIgnorePath(file.path))) !== scopeIgnore(root, file.path)
            : !hiddenFromGit(root, file.path)))
            || (local && personalLocalPath(file.path) && !scopedAgents(file.path)
              && (!excludeLists(root, file.path)
                || hideOverridePossible(root, file.path) && !hiddenFromGit(root, file.path)))) {
            throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git protection changed.");
          }
        } : undefined, preview);
        result.written.push(file.path);
      }
      after.files[file.path] = hash(file.text);
    }
    for (const [path, wrote] of Object.entries(before.files)) {
      if (planned.has(path)) continue;
      if (isTracked && isTracked(path) !== false) { result.kept.push(path); continue; }
      if (!existingParent(root, path)) continue;
      const full = join(root, ...path.split("/"));
      const current = readText(full);
      if (dropsLearned(path, current, undefined)) {
        result.kept.push(path);
        result.notes.push(`${path} has tracked learned rules. Update it through shared knowledge review.`);
        after.files[path] = wrote;
        continue;
      }
      if (current === undefined || current.includes(GENERATED_MARK) && ((rawHashFile(full) ?? hash(current)) === wrote
        || !local && convertedSharedFile(root, path, current, wrote) !== undefined)) {
        if (local && current !== undefined && personalLocalPath(path)
          && hideOverridePossible(root, path) && gitIgnoreState(root, path, !!preview) === "unknown") {
          result.kept.push(path);
          after.files[path] = wrote;
          result.notes.push(gitSlowSentence(`check whether Git hides ${path}`));
          continue;
        }
        if (current !== undefined) {
          writeExact(writer, full, current, undefined, preview && isTracked ? () => {
            if (isTracked(path) !== false) throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule was added to Git.");
          } : undefined, preview);
          result.removed.push(path);
        }
        if (isTracked && scopedAgents(path)) unprotectScope(root, path, isTracked, writer, preview);
      }
      else { result.kept.push(path); after.files[path] = wrote; }
    }
    const changed = JSON.stringify(before.files) !== JSON.stringify(after.files);
    if (changed || currentManifest === undefined && Object.keys(after.files).length || perCheckout && !manifest.checkouts?.[root] && Object.keys(after.files).length) {
      if (sharing === "shared" && !preview) parentOf(root, SHARED_MANIFEST);
      const next = perCheckout ? { ...manifest, checkouts: { ...manifest.checkouts, [root]: after.files } } : after;
      const text = `${JSON.stringify(next, null, 2)}\n`;
      if (Buffer.byteLength(text) > 128 * 1024) throw new KnowledgeError("STORE_LIMIT", "The generated-file manifest is full.");
      writeExact(writer, manifestFile, currentManifest, text, undefined, preview);
    }
    if (local) for (const path of released) {
      if (scopedAgents(path)) releaseGeneratedScopeIgnore(root, path, scopeIgnore(root, path), writer, preview);
    }
    const nextExclude = local ? personalExcludePaths(Object.keys(after.files)) : [];
    if (local && !setExcluded(root, nextExclude, reader, preview)) {
      if (Object.keys(after.files).length) result.notes.push("Couldn't hide local rule files: no git exclude file here.");
    }
    if (local && preview) {
      const exclude = excludeFile(root);
      if (exclude) preview.watch(exclude);
      // Recheck hide and sibling conflicts only for files this apply writes or
      // newly hides. Edited copies stay in the plan and receipt while their
      // hide is released, and must not block that reveal.
      const alreadyExcluded = (path: string) => excludePatterns(path).some(line => listed.has(line));
      const hidePaths = [...new Set([
        ...result.written.filter(path => paths.has(path) && personalLocalPath(path)),
        ...nextExclude.filter(path => paths.has(path) && personalLocalPath(path) && !alreadyExcluded(path)),
      ])];
      const blockedAtPreview = new Set(hidePaths.filter(path => siblingBlocksSharedHide(root, manifest, siblingRoots, path, reader)));
      preview.beforeApply(live => {
        const discovered = siblingCheckoutRoots(root, knownSiblings);
        if (discovered.unknown) {
          throw new KnowledgeError("UNSAFE_NATIVE", "Git didn't finish listing linked worktrees.");
        }
        for (const path of hidePaths) {
          if (!blockedAtPreview.has(path) && siblingBlocksSharedHide(root, manifest, discovered.roots, path, live)
            && !worktreeScopeIgnoreSafe(path)) {
            throw new KnowledgeError("UNSAFE_NATIVE", `${path} was not written. A linked worktree already has that file, and Git's shared exclude would hide it.`);
          }
          if (!protectedScopes.has(path) && hideOverridePossible(root, path)) {
            const hide = gitIgnoreState(root, path, true);
            if (hide === "unknown") {
              throw new KnowledgeError("UNSAFE_NATIVE", gitSlowSentence(`check whether Git hides ${path}`));
            }
            if (hide !== "ignored") throw new KnowledgeError("UNSAFE_NATIVE", gitignoreShowNote(path));
          }
        }
      });
    }
  }
  return result;
}

type LegacyCheckout = { path: string; project_id: string };
const legacyCheckouts = "SELECT path,project_id FROM checkouts ORDER BY path";

export function restoreMovedNativeFiles(writer: RecordWriter): { restored: string[]; conflicts: string[]; notes: string[] } {
  const restored: string[] = [], conflicts: string[] = [], notes: string[] = [];
  for (const { path: root, project_id: project } of writer.db.prepare(legacyCheckouts).all() as LegacyCheckout[]) {
    if (!existsSync(root)) continue;
    try {
      const directory = containedDirectory(writer.location.home, ["projects", project]);
      if (!directory || realPath(root) !== root) continue;
      const manifest = parseManifest(readText(join(directory, LOCAL_MANIFEST)));
      const recorded = manifest.checkouts?.[root] ?? manifest.files;
      const result: NativeWrite = { written: [], unchanged: [], removed: [], kept: [], notes: [] };
      const missing = Object.fromEntries(Object.entries(recorded).filter(([name]) => recordedPathGone(root, name)));
      // Delete still-owned recorded files first, including a healed destination
      // whose original folder is still present, so exclude rollback cannot show them.
      const keptHere = removeHealedRecordedRules(writer, root, recorded, result);
      const remaining = removeMovedRules(root, missing, new Set(), result);
      restored.push(...result.removed.map(path => join(root, path)));
      conflicts.push(...[...result.kept, ...keptHere, ...remaining].map(path => join(root, path)));
      notes.push(...result.notes);
    } catch { conflicts.push(root); }
  }
  return { restored, conflicts, notes };
}

/** Before journaling existed, a manifest hash was the only proof of ownership. */
function legacyNativeFiles(home: string, checkouts: LegacyCheckout[], apply: boolean): { restored: string[]; conflicts: string[] } {
  const restored = new Set<string>(), conflicts = new Set<string>(), localManifests = new Map<string, boolean>();
  for (const { path: root, project_id: project } of checkouts) {
    if (!existsSync(root)) continue;
    let local: string | undefined;
    try {
      const dir = containedDirectory(home, ["projects", project]);
      if (dir) local = join(dir, LOCAL_MANIFEST);
    } catch { /* redirected project data is never read */ }
    for (const manifest of [join(root, SHARED_MANIFEST), local]) {
      if (!manifest) continue;
      try {
        if (realPath(root) !== root || manifest !== local && !existingParent(root, SHARED_MANIFEST)) continue;
        const content = readText(manifest);
        const parsed = content === undefined ? undefined : parseManifest(content);
        const files = parsed === undefined ? {} : manifest === local ? parsed.checkouts?.[root] ?? parsed.files : parsed.files;
        // Unknown is not "untracked": a slow git must not delete a generated file.
        const known = content === undefined ? undefined : trackMany(root, [SHARED_MANIFEST, ...Object.keys(files)]);
        if (content === undefined || manifest !== local && known?.get(SHARED_MANIFEST) !== false) continue;
        let kept = false;
        for (const [name, wrote] of Object.entries(files)) {
          if (!existingParent(root, name)) continue;
          const full = join(root, name);
          const current = readText(full);
          if (current === undefined) continue;
          if (known?.get(name) !== false) { kept = true; continue; }
          if (hash(current) !== wrote || !current.includes(GENERATED_MARK)) {
            kept = true; conflicts.add(full); continue;
          }
          if (apply) writeExact(undefined, full, current, undefined);
          restored.add(full);
        }
        if (manifest === local) {
          const exclude = excludeFile(root);
          if (!kept && exclude && nativeExcludeBlock(snapshotBytes(readSnapshot(exclude, 1024 * 1024))?.toString("latin1") ?? "")
            && (!apply || setExcluded(root, []))) restored.add(exclude);
          localManifests.set(manifest, kept || !!localManifests.get(manifest));
        } else if (!kept) {
          if (apply) writeExact(undefined, manifest, content, undefined);
          restored.add(manifest);
        }
      } catch { conflicts.add(manifest); }
    }
  }
  for (const [path, kept] of localManifests) {
    if (kept || conflicts.has(path)) continue;
    try {
      if (apply) writeExact(undefined, path, readText(path), undefined);
      restored.add(path);
    }
    catch { conflicts.add(path); }
  }
  return { restored: [...restored], conflicts: [...conflicts] };
}

export function restoreLegacyNativeFiles(writer: RecordWriter): { restored: string[]; conflicts: string[] } {
  return legacyNativeFiles(writer.location.home, writer.db.prepare(legacyCheckouts).all() as LegacyCheckout[], true);
}

export function previewLegacyNativeFiles(reader: RecordReader, home: string): string[] {
  const result = legacyNativeFiles(home, reader.all<LegacyCheckout>(legacyCheckouts), false);
  return [...new Set([...result.restored, ...result.conflicts])];
}
