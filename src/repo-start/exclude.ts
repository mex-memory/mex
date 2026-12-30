/**
 * MEX's blocks in a repository's `info/exclude` file.
 *
 * Each block is named and fenced by its own marker lines, so several MEX
 * features can keep separate blocks in one file and remove only their own.
 * Every change is journaled in the record's `installs` table before the file
 * is written; `mex uninstall` reads the journal and restores the file byte for
 * byte, or, when the person has edited it since, removes only MEX's block.
 * Incomplete or duplicate named markers, and edits inside the named block,
 * are left unchanged and reported as a conflict.
 *
 * Bytes are handled as latin1 strings so any encoding round-trips unchanged.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RecordWriter } from "../record/index.js";

/** The block bare `mex` writes: local by default, except what `mex share` commits. */
export const REPO_START_BLOCK = "repo-start";
export const REPO_START_LINES: readonly string[] = [
  "/.mex/*",
  "!/.mex/learned/",
  "!/.mex/handoffs/",
  "!/.mex/config.json",
  "!/.mex/sources.json",
  "!/.mex/native.json",
];

export const EXCLUDE_JOURNAL_PREFIX = "exclude-v1:";
const MAX_EXCLUDE_BYTES = 1 << 20;
const MAX_EXCLUDE_BASE64 = 4 * Math.ceil(MAX_EXCLUDE_BYTES / 3);
const MAX_JOURNAL_ROWS = 4096;
const NAME = /^[a-z][a-z0-9-]{0,31}$/u;

export class ExcludeFileError extends Error {
  constructor(message: string) { super(message); this.name = "ExcludeFileError"; }
}

function markers(name: string): [string, string] {
  if (!NAME.test(name)) throw new ExcludeFileError(`Invalid exclude block name: ${name}`);
  return [`# mex: ${name} begin`, `# mex: ${name} end`];
}

export function blockText(name: string, lines: readonly string[]): string {
  const [begin, end] = markers(name);
  for (const line of lines) if (/[\r\n]/u.test(line) || line.startsWith("# mex:")) throw new ExcludeFileError("Invalid exclude line.");
  return `${begin}\n${lines.join("\n")}${lines.length ? "\n" : ""}${end}\n`;
}

