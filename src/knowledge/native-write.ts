/**
 * Writes the planned native files. MEX only writes and removes files it
 * generated and nobody edited since; local files are hidden through git's
 * exclude file. The coordinator defers background writes between sessions.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gitSlowSentence, runGit } from "../git-run.js";
import { existsSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { containedDirectory, readBoundedTextFile } from "./files.js";
import { KnowledgeError } from "./contract.js";
import { bindGitCheckout } from "../record/git-checkout.js";
import { absolutePath, realPath } from "../record/project.js";
import type { NativePlan, Sharing } from "./native-plan.js";
import { GENERATED_MARK } from "./rule-files.js";
import { changeNativeFile, EXCLUDE_END, EXCLUDE_START, excludeBeforeBlock, journalOwnsNativeFile, nativeExcludeBlock } from "./native-journal.js";
import { equalSnapshot, readSnapshot, snapshotBytes, type Snapshot } from "../install/files.js";
import type { RecordReader, RecordWriter } from "../record/index.js";
import { canonicalExcludeLine, decodePatternLine, exactExcludePath } from "./personal-exclude-fast.js";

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
  const parts = path.split("/");
  if (!parts.length || !parts.every(part => /^[A-Za-z0-9._-]+$/u.test(part) && part !== "." && part !== "..")
    // The three forms native-plan writes: AGENTS.md, Claude Code's rules and Copilot's path-scoped instructions.
    || !(posix.basename(path) === "AGENTS.md" || /^\.claude\/rules\/mex[\w-]*\.md$/u.test(path) || /^\.github\/instructions\/mex[\w-]*\.instructions\.md$/u.test(path))) {
    throw new KnowledgeError("UNSAFE_NATIVE", "A generated file has an unsafe path.");
  }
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

  snapshot(path: string): Snapshot {
    return this.#latest.get(path) ?? readSnapshot(path, 1024 * 1024);
  }

  add(path: string, before: Snapshot, after: Snapshot, kind: NativeChange["kind"], guard?: () => void, unrecorded?: true) {
    if (equalSnapshot(before, after)) return;
    this.changes.push({ path, before, after, kind, guard, unrecorded });
    this.#latest.set(path, after);
  }

  apply(writer: RecordWriter) {
    // Check all original bytes and modes before starting, then the writer
    // checks again at each individual replacement.
    const checked = new Set<string>();
    for (const { path, before } of this.changes) {
      if (checked.has(path)) continue;
      checked.add(path);
      if (!equalSnapshot(readSnapshot(path, 1024 * 1024), before)) {
        throw new KnowledgeError("UNSAFE_NATIVE", "A rule file changed after it was checked.");
      }
    }
    for (const { path, before, after, kind, guard, unrecorded } of this.changes) {
      changeNativeFile(unrecorded ? undefined : writer, path, before, after, kind, guard);
    }
  }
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

function existingParent(root: string, path: string): string | undefined {
  const parts = path.split("/").slice(0, -1);
  return parts.length ? containedDirectory(root, parts) : root;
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

/** True when git says the path is tracked, false when it says not, undefined when git did not answer. */
function tracked(root: string, path: string): boolean | undefined {
  const result = runGit({ args: ["-C", root, "ls-files", "--error-unmatch", "--", literalPathspec(path)], maxBuffer: 64 * 1024 });
  if (result.kind === "ok") return true;
  if (result.kind === "exit" && result.status === 1) return false;
  if (result.kind === "exit" && result.status === 128 && /not a git repository/i.test(result.stderr)) return false;
  if (result.kind === "missing") return false;
  return undefined;
}

