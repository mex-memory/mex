/**
 * Writes the planned native files. MEX only writes and removes files it
 * generated and nobody edited since; local files are hidden through git's
 * exclude file. The coordinator defers background writes between sessions.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { containedDirectory, readBoundedTextFile } from "./files.js";
import { KnowledgeError } from "./contract.js";
import { absolutePath, realPath } from "../record/project.js";
import type { NativePlan, Sharing } from "./native-plan.js";
import { GENERATED_MARK } from "./rule-files.js";
import { changeNativeFile, EXCLUDE_END, EXCLUDE_START, excludeBeforeBlock, journalOwnsNativeFile, nativeExcludeBlock } from "./native-journal.js";
import { readSnapshot, snapshotBytes } from "../install/files.js";
import type { RecordReader, RecordWriter } from "../record/index.js";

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

function writeExact(writer: RecordWriter | undefined, path: string, before: string | undefined, after: string | undefined,
  beforeWrite?: () => void): void {
  const current = readSnapshot(path, 1024 * 1024);
  if (current.data !== (before === undefined ? null : Buffer.from(before).toString("base64"))) {
    throw new KnowledgeError("UNSAFE_NATIVE", "A generated file changed while MEX was rebuilding it.");
  }
  changeNativeFile(writer, path, current, { data: after === undefined ? null : Buffer.from(after).toString("base64"),
    mode: current.data === null ? 0o644 : current.mode }, "file", beforeWrite);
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

function tracked(root: string, path: string): boolean {
  try {
    execFileSync("git", ["-C", root, "ls-files", "--error-unmatch", "--", literalPathspec(path)],
      { stdio: "ignore", windowsHide: true, timeout: 2000 });
    return true;
  } catch (error) { return (error as { status?: number }).status !== 1; }
}

function gitPath(root: string, name: string): string | undefined {
  try {
    const path = execFileSync("git", ["-C", root, "rev-parse", "--git-path", name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
    return path ? (path.startsWith("/") || /^[A-Za-z]:/u.test(path) ? path : join(root, path)) : undefined;
  } catch { return undefined; }
}

/** git's per-clone exclude file (worktrees share it). */
export function excludeFile(root: string): string | undefined {
  return gitPath(root, "info/exclude");
}

function indexRevision(index: string): string | undefined {
  try {
    const stat = statSync(index, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : undefined; }
}

function localTracking(root: string, paths: ReadonlySet<string>): (path: string) => boolean {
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
  try {
    const output = execFileSync("git", ["-C", root, "ls-files", "-z", "--", ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    // Like --error-unmatch on a single path, a tracked descendant counts as a match.
    for (const name of output.split("\0")) {
      for (let path = name; path && path !== "."; path = posix.dirname(path)) {
        matches.add(fold(path));
      }
    }
  } catch { return check; }
  // Git can stage a file during a rebuild. Recheck against the current index before touching it.
  return path => indexRevision(index) === revision ? matches.has(fold(path)) : check(path);
}

/** A scoped AGENTS.md normally travels with its own directory ignore file.
 * Other personal rule files, and a scoped AGENTS.md whose folder already has
 * a Git ignore file, are listed by exact path. */
function excludePatterns(path: string): string[] {
  const name = posix.basename(path);
  if (namedScopedRule(path)) return [name];
  // The exact path hides the file where it is. The bare name still hides it after the folder moves.
  if (name === "AGENTS.md" && path.includes("/")) return [`/${path}`, "AGENTS.md"];
  return [`/${path}`];
}

function negationPattern(path: string): string {
  return `!/${path.replace(/[\\*?[\]]/gu, match => `\\${match}`)}`;
}

/** Other AGENTS.md files must stay visible. Undefined means the list could not be read; the caller then keeps exact paths only. */
function listAgentsMd(root: string): string[] | undefined {
  try {
    // `--ignored` lists only ignored files, so a visible AGENTS.md needs its own call.
    const list = (flags: string[]) => execFileSync("git", ["-C", root, "-c", "core.quotepath=off", "ls-files", "-z", ...flags, "--exclude-standard", "--", ":(glob)**/AGENTS.md", ":(glob)AGENTS.md"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 2000, maxBuffer: 256 * 1024 }).split("\0");
    return [...new Set([...list(["--cached"]), ...list(["--others"]), ...list(["--others", "--ignored"])])].filter(Boolean);
  } catch { return undefined; }
}

/** Line numbers of patterns inside MEX's own exclude block. A person's `AGENTS.md` line outside it still hides files. */
function ourBlanketLines(root: string): Set<number> {
  const file = excludeFile(root);
  const lines = new Set<number>();
  if (!file) return lines;
  const text = snapshotBytes(readSnapshot(file, 1024 * 1024))?.toString("latin1") ?? "";
  const rows = text.split(/\r?\n/u);
  let inside = false;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i] === EXCLUDE_START) { inside = true; continue; }
    if (rows[i] === EXCLUDE_END) inside = false;
    else if (inside) lines.add(i + 1);
  }
  return lines;
}

