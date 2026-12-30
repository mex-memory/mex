import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { assertUntracked, equalSnapshot, readSnapshot, replaceFile, samePath, snapshotBytes, type Snapshot } from "../install/files.js";
import { RecordReader, type RecordWriter } from "../record/index.js";
import { recordCreatedParent } from "../install/directories.js";
import { absolutePath, checkoutKey, realPath } from "../record/project.js";
import { containedDirectory } from "./files.js";
import { existingParent, LOCAL_MANIFEST, localReceipts, parseManifest, type NativeManifest } from "./native-manifest.js";
import {
  decodePatternLine, exactExcludePath, gitExcludeIdentity, gitRoot, isSafeRel, nativeExcludeLines, rawSha256, readRegularState,
} from "./personal-exclude-fast.js";

const PREFIX = "native-v1:";
const MAX_ROWS = 16_384;
const LIMIT = 1024 * 1024;
const GENERATED_MARK = "<!-- mex:generated";
const GENERATED_IGNORE = /^# mex: personal rules sha256:[a-f0-9]{64}\n\/AGENTS\.md\n\/\.gitignore\n\/\.mex-install-\*\n$/u;
const snapshot = z.object({
  mode: z.number().int().min(0).max(0o777),
  data: z.union([
    z.null(),
    z.string().max(2 * LIMIT).refine(value => Buffer.from(value, "base64").toString("base64") === value),
  ]),
}).strict();
const kindSchema = z.enum(["file", "exclude"]);
type Kind = z.infer<typeof kindSchema>;
type Row = { id: number; path: string; key: string; old_value: string; new_value: string };
type Parsed = { row: Row; kind: Kind; portable: string; before: Snapshot; after: Snapshot };

export const EXCLUDE_START = "# mex: local rule files (generated, personal)";
export const EXCLUDE_END = "# mex: end";
const excludePattern = /^# mex: local rule files \(generated, personal\)\r?\n[\s\S]*?^# mex: end(?:\r?\n|$)/mu;
export function nativeExcludeBlock(text: string): RegExpExecArray | null {
  return excludePattern.exec(text);
}

function parseSnapshot(value: string): Snapshot {
  return snapshot.parse(JSON.parse(value));
}

function generatedIgnore(value: Snapshot): boolean {
  if (value.data === null) return false;
  const text = snapshotBytes(value)?.toString("utf8");
  return !!text && GENERATED_IGNORE.test(text);
}

/** Create, delete, or retarget a scoped ignore only between authenticated MEX markers. */
function safeGitignoreChange(before: Snapshot, after: Snapshot): boolean {
  if (before.data === null && after.data === null) return false;
  if (before.data !== null && !generatedIgnore(before)) return false;
  if (after.data !== null && !generatedIgnore(after)) return false;
  return true;
}

function safeJournalPath(path: string, kind: Kind): boolean {
  const portable = path.replace(/\\/gu, "/");
  return isAbsolute(path) && !portable.split("/").includes("..") && (kind === "exclude" ? /\/info\/exclude$/u.test(portable)
    : /(?:\/(?:AGENTS\.md|\.gitignore|native-local\.json)|\/\.mex\/native\.json|\/\.claude\/rules\/mex[\w-]*\.md|\/\.github\/instructions\/mex[\w-]*\.instructions\.md)$/u.test(portable));
}

export function excludeBeforeBlock(reader: RecordReader | RecordWriter | undefined, file: string): Snapshot | undefined {
  const sql = "SELECT old_value FROM installs WHERE path=? AND key=? ORDER BY id DESC LIMIT ?";
  const rows = reader instanceof RecordReader ? reader.iterate<{ old_value: string }>(sql, file, PREFIX + "exclude", MAX_ROWS)
    : reader?.db.prepare(sql).iterate(file, PREFIX + "exclude", MAX_ROWS);
  for (const row of rows ?? []) {
    const previous = parseSnapshot(String(row.old_value));
    if (!nativeExcludeBlock(snapshotBytes(previous)?.toString("latin1") ?? "")) return previous;
  }
  return undefined;
}

