import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { RecordWriter } from "../record/index.js";
import { installPath, matchesRecorded, readSnapshot, samePath, type Recorded } from "./files.js";

const CREATED = "directory-v1:created";
const EXISTED = "directory-v1:existed";
const UNIDENTIFIED = "directory-v1:unidentified";
/** A folder MEX created is stamped just after its journal row. One that was already there is older. */
const WINDOW_OLDER_MS = 2_000;
const WINDOW_NEWER_MS = 5_000;
const MANAGED_PARENT = /\/(?:\.claude\/rules|\.github\/instructions|\.copilot|opencode\/plugin)$/u;
const FILE_KEY = /(?:^|:)(?:native-v1:file|file-v1:)/u;

const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

interface Sql {
  get(sql: string, ...values: Array<string | number>): unknown;
  all(sql: string, ...values: Array<string | number>): unknown[];
}
interface DirRow { id: number; path: string; key: string; new_value: string; }
interface FileRow { id: number; path: string; key: string; old_value: string; new_value: string; ts: string; }
interface Claim { path: string; identity: string; }

/** Either value tells a replacement from this directory. Both zero does not. */
export function claimIdentity(stat: { isDirectory(): boolean; isSymbolicLink(): boolean; dev: bigint; ino: bigint; birthtimeNs: bigint }): string | undefined {
  if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
  if (stat.ino === 0n && stat.birthtimeNs === 0n) return undefined;
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function slash(path: string): string {
  const text = path.replace(/\\/gu, "/");
  return process.platform === "win32" ? text.toLowerCase() : text;
}

function safeDirectory(path: string): boolean {
  if (!isAbsolute(path) || dirname(path) === path) return false;
  const parts = slash(path).split("/");
  return !parts.includes("..") && !parts.includes(".git") && !parts.includes(".mex");
}

function depth(path: string): number {
  return slash(path).split("/").filter(Boolean).length;
}

function isInside(dir: string, file: string): boolean {
  const parent = slash(dir).replace(/\/$/u, "");
  return slash(file).startsWith(`${parent}/`);
}

function directoryStat(path: string): { isDirectory(): boolean; isSymbolicLink(): boolean; dev: bigint; ino: bigint; birthtimeNs: bigint } | undefined {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
    return stat;
  } catch { return undefined; }
}

function identity(path: string): string | undefined {
  const stat = directoryStat(path);
  if (!stat || !samePath(realpathSync.native(path), path)) return undefined;
  return claimIdentity(stat);
}

function leftMessage(path: string): string {
  return `Left ${path}. This filesystem didn't record a folder id or creation time, so MEX kept it.`;
}

function remember(db: RecordWriter["db"], path: string, key: string, value: string): void {
  const existing = db.prepare("SELECT 1 AS ok FROM installs WHERE path=? AND key=? LIMIT 1").get(path, key);
  if (existing) return;
  db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
    .run("mex", path, key, "null", value, new Date().toISOString());
}

function sqlOf(db: RecordWriter["db"]): Sql {
  return {
    get: (sql, ...values) => db.prepare(sql).get(...values),
    all: (sql, ...values) => db.prepare(sql).all(...values),
  };
}

function createdStamp(row: FileRow): number | undefined {
  const key = row.key.replace(/^restored:/u, "");
  if (key !== "native-v1:file" && !key.startsWith("file-v1:")) return undefined;
  let old: { data?: unknown };
  try { old = JSON.parse(row.old_value) as { data?: unknown }; } catch { return undefined; }
  if (!old || typeof old !== "object" || !("data" in old) || old.data !== null) return undefined;
  const ts = Date.parse(row.ts);
  return Number.isFinite(ts) ? ts : undefined;
}