/** The text of the file, or null when it doesn't exist. Refuses links and oversized files. */
export function readExclude(file: string): string | null {
  let stat;
  try { stat = lstatSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new ExcludeFileError(`Not a regular file: ${file}`);
  if (stat.size > MAX_EXCLUDE_BYTES) throw new ExcludeFileError(`The exclude file is larger than ${MAX_EXCLUDE_BYTES} bytes: ${file}`);
  return readFileSync(file, "latin1");
}

type NamedScan =
  | { kind: "none" }
  | { kind: "block"; start: number; end: number }
  | { kind: "ambiguous" };

function bareLine(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** Unique complete named block, no named markers, or incomplete/duplicate markers. */
function scanNamed(text: string, name: string): NamedScan {
  const [begin, end] = markers(name);
  let offset = 0;
  let begins = 0;
  let ends = 0;
  let start: number | undefined;
  let stop: number | undefined;
  let open = false;
  for (const line of text.split("\n")) {
    const next = offset + line.length + 1;
    const bare = bareLine(line);
    if (bare === begin) {
      begins += 1;
      if (open || begins > 1) return { kind: "ambiguous" };
      start = offset;
      open = true;
    } else if (bare === end) {
      ends += 1;
      if (!open || ends > 1) return { kind: "ambiguous" };
      stop = Math.min(next, text.length);
      open = false;
    }
    offset = next;
  }
  if (begins === 0 && ends === 0) return { kind: "none" };
  if (begins === 1 && ends === 1 && start !== undefined && stop !== undefined) return { kind: "block", start, end: stop };
  return { kind: "ambiguous" };
}

/** Character offsets of a named block, including its trailing newline. */
function findBlock(text: string, name: string): { start: number; end: number } | undefined {
  const scan = scanNamed(text, name);
  return scan.kind === "block" ? { start: scan.start, end: scan.end } : undefined;
}

function refuseAmbiguous(text: string, name: string): void {
  if (scanNamed(text, name).kind === "ambiguous") throw new ExcludeFileError("The exclude file has incomplete or duplicate MEX markers.");
}

export function hasBlock(text: string | null, name: string): boolean {
  return text !== null && findBlock(text, name) !== undefined;
}

function appended(base: string, block: string): string {
  return base + (base === "" || base.endsWith("\n") ? "" : "\n") + block;
}

/** The file with this block in place: replaced where it is, otherwise appended. */
export function withBlock(text: string | null, name: string, lines: readonly string[]): string {
  const block = blockText(name, lines);
  const base = text ?? "";
  refuseAmbiguous(base, name);
  const found = findBlock(base, name);
  if (found) return base.slice(0, found.start) + block + base.slice(found.end);
  return appended(base, block);
}

export function withoutBlock(text: string, name: string): string {
  refuseAmbiguous(text, name);
  const found = findBlock(text, name);
  return found ? text.slice(0, found.start) + text.slice(found.end) : text;
}

/** Replace the file only if it still holds `expected`; null removes it. */
function writeExclude(file: string, expected: string | null, next: string | null): void {
  if (readExclude(file) !== expected) throw new ExcludeFileError(`The exclude file changed while MEX was writing it: ${file}`);
  if (next === null) { if (expected !== null) unlinkSync(file); return; }
  mkdirSync(dirname(file), { recursive: true });
  const temporary = join(dirname(file), `.mex-exclude-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(temporary, next, { encoding: "latin1", flag: "wx" });
    if (readExclude(file) !== expected) throw new ExcludeFileError(`The exclude file changed while MEX was writing it: ${file}`);
    renameSync(temporary, file);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

interface JournalRow { id: number; path: string; key: string; old_value: string; new_value: string; }
const encode = (text: string | null) => JSON.stringify({ data: text === null ? null : Buffer.from(text, "latin1").toString("base64") });

function journalObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function invalidJournal(): never {
  throw new ExcludeFileError("Invalid exclude journal row.");
}

/** Decode one exclude-file snapshot. Requires `{ data }` and canonical bounded base64. */
export function decodeExcludeJournal(value: string): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { invalidJournal(); }
  if (!journalObject(parsed) || !exactKeys(parsed, ["data"])) invalidJournal();
  const data = parsed.data;
  if (data === null) return null;
  if (typeof data !== "string" || data.length > MAX_EXCLUDE_BASE64) invalidJournal();
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("base64") !== data || bytes.length > MAX_EXCLUDE_BYTES) invalidJournal();
  return bytes.toString("latin1");
}

function generatedLines(written: string, name: string): readonly string[] {
  const [begin, end] = markers(name);
  if (!written.startsWith(`${begin}\n`) || !written.endsWith(`${end}\n`)) invalidJournal();
  const inner = written.slice(begin.length + 1, written.length - (end.length + 1));
  const lines = inner === "" ? [] : (inner.endsWith("\n") ? inner.slice(0, -1) : inner).split("\n");
  if (blockText(name, lines) !== written) invalidJournal();
  return lines;
}

function journaledLines(after: string, name: string): readonly string[] {
  const found = findBlock(after, name);
  if (!found) invalidJournal();
  return generatedLines(after.slice(found.start, found.end), name);
}

/** The first begin paired with the next end, matching the previous writer. */
function legacyPaired(text: string, name: string): boolean {
  const [begin, end] = markers(name);
  let start = false;
  for (const line of text.split("\n")) {
    const bare = bareLine(line);
    if (!start && bare === begin) start = true;
    else if (start && bare === end) return true;
  }
  return false;
}

function appendedSuffix(before: string, after: string): string | undefined {
  if (!after.startsWith(before)) return undefined;
  const pad = before === "" || before.endsWith("\n") ? 0 : 1;
  if (pad === 1 && after.charAt(before.length) !== "\n") return undefined;
  return after.slice(before.length + pad);
}

/**
 * A previous writer appended a generated block after unmatched markers.
 * The suffix must be exactly that block, taken from the known append boundary.
 */
function legacyAppendLines(before: string, after: string, name: string): readonly string[] | undefined {
  if (scanNamed(before, name).kind !== "ambiguous" || legacyPaired(before, name)) return undefined;
  const suffix = appendedSuffix(before, after);
  if (suffix === undefined) return undefined;
  try { return generatedLines(suffix, name); }
  catch { return undefined; }
}

function journaledBlock(before: string | null, after: string, name: string): string {
  const found = findBlock(after, name);
  if (found) return after.slice(found.start, found.end);
  if (before !== null) {
    const suffix = appendedSuffix(before, after);
    if (suffix !== undefined && legacyAppendLines(before, after, name)) return suffix;
  }
  invalidJournal();
}

/**
 * Decode a journaled exclude change. `after` must be exactly `before` with this
 * named block applied, and both snapshots must stay within the file bound.
 * A legacy receipt may append after unmatched markers when that suffix is exact.
 */
export function readExcludeJournal(name: string, oldValue: string, newValue: string): { before: string | null; after: string } {
  if (!NAME.test(name)) invalidJournal();
  const before = decodeExcludeJournal(oldValue);
  const after = decodeExcludeJournal(newValue);
  if (after === null || after.length > MAX_EXCLUDE_BYTES || (before !== null && before.length > MAX_EXCLUDE_BYTES)) invalidJournal();
  if (before === after) invalidJournal();
  if (before === null || scanNamed(before, name).kind !== "ambiguous") {
    if (withBlock(before, name, journaledLines(after, name)) === after) return { before, after };
  } else {
    const lines = legacyAppendLines(before, after, name);
    if (lines && appended(before, blockText(name, lines)) === after) return { before, after };
  }
  invalidJournal();
}

/** The journal contains the whole file for exact undo. Project only the named block. */
export function recordedExcludeBlock(value: string, key: string): string | null {
  const text = decodeExcludeJournal(value);
  if (text === null) return null;
  const found = findBlock(text, key.slice(EXCLUDE_JOURNAL_PREFIX.length));
  return found ? text.slice(found.start, found.end).trimEnd() : null;
}

export interface EnsureBlockResult { file: string; changed: boolean; }

/**
 * Put the named block in the file. The journal row is committed before the
 * write, so an interrupted run leaves either the old file or the new one, and
 * uninstall can undo either.
 */
export function ensureExcludeBlock(writer: RecordWriter, file: string, name: string, lines: readonly string[]): EnsureBlockResult {
  const before = readExclude(file);
  if (before !== null && scanNamed(before, name).kind === "ambiguous") {
    throw new ExcludeFileError(`The exclude file has incomplete or duplicate MEX markers: ${file}`);
  }
  const after = withBlock(before, name, lines);
  if (after === before) return { file, changed: false };
  if (after.length > MAX_EXCLUDE_BYTES) throw new ExcludeFileError(`The exclude file is larger than ${MAX_EXCLUDE_BYTES} bytes: ${file}`);
  const count = Number((writer.db.prepare("SELECT count(*) AS n FROM installs WHERE key LIKE ?").get(`${EXCLUDE_JOURNAL_PREFIX}%`) as { n: number }).n);
  if (count >= MAX_JOURNAL_ROWS) throw new ExcludeFileError("The exclude-file journal is full; run `mex uninstall` before continuing.");
  const oldValue = encode(before);
  const newValue = encode(after);
  readExcludeJournal(name, oldValue, newValue);
  const intent = writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
    .run("mex", file, `${EXCLUDE_JOURNAL_PREFIX}${name}`, oldValue, newValue, new Date().toISOString());
  try {
    writeExclude(file, before, after);
  } catch (error) {
    writer.db.prepare("UPDATE installs SET key=? WHERE id=?").run(`cancelled:${EXCLUDE_JOURNAL_PREFIX}${name}`, intent.lastInsertRowid);
    throw error;
  }
  return { file, changed: true };
}

function activeJournal(source: { prepare(sql: string): { all(...values: unknown[]): unknown[] } }): JournalRow[] {
  const rows = source.prepare("SELECT id,path,key,old_value,new_value FROM installs WHERE key LIKE ? ORDER BY id DESC LIMIT ?")
    .all(`${EXCLUDE_JOURNAL_PREFIX}%`, MAX_JOURNAL_ROWS + 1) as JournalRow[];
  if (rows.length > MAX_JOURNAL_ROWS) throw new ExcludeFileError("The exclude-file journal exceeds its bound.");
  return rows;
}

/** The exclude files uninstall would change, for its dry-run list. */
export function journaledExcludeFiles(reader: { all<T>(sql: string, ...values: (string | number)[]): T[] }): string[] {
  const rows = reader.all<{ path: string }>("SELECT DISTINCT path FROM installs WHERE key LIKE ? ORDER BY path LIMIT ?", `${EXCLUDE_JOURNAL_PREFIX}%`, MAX_JOURNAL_ROWS);
  return rows.map(row => row.path);
}

export interface RestoreResult { restored: string[]; conflicts: string[]; }

function restoreEdited(current: string, before: string | null, after: string, name: string): string {
  const scan = scanNamed(current, name);
  if (scan.kind === "none") return current;
  if (scan.kind !== "block") throw new ExcludeFileError("The exclude file has incomplete or duplicate MEX markers.");
  const expected = journaledBlock(before, after, name);
  if (current.slice(scan.start, scan.end) !== expected) throw new ExcludeFileError("The exclude file changed inside a MEX block.");
  return current.slice(0, scan.start) + current.slice(scan.end);
}

/**
 * Undo every journaled block, newest first. A file that still holds exactly
 * what MEX wrote gets its earlier bytes back; a file the person edited outside
 * the block loses only MEX's block. Ambiguous markers or edits inside the
 * named block keep the current bytes and report a conflict. A file with no
 * block left is already restored.
 */
export function restoreExcludeBlocks(writer: RecordWriter, within?: (path: string) => boolean): RestoreResult {
  const result: RestoreResult = { restored: [], conflicts: [] };
  const blocked = new Set<string>();
  for (const row of activeJournal(writer.db as never)) {
    // Removing one repo restores only the files inside its checkouts.
    if (within && !within(row.path)) continue;
    if (blocked.has(row.path)) continue;
    const name = row.key.slice(EXCLUDE_JOURNAL_PREFIX.length);
    try {
      const { before, after } = readExcludeJournal(name, row.old_value, row.new_value);
      const current = readExclude(row.path);
      if (current === after) writeExclude(row.path, current, before);
      else if (current !== null && current !== before) {
        const next = restoreEdited(current, before, after, name);
        if (next !== current) writeExclude(row.path, current, next);
      }
      writer.db.prepare("UPDATE installs SET key=? WHERE id=?").run(`restored:${row.key}`, row.id);
      if (!result.restored.includes(row.path)) result.restored.push(row.path);
    } catch {
      blocked.add(row.path);
      result.conflicts.push(row.path);
    }
  }
  return result;
}