/** Paths the bare `AGENTS.md` pattern would hide, and that nothing else already hides. Undefined when Git did not answer. */
function filesToUnhide(root: string, paths: readonly string[]): Set<string> | undefined {
  const want = new Set(paths);
  if (!want.size) return want;
  let output = "";
  try {
    output = execFileSync("git", ["-C", root, "-c", "core.quotepath=off", "check-ignore", "-v", "-z", "--no-index", "--stdin"],
      { input: [...want].join("\0") + "\0", encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], windowsHide: true, timeout: 2000, maxBuffer: 1024 * 1024 });
  } catch (error) {
    const failed = error as { status?: number; stdout?: string };
    if (failed.status !== 1) return undefined;
    output = String(failed.stdout ?? "");
  }
  const ours = ourBlanketLines(root);
  const unhide = new Set<string>();
  const seen = new Set<string>();
  const records = output.split("\0");
  for (let i = 0; i + 3 < records.length; i += 4) {
    const source = records[i].replace(/\\/gu, "/");
    const line = Number(records[i + 1]);
    const pattern = records[i + 2];
    const path = records[i + 3].replace(/\\/gu, "/");
    if (!want.has(path)) continue;
    seen.add(path);
    // Verbose check-ignore prints a re-include too. A leading ! means the file stays visible.
    if (pattern.startsWith("!")) unhide.add(path);
    else if (source.endsWith(".git/info/exclude") && ours.has(line) && pattern === "AGENTS.md") unhide.add(path);
  }
  for (const path of want) if (!seen.has(path)) unhide.add(path);
  return unhide;
}

function excludeLines(root: string, paths: readonly string[], protectedHashes: ReadonlySet<string>): string[] {
  const positives = [...new Set(paths.flatMap(excludePatterns))].sort();
  if (!positives.includes("AGENTS.md")) return positives;
  const found = listAgentsMd(root);
  if (!found || found.length > 256) return positives.filter(pattern => pattern !== "AGENTS.md");
  const personal = new Set(paths);
  const candidates: string[] = [];
  for (const rel of found) {
    const path = rel.replace(/\\/gu, "/");
    if (!path || path.includes("\n") || path.split("/").some(part => !part || part === "." || part === "..")) continue;
    if (posix.basename(path) !== "AGENTS.md" || personal.has(path)) continue;
    let text: string | undefined;
    try { text = readText(join(root, path)); } catch { text = undefined; }
    // Unreadable, or a moved copy of a personal rule: leave the blanket in place.
    if (text === undefined || text.includes(GENERATED_MARK) && protectedHashes.has(hash(text))) continue;
    candidates.push(path);
  }
  const unhide = filesToUnhide(root, candidates);
  if (!unhide) return positives.filter(pattern => pattern !== "AGENTS.md");
  const negations = [...new Set(candidates.filter(path => unhide.has(path)).map(negationPattern))].sort();
  return [...positives, ...negations];
}