export function journalOwnsNativeFile(reader: RecordReader | RecordWriter | undefined, file: string, text: string): boolean {
  const sql = "SELECT new_value FROM installs WHERE path=? AND key=? ORDER BY id DESC LIMIT 1";
  const row = reader instanceof RecordReader ? reader.get<{ new_value: string }>(sql, file, PREFIX + "file")
    : reader?.db.prepare(sql).get(file, PREFIX + "file");
  if (typeof row?.new_value !== "string") return false;
  try {
    const written = parseSnapshot(row.new_value);
    return written.data === Buffer.from(text).toString("base64");
  } catch { return false; }
}

/** Each intent commits before the write. The next lock prevents uninstall undoing a pending write. */
export function changeNativeFile(writer: RecordWriter | undefined, file: string, expected: Snapshot, after: Snapshot,
  kind: Kind = "file", beforeWrite?: () => void): void {
  if (equalSnapshot(expected, after)) return;
  if (!writer) { beforeWrite?.(); replaceFile(file, expected, after); return; }
  const db = writer.db;
  db.exec("BEGIN IMMEDIATE");
  let id: number | bigint;
  try {
    const count = db.prepare("SELECT count(*) n FROM installs WHERE key LIKE ?").get(PREFIX + "%")!;
    if (Number(count.n) >= MAX_ROWS) throw new Error("The rule-file journal is full. Run mex uninstall before continuing.");
    id = db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
      .run("mex", file, PREFIX + kind, JSON.stringify(expected), JSON.stringify(after), new Date().toISOString()).lastInsertRowid;
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = db.prepare("SELECT key FROM installs WHERE id=?").get(id);
    if (current?.key !== PREFIX + kind) throw new Error("MEX was uninstalled during the rule-file update.");
    try {
      // A guard that fails must not create a folder or publish the file.
      // Claim a folder this write creates only after that, still before the bytes.
      beforeWrite?.();
      if (kind === "file" && after.data !== null) recordCreatedParent(writer, file);
      replaceFile(file, expected, after);
    }
    catch (error) {
      db.prepare("UPDATE installs SET key=? WHERE id=?").run("cancelled:" + PREFIX + kind, id);
      throw error;
    }
  } finally { db.exec("COMMIT"); }
}

export function nativeUninstallPaths(reader: RecordReader): string[] {
  return reader.all<{ path: string }>("SELECT DISTINCT path FROM installs WHERE key LIKE ? ORDER BY path LIMIT ?", PREFIX + "%", MAX_ROWS)
    .map(row => row.path);
}

function excludeBlockLines(block: string | undefined): string[] {
  if (!block) return [];
  return block.split(/\r?\n/u).map(decodePatternLine).filter(line => line && line !== EXCLUDE_START && line !== EXCLUDE_END);
}

function undoExclude(current: Snapshot, before: Snapshot, after: Snapshot): Snapshot | undefined {
  if (current.data === null) return current;
  const now = snapshotBytes(current)?.toString("latin1") ?? "";
  const oldBlock = nativeExcludeBlock(snapshotBytes(before)?.toString("latin1") ?? "");
  const newBlock = nativeExcludeBlock(snapshotBytes(after)?.toString("latin1") ?? "");
  const found = nativeExcludeBlock(now);
  if (!found && newBlock) return current;
  const foundText = found?.[0].replace(/\r\n/gu, "\n");
  const newText = newBlock?.[0].replace(/\r\n/gu, "\n");
  if (foundText !== newText) {
    // A previous uninstall may have kept only the lines that still hide generated bytes.
    const kept = excludeBlockLines(found?.[0]);
    const afterLines = new Set(excludeBlockLines(newBlock?.[0]));
    if (!found || !newBlock || !kept.length || kept.some(line => !afterLines.has(line))) return undefined;
  }
  const offset = found?.index ?? now.length;
  const text = now.slice(0, offset) + (oldBlock?.[0] ?? "") + now.slice(offset + (found?.[0].length ?? 0));
  return { data: Buffer.from(text, "latin1").toString("base64"), mode: current.mode };
}

function checkoutRelative(path: string): string | undefined {
  const root = gitRoot(dirname(path));
  if (!root) return undefined;
  const rel = relative(root, path).split(sep).join("/");
  return rel && !rel.startsWith("..") ? rel : undefined;
}

function privateManagedFile(portable: string): boolean {
  return /(?:^|\/)(?:AGENTS\.md|\.claude\/rules\/mex[\w-]*\.md|\.github\/instructions\/mex[\w-]*\.instructions\.md)$/u.test(portable);
}