/** Folders a beta.2 install created have no directory row. Claim one only when it was born with the file and holds nothing else. */
function inferLegacy(query: Sql): { claims: Claim[]; notes: string[] } {
  const files = query.all(`SELECT path,key,old_value,ts FROM installs WHERE key IN
    ('native-v1:file','file-v1:settings','file-v1:runtime','restored:native-v1:file','restored:file-v1:settings','restored:file-v1:runtime')`) as FileRow[];
  const knownRows = query.all(`SELECT path FROM installs WHERE key IN (?,?,?,'restored:${CREATED}','restored:${EXISTED}','restored:${UNIDENTIFIED}')`, CREATED, EXISTED, UNIDENTIFIED) as { path: string }[];
  const known = new Set(knownRows.map(row => slash(row.path)));
  const ours = new Set<string>();
  const candidates = new Map<string, { path: string; ts: number; depth: number }>();
  for (const row of files) {
    const ts = createdStamp(row);
    if (ts === undefined) continue;
    ours.add(slash(row.path));
    let dir = dirname(row.path);
    while (safeDirectory(dir)) {
      const key = slash(dir);
      if (known.has(key)) break;
      const stat = directoryStat(dir);
      if (!stat) break;
      const unidentified = stat.ino === 0n && stat.birthtimeNs === 0n;
      const age = ts - Number(stat.birthtimeNs / 1_000_000n);
      if (!unidentified && age > WINDOW_OLDER_MS) break;
      if (unidentified || (age >= -WINDOW_NEWER_MS && age <= WINDOW_OLDER_MS)) {
        const prev = candidates.get(key);
        if (!prev || ts < prev.ts) candidates.set(key, { path: dir, ts, depth: depth(dir) });
      }
      if (unidentified || age < -WINDOW_NEWER_MS) break;
      dir = dirname(dir);
    }
  }
  const claimed = new Set<string>();
  const claims: Claim[] = [];
  const notes: string[] = [];
  for (const cand of [...candidates.values()].sort((a, b) => b.depth - a.depth)) {
    if (!onlyMex(cand.path, ours, claimed)) continue;
    const stat = directoryStat(cand.path);
    if (!stat || !samePath(realpathSync.native(cand.path), cand.path)) continue;
    if (stat.ino === 0n && stat.birthtimeNs === 0n) { notes.push(leftMessage(cand.path)); continue; }
    const id = claimIdentity(stat);
    if (!id) continue;
    claimed.add(slash(cand.path));
    claims.push({ path: cand.path, identity: id });
  }
  return { claims, notes };
}

function onlyMex(path: string, ours: Set<string>, claimed: Set<string>): boolean {
  let names: string[];
  try { names = readdirSync(path); } catch { return false; }
  for (const name of names) {
    const child = join(path, name);
    let stat;
    try { stat = lstatSync(child); } catch { return false; }
    if (stat.isSymbolicLink()) return false;
    if (stat.isDirectory()) { if (!claimed.has(slash(child))) return false; continue; }
    if (!stat.isFile() || !ours.has(slash(child))) return false;
  }
  return true;
}

function journalFiles(query: Sql): string[] {
  const rows = query.all("SELECT path,key FROM installs") as { path: string; key: string }[];
  return rows.filter(row => FILE_KEY.test(row.key)).map(row => row.path);
}

function removable(path: string, files: readonly string[]): boolean {
  if (!safeDirectory(path)) return false;
  if (MANAGED_PARENT.test(slash(path))) return true;
  return files.some(file => isInside(path, file));
}

function recorded(value: string): Recorded | undefined {
  try {
    const parsed = JSON.parse(value) as Recorded;
    if (parsed && typeof parsed === "object" && ("data" in parsed || "sha256" in parsed)) return parsed;
  } catch { /* not a file snapshot */ }
  return undefined;
}

function filesToDelete(query: Sql): Set<string> {
  const rows = query.all(`SELECT id,path,key,old_value,new_value FROM installs
    WHERE key IN ('native-v1:file','file-v1:settings','file-v1:runtime') ORDER BY id`) as FileRow[];
  const byPath = new Map<string, FileRow[]>();
  for (const row of rows) byPath.set(row.path, [...byPath.get(row.path) ?? [], row]);
  const deleting = new Set<string>();
  for (const [path, group] of byPath) {
    const original = recorded(group[0].old_value);
    if (!original || !("data" in original) || original.data !== null) continue;
    let current;
    try { current = readSnapshot(path); } catch { continue; }
    if (current.data === null) { deleting.add(slash(path)); continue; }
    const canRestore = group.some(row => {
      const before = recorded(row.old_value);
      const after = recorded(row.new_value);
      return (!!after && matchesRecorded(current, after)) || (!!before && matchesRecorded(current, before));
    });
    if (canRestore) deleting.add(slash(path));
  }
  return deleting;
}

function emptyAfter(path: string, deleting: Set<string>, removing: Set<string>): boolean {
  let names: string[];
  try { names = readdirSync(path); } catch { return false; }
  for (const name of names) {
    const child = join(path, name);
    let stat;
    try { stat = lstatSync(child); } catch { return false; }
    if (stat.isSymbolicLink()) return false;
    if (stat.isDirectory()) { if (!removing.has(slash(child))) return false; continue; }
    if (!stat.isFile() || !deleting.has(slash(child))) return false;
  }
  return true;
}

