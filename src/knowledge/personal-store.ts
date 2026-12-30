import { lstatSync, readdirSync, mkdirSync, renameSync, unlinkSync, rmdirSync, writeFileSync, openSync, fsyncSync, closeSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { z } from "zod";
import type { RecordWriter } from "../record/index.js";
import { realPath, absolutePath } from "../record/project.js";
import { containedDirectory, readBoundedTextFile, readStoreRevision, createEntryFile, personalReadGuard } from "./files.js";
import { parseEntry, KNOWLEDGE_LIMITS, KnowledgeError } from "./entry.js";

export interface NoteSnapshot { files: Map<string, string>; digest: string; }
const digest = (files: Map<string, string>) => createHash("sha256").update(JSON.stringify([...files].sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
const exactDigest = (revisions: Map<string, string>) => createHash("sha256").update(JSON.stringify([...revisions].sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
const decodedRevision = (content: string) => createHash("sha256").update(content).digest("hex");
const sha256Text = (text: string) => createHash("sha256").update(text).digest("hex");
const exactRevisions = new WeakMap<NoteSnapshot, Map<string, string>>();
const Hash = z.string().regex(/^[a-f0-9]{64}$/u);
const Manifest = z.object({ version: z.literal(1), id: z.string().regex(/^[a-f0-9]{24}$/u), before: Hash,
  after: Hash, hadNotes: z.boolean(), proof: Hash.optional(), bytes: Hash.optional() }).strict();
const RevisionMap = z.record(z.string().regex(/^mx_[a-z0-9]{6,64}$/u), Hash);
const RawMap = z.record(z.string().regex(/^mx_[a-z0-9]{6,64}$/u), z.string().max(128 << 10));
const BytesJournal = z.object({
  version: z.literal(1), id: z.string().regex(/^[a-f0-9]{24}$/u), before: Hash, after: Hash,
  filesBefore: RevisionMap.optional(), filesAfter: RevisionMap.optional(),
  bomBefore: RawMap.optional(), bomAfter: RawMap.optional(),
}).strict();
type SwapManifest = z.infer<typeof Manifest>;
type ByteProof = { id: string; before: string; after: string; digest: string };
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
function present(path: string): boolean { try { lstatSync(path); return true; } catch (e) { if (absent(e)) return false; throw e; } }
function revisionsOf(snapshot: NoteSnapshot): Map<string, string> {
  const revisions = exactRevisions.get(snapshot);
  if (!revisions) throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
  return revisions;
}
function snapshotExactDigest(snapshot: NoteSnapshot): string { return exactDigest(revisionsOf(snapshot)); }
function sameExact(before: NoteSnapshot, current: NoteSnapshot): boolean {
  const left = exactRevisions.get(before), right = exactRevisions.get(current);
  if (!left || !right || left.size !== right.size) return !left && !right;
  for (const [id, revision] of left) if (right.get(id) !== revision) return false;
  return true;
}
function sameNotes(before: NoteSnapshot, current: NoteSnapshot): boolean {
  if (current.digest !== before.digest || current.files.size !== before.files.size || !sameExact(before, current)) return false;
  for (const [id, content] of before.files) if (current.files.get(id) !== content) return false;
  return true;
}
function directorySnapshot(path: string, scanBytes = KNOWLEDGE_LIMITS.scanBytes): NoteSnapshot {
  const files = new Map<string, string>(), revisions = new Map<string, string>();
  if (!present(path)) {
    const snapshot = { files, digest: digest(files) };
    exactRevisions.set(snapshot, revisions);
    return snapshot;
  }
  const dir = lstatSync(path);
  if (!dir.isDirectory() || dir.isSymbolicLink() || realPath(path) !== absolutePath(path)) throw new KnowledgeError("UNSAFE_STORE", "Personal notes contain a redirected directory.");
  let bytes = 0;
  for (const name of readdirSync(path).sort()) {
    if (!/^mx_[a-z0-9]{6,64}\.md$/u.test(name)) throw new KnowledgeError("UNSAFE_STORE", "Personal notes contain an unexpected file; consolidation was withheld.");
    const found = readStoreRevision(join(path, name), KNOWLEDGE_LIMITS.entryBytes);
    if (!found) throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
    if (parseEntry(found.content).mex.id !== name.slice(0, -3)) throw new KnowledgeError("INVALID_ENTRY", "A personal note id differs from its filename.");
    files.set(name.slice(0, -3), found.content); revisions.set(name.slice(0, -3), found.revision); bytes += found.size;
    if (files.size > KNOWLEDGE_LIMITS.entries || bytes > scanBytes) throw new KnowledgeError("STORE_LIMIT", "Personal notes exceed the consolidation limit.");
  }
  const after = lstatSync(path);
  if (after.dev !== dir.dev || after.ino !== dir.ino || realPath(path) !== absolutePath(path)) throw new KnowledgeError("STORE_CHANGED", "Personal note storage changed during consolidation.");
  const snapshot = { files, digest: digest(files) };
  exactRevisions.set(snapshot, revisions);
  return snapshot;
}
export function snapshotNotes(writer: RecordWriter, project: string): NoteSnapshot {
  const parent = containedDirectory(writer.location.home, ["projects", project], true)!;
  const check = personalReadGuard(join(parent, "notes"));
  const snapshot = directorySnapshot(join(parent, "notes")); check(); return snapshot;
}
/** Read-only counterpart for previews; an absent project stays absent. */
export function readNotes(home: string, project: string): NoteSnapshot {
  const parent = containedDirectory(home, ["projects", project]);
  if (!parent) {
    const snapshot = { files: new Map<string, string>(), digest: digest(new Map()) };
    exactRevisions.set(snapshot, new Map());
    return snapshot;
  }
  const check = personalReadGuard(join(parent, "notes"));
  const snapshot = directorySnapshot(join(parent, "notes")); check(); return snapshot;
}
function syncDirectory(path: string): void {
  let fd: number | undefined;
  try { fd = openSync(path, "r"); fsyncSync(fd); }
  catch (error) {
    // Directory handles/fsync are unavailable on Windows and some filesystems.
    if (!["EINVAL", "ENOTSUP", "EISDIR", ...(process.platform === "win32" ? ["EPERM", "EACCES"] : [])].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}
function privateFile(parent: string, name: string, text: string): void {
  const tmp = join(parent, `.notes-${randomBytes(12).toString("hex")}.tmp`);
  writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  const fd = openSync(tmp, "r+"); try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, join(parent, name)); syncDirectory(parent);
}
function journalPath(parent: string, id: string): string { return join(parent, `.notes-bytes-${id}`); }
function writeJournal(parent: string, id: string, before: NoteSnapshot, after: NoteSnapshot): string {
  const journal = { version: 1 as const, id, before: snapshotExactDigest(before), after: snapshotExactDigest(after) };
  const raw = JSON.stringify(journal);
  if (Buffer.byteLength(raw) > KNOWLEDGE_LIMITS.scanBytes) throw new KnowledgeError("STORE_LIMIT", "Personal notes exceed the consolidation limit.");
  privateFile(parent, `.notes-bytes-${id}`, raw);
  return sha256Text(raw);
}
function readJournal(parent: string, id: string): ByteProof | undefined {
  const path = journalPath(parent, id);
  if (!present(path)) return undefined;
  const raw = readBoundedTextFile(path, KNOWLEDGE_LIMITS.scanBytes);
  try {
    const journal = BytesJournal.parse(JSON.parse(raw!));
    if (journal.id !== id) throw invalidPending();
    return { id: journal.id, before: journal.before, after: journal.after, digest: sha256Text(raw!) };
  } catch { throw invalidPending(); }
}
function boundJournal(manifest: SwapManifest, journal: ByteProof | undefined): ByteProof | undefined {
  if (manifest.bytes === undefined) return journal;
  if (!journal) throw new KnowledgeError("STORE_CHANGED", "Published notes changed before recovery; saved copies were kept.");
  if (journal.digest !== manifest.bytes) throw invalidPending();
  return journal;
}
function sameManifest(left: SwapManifest, right: SwapManifest): boolean {
  return left.version === right.version && left.id === right.id && left.before === right.before && left.after === right.after
    && left.hadNotes === right.hadNotes && left.proof === right.proof && left.bytes === right.bytes;
}
function proved(path: string, decoded: string, journal: ByteProof | undefined, which: "before" | "after"): boolean {
  const snapshot = directorySnapshot(path);
  if (snapshot.digest !== decoded) return false;
  if (!journal) return true;
  return snapshotExactDigest(snapshot) === journal[which];
}
function directoryIdentity(path: string): { dev: bigint; ino: bigint } | undefined {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || realPath(path) !== absolutePath(path)) return;
    return { dev: stat.dev, ino: stat.ino };
  } catch (error) { if (absent(error)) return; throw error; }
}
function sameDirectory(path: string, identity: { dev: bigint; ino: bigint } | undefined): boolean {
  if (!identity) return false;
  const current = directoryIdentity(path);
  return !!current && current.dev === identity.dev && current.ino === identity.ino;
}
const RECOVERY_PROOF = "knowledge.recovery";
const ProofIdentity = z.object({
  dev: z.string().regex(/^[0-9]+$/u), ino: z.string().regex(/^[1-9][0-9]*$/u),
  birthtime: z.string().regex(/^[0-9]+$/u).optional(),
}).strict();
const RecoveryProof = z.object({
  version: z.literal(1), id: z.string().regex(/^[a-f0-9]{24}$/u), identity: ProofIdentity,
  names: Hash, after: Hash, targets: RevisionMap,
}).strict();
type ProofIdentity = z.infer<typeof ProofIdentity>;
type RecoveryProof = z.infer<typeof RecoveryProof>;
type StoredProof = { raw: string; proof: RecoveryProof };
const filenameDigest = (ids: Iterable<string>) => createHash("sha256")
  .update(JSON.stringify([...ids].sort((a, b) => a.localeCompare(b)).map(id => `${id}.md`))).digest("hex");
function proofIdentity(path: string): ProofIdentity | undefined {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || realPath(path) !== absolutePath(path) || stat.ino === 0n) return;
    const identity: ProofIdentity = { dev: stat.dev.toString(), ino: stat.ino.toString() };
    if (stat.birthtimeNs > 0n) identity.birthtime = stat.birthtimeNs.toString();
    return identity;
  } catch (error) { if (absent(error)) return; throw error; }
}
function reliableProofIdentity(identity: ProofIdentity | undefined): identity is ProofIdentity {
  return !!identity && identity.ino !== "0";
}
function sameProofIdentity(left: ProofIdentity | undefined, right: ProofIdentity | undefined): boolean {
  if (!reliableProofIdentity(left) || !reliableProofIdentity(right) || left.dev !== right.dev || left.ino !== right.ino) return false;
  if (left.birthtime !== undefined || right.birthtime !== undefined) return left.birthtime === right.birthtime;
  return true;
}
function recoveryTargetsOf(targets: readonly string[] | undefined, before: NoteSnapshot, after: NoteSnapshot): string[] | undefined {
  if (!targets) return;
  if (!targets.length || targets.length > KNOWLEDGE_LIMITS.entries) {
    throw new KnowledgeError(targets.length ? "STORE_LIMIT" : "STORE_CHANGED", targets.length
      ? "Personal notes exceed the consolidation limit." : "Personal notes changed during consolidation.");
  }
  const wanted = [...new Set(targets)].sort((a, b) => a.localeCompare(b));
  if (wanted.length !== targets.length || wanted.some(id => !/^mx_[a-z0-9]{6,64}$/u.test(id) || !before.files.has(id) || !after.files.has(id))) {
    throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
  }
  if (before.files.size !== after.files.size) throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
  const beforeRev = revisionsOf(before), afterRev = revisionsOf(after), covered = new Set(wanted);
  for (const id of before.files.keys()) {
    if (!after.files.has(id)) throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
    if (beforeRev.get(id) !== afterRev.get(id) && !covered.has(id)) throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
  }
  for (const id of after.files.keys()) if (!before.files.has(id)) throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
  return wanted;
}
function buildRecoveryProof(id: string, identity: ProofIdentity, staged: NoteSnapshot, targets: string[]): RecoveryProof {
  const revisions = revisionsOf(staged), hashes: Record<string, string> = {};
  for (const target of targets) {
    const hash = revisions.get(target);
    if (!hash) throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
    hashes[target] = hash;
  }
  if (!Object.keys(hashes).length) throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
  return { version: 1, id, identity, names: filenameDigest(staged.files.keys()), after: snapshotExactDigest(staged), targets: hashes };
}
function serializeProof(proof: RecoveryProof): string { return JSON.stringify(proof); }
function writeRecoveryProof(writer: RecordWriter, project: string, raw: string): void {
  if (Buffer.byteLength(raw) > KNOWLEDGE_LIMITS.scanBytes) throw new KnowledgeError("STORE_LIMIT", "Personal notes exceed the consolidation limit.");
  writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value").run(project, RECOVERY_PROOF, raw);
}
function readRecoveryProof(writer: RecordWriter, project: string): StoredProof | undefined {
  const row = writer.db.prepare(`SELECT CASE WHEN length(CAST(value AS BLOB))<=? THEN value ELSE NULL END AS value
    FROM settings WHERE scope=? AND key=?`).get(KNOWLEDGE_LIMITS.scanBytes, project, RECOVERY_PROOF) as { value?: unknown } | undefined;
  const raw = row?.value;
  if (typeof raw !== "string" || !raw || Buffer.byteLength(raw) > KNOWLEDGE_LIMITS.scanBytes) return;
  try {
    const proof = RecoveryProof.parse(JSON.parse(raw));
    if (!Object.keys(proof.targets).length || proof.identity.ino === "0") return;
    return { raw, proof };
  } catch { return; }
}
/** One scan: bound proof, exact journal, revision and stable directory identity. */
function proveMarkedCommit(writer: RecordWriter, project: string, parent: string, notes: string, stage: string,
  manifest: SwapManifest, journal: ByteProof | undefined): { kind: "exact" | "neighbors"; identity: ProofIdentity } | undefined {
  if (!manifest.proof || !journal || journal.id !== manifest.id || present(stage)) return;
  if (readBoundedTextFile(join(parent, "notes.revision"), 64) !== manifest.id) return;
  const stored = readRecoveryProof(writer, project);
  if (!stored || sha256Text(stored.raw) !== manifest.proof) return;
  const proof = stored.proof;
  if (proof.id !== manifest.id || proof.after !== journal.after) return;
  const before = proofIdentity(notes);
  if (!sameProofIdentity(before, proof.identity)) return;
  const snapshot = directorySnapshot(notes);
  const after = proofIdentity(notes);
  if (!sameProofIdentity(after, proof.identity) || !sameProofIdentity(before, after) || !after) return;
  const revisions = revisionsOf(snapshot);
  for (const [id, hash] of Object.entries(proof.targets)) if (revisions.get(id) !== hash) return;
  if (snapshot.digest === manifest.after && snapshotExactDigest(snapshot) === journal.after) return { kind: "exact", identity: after };
  if (filenameDigest(snapshot.files.keys()) !== proof.names) return;
  return { kind: "neighbors", identity: after };
}
const writtenRevision = (content: string) => createHash("sha256").update(Buffer.from(content, "utf8")).digest("hex");
/** Delete only a fully proved, flat copy owned by this publication. */
function removeCopy(path: string, expected: string, exact?: string): void {
  if (!present(path)) return;
  const files = directorySnapshot(path);
  if (files.digest !== expected) throw new KnowledgeError("STORE_CHANGED", "A saved note copy changed; it was kept for recovery.");
  if (exact === undefined || snapshotExactDigest(files) !== exact) {
    throw new KnowledgeError("STORE_CHANGED", "A saved note copy changed; it was kept for recovery.");
  }
  for (const id of files.files.keys()) unlinkSync(join(path, `${id}.md`));
  rmdirSync(path);
}
/** Remove a stage only when every file still matches the bytes written at exclusive creation. */
function removeOwnedStage(path: string, owned: Map<string, string>, identity?: { dev: bigint; ino: bigint }): void {
  if (!present(path)) return;
  if (!directoryIdentity(path) || (identity && !sameDirectory(path, identity))) {
    throw new KnowledgeError("STORE_CHANGED", "A saved note copy changed; it was kept for recovery.");
  }
  const names = readdirSync(path);
  if (names.length !== owned.size) throw new KnowledgeError("STORE_CHANGED", "A saved note copy changed; it was kept for recovery.");
  for (const [id, revision] of owned) {
    const found = readStoreRevision(join(path, `${id}.md`), KNOWLEDGE_LIMITS.entryBytes);
    if (!found || found.revision !== revision) throw new KnowledgeError("STORE_CHANGED", "A saved note copy changed; it was kept for recovery.");
  }
  if (identity && !sameDirectory(path, identity)) throw new KnowledgeError("STORE_CHANGED", "A saved note copy changed; it was kept for recovery.");
  for (const id of owned.keys()) unlinkSync(join(path, `${id}.md`));
  rmdirSync(path);
}

function readPending(parent: string): { manifest: SwapManifest; path: string; folder?: string } | undefined {
  const pending = join(parent, "notes.pending");
  let path = pending, folder: string | undefined;
  if (!present(pending)) return undefined;
  if (lstatSync(pending, { throwIfNoEntry: false })?.isDirectory()) {
    folder = containedDirectory(parent, ["notes.pending"]);
    if (!folder) return undefined;
    const names = readdirSync(folder);
    if (!names.length) {
      try { rmdirSync(folder); } catch (error) { if (!absent(error)) throw error; }
      return undefined;
    }
    if (names.length !== 1 || !/^[a-f0-9]{24}$/u.test(names[0]!)) throw invalidPending();
    path = join(folder, names[0]!);
  }
  const raw = readBoundedTextFile(path, 1024);
  try {
    const manifest = Manifest.parse(JSON.parse(raw!));
    if (folder && path !== join(folder, manifest.id)) throw invalidPending();
    return { manifest, path, folder };
  } catch {
    // A committed publisher can remove a directory marker while we read it.
    if (folder && raw === undefined) {
      try { rmdirSync(folder); } catch (error) { if (!absent(error)) throw error; }
      return undefined;
    }
    throw invalidPending();
  }
}

function invalidPending(): KnowledgeError {
  return new KnowledgeError("UNSAFE_STORE", "Personal note recovery metadata is invalid; notes were kept.");
}

function clearPending(parent: string, path: string, folder?: string): void {
  try { unlinkSync(path); } catch (error) { if (!absent(error)) throw error; }
  if (folder) {
    try { rmdirSync(folder); } catch (error) {
      if (!absent(error) && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
    }
  }
  syncDirectory(parent);
}

function cleanCopies(parent: string, m: SwapManifest, journal?: ByteProof): void {
  // The canonical notes are ready. Keep any copy whose exact bytes were not proved.
  try {
    removeCopy(join(parent, `.notes-backup-${m.id}`), m.before, journal?.before);
    removeCopy(join(parent, `.notes-stage-${m.id}`), m.after, journal?.after);
    try { unlinkSync(journalPath(parent, m.id)); } catch (error) { if (!absent(error)) throw error; }
    syncDirectory(parent);
  } catch { /* copies can be kept for recovery */ }
}

function restoreBackup(notes: string, backup: string, origin?: { dev: bigint; ino: bigint }): void {
  if (!present(backup) || present(notes)) return;
  if (origin && !sameDirectory(backup, origin)) return;
  if (!origin && !directoryIdentity(backup)) return;
  renameSync(backup, notes);
}

function abandonPublication(parent: string, notes: string, backup: string, id: string, origin?: { dev: bigint; ino: bigint }): void {
  restoreBackup(notes, backup, origin);
  const marker = readPending(parent);
  if (marker?.manifest.id === id) clearPending(parent, marker.path, marker.folder);
  try { unlinkSync(journalPath(parent, id)); } catch (error) { if (!absent(error)) throw error; }
}

function finishCommitted(parent: string, notes: string, pending: { manifest: SwapManifest; path: string; folder?: string },
  journal: ByteProof | undefined, marked: { kind: "exact" | "neighbors"; identity: ProofIdentity }): boolean {
  if (!sameProofIdentity(proofIdentity(notes), marked.identity)) return false;
  clearPending(parent, pending.path, pending.folder);
  if (marked.kind === "exact") cleanCopies(parent, pending.manifest, journal);
  return true;
}

function recoverLocked(writer: RecordWriter, project: string, parent: string): boolean {
  const pending = readPending(parent);
  if (!pending) return false;
  const { manifest: m, path, folder } = pending;
  const notes = join(parent, "notes"), stage = join(parent, `.notes-stage-${m.id}`), backup = join(parent, `.notes-backup-${m.id}`);
  const committed = writer.setting(project, "learning.publication") === m.id;
  const journal = boundJournal(m, readJournal(parent, m.id));
  if (committed) {
    if (m.proof) {
      const marked = proveMarkedCommit(writer, project, parent, notes, stage, m, journal);
      if (!marked || !finishCommitted(parent, notes, pending, journal, marked)) {
        throw new KnowledgeError("STORE_CHANGED", "Published notes changed before recovery; saved copies were kept.");
      }
      return true;
    }
    // A committed retirement whose marker lost `proof` must not take generic
    // exact cleanup while the matching SQL recovery proof is still present.
    const recovery = readRecoveryProof(writer, project);
    if (recovery && recovery.proof.id === m.id) {
      throw new KnowledgeError("STORE_CHANGED", "Published notes changed before recovery; saved copies were kept.");
    }
    if (!journal) {
      // Legacy unmarked v1 never wrote a byte journal. Match decoded after, then
      // clear only the owned marker; copies stay because deletion is unproved.
      if (m.bytes !== undefined || directorySnapshot(notes).digest !== m.after) {
        throw new KnowledgeError("STORE_CHANGED", "Published notes changed before recovery; saved copies were kept.");
      }
      clearPending(parent, path, folder);
      return true;
    }
    if (!proved(notes, m.after, journal, "after")) {
      throw new KnowledgeError("STORE_CHANGED", "Published notes changed before recovery; saved copies were kept.");
    }
  } else if (present(backup)) {
    let backupProved = false;
    try { backupProved = proved(backup, m.before, journal, "before"); }
    catch (error) {
      restoreBackup(notes, backup);
      throw error;
    }
    if (!backupProved) throw new KnowledgeError("STORE_CHANGED", "The previous notes changed; saved copies were kept.");
    if (present(notes)) {
      if (!proved(notes, m.after, journal, "after") || present(stage)) throw new KnowledgeError("STORE_CHANGED", "Consolidation recovery found unexpected notes; saved copies were kept.");
      renameSync(notes, stage);
    }
    renameSync(backup, notes);
  } else if (m.hadNotes) {
    if (!present(notes) || !proved(notes, m.before, journal, "before")) throw new KnowledgeError("STORE_CHANGED", "The previous notes could not be proved; saved copies were kept.");
  } else if (present(notes)) {
    if (!proved(notes, m.after, journal, "after") || present(stage)) throw new KnowledgeError("STORE_CHANGED", "Consolidation recovery found unexpected notes; saved copies were kept.");
    renameSync(notes, stage);
  }
  // The revision remains changed after rollback, invalidating readers that
  // began before the swap. Ordinary readers never perform this recovery.
  clearPending(parent, path, folder);
  cleanCopies(parent, m, journal);
  return true;
}
export function recoverNotes(writer: RecordWriter, project: string, locked = false): boolean {
  const parent = containedDirectory(writer.location.home, ["projects", project], true)!;
  if (locked) return recoverLocked(writer, project, parent);
  writer.db.exec("BEGIN IMMEDIATE");
  try { const recovered = recoverLocked(writer, project, parent); writer.db.exec("COMMIT"); return recovered; }
  catch (error) { writer.db.exec("ROLLBACK"); throw error; }
}
export interface PublishOptions {
  /** Called with the writer lock held, before any live file changes. */
  validate?: () => void;
  /** The caller already owns the write transaction. Publication commits it. */
  locked?: boolean;
  /** Internal fault injection for transaction/recovery tests. */
  step?: (phase: "staged" | "prepared" | "backed-up" | "swapped" | "committed") => void;
  /** Internal consolidation byte bound for tests. Production uses the store scan limit. */
  scanBytes?: number;
  /** Retirement-only committed recovery targets. Other publishers keep exact proofs. */
  recoveryTargets?: readonly string[];
}
function stagedBytes(before: NoteSnapshot, id: string, raw: string): string {
  if (before.files.get(id) !== raw) return raw;
  const revision = revisionsOf(before).get(id);
  if (!revision || revision === decodedRevision(raw)) return raw;
  const restored = `\uFEFF${raw}`;
  if (decodedRevision(restored) !== revision) throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
  return restored;
}
function stageMatches(stage: string, files: Map<string, string>, exact: string, scanBytes = KNOWLEDGE_LIMITS.scanBytes): NoteSnapshot {
  const staged = directorySnapshot(stage, scanBytes);
  if (staged.digest !== digest(files) || snapshotExactDigest(staged) !== exact) {
    throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
  }
  return staged;
}
/** Publish a complete copy. SQL metadata and the directory swap recover as one operation. */
export function publishNotes(writer: RecordWriter, project: string, before: NoteSnapshot, files: Map<string, string>,
  metadata: () => void, options: PublishOptions = {}): void {
  const parent = containedDirectory(writer.location.home, ["projects", project], true)!;
  const id = randomBytes(12).toString("hex"), stage = join(parent, `.notes-stage-${id}`), backup = join(parent, `.notes-backup-${id}`), notes = join(parent, "notes");
  const bound = options.scanBytes !== undefined && Number.isSafeInteger(options.scanBytes) && options.scanBytes > 0
    ? Math.min(options.scanBytes, KNOWLEDGE_LIMITS.scanBytes) : KNOWLEDGE_LIMITS.scanBytes;
  // Staging never touches live notes. Validate every output before publication.
  mkdirSync(stage, { mode: 0o700 });
  const ownedStage = directoryIdentity(stage);
  const stageIdentity = proofIdentity(stage);
  const owned = new Map<string, string>();
  let staged: NoteSnapshot;
  try {
    if (!ownedStage) throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
    if (options.recoveryTargets && !reliableProofIdentity(stageIdentity)) {
      throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
    }
    for (const [key, raw] of files) {
      if (parseEntry(raw).mex.id !== key) throw new KnowledgeError("INVALID_ENTRY", "A consolidated note has an invalid id.");
      const written = stagedBytes(before, key, raw);
      createEntryFile(stage, key, written);
      owned.set(key, writtenRevision(written));
    }
    options.step?.("staged");
    const intended = exactDigest(owned);
    staged = directorySnapshot(stage, bound);
    if (staged.files.size !== files.size || staged.digest !== digest(files) || snapshotExactDigest(staged) !== intended) {
      throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
    }
    if (!sameDirectory(stage, ownedStage) || (options.recoveryTargets && !sameProofIdentity(stageIdentity, proofIdentity(stage)))) {
      throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
    }
    for (const name of readdirSync(stage)) { const fd = openSync(join(stage, name), "r+"); try { fsyncSync(fd); } finally { closeSync(fd); } }
    syncDirectory(stage);
  } catch (error) {
    try { removeOwnedStage(stage, owned, ownedStage); } catch { /* keep an unproved copy */ }
    throw error;
  }
  const intended = exactDigest(owned);
  let committed = false, pending: SwapManifest | undefined, swapped = false;
  let origin: { dev: bigint; ino: bigint } | undefined;
  let recovery: RecoveryProof | undefined, recoveryRaw: string | undefined;
  try { if (!options.locked) writer.db.exec("BEGIN IMMEDIATE"); }
  catch (error) { try { removeOwnedStage(stage, owned, ownedStage); } catch { /* keep an unproved copy */ } throw error; }
  try {
    recoverLocked(writer, project, parent);
    const current = directorySnapshot(notes, bound);
    if (!sameNotes(before, current)) throw new KnowledgeError("STALE_ENTRY", "Personal notes changed; consolidation must read them again.");
    options.validate?.(); options.step?.("prepared");
    const prepared = directorySnapshot(notes, bound);
    if (!sameNotes(before, prepared)) throw new KnowledgeError("STALE_ENTRY", "Personal notes changed; consolidation must read them again.");
    staged = stageMatches(stage, files, intended, bound);
    if (!sameDirectory(stage, ownedStage)) throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
    const targets = recoveryTargetsOf(options.recoveryTargets, before, staged);
    if (targets) {
      if (!reliableProofIdentity(stageIdentity) || !sameProofIdentity(stageIdentity, proofIdentity(stage))) {
        throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
      }
      recovery = buildRecoveryProof(id, stageIdentity, staged, targets);
      recoveryRaw = serializeProof(recovery);
    }
    const bytes = writeJournal(parent, id, before, staged);
    const manifest: SwapManifest = recoveryRaw
      ? { version: 1, id, before: before.digest, after: digest(files), hadNotes: present(notes), proof: sha256Text(recoveryRaw), bytes }
      : { version: 1, id, before: before.digest, after: digest(files), hadNotes: present(notes), bytes };
    if (options.locked) {
      // A named marker can be removed safely after COMMIT, even if another
      // writer has already recovered it and prepared a different publication.
      const folder = join(parent, `.notes-pending-${id}`);
      mkdirSync(folder, { mode: 0o700 });
      privateFile(folder, id, JSON.stringify(manifest));
      renameSync(folder, join(parent, "notes.pending"));
      pending = manifest;
      syncDirectory(parent);
    } else {
      privateFile(parent, "notes.pending", JSON.stringify(manifest));
      pending = manifest;
    }
    privateFile(parent, "notes.revision", id);
    if (present(notes)) {
      origin = directoryIdentity(notes);
      renameSync(notes, backup);
    }
    options.step?.("backed-up");
    if (manifest.hadNotes) {
      if (!present(backup)) throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
      const backed = directorySnapshot(backup, bound);
      if (!sameNotes(before, backed)) {
        abandonPublication(parent, notes, backup, id, origin);
        pending = undefined;
        throw new KnowledgeError("STALE_ENTRY", "Personal notes changed; consolidation must read them again.");
      }
    } else if (present(notes) || present(backup)) {
      throw new KnowledgeError("STALE_ENTRY", "Personal notes changed; consolidation must read them again.");
    }
    staged = stageMatches(stage, files, intended, bound);
    if (!sameDirectory(stage, ownedStage) || (recovery && !sameProofIdentity(stageIdentity, proofIdentity(stage)))) {
      throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
    }
    renameSync(stage, notes); swapped = true;
    if (!sameDirectory(notes, ownedStage) || (recovery && !sameProofIdentity(stageIdentity, proofIdentity(notes)))) {
      throw new KnowledgeError("STORE_CHANGED", "Personal notes changed during consolidation.");
    }
    syncDirectory(parent); options.step?.("swapped");
    metadata();
    writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value").run(project, "learning.publication", id);
    if (recoveryRaw) writeRecoveryProof(writer, project, recoveryRaw);
    writer.db.exec("COMMIT"); committed = true;
  } catch (error) {
    writer.db.exec("ROLLBACK");
    if (!swapped) restoreBackup(notes, backup, origin);
    if (pending) recoverNotes(writer, project);
    else {
      try { removeOwnedStage(stage, owned, ownedStage); } catch { /* keep an unproved copy */ }
      try { unlinkSync(journalPath(parent, id)); } catch (cleanup) { if (!absent(cleanup)) { /* journal stays with kept copies */ } }
    }
    throw error;
  }
  if (committed) {
    // After COMMIT, cleanup failure cannot turn a successful publication into
    // a reported failure. The next background pass completes owned cleanup.
    try {
      options.step?.("committed");
      if (options.locked && pending) {
        const folder = join(parent, "notes.pending");
        const current = readPending(parent);
        if (current && current.folder === folder && current.path === join(folder, id) && sameManifest(current.manifest, pending)) {
          const journal = boundJournal(pending, readJournal(parent, pending.id));
          if (pending.proof) {
            const marked = proveMarkedCommit(writer, project, parent, notes, stage, pending, journal);
            if (marked?.kind === "exact") finishCommitted(parent, notes, current, journal, marked);
          } else if (journal && proved(notes, pending.after, journal, "after") && sameDirectory(notes, ownedStage)) {
            clearPending(parent, current.path, current.folder);
            cleanCopies(parent, pending, journal);
          }
        }
      } else recoverNotes(writer, project);
    } catch { /* pending marker withholds readers until recovery */ }
  }
}