/** Generated bytes MEX wrote, still unresolved. User originals and restored files do not count. */
function unresolvedManagedBytes(path: string, rows: readonly Parsed[]): boolean | "unknown" {
  try {
    const now = readSnapshot(path, LIMIT);
    if (now.data === null) return false;
    const original = rows[0]!.before;
    if (original.data !== null && original.data === now.data) return false;
    return rows.some(item => item.after.data !== null && item.after.data === now.data);
  } catch { return "unknown"; }
}

function checkoutExcludeIdentity(folder: string): string | undefined {
  const root = gitRoot(folder);
  return root ? gitExcludeIdentity(root) : undefined;
}

function pathErrno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function missingPath(error: unknown): boolean {
  return pathErrno(error) === "ENOENT";
}

/** Canonical identity of a journaled info/exclude path. Missing parents stay identifiable; links and unreadability do not. */
function canonicalJournaledExclude(file: string): string | undefined {
  try { return realPath(file); }
  catch (error) {
    if (!missingPath(error)) return undefined;
    try { return join(realPath(dirname(file)), "exclude"); }
    catch (parentError) {
      if (!missingPath(parentError)) return undefined;
      try { return join(realPath(dirname(dirname(file))), "info", "exclude"); }
      catch (grandError) {
        if (!missingPath(grandError)) return undefined;
        return absolutePath(file);
      }
    }
  }
}

function journalExcludeIdentity(file: string): string | undefined {
  const portable = file.replace(/\\/gu, "/");
  if (!isAbsolute(file) || portable.split("/").includes("..") || !/\/info\/exclude$/u.test(portable)) return undefined;
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return undefined;
  } catch (error) {
    if (!missingPath(error)) return undefined;
  }
  return canonicalJournaledExclude(file);
}

function pathListed(paths: ReadonlySet<string>, path: string): boolean {
  if (paths.has(path)) return true;
  for (const item of paths) if (samePath(item, path)) return true;
  return false;
}

/** Exclude protection this restore must leave in place, by Git exclude identity. */
type Protection = { keep: Map<string, Set<string>>; hold: Set<string>; all: boolean };

/** Keep the hide lines for `path`, or its whole exclude when the facts are unknown. */
function protect(protection: Protection, path: string, unknown = false): void {
  const identity = checkoutExcludeIdentity(dirname(path));
  const rel = checkoutRelative(path);
  if (!identity) { protection.all = true; return; }
  if (unknown || !rel) { protection.hold.add(identity); return; }
  const keep = protection.keep.get(identity) ?? new Set<string>();
  keep.add(rel);
  protection.keep.set(identity, keep);
}

function ownedExcludeLines(rows: readonly Parsed[]): Set<string> {
  const owned = new Set<string>();
  for (const item of rows) {
    for (const snapshot of [item.before, item.after]) {
      for (const line of excludeBlockLines(nativeExcludeBlock(snapshotBytes(snapshot)?.toString("latin1") ?? "")?.[0])) owned.add(line);
    }
  }
  return owned;
}

function excludeLinePath(line: string): string | undefined {
  const decoded = decodePatternLine(line);
  return exactExcludePath(decoded) ?? (decoded && !decoded.includes("/") && !decoded.startsWith("!") ? decoded : undefined);
}

function lineStillHides(line: string, keep: ReadonlySet<string>): boolean {
  const rel = excludeLinePath(line);
  if (!rel) return true;
  if (keep.has(rel)) return true;
  return !rel.includes("/") && [...keep].some(path => path === rel || path.endsWith(`/${rel}`));
}

/** Keep only owned exclude lines that still hide unresolved generated files in this Git exclude. */
function retainExcludeProtection(file: string, keep: ReadonlySet<string>, owned: ReadonlySet<string>): boolean {
  const now = readSnapshot(file, LIMIT);
  if (now.data === null) throw new Error("A generated rule file still needs its Git exclude file.");
  const current = snapshotBytes(now)?.toString("latin1") ?? "";
  const found = nativeExcludeBlock(current);
  if (!found) throw new Error("A generated rule file still needs its Git exclude file.");
  const existing = excludeBlockLines(found[0]);
  if (existing.some(line => !owned.has(line))) throw new Error("A generated rule file was edited.");
  const lines = existing.filter(line => lineStillHides(line, keep));
  if (!lines.length) return false;
  lines.sort();
  const block = Buffer.from(`${EXCLUDE_START}\n${lines.join("\n")}\n${EXCLUDE_END}\n`, "utf8").toString("latin1");
  const next = current.slice(0, found.index) + block + current.slice(found.index + found[0].length);
  if (next !== current) replaceFile(file, now, { data: Buffer.from(next, "latin1").toString("base64"), mode: now.mode });
  return true;
}