export function setExcluded(root: string, paths: string[], writer?: RecordWriter, protectedHashes: ReadonlySet<string> = new Set()): boolean {
  const file = excludeFile(root);
  if (!file) return false;
  const before = readSnapshot(file, 1024 * 1024);
  const current = snapshotBytes(before)?.toString("latin1") ?? "";
  const found = nativeExcludeBlock(current);
  const patterns = excludeLines(root, paths, protectedHashes);
  const block = patterns.length ? `${EXCLUDE_START}\n${patterns.join("\n")}\n${EXCLUDE_END}\n` : "";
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
  changeNativeFile(writer, file, before, { data: restoreAbsent ? null : Buffer.from(next, "latin1").toString("base64"), mode: before.mode }, "exclude");
  return true;
}

const scopedAgents = (path: string) => path.endsWith("/AGENTS.md");
const scopeIgnorePath = (path: string) => posix.join(posix.dirname(path), ".gitignore");

function scopeIgnore(root: string, path: string): string {
  return `# mex: personal rules ${hash(root + "\0" + path)}\n/AGENTS.md\n/.gitignore\n/.mex-install-*\n`;
}

/** True when this folder already has a Git ignore file MEX did not write. Leave that file alone. */
function unownedScopeIgnore(root: string, path: string, isTracked: (path: string) => boolean): boolean {
  const ignore = scopeIgnorePath(path);
  if (isTracked(ignore)) return true;
  try {
    const current = readText(join(root, ...ignore.split("/")));
    return current !== undefined && current !== scopeIgnore(root, path);
  } catch { return false; }
}

function excludeLists(root: string, path: string): boolean {
  const file = excludeFile(root);
  if (!file) return false;
  const text = snapshotBytes(readSnapshot(file, 1024 * 1024))?.toString("latin1") ?? "";
  const lines = nativeExcludeBlock(text)?.[0].split(/\r?\n/u) ?? [];
  if (lines.includes(`/${path}`)) return true;
  const name = posix.basename(path);
  return lines.includes(name) && (namedScopedRule(path) || name === "AGENTS.md" && path.includes("/"));
}

/** `visible` means a rule in this repo forces the file into Git. `unknown` means Git did not answer. */
function gitIgnoreState(root: string, path: string): "ignored" | "visible" | "unknown" {
  try {
    execFileSync("git", ["-C", root, "check-ignore", "-q", "--no-index", "--", path], { stdio: "ignore", windowsHide: true, timeout: 2000 });
    return "ignored";
  } catch (error) { return (error as { status?: number }).status === 1 ? "visible" : "unknown"; }
}

function hiddenFromGit(root: string, path: string): boolean {
  const state = gitIgnoreState(root, path);
  return state === "ignored" || (state === "unknown" && excludeLists(root, path));
}

function protectScope(root: string, path: string, isTracked: (path: string) => boolean, writer?: RecordWriter): boolean {
  const ignore = scopeIgnorePath(path);
  if (isTracked(ignore)) return false;
  // parentOf would create this leaf before the journaled write, so a new folder
  // would look like one that already existed and uninstall would keep it.
  existingParent(root, path);
  const full = join(root, ...ignore.split("/"));
  let current: string | undefined;
  try { current = readText(full); } catch { return false; }
  const desired = scopeIgnore(root, path);
  if (current === undefined) writeExact(writer, full, undefined, desired);
  return current === undefined || current === desired;
}

function unprotectScope(root: string, path: string, isTracked: (path: string) => boolean, writer?: RecordWriter): void {
  const ignore = scopeIgnorePath(path);
  if (isTracked(ignore)) return;
  const full = join(root, ignore);
  const owned = scopeIgnore(root, path);
  if (readText(full) === owned) writeExact(writer, full, owned, undefined, () => {
    if (isTracked(ignore) || existsSync(join(root, path))) throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git ignore file is still in use.");
  });
}