/**
 * One `ls-files` for every path. Listed paths are tracked. A missing git or a
 * folder that is not a repository is not tracked. Anything unanswered stays unknown,
 * which must not be treated as free to delete.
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
    } else if (result.kind === "missing" || (result.kind === "exit" && result.status === 128 && /not a git repository/i.test(result.stderr))) {
      for (const path of group) out.set(path, false);
    } else {
      for (const path of group) out.set(path, undefined);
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

function scopeIgnore(root: string, path: string): string {
  return `# mex: personal rules ${hash(root + "\0" + path)}\n/AGENTS.md\n/.gitignore\n/.mex-install-*\n`;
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

/** `visible` means a rule in this repo forces the file into Git. `unknown` means Git did not answer. */
function gitIgnoreState(root: string, path: string): "ignored" | "visible" | "unknown" {
  // `-C` has to be a path Git can open. A checkout past 260 characters is not,
  // and a miss must not look like "ignored": that writes a rule Git would show.
  const checkout = bindGitCheckout(root, ["check-ignore", "-q", "--no-index", "--", path]);
  try {
    execFileSync("git", checkout.args, { stdio: "ignore", windowsHide: true, timeout: 2000 });
    return "ignored";
  } catch (error) { return (error as { status?: number }).status === 1 ? "visible" : "unknown"; }
  finally { checkout.close(); }
}

function hiddenFromGit(root: string, path: string): boolean {
  const state = gitIgnoreState(root, path);
  return state === "ignored" || (state === "unknown" && excludeLists(root, path));
}

/** The planned exact info/exclude line loses only to a working-tree
 * .gitignore negation. The actual write still checks Git after installing it. */