function markRestored(db: RecordWriter["db"], rows: readonly Row[], restored: Set<string>): void {
  for (const row of rows) {
    db.prepare("UPDATE installs SET key=? WHERE id=?").run("restored:" + row.key, row.id);
    restored.add(row.path);
  }
}

function chainHolds(rows: readonly Parsed[]): boolean {
  for (let i = 1; i < rows.length; i++) {
    if (!equalSnapshot(rows[i]!.before, rows[i - 1]!.after)) return false;
  }
  return true;
}

function knownSnapshot(now: Snapshot, rows: readonly Parsed[]): boolean {
  return rows.some(item => equalSnapshot(now, item.before) || equalSnapshot(now, item.after));
}

type AgentsState = "owned" | "authored" | "missing" | "unknown";

function journalChain(files: ReadonlyMap<string, Parsed[]>, path: string): Parsed[] | undefined {
  const direct = files.get(path);
  if (direct) return direct.slice().reverse();
  for (const [key, rows] of files) {
    if (samePath(key, path)) return rows.slice().reverse();
  }
  return undefined;
}

function knownGeneratedBytes(now: Snapshot, rows: readonly Parsed[]): boolean {
  return now.data !== null && rows.some(item => item.after.data !== null && item.after.data === now.data);
}

type Checkout = { path: string; project_id: string };
type ManifestSource = NativeManifest | null | undefined;

const isLocalManifest = (path: string) => path.replace(/\\/gu, "/").endsWith(`/${LOCAL_MANIFEST}`);
const manifestProject = (path: string) => basename(dirname(path));

/** One spelling per file, resolving aliases above it but never the leaf. */
export function canonicalFile(path: string): string {
  return absolutePath(join(checkoutKey(dirname(path)), basename(path)));
}

/** The resolved checkout, null when it is gone, undefined when that cannot be told. */
function liveCheckout(path: string): string | null | undefined {
  if (!isAbsolute(path)) return null;
  try { return lstatSync(path).isDirectory() ? realPath(path) : null; }
  catch (error) { return missingPath(error) || pathErrno(error) === "ENOTDIR" ? null : undefined; }
}

/** The manifest these bytes hold: null when absent, undefined when unreadable or invalid. */
function manifestSource(read: () => Snapshot): ManifestSource {
  try {
    const text = snapshotBytes(read())?.toString("utf8");
    return text === undefined ? null : parseManifest(text);
  } catch { return undefined; }
}

/** The latest manifest this journal row recorded, once both of its snapshots verify. */
function journaledManifest(row: Pick<Row, "old_value" | "new_value">): ManifestSource {
  return manifestSource(() => {
    const before = parseSnapshot(row.old_value), after = parseSnapshot(row.new_value);
    return after.data === null ? before : after;
  });
}

/** Whether generated bytes matching one of these receipts remain at exactly this path.
 * No receipts at all means the receipts themselves could not be verified. */
function recordedFileState(root: string, rel: string, receipts: readonly string[]): boolean | "unknown" {
  try {
    if (!existingParent(root, rel)) return false;
    const found = readRegularState(join(root, ...rel.split("/")), LIMIT);
    if (found.kind === "missing") return false;
    if (found.kind !== "bytes") return "unknown";
    if (!found.bytes.includes(GENERATED_MARK)) return false;
    return receipts.length ? receipts.includes(rawSha256(found.bytes)) : "unknown";
  } catch { return "unknown"; }
}

/**
 * A healed move leaves generated bytes at a path the file journal never wrote.
 * A receipt for that exact checkout and path, in the current local manifest or
 * in its latest verified journal snapshot, proves them. The journal's receipt
 * wins when both name that path; an unverified journal leaves it unknown.
 * Manifests and excludes the journal never touched stay with legacy cleanup.
 * Returns the journaled local manifests that must stay for a later retry.
 */