export interface WriteOptions {
  root: string;
  /** Where the local manifest lives: the project's folder in the MEX home. */
  projectDirectory?: string;
  /** Write and clean up only these files; the others' manifest is left alone. */
  only?: Sharing;
  writer?: RecordWriter;
  siblingCheckouts?: readonly string[];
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
function removeMovedRules(root: string, before: Record<string, string>, planned: Set<string>, result: NativeWrite): string[] {
  const missing = Object.entries(before).filter(([name]) =>
    (scopedAgents(name) || namedScopedRule(name)) && !existsSync(join(root, posix.dirname(name))));
  if (!missing.length) return [];
  const byHash = new Map<string, string[]>();
  for (const [name, digest] of missing) {
    const key = posix.basename(name) + ":" + digest;
    byHash.set(key, [...byHash.get(key) ?? [], name]);
  }
  let names: string[];
  try {
    const list = (flags: string[]) => execFileSync("git", ["-C", root, "ls-files", "-z", ...flags,
      "--exclude-standard", "--", ":(glob)**/AGENTS.md", ":(glob)**/.gitignore", ":(glob)**/mex-local-area-*.md"],
    { encoding: "utf8", windowsHide: true, timeout: 2000, maxBuffer: 256 * 1024 }).split("\0");
    names = [...list(["--others", "--ignored"]), ...list(["--others"])];
  } catch { return missing.map(([name]) => name); }
  const byIgnore = new Map(missing.filter(([name]) => scopedAgents(name)).map(([name]) => [scopeIgnore(root, name), name]));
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
      if (tracked(root, name) || owner && tracked(root, scopeIgnorePath(name))
        || current !== undefined && (owner ? hash(current) !== before[owner] : ignoredBy?.startsWith("# mex: personal rules "))) {
        original.forEach(path => retry.add(path));
        result.kept.push(name);
        continue;
      }
      // The source directory is gone. Uninstall must not recreate its contents
      // at the destination when it replays the original writes.
      if (current !== undefined) {
        writeExact(undefined, full, current, undefined);
        result.removed.push(name);
      }
      if (owner) writeExact(undefined, ignore, ignoredBy, undefined);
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
    const needsExclude = (path: string) => !scopedAgents(path) || previousBlock?.[0].split(/\r?\n/u).includes(`/${path}`);
    const isTracked = local ? localTracking(root, new Set([...paths, ...[...paths].filter(scopedAgents).map(scopeIgnorePath)])) : undefined;
    const fallbackScopes = new Set<string>();
    const protectedScopes = new Set<string>();
    const protectedRules = new Set<string>();
    for (const file of files) if (posix.basename(file.path) === "AGENTS.md") protectedRules.add(hash(file.text));
    for (const [path, wrote] of Object.entries(before.files)) if (posix.basename(path) === "AGENTS.md") protectedRules.add(wrote);
    if (isTracked) for (const path of paths) {
      if (scopedAgents(path) && unownedScopeIgnore(root, path, isTracked)) fallbackScopes.add(path);
    }
    const personalExcludePaths = (names: Iterable<string>) => [
      ...elsewhere.filter(needsExclude),
      ...[...names].filter(path => !protectedScopes.has(path) && (needsExclude(path) || fallbackScopes.has(path))),
    ];
    if (local && !setExcluded(root, personalExcludePaths(paths), options.writer, protectedRules)) {
      if (files.length) result.notes.push("Couldn't hide local rule files; personal files were not written.");
      continue;
    }
    const after: NativeManifest = { version: 1, files: {} };
    const planned = new Set(files.map(f => f.path));
    for (const name of local ? removeMovedRules(root, before.files, planned, result) : []) {
      // Keep the ownership proof so a later rebuild can finish the cleanup.
      after.files[name] = before.files[name];
    }
    for (const file of files) {
      if (isTracked?.(file.path)) {
        result.kept.push(file.path);
        result.notes.push(`${file.path} is tracked; personal rules were not written.`);
        continue;
      }
      // parentOf would create this leaf, and then a folder that was already there
      // would look the same as one this write created. Check existing ancestors
      // only; the journaled write claims the leaf when it is the call that creates it.
      existingParent(root, file.path);
      const full = join(root, ...file.path.split("/"));
      const current = readText(full);
      if (current !== undefined && !current.includes(GENERATED_MARK)) { result.notes.push(`${file.path} is yours; not written.`); continue; }
      if (current !== undefined && current !== file.text && hash(current) !== before.files[file.path]
        && !journalOwnsNativeFile(options.writer, full, current)) {
        result.kept.push(file.path);
        if (before.files[file.path]) after.files[file.path] = before.files[file.path];
        continue;
      }
      if (isTracked && scopedAgents(file.path) && !fallbackScopes.has(file.path)) {
        if (protectScope(root, file.path, isTracked, options.writer)) protectedScopes.add(file.path);
        else if (unownedScopeIgnore(root, file.path, isTracked)) {
          fallbackScopes.add(file.path);
          if (!setExcluded(root, personalExcludePaths(paths), options.writer, protectedRules)) {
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
      if (fallbackScopes.has(file.path) && !hiddenFromGit(root, file.path)) {
        result.notes.push(`${file.path} was left out. This folder's .gitignore includes AGENTS.md, so Git would show the personal rule.`);
        planned.delete(file.path);
        continue;
      }
      if (current === file.text) result.unchanged.push(file.path);
      else {
        writeExact(options.writer, full, current, file.text, isTracked && scopedAgents(file.path) ? () => {
          if (isTracked!(file.path) || (protectedScopes.has(file.path)
            ? readText(join(root, scopeIgnorePath(file.path))) !== scopeIgnore(root, file.path)
            : !hiddenFromGit(root, file.path))) {
            throw new KnowledgeError("UNSAFE_NATIVE", "A generated rule's Git protection changed.");
          }
        } : undefined);
        result.written.push(file.path);
      }
      after.files[file.path] = hash(file.text);
    }
    for (const [path, wrote] of Object.entries(before.files)) {
      if (planned.has(path)) continue;
      if (isTracked?.(path)) { result.kept.push(path); continue; }
      if (!existingParent(root, path)) continue;
      const full = join(root, ...path.split("/"));
      const current = readText(full);
      if (current === undefined || hash(current) === wrote && current.includes(GENERATED_MARK)) {
        if (current !== undefined) { writeExact(options.writer, full, current, undefined); result.removed.push(path); }
        if (isTracked && scopedAgents(path)) unprotectScope(root, path, isTracked, options.writer);
      }
      else { result.kept.push(path); after.files[path] = wrote; }
    }
    const changed = JSON.stringify(before.files) !== JSON.stringify(after.files);
    if (changed || currentManifest === undefined && Object.keys(after.files).length || perCheckout && !manifest.checkouts?.[root] && Object.keys(after.files).length) {
      if (sharing === "shared") parentOf(root, SHARED_MANIFEST);
      const next = perCheckout ? { ...manifest, checkouts: { ...manifest.checkouts, [root]: after.files } } : after;
      const text = `${JSON.stringify(next, null, 2)}\n`;
      if (Buffer.byteLength(text) > 128 * 1024) throw new KnowledgeError("STORE_LIMIT", "The generated-file manifest is full.");
      writeExact(options.writer, manifestFile, currentManifest, text);
    }
    if (local && !setExcluded(root, personalExcludePaths(Object.keys(after.files)), options.writer, protectedRules)) {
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
        if (content === undefined || manifest !== local && tracked(root, SHARED_MANIFEST)) continue;
        const parsed = parseManifest(content);
        const files = manifest === local ? parsed.checkouts?.[root] ?? parsed.files : parsed.files;
        let kept = false;
        for (const [name, wrote] of Object.entries(files)) {
          if (!existingParent(root, name)) continue;
          const full = join(root, name);
          const current = readText(full);
          if (current === undefined) continue;
          if (tracked(root, name)) { kept = true; continue; }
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
