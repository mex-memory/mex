import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { closeSync, existsSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { recordLocation, moveProjectData, type LocationOptions, type RecordLocation } from "./location.js";
import { projectIdentity, realPath, UnresolvedProject, type ProjectIdentity, type GitRunner } from "./project.js";
import { HOOKS_SCHEMA_VERSION, RECORD_SCHEMA_VERSION, recordMigrations, type Migration } from "./schema.js";
import { HOOK_CHECKOUTS_DIRECTORY, writeHookCheckouts } from "./hook-checkouts.js";
import { repairControlMirrors } from "../controls/mirrors.js";
import { openSqlite } from "./sqlite.js";
import { lockRecordAccess, refuseTruncatedRecordWithSidecars } from "./access.js";

export { recordLocation, projectDataDirectory } from "./location.js";
export { projectIdentity, repositoryRoot, UnresolvedProject, unresolvedSentence } from "./project.js";
export const WRITER_TIMEOUT_MS = 5000;
export const READER_TIMEOUT_MS = 10;
export const JOB_STATES = ["queued", "running", "paused", "waiting", "done", "done with gaps", "failed", "cancelled"] as const;
export type JobState = typeof JOB_STATES[number];
export interface ProjectRow { id: string; root_path: string; kind: "git" | "folder"; shared: number; created_at: string; }
export interface CheckoutRow { project_id: string; path: string; state: "on" | "off" | "off until"; off_until: string | null; provisional: "unborn" | "shallow" | null; }
export interface SessionRow { session_id: string; agent: string; project_id: string; checkout: string; started_at: string; last_seen_at: string; paused: number; }

export function schemaVersion(db: DatabaseSync): number {
  return Number(db.prepare("PRAGMA user_version").get()!.user_version);
}
function newer(file: string, version: number, supported = RECORD_SCHEMA_VERSION): Error {
  return new Error(`${file} schema version ${version} is newer than supported version ${supported}; refusing to write. Upgrade MEX.`);
}

/** Each migration obtains the write lock, rechecks the version, and commits SQL + version together. */
export function migrateRecord(db: DatabaseSync, migrations: readonly Migration[] = recordMigrations): void {
  if (schemaVersion(db) > RECORD_SCHEMA_VERSION) throw newer("record.db", schemaVersion(db));
  for (const migration of migrations) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const version = schemaVersion(db);
      if (version > RECORD_SCHEMA_VERSION) throw newer("record.db", version);
      if (version < migration.version) {
        if (migration.version !== version + 1) throw new Error(`Missing record.db migration ${version + 1}`);
        db.exec(migration.sql);
        db.exec(`PRAGMA user_version = ${migration.version}`);
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
}

/** Find a registered checkout without Git, stopping at an unregistered nested repo. */
function registeredCheckout(directory: string, read: (path: string) => CheckoutRow | undefined): CheckoutRow | undefined {
  const requested = realPath(directory);
  let current = requested;
  while (true) {
    const row = read(current);
    if (row && (current === requested || row.project_id.startsWith("g-") || row.provisional || existsSync(join(current, ".git")))) return row;
    if (existsSync(join(current, ".git"))) return undefined;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Read-only by construction, including SQL supplied by future consumers. */
export class RecordReader {
  readonly version: number;
  readonly diagnostic: string | undefined;
  constructor(protected readonly db: DatabaseSync, file: string, private readonly unlock?: () => void) {
    db.exec(`PRAGMA busy_timeout=${READER_TIMEOUT_MS}; PRAGMA query_only=ON`);
    this.version = schemaVersion(db);
    const supported = file === "hooks.db" ? HOOKS_SCHEMA_VERSION : RECORD_SCHEMA_VERSION;
    this.diagnostic = this.version > supported ? newer(file, this.version, supported).message : undefined;
  }
  get<T>(sql: string, ...values: SQLInputValue[]): T | undefined { return this.db.prepare(sql).get(...values) as T | undefined; }
  iterate<T>(sql: string, ...values: SQLInputValue[]): Iterable<T> { return this.db.prepare(sql).iterate(...values) as Iterable<T>; }
  all<T>(sql: string, ...values: SQLInputValue[]): T[] { return this.db.prepare(sql).all(...values) as T[]; }
  project(id: string): ProjectRow | undefined { return this.get<ProjectRow>("SELECT * FROM projects WHERE id=?", id); }
  checkout(directory: string): CheckoutRow | undefined {
    return registeredCheckout(directory, path => this.get<CheckoutRow>("SELECT * FROM checkouts WHERE path=?", path));
  }
  setting(scope: string, key: string): string | undefined {
    return this.get<{ value: string }>("SELECT value FROM settings WHERE scope=? AND key=?", scope, key)?.value;
  }
  close(): void {
    if (this.db.isOpen) this.db.close();
    this.unlock?.();
  }
}

export class RecordWriter {
  constructor(readonly db: DatabaseSync, readonly location: RecordLocation, private readonly unlock: () => void) {}
  project(id: string): ProjectRow | undefined { return this.db.prepare("SELECT * FROM projects WHERE id=?").get(id) as unknown as ProjectRow | undefined; }
  setting(scope: string, key: string): string | undefined {
    return this.db.prepare("SELECT value FROM settings WHERE scope=? AND key=?").get(scope, key)?.value as string | undefined;
  }
  /** Find a registered checkout without Git; stop at an unregistered nested repository. */
  checkout(directory: string): CheckoutRow | undefined {
    return registeredCheckout(directory, path => this.db.prepare("SELECT * FROM checkouts WHERE path=?").get(path) as unknown as CheckoutRow | undefined);
  }
  /** Stable registrations are authoritative, even if HEAD subsequently changes histories. */
  register(project: ProjectIdentity): ProjectRow {
    if (project.kind === "unknown") throw new UnresolvedProject(project);
    project = { ...project, rootPath: realPath(project.rootPath) };
    let registeredId = project.id;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db.prepare("SELECT * FROM checkouts WHERE path=?").get(project.rootPath) as unknown as CheckoutRow | undefined;
      if (existing) {
        registeredId = existing.project_id;
        if (existing.provisional && project.kind === "git") {
          this.promote(existing.project_id, project);
          registeredId = project.id;
        }
      } else {
        this.db.prepare("INSERT INTO projects(id,root_path,kind,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING")
          .run(project.id, project.rootPath, project.kind, new Date().toISOString());
        this.db.prepare("INSERT INTO checkouts(project_id,path,provisional) VALUES(?,?,?)")
          .run(project.id, project.rootPath, project.provisional ?? null);
        // A repo removed with its data kept comes back when it is registered again.
        this.db.prepare("DELETE FROM settings WHERE scope=? AND key='repo.removed'").run(project.id);
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    this.finishProjectMoves();
    this.writeHookCheckouts();
    return this.project(registeredId)!;
  }
  /** Mirror the checkouts table for the hook; call after any change to a checkout row (register, on/off). */
  writeHookCheckouts(): void { writeHookCheckouts(this.db, this.location.directory); }
  private promote(oldId: string, project: ProjectIdentity): void {
    const previous = this.project(oldId)!;
    this.db.prepare("INSERT INTO projects(id,root_path,kind,shared,created_at) VALUES(?,?,'git',?,?) ON CONFLICT(id) DO NOTHING")
      .run(project.id, project.rootPath, previous.shared, previous.created_at);
    this.db.prepare("UPDATE projects SET shared=max(shared,?) WHERE id=?").run(previous.shared, project.id);
    for (const table of ["jobs", "model_batches", "model_calls", "review"]) {
      this.db.prepare(`UPDATE ${table} SET project_id=? WHERE project_id=?`).run(project.id, oldId);
    }
    this.db.prepare("UPDATE checkouts SET project_id=?,provisional=NULL WHERE project_id=?").run(project.id, oldId);
    this.db.prepare(`INSERT INTO learning_observations SELECT ?,id,at,payload,norm_id,forgotten
      FROM learning_observations WHERE project_id=? AND true
      ON CONFLICT(project_id,id) DO UPDATE SET forgotten=max(excluded.forgotten,learning_observations.forgotten),
      norm_id=coalesce(learning_observations.norm_id,excluded.norm_id)`).run(project.id, oldId);
    this.db.prepare("DELETE FROM learning_observations WHERE project_id=?").run(oldId);
    // Preserve colliding records under the retired id, linked by the alias below.
    this.db.prepare(`INSERT OR IGNORE INTO judgements SELECT ?,entry_id,inputs_hash,result,at FROM judgements WHERE project_id=?`).run(project.id, oldId);
    this.db.prepare(`DELETE FROM judgements WHERE project_id=? AND EXISTS
      (SELECT 1 FROM judgements n WHERE n.project_id=? AND n.entry_id=judgements.entry_id
       AND n.inputs_hash=judgements.inputs_hash AND n.result=judgements.result AND n.at=judgements.at)`).run(oldId, project.id);
    this.db.prepare("INSERT OR IGNORE INTO settings SELECT ?,key,value FROM settings WHERE scope=?").run(project.id, oldId);
    this.db.prepare(`DELETE FROM settings WHERE scope=? AND EXISTS
      (SELECT 1 FROM settings n WHERE n.scope=? AND n.key=settings.key AND n.value=settings.value)`).run(oldId, project.id);
    const conflicts = Number(this.db.prepare("SELECT (SELECT count(*) FROM settings WHERE scope=?)+(SELECT count(*) FROM judgements WHERE project_id=?) n").get(oldId, oldId)!.n);
    if (conflicts) this.notice(`project-records-${oldId}-${project.id}`, "project-record-conflict", "Conflicting project records were kept under both identities; no values were overwritten.");
    const put = this.db.prepare("INSERT INTO settings(scope,key,value) VALUES('global',?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value");
    put.run(`project.alias.${oldId}`, project.id);
    // Commit the intent before any filesystem operation. A later Node open retries after a crash.
    put.run(`project.move.${oldId}`, project.id);
  }
  private notice(id: string, kind: string, text: string): void {
    this.db.prepare("INSERT INTO notices(id,kind,text,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING")
      .run(id, kind, text, new Date().toISOString());
  }
  finishProjectMoves(): void {
    const pending = this.db.prepare("SELECT key,value FROM settings WHERE scope='global' AND key LIKE 'project.move.%'").all();
    for (const row of pending) {
      const key = String(row.key), oldId = key.slice("project.move.".length), newId = String(row.value);
      // Serialize cooperating Node openers and folder moves with the record writer lock.
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (!this.setting("global", key)) { this.db.exec("COMMIT"); continue; }
        const result = moveProjectData(this.location, oldId, newId);
        if (result === "conflict") this.notice(`project-data-${oldId}-${newId}`, "project-data-conflict", "Project data exists in both the provisional and Git folders. Both folders were kept; review them before merging.");
        this.db.prepare("DELETE FROM settings WHERE scope='global' AND key=?").run(key);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        this.notice(`project-move-${oldId}-${newId}`, "project-data-move-failed", `Project data was kept in its original folder; the move will be retried: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  close(): void {
    if (this.db.isOpen) this.db.close();
    this.unlock();
  }
}

/** A command explicitly opens its writable record; existing commands are not changed by this module. */
export function openRecord(options: LocationOptions & {
  projectPath?: string; git?: GitRunner; busyTimeoutMs?: number; existingOnly?: boolean;
} = {}): RecordWriter {
  const timeout = options.busyTimeoutMs ?? WRITER_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > WRITER_TIMEOUT_MS) throw new Error("Invalid record writer timeout");
  const location = recordLocation(options.existingOnly ? { ...options, create: false } : options);
  // mode=rw closes the gap between detecting an existing record and opening it
  // after another process purges it.
  const unlock = lockRecordAccess(location.record, "write", timeout);
  let db: DatabaseSync | undefined;
  try {
    refuseTruncatedRecordWithSidecars(location.record);
    db = openSqlite(options.existingOnly ? `${pathToFileURL(location.record).href}?mode=rw` : location.record);
    db.exec(`PRAGMA busy_timeout=${timeout}`);
    if (schemaVersion(db) > RECORD_SCHEMA_VERSION) throw newer("record.db", schemaVersion(db));
    // NORMAL sync in WAL: a crash loses nothing; a power loss can drop the last commits, and a job then redoes one batch.
    // Learning rows may be overwritten or deleted by any record writer.
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON");
    migrateRecord(db);
    const writer = new RecordWriter(db, location, unlock);
    if (options.projectPath) {
      const stored = writer.checkout(options.projectPath);
      if (!stored || stored.provisional) {
        const identity = projectIdentity(options.projectPath, options.git);
        // A provisional id stays until history can be read. A new checkout gets no guessed id.
        if (identity.kind === "unknown") {
          if (!stored) throw new UnresolvedProject(identity);
        } else writer.register(identity);
      }
    }
    writer.finishProjectMoves();
    // Records registered before the hook mirror existed get it on their next open.
    if (!existsSync(join(location.directory, HOOK_CHECKOUTS_DIRECTORY))) writer.writeHookCheckouts();
    repairControlMirrors(db, location);
    return writer;
  } catch (error) { db?.close(); unlock(); throw error; }
}

function readOnly(file: string, name: string): RecordReader | undefined {
  const unlock = name === "record.db" ? lockRecordAccess(file, "shared", READER_TIMEOUT_MS) : undefined;
  let db: DatabaseSync | undefined;
  try {
    if (!existsSync(file)) { unlock?.(); return undefined; }
    if (name === "record.db") refuseTruncatedRecordWithSidecars(file);
    db = openSqlite(file, true);
    return new RecordReader(db, name, unlock);
  }
  catch (error) { db?.close(); unlock?.(); throw error; }
}
export function openRecordReadOnly(options: LocationOptions = {}): RecordReader | undefined {
  return readOnly(recordLocation({ ...options, create: false }).record, "record.db");
}
/** There is deliberately no writable hooks opener in Node. */
export function openHooksReadOnly(options: LocationOptions = {}): RecordReader | undefined {
  return readOnly(recordLocation({ ...options, create: false }).hooks, "hooks.db");
}

/** Observe a closed WAL database without provisioning WAL or shared-memory
 * sidecars. A live WAL still uses SQLite's normal transactional reader.
 * Recheck a closed snapshot before returning anything to the caller. */
export function readRecordSnapshot<T>(
  options: LocationOptions, kind: "record" | "hooks", use: (reader: RecordReader | undefined) => T,
): T {
  const file = recordLocation({ ...options, create: false })[kind];
  const name = kind + ".db";
  const stat = (path: string) => {
    const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (info && !info.isFile()) throw new Error("Unsafe database path.");
    return info;
  };
  const busy = () => Object.assign(new Error("Database changed while reading."), { code: "SQLITE_BUSY" });
  const hasWalHeader = () => {
    const fd = openSync(file, "r");
    try {
      const header = Buffer.alloc(2);
      return readSync(fd, header, 0, 2, 18) === 2 && header[0] === 2 && header[1] === 2;
    } finally { closeSync(fd); }
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = stat(file);
    if (!before) return use(undefined);
    const wal = stat(file + "-wal"), shm = stat(file + "-shm");
    const walMode = !wal || !shm ? hasWalHeader() : true;
    // One sidecar alone is usually another process mid-open or mid-close. If it
    // is still alone on the second look, a crash or a copy left it: let SQLite recover it.
    if (walMode && !!wal !== !!shm && attempt === 0) continue;
    if (wal || shm || !walMode) {
      const reader = readOnly(file, name);
      try { return use(reader); } finally { reader?.close(); }
    }

    const unlock = kind === "record" ? lockRecordAccess(file, "shared", READER_TIMEOUT_MS) : undefined;
    let db: DatabaseSync | undefined;
    const unchanged = () => {
      const after = stat(file);
      return after?.dev === before.dev && after.ino === before.ino && after.size === before.size &&
        after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs && !stat(file + "-wal") && !stat(file + "-shm");
    };
    try {
      if (!unchanged()) continue;
      db = openSqlite(pathToFileURL(file).href + "?immutable=1", true);
      const data = use(new RecordReader(db, name));
      if (unchanged()) return data;
    } catch (error) { if (unchanged()) throw error; }
    finally { db?.close(); unlock?.(); }
  }
  throw busy();
}