function protectRecordedFiles(writer: RecordWriter, rows: readonly Row[], within: ((path: string) => boolean) | undefined,
  protection: Protection, conflicts: Set<string>): Set<string> {
  const retained = new Set<string>();
  const inScope = (path: string) => !within || within(path);
  const excludes = new Set<string>(), settled = new Set<string>();
  const manifests = new Map<string, { path: string; row?: Row }>();
  for (const row of rows) {
    if (!isAbsolute(row.path)) continue;
    if (row.key === PREFIX + "exclude") {
      const identity = inScope(row.path) ? journalExcludeIdentity(row.path) : undefined;
      if (identity) excludes.add(identity);
    } else if (isLocalManifest(row.path)) {
      const key = canonicalFile(row.path);
      if (!manifests.has(key)) manifests.set(key, { path: row.path, row });
    } else if (inScope(row.path) && !conflicts.has(row.path)) settled.add(absolutePath(row.path));
  }
  if (!excludes.size && !manifests.size) return retained;

  const registered = new Map<string, string[]>();
  for (const { path, project_id } of writer.db.prepare("SELECT path,project_id FROM checkouts ORDER BY path LIMIT ?").all(MAX_ROWS) as Checkout[]) {
    const list = registered.get(project_id) ?? [];
    list.push(path);
    registered.set(project_id, list);
  }
  if (excludes.size) for (const project of registered.keys()) {
    try {
      const folder = containedDirectory(writer.location.home, ["projects", project]);
      const path = folder && join(folder, LOCAL_MANIFEST);
      if (path && !manifests.has(canonicalFile(path))) manifests.set(canonicalFile(path), { path });
    } catch { /* redirected project data is never read */ }
  }

  for (const { path, row } of manifests.values()) {
    const current = manifestSource(() => readSnapshot(path, LIMIT));
    const journaled = row ? journaledManifest(row) : null;
    const sources = [current, journaled].filter((source): source is NativeManifest => !!source);
    const unverified = journaled === undefined || (current === undefined && !journaled);
    if (!sources.length && !unverified) continue;
    const roots = new Set<string>();
    for (const checkout of new Set([...registered.get(manifestProject(path)) ?? [], ...sources.flatMap(source => Object.keys(source.checkouts ?? {}))])) {
      const root = liveCheckout(checkout);
      if (root === undefined && inScope(checkout)) protection.all = true;
      if (!root) continue;
      const identity = checkoutExcludeIdentity(root);
      // A checkout outside this restore still counts when it shares an exclude being rolled back.
      if ((identity && excludes.has(identity)) || (row && inScope(root))) roots.add(root);
    }
    if (current === undefined && (inScope(path) || [...roots].some(inScope))) {
      retained.add(path);
      conflicts.add(path);
    }
    for (const root of roots) {
      const receipts = new Map<string, string[]>();
      // `sources` holds the journaled manifest last, so its receipt replaces the current one.
      for (const source of sources) {
        for (const [rel, digest] of Object.entries(localReceipts(source, root, source === current ? journaled : current))) {
          receipts.set(rel, journaled === undefined ? [] : [digest]);
        }
      }
      const tree = unverified ? gitRoot(root) : undefined;
      const identity = tree && gitExcludeIdentity(tree);
      if (tree && identity && excludes.has(identity)) {
        for (const line of nativeExcludeLines(tree) ?? []) {
          const hidden = exactExcludePath(line) ?? (/^mex-local-area-[\w-]*\.md$/u.test(line) ? `.claude/rules/${line}` : "");
          const rel = hidden && relative(root, join(tree, ...hidden.split("/"))).split(sep).join("/");
          if (privateManagedFile(rel) && isSafeRel(rel) && !receipts.has(rel)) receipts.set(rel, []);
        }
      }
      for (const [rel, digests] of receipts) {
        const full = join(root, ...rel.split("/"));
        // The file journal already settled its own paths unless one is in conflict.
        if (settled.has(absolutePath(full))) continue;
        const remain = recordedFileState(root, rel, digests);
        if (!remain) continue;
        if (inScope(full)) conflicts.add(full);
        retained.add(path);
        if (gitRoot(root)) protect(protection, full, remain === "unknown");
      }
    }
  }
  return retained;
}

/** Canonical paths active journal rows still claim, and each Git exclude those claims may need.
 * `manifests` keeps each local manifest's latest journal snapshot, even once restored,
 * and `settled` the files whose own journal rows were restored. */