function ignoredWithPlannedExclude(root: string, path: string): boolean {
  const result = runGit({
    args: ["-C", root, "check-ignore", "-v", "-z", "--stdin", "--no-index"], input: path + "\0",
    mode: "once", maxBuffer: 4096, timeoutMs: 2_000,
  });
  if (result.kind !== "ok") return result.kind === "exit" && result.status === 1;
  const [source, , pattern] = result.stdout.split("\0");
  return !(source?.split("/").at(-1) === ".gitignore" && !source.startsWith("/") && !/^[a-z]:/iu.test(source) && pattern?.startsWith("!"));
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
  const full = join(root, ignore);
  const owned = scopeIgnore(root, path);
  if (readText(full) === owned) writeExact(writer, full, owned, undefined, () => {
    if (isTracked(ignore) !== false || existsSync(join(root, path))) throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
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

// Linked worktrees share Git's exclude file. Keep the paths still owned by the
// other checkout even when removing all local rules from this one.
function siblingExclusions(root: string, manifest: NativeManifest, checkouts: readonly string[]): string[] {
  const peers = checkouts.filter(checkout => Object.keys(manifest.checkouts?.[checkout] ?? {}).length);
  const exclude = peers.length ? excludeFile(root) : undefined;
  if (!exclude || !existsSync(exclude)) return [];
  const path = realPath(exclude);
  const others = new Set<string>();
  for (const checkout of peers) {
    try {
      const file = excludeFile(checkout);
      if (!file || realPath(file) !== path) continue;
      for (const name of Object.keys(manifest.checkouts![checkout])) others.add(name);
    } catch { /* the other checkout might have been removed */ }
  }
  return [...others];
}

/** Only exact, untracked files with proof from a vanished scope are removed.
 * Older installations have no accompanying ignore file. */
function removeMovedRules(root: string, before: Record<string, string>, planned: Set<string>, result: NativeWrite, preview?: NativeWritePreview): string[] {
  const missing = Object.entries(before).filter(([name]) =>
    (scopedAgents(name) || namedScopedRule(name)) && !existsSync(join(root, posix.dirname(name))));
  if (!missing.length) return [];
  const byHash = new Map<string, string[]>();
  for (const [name, digest] of missing) {
    const key = posix.basename(name) + ":" + digest;
    byHash.set(key, [...byHash.get(key) ?? [], name]);
  }
  const list = (flags: string[]) => {
    const result = runGit({
      args: ["-C", root, "ls-files", "-z", ...flags, "--exclude-standard", "--",
        ":(glob)**/AGENTS.md", ":(glob)**/.gitignore", ":(glob)**/mex-local-area-*.md"],
      maxBuffer: 256 * 1024,
    });
    return result.kind === "ok" ? result.stdout.split("\0") : undefined;
  };
  // Unknown is not an empty tree: a slow git must not delete a rule that may still be here.
  const ignored = list(["--others", "--ignored"]), loose = list(["--others"]);
  if (!ignored || !loose) return missing.map(([name]) => name);
  const names = [...ignored, ...loose];
  const byIgnore = new Map(missing.filter(([name]) => scopedAgents(name)).map(([name]) => [scopeIgnore(root, name), name]));
  const candidates = [...new Set(names.filter(Boolean).map(name =>
    posix.basename(name) === ".gitignore" ? posix.join(posix.dirname(name), "AGENTS.md") : name))]
    .filter(name => (scopedAgents(name) || namedScopedRule(name)) && !planned.has(name) && !Object.hasOwn(before, name));
  const known = trackMany(root, candidates.flatMap(name => scopedAgents(name) ? [name, scopeIgnorePath(name)] : [name]));
  const retry = new Set<string>();
  const resolved = new Set<string>();
  for (const name of new Set(names.filter(Boolean).map(name =>
    posix.basename(name) === ".gitignore" ? posix.join(posix.dirname(name), "AGENTS.md") : name))) {
    if ((!scopedAgents(name) && !namedScopedRule(name)) || planned.has(name) || Object.hasOwn(before, name)) continue;
    let original: string[] | undefined;
    try {
      if (name.split("/").some(part => part.toLowerCase() === ".git") || name.includes("\uFFFD")
        || process.platform === "win32" && name.includes("\\")) continue;
      const full = join(root, name);
      if (realPath(dirname(full)) !== absolutePath(dirname(full))) continue;
      const ignore = join(dirname(full), ".gitignore");
      const ignoredBy = scopedAgents(name) ? readText(ignore) : undefined;
      const owner = ignoredBy === undefined ? undefined : byIgnore.get(ignoredBy);
      if (owner) original = [owner];
      const current = readText(full);
      if (!owner && current?.includes(GENERATED_MARK)) original = byHash.get(posix.basename(name) + ":" + hash(current));
      if (!original || current === undefined && !owner) continue;
      const fileTracked = known.get(name);
      const ignoreTracked = owner ? known.get(scopeIgnorePath(name)) : false;
      // Unknown is not "untracked": a slow git must not delete a file that may be in the index.
      if (fileTracked !== false || ignoreTracked !== false
        || current !== undefined && (owner ? hash(current) !== before[owner] : ignoredBy?.startsWith("# mex: personal rules "))) {
        original.forEach(path => retry.add(path));
        result.kept.push(name);
        continue;
      }
      // The source directory is gone. Uninstall must not recreate its contents
      // at the destination when it replays the original writes.
      if (current !== undefined) {
        writeExact(undefined, full, current, undefined, preview ? () => {
          if (tracked(root, name) !== false) throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule was added to Git.");
        } : undefined, preview, true);
        result.removed.push(name);
      }
      if (owner) writeExact(undefined, ignore, ignoredBy, undefined, preview ? () => {
        if (tracked(root, scopeIgnorePath(name)) !== false || existsSync(full)) {
          throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
        }
      } : undefined, preview, true);
      for (const path of original) resolved.add(path);
    } catch {
      original?.forEach(path => retry.add(path));
    }
  }
  for (const [name] of missing) {
    if (resolved.has(name) || retry.has(name)) continue;
    result.notes.push(`If you moved ${name} out of this repo, delete that generated file there. MEX can't remove files outside this repo.`);
  }
  return [...retry];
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
    const elsewhere = perCheckout ? siblingExclusions(root, manifest, options.siblingCheckouts!) : [];
    // Preflight both planned output and old cleanup paths. A manifest never
    // authorizes following a link, traversing outside, or touching other files.
    const paths = new Set([...Object.keys(before.files), ...files.map(f => f.path)]);
    for (const path of paths) {
      assertNativePath(path);
      if (existingParent(root, path)) readText(join(root, ...path.split("/")));
    }
    const local = sharing === "local";
    const oldExclude = local && [...paths, ...elsewhere].some(scopedAgents) ? excludeFile(root) : undefined;
    const previousBlock = oldExclude ? nativeExcludeBlock(snapshotBytes(readSnapshot(oldExclude, 1024 * 1024))?.toString("latin1") ?? "") : undefined;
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
    if (isTracked) for (const path of paths) {
      if (scopedAgents(path) && unownedScopeIgnore(root, path, isTracked)) fallbackScopes.add(path);
    }
    const personalExcludePaths = (names: Iterable<string>) => [
      ...elsewhere.filter(needsExclude),
      ...[...names].filter(path => !protectedScopes.has(path) && (needsExclude(path) || fallbackScopes.has(path))),
    ];
    if (local && !setExcluded(root, personalExcludePaths(paths), reader, preview)) {
      if (files.length) result.notes.push("Couldn't hide local rule files; personal files were not written.");
      continue;
    }
    const after: NativeManifest = { version: 1, files: {} };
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
      // parentOf would create this leaf, and then a folder that was already there
      // would look the same as one this write created. Check existing ancestors
      // only; the journaled write claims the leaf when it is the call that creates it.
      existingParent(root, file.path);
      const full = join(root, ...file.path.split("/"));
      const current = readText(full);
      if (current !== undefined && !current.includes(GENERATED_MARK)) { result.notes.push(`${file.path} is yours; not written.`); continue; }
      const converted = !local && current !== undefined && current !== file.text
        ? convertedSharedFile(root, file.path, current, before.files[file.path]) : undefined;
      if (current !== file.text && converted !== file.text && dropsLearned(file.path, current, file.text)) {
        result.kept.push(file.path);
        result.notes.push(`${file.path} has tracked learned rules. Update it through shared knowledge review.`);
        if (before.files[file.path]) after.files[file.path] = before.files[file.path];
        continue;
      }
      if (current !== undefined && current !== file.text && converted === undefined && hash(current) !== before.files[file.path]
        && !journalOwnsNativeFile(reader, full, current)) {
        result.kept.push(file.path);
        if (before.files[file.path]) after.files[file.path] = before.files[file.path];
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
      // A negation in the folder's own .gitignore beats exclude. Writing the file would show it in Git.
      if (fallbackScopes.has(file.path) && !(preview ? ignoredWithPlannedExclude(root, file.path) : hiddenFromGit(root, file.path))) {
        result.notes.push(`${file.path} was left out. This folder's .gitignore includes AGENTS.md, so Git would show the personal rule.`);
        planned.delete(file.path);
        continue;
      }
      if (current === file.text || converted === file.text) result.unchanged.push(file.path);
      else {
        writeExact(writer, full, current, file.text, isTracked && (preview || scopedAgents(file.path)) ? () => {
          if (isTracked(file.path) !== false || (scopedAgents(file.path) && (protectedScopes.has(file.path)
            ? readText(join(root, scopeIgnorePath(file.path))) !== scopeIgnore(root, file.path)
            : !hiddenFromGit(root, file.path)))) {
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
      if (current === undefined || current.includes(GENERATED_MARK) && (hash(current) === wrote
        || !local && convertedSharedFile(root, path, current, wrote) !== undefined)) {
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
    if (local && !setExcluded(root, personalExcludePaths(Object.keys(after.files)), reader, preview)) {
      if (Object.keys(after.files).length) result.notes.push("Couldn't hide local rule files: no git exclude file here.");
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
      const result: NativeWrite = { written: [], unchanged: [], removed: [], kept: [], notes: [] };
      const remaining = removeMovedRules(root, manifest.checkouts?.[root] ?? manifest.files, new Set(), result);
      restored.push(...result.removed.map(path => join(root, path)));
      conflicts.push(...[...result.kept, ...remaining].map(path => join(root, path)));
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