/** What a real uninstall would remove, without writing the record or deleting anything. */
export function previewDirectories(query: Sql): { directories: string[]; notes: string[] } {
  const legacy = inferLegacy(query);
  const created = query.all("SELECT path,new_value FROM installs WHERE key=?", CREATED) as { path: string; new_value: string }[];
  const claims = [...created.map(row => ({ path: row.path, identity: row.new_value })), ...legacy.claims];
  const deleting = filesToDelete(query);
  const files = journalFiles(query);
  const removing = new Set<string>();
  const directories: string[] = [];
  for (const claim of claims.sort((a, b) => depth(b.path) - depth(a.path))) {
    if (!removable(claim.path, files) || identity(claim.path) !== claim.identity) continue;
    if (!emptyAfter(claim.path, deleting, removing)) continue;
    removing.add(slash(claim.path));
    directories.push(claim.path);
  }
  const unidentified = query.all("SELECT path FROM installs WHERE key=?", UNIDENTIFIED) as { path: string }[];
  const notes = [...legacy.notes, ...unidentified.filter(row => existsSync(row.path)).map(row => leftMessage(row.path))];
  return { directories: directories.sort(), notes };
}

/**
 * A successful mkdir claims every directory it creates, not only the leaf.
 * An existing directory is remembered so a later uninstall does not treat it as one MEX made.
 */
export function recordCreatedParent(writer: RecordWriter, file: string): void {
  const leaf = dirname(file);
  if (!samePath(installPath(file), file)) throw new Error(`Installation path was redirected: ${file}`);
  const missing: string[] = [];
  let cursor = leaf;
  while (dirname(cursor) !== cursor && safeDirectory(cursor)) {
    try {
      const stat = lstatSync(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return;
      break;
    } catch (error) {
      if (errno(error) !== "ENOENT") throw error;
      missing.push(cursor);
      cursor = dirname(cursor);
    }
  }
  if (missing.length === 0) {
    if (safeDirectory(leaf)) remember(writer.db, leaf, EXISTED, identity(leaf) ?? "seen");
    return;
  }
  // Outermost first, so uninstall's newest-first pass removes the leaf before its parents.
  for (const path of [...missing].reverse()) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) {
      if (errno(error) !== "EEXIST") throw error;
      remember(writer.db, path, EXISTED, identity(path) ?? "seen");
      continue;
    }
    const created = identity(path);
    if (created) remember(writer.db, path, CREATED, created);
    else {
      const stat = directoryStat(path);
      if (stat?.ino === 0n && stat.birthtimeNs === 0n) remember(writer.db, path, UNIDENTIFIED, "unidentified");
    }
  }
  if (safeDirectory(cursor)) remember(writer.db, cursor, EXISTED, identity(cursor) ?? "seen");
}

/** Called after restoring files. The database lock serializes with rule-file writes. */
export function restoreCreatedParents(writer: RecordWriter): { conflicts: string[]; notes: string[] } {
  const db = writer.db;
  const query = sqlOf(db);
  const conflicts: string[] = [];
  const notes: string[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    const legacy = inferLegacy(query);
    notes.push(...legacy.notes);
    for (const claim of [...legacy.claims].reverse()) remember(db, claim.path, CREATED, claim.identity);
    const files = journalFiles(query);
    const rows = db.prepare("SELECT id,path,key,new_value FROM installs WHERE key IN (?,?,?) ORDER BY id DESC").all(CREATED, EXISTED, UNIDENTIFIED) as unknown as DirRow[];
    for (const row of rows) {
      const path = row.path;
      if (row.key === EXISTED) { mark(db, row.id, row.key); continue; }
      if (row.key === UNIDENTIFIED) {
        if (existsSync(path)) notes.push(leftMessage(path));
        mark(db, row.id, row.key);
        continue;
      }
      try {
        if (removable(path, files) && identity(path) === row.new_value) rmdirSync(path);
      } catch (error) {
        const code = errno(error);
        // Still holding something else, so this is not ours to remove yet. Keep the
        // claim and try again on a later uninstall, once the folder is empty.
        if (code === "ENOTEMPTY" || code === "EEXIST") continue;
        if (code !== "ENOENT") { conflicts.push(path); continue; }
      }
      mark(db, row.id, row.key);
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  return { conflicts, notes };
}

function mark(db: RecordWriter["db"], id: number, key: string): void {
  db.prepare("UPDATE installs SET key=? WHERE id=?").run(`restored:${key}`, id);
}