export interface JournalClaims {
  paths: ReadonlySet<string>; excludes: ReadonlySet<string>;
  manifests: ReadonlyMap<string, { source: ManifestSource; settled: boolean }>; settled: ReadonlySet<string>;
}

/** Undefined when restored rows push this evidence past its bound, so a dropped manifest never reads as absent. */
function journalEvidence(writer: RecordWriter): Pick<JournalClaims, "manifests" | "settled"> | undefined {
  const active = PREFIX + "file", suffix = `%${LOCAL_MANIFEST}`;
  const rows = writer.db.prepare(`SELECT path,key,CASE WHEN path LIKE ? THEN old_value END AS old_value,
    CASE WHEN path LIKE ? THEN new_value END AS new_value FROM installs
    WHERE id IN (SELECT max(id) FROM installs WHERE key IN (?,?) GROUP BY path) ORDER BY (key=?) DESC,id DESC LIMIT ?`)
    .all(suffix, suffix, active, "restored:" + active, active, MAX_ROWS + 1) as unknown as Row[];
  if (rows.length > MAX_ROWS) return undefined;
  const manifests = new Map<string, { source: ManifestSource; settled: boolean }>(), settled = new Set<string>();
  for (const row of rows) {
    if (!isAbsolute(row.path)) continue;
    const done = row.key !== active;
    if (isLocalManifest(row.path)) {
      const file = canonicalFile(row.path);
      if (!manifests.has(file)) manifests.set(file, { source: journaledManifest(row), settled: done });
    } else if (done) settled.add(canonicalFile(row.path));
  }
  return { manifests, settled };
}

/** The receipts uninstall may use for `root`, and the journal receipts that must agree
 * before a file is deleted. `journaled` is undefined when the journal cannot be verified.
 * A file the journal itself restored answers only to the manifest restored with it. */
export function uninstallReceipts(claims: JournalClaims | undefined, manifest: string, current: NativeManifest, root: string):
  { files: Record<string, string>; journaled: Record<string, string> | undefined } {
  if (!claims) return { files: localReceipts(current, root), journaled: {} };
  const file = canonicalFile(manifest), evidence = claims.manifests.get(file);
  if (!evidence) return { files: localReceipts(current, root), journaled: claims.paths.has(file) ? undefined : {} };
  const { source, settled } = evidence;
  const files = localReceipts(current, root, source);
  if (!source) return { files, journaled: source === null ? {} : undefined };
  const journaled = localReceipts(source, root, current);
  if (!settled) return { files, journaled };
  return { files, journaled: Object.fromEntries(Object.entries(journaled)
    .filter(([rel]) => !claims.settled.has(canonicalFile(join(root, ...rel.split("/")))))) };
}

/** Undefined when the journal exceeds its bound, so nothing can be proved unclaimed. */
export function activeJournalPaths(writer: RecordWriter, checkouts: readonly Checkout[]): JournalClaims | undefined {
  const rows = writer.db.prepare("SELECT DISTINCT path,key FROM installs WHERE key LIKE ? LIMIT ?")
    .all(PREFIX + "%", MAX_ROWS + 1) as Array<Pick<Row, "path" | "key">>;
  if (rows.length > MAX_ROWS) return undefined;
  const evidence = journalEvidence(writer);
  if (!evidence) return undefined;
  const paths = new Set<string>(), excludes = new Set<string>(), projects = new Set<string>();
  // Linked worktrees resolve to one shared exclude identity.
  const guard = (folder: string) => {
    const identity = checkoutExcludeIdentity(folder);
    if (identity) excludes.add(canonicalFile(identity));
  };
  for (const { path, key } of rows) {
    if (!isAbsolute(path)) continue;
    const file = canonicalFile(path);
    paths.add(file);
    if (key === PREFIX + "exclude") excludes.add(file);
    else if (isLocalManifest(path)) projects.add(manifestProject(path));
    else guard(dirname(path));
  }
  for (const { path, project_id } of checkouts) if (projects.has(project_id)) guard(path);
  return { paths, excludes, ...evidence };
}

/** Marker alone is not ownership. Compare sibling AGENTS.md bytes to its complete journal chain when present. */
function siblingAgentsState(ignorePath: string, files: ReadonlyMap<string, Parsed[]>): AgentsState {
  const agents = join(dirname(ignorePath), "AGENTS.md");
  try {
    const now = readSnapshot(agents, LIMIT);
    if (now.data === null) return "missing";
    const chain = journalChain(files, agents);
    if (chain?.length) {
      if (chain.some(item => item.kind !== "file" || !samePath(item.row.path, agents))) return "unknown";
      if (!chainHolds(chain)) return "unknown";
      return knownGeneratedBytes(now, chain) ? "owned" : "authored";
    }
    const text = snapshotBytes(now)?.toString("utf8") ?? "";
    return text.includes(GENERATED_MARK) ? "owned" : "authored";
  } catch { return "unknown"; }
}

function restoreExcludeRow(db: RecordWriter["db"], item: Parsed, restored: Set<string>, conflicts: Set<string>, absent: Set<string>): void {
  const { row, before, after } = item;
  if (conflicts.has(row.path)) return;
  try {
    const now = readSnapshot(row.path, LIMIT);
    if (now.data === null && after.data !== null) absent.add(row.path);
    if (!absent.has(row.path) && !equalSnapshot(now, before)) {
      const desired = equalSnapshot(now, after) ? before : undoExclude(now, before, after);
      if (!desired) throw new Error("A generated rule file was edited.");
      if (!equalSnapshot(now, desired)) replaceFile(row.path, now, desired);
    }
    markRestored(db, [row], restored);
  } catch { conflicts.add(row.path); }
}

function restoreFileChain(db: RecordWriter["db"], rows: Parsed[], restored: Set<string>, conflicts: Set<string>,
  files: ReadonlyMap<string, Parsed[]>, broken: ReadonlySet<string>): void {
  const path = rows[0]!.row.path;
  const portable = rows[0]!.portable;
  const gitignore = portable.endsWith("/.gitignore");
  const agents = join(dirname(path), "AGENTS.md");
  try {
    if (rows.some(item => item.kind !== "file" || item.row.path !== path)) throw new Error("A generated rule file was edited.");
    if (!chainHolds(rows)) throw new Error("A generated rule file was edited.");
    if (gitignore && rows.some(item => !safeGitignoreChange(item.before, item.after))) {
      throw new Error("An unsafe Git ignore file change was kept.");
    }
    const original = rows[0]!.before;
    const latest = rows[rows.length - 1]!;
    const now = readSnapshot(path, LIMIT);
    if (gitignore) {
      const sibling = siblingAgentsState(path, files);
      // A released or moved ignore stays gone. Recreating it would hide an authored AGENTS.md.
      if (now.data === null) { markRestored(db, rows.map(item => item.row), restored); return; }
      if (pathListed(broken, agents) || sibling === "unknown" || sibling === "owned") {
        throw new Error("A generated rule file still needs its Git ignore file.");
      }
      if (!generatedIgnore(now)) throw new Error("An unsafe Git ignore file change was kept.");
      if (!equalSnapshot(now, latest.after) && !equalSnapshot(now, latest.before) && !knownSnapshot(now, rows) && !equalSnapshot(now, original)) {
        throw new Error("A generated rule file was edited.");
      }
      if (sibling === "authored") assertUntracked(agents);
      const desired = { data: null, mode: now.mode };
      assertUntracked(path);
      replaceFile(path, now, desired);
      markRestored(db, rows.map(item => item.row), restored);
      return;
    }
    if (equalSnapshot(now, original)) { markRestored(db, rows.map(item => item.row), restored); return; }
    // A generated file removed after MEX wrote it stays gone.
    if (now.data === null && latest.after.data !== null) { markRestored(db, rows.map(item => item.row), restored); return; }
    if (!equalSnapshot(now, latest.after) && !equalSnapshot(now, latest.before) && !knownSnapshot(now, rows)) {
      throw new Error("A generated rule file was edited.");
    }
    if (!equalSnapshot(now, original)) {
      assertUntracked(path);
      replaceFile(path, now, original);
    }
    markRestored(db, rows.map(item => item.row), restored);
  } catch { conflicts.add(path); }
}

export function restoreNativeFiles(writer: RecordWriter, within?: (path: string) => boolean): { restored: string[]; conflicts: string[] } {
  const restored = new Set<string>(), conflicts = new Set<string>();
  const absent = new Set<string>();
  const db = writer.db;
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db.prepare("SELECT id,path,key,old_value,new_value FROM installs WHERE key LIKE ? ORDER BY id DESC LIMIT ?")
      .all(PREFIX + "%", MAX_ROWS + 1) as Row[];
    if (rows.length > MAX_ROWS) throw new Error("The rule-file journal exceeds its bound.");
    const parsed: Parsed[] = [];
    const broken = new Set<string>();
    for (const row of rows) {
      // Removing one repo restores only the files inside its checkouts.
      if (within && !within(row.path)) continue;
      try {
        const kind = kindSchema.parse(row.key.slice(PREFIX.length));
        const portable = row.path.replace(/\\/gu, "/");
        if (!safeJournalPath(row.path, kind)) throw new Error("An unsafe rule-file journal path was kept.");
        const before = parseSnapshot(row.old_value);
        const after = parseSnapshot(row.new_value);
        if (kind === "file" && portable.endsWith("/.gitignore") && !safeGitignoreChange(before, after)) {
          throw new Error("An unsafe Git ignore file change was kept.");
        }
        parsed.push({ row, kind, portable, before, after });
      } catch { conflicts.add(row.path); broken.add(row.path); }
    }
    const files = new Map<string, Parsed[]>();
    for (const item of parsed) {
      if (item.kind !== "file" || broken.has(item.row.path) || conflicts.has(item.row.path)) continue;
      const list = files.get(item.row.path) ?? [];
      list.push(item);
      files.set(item.row.path, list);
    }
    const chains = [...files.values()].map(list => list.slice().reverse());
    for (const chain of chains) {
      const portable = chain[0]!.portable;
      if (!portable.endsWith("/.gitignore") && !portable.endsWith("/native-local.json")) {
        restoreFileChain(db, chain, restored, conflicts, files, broken);
      }
    }
    for (const chain of chains) {
      if (chain[0]!.portable.endsWith("/.gitignore")) restoreFileChain(db, chain, restored, conflicts, files, broken);
    }
    // Shared exclude is restored only after file outcomes are known. Keep hide
    // lines only for unresolved generated bytes that share this Git exclude.
    const protection: Protection = { keep: new Map(), hold: new Set(), all: false };
    for (const path of broken) {
      if (!privateManagedFile(path.replace(/\\/gu, "/"))) continue;
      try {
        if (readSnapshot(path, LIMIT).data === null) continue;
      } catch { /* Unreadable or redirected private bytes still need their exclude. */ }
      protect(protection, path, true);
    }
    for (const [path, list] of files) {
      const chain = list.slice().reverse();
      if (!privateManagedFile(chain[0]!.portable) || !conflicts.has(path)) continue;
      const remain = unresolvedManagedBytes(path, chain);
      if (remain !== false) protect(protection, path, remain === "unknown");
    }
    const retained = protectRecordedFiles(writer, rows, within, protection, conflicts);
    for (const chain of chains) {
      if (!chain[0]!.portable.endsWith("/native-local.json")) continue;
      const path = chain[0]!.row.path;
      if (retained.has(path)) { conflicts.add(path); continue; }
      restoreFileChain(db, chain, restored, conflicts, files, broken);
    }
    const exclude = parsed.filter(item => item.kind === "exclude" && !broken.has(item.row.path));
    const excludeRows = new Map<string, Parsed[]>();
    for (const item of exclude) {
      const list = excludeRows.get(item.row.path) ?? [];
      list.push(item);
      excludeRows.set(item.row.path, list);
    }
    const held = new Set<string>();
    for (const [file, rows] of excludeRows) {
      if (conflicts.has(file)) continue;
      const identity = journalExcludeIdentity(file);
      if (!identity || protection.all || protection.hold.has(identity)) {
        conflicts.add(file);
        held.add(file);
        continue;
      }
      const keep = protection.keep.get(identity);
      if (!keep?.size) continue;
      try {
        if (retainExcludeProtection(file, keep, ownedExcludeLines(rows))) held.add(file);
      } catch {
        conflicts.add(file);
        held.add(file);
      }
    }
    for (const item of exclude) {
      if (held.has(item.row.path)) continue;
      restoreExcludeRow(db, item, restored, conflicts, absent);
    }
    if (!within) db.prepare("DELETE FROM settings WHERE key IN ('native.defaults.v1', 'native.codex-fallback.v1') AND scope LIKE 'checkout:%'").run();
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  return { restored: [...restored], conflicts: [...conflicts] };
}
