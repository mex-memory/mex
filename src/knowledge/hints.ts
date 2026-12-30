import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { openRecord, openRecordReadOnly, RecordReader, type RecordWriter } from "../record/index.js";
import { absolutePath, shortHash } from "../record/project.js";
import { agentMemoryPreference, DEFAULT_HINT_EXPIRY_MONTHS, HINT_EXPIRY_KEY, hintExpiryMonths, parseHintExpiryMonths, writeSetting } from "../settings/values.js";
import { EntryIdSchema, KNOWLEDGE_LIMITS, KnowledgeError, parseEntry, serializeEntry, type KnowledgeEntry } from "./entry.js";
import { knowledgeProject } from "./context.js";
import { withPersonalNoteChecks } from "./personal-checks.js";
import { containedDirectory, createEntryFile, readEntryFile, readEntryRevision, replaceEntryFile } from "./files.js";
import { gateEntry, gateStoredEntry, sanitizeText, stripHidden, hasSecret } from "./gates.js";
import { entryLabel } from "./labels.js";
import { references } from "./references.js";
import { claimHash, saveTombstone, saveHashedTombstone, tombstone, localSettings, retiredClaimHashes, type Tombstone } from "./state.js";
import { checkMemorySource, discoverMemory, memoryRoots, normalizeMemoryAgent, MEMORY_LIMITS, type MemoryAgent, type MemoryOptions } from "./host-memory.js";
import type { NoteInput, PersonalEntry } from "./store.js";

const PREFIX = "knowledge.hint.";
const hash = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const HintStateSchema = z.object({
  version: z.literal(1), id: EntryIdSchema, agent: z.enum(["claude-code", "codex"]),
  firstSeen: z.number().finite().nonnegative(), lastSeen: z.number().finite().nonnegative(),
  observations: z.array(hash).min(1).max(128), confirmed: z.boolean(), claimHash: hash,
  sourceRoot: z.string().min(1).max(4096), sourcePath: z.string().min(1).max(2048), sourceHash: hash,
  sourceBytes: z.number().int().nonnegative().max(MEMORY_LIMITS.fileBytes), ref: z.string().min(1).max(2048),
}).strict().refine(value => value.lastSeen >= value.firstSeen);
type HintState = z.infer<typeof HintStateSchema>;
/** The exact bytes MEX last generated for a hint. Kept apart from the strict state, which older versions still read. */
const REVISION_PREFIX = "knowledge.hint_revision.";
const HintRevisionSchema = z.object({ version: z.literal(1), id: EntryIdSchema, revision: hash }).strict();
export interface HintEntry { level: "hint"; label: string; origin: MemoryAgent; observations: number; entry: KnowledgeEntry; }
export interface HintRead { entries: HintEntry[]; withheld: number; partial: boolean; }
const stateKey = (id: string) => PREFIX + id;
const revisionKey = (id: string) => REVISION_PREFIX + id;
/** Same form as readEntryRevision: the digest of the exact bytes. */
const revisionOf = (content: string) => createHash("sha256").update(Buffer.from(content, "utf8")).digest("hex");
function separateStorage(home: string, projectId: string, roots: Array<{ root: string }>): void {
  const destination = absolutePath(join(home, "projects", projectId, "hints"));
  const inside = (base: string, path: string) => {
    const rel = relative(base, path);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  if (roots.some(source => inside(absolutePath(source.root), destination) || inside(destination, absolutePath(source.root)))) {
    throw new KnowledgeError("UNSAFE_SOURCE", "Host memory and MEX hint storage must use separate directories.");
  }
}
function parseState(value: string | undefined, id: string): HintState | undefined {
  if (value === undefined) return undefined;
  if (Buffer.byteLength(value) > 32 * 1024) throw new KnowledgeError("STORE_LIMIT", "A hint observation record exceeds its size limit.");
  try {
    const state = HintStateSchema.parse(JSON.parse(value));
    if (state.id !== id) throw new Error("Hint id mismatch");
    return state;
  } catch { throw new KnowledgeError("INVALID_STATE", "A local hint observation record is invalid."); }
}
function states(reader: RecordReader | RecordWriter, projectId: string): HintState[] {
  return localSettings(reader, projectId, PREFIX).map(row => parseState(row.value, row.key.slice(PREFIX.length))!);
}
function put(writer: RecordWriter, projectId: string, key: string, value: unknown): void {
  const bytes = JSON.stringify(value);
  if (Buffer.byteLength(bytes) > 32 * 1024) throw new KnowledgeError("STORE_LIMIT", "Hint state exceeds its size limit.");
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value").run(projectId, key, bytes);
}
/** Undefined when nothing was recorded; null when the record is unreadable and must be left alone. */
function recordedRevision(writer: RecordWriter, projectId: string, id: string): string | null | undefined {
  const row = writer.db.prepare("SELECT CASE WHEN length(CAST(value AS BLOB))<=512 THEN value END AS value FROM settings WHERE scope=? AND key=?")
    .get(projectId, revisionKey(id)) as { value: unknown } | undefined;
  if (!row) return undefined;
  try {
    const recorded = HintRevisionSchema.parse(JSON.parse(typeof row.value === "string" ? row.value : ""));
    return recorded.id === id ? recorded.revision.slice("sha256:".length) : null;
  } catch { return null; }
}
/** The lifetime the engine uses, and which saved choice it came from. */
export function recordedHintExpiry(reader: Pick<RecordReader, "setting"> | undefined, projectId?: string) {
  const months = hintExpiryMonths(reader, projectId);
  const source = reader?.setting("global", HINT_EXPIRY_KEY) !== undefined ? "global" as const
    : projectId !== undefined && reader?.setting(projectId, HINT_EXPIRY_KEY) !== undefined ? "repo" as const : "default" as const;
  return { months, source };
}

/** Only counts survive the read. Use the same active/confirmed distinction as hintStatus. */
export function recordedHintCounts(reader: RecordReader | undefined, projects: string[]) {
  if (!reader || !projects.length) return { active: 0, confirmed: 0 };
  const limit = 10_000;
  const counts = reader.get<{ total: number; valid: number; active: number; confirmed: number }>(`
    WITH hints AS (
      SELECT scope,key,CASE WHEN length(CAST(value AS BLOB))<=32768 AND json_valid(value) THEN json_type(value,'$.confirmed') END state
      FROM settings WHERE scope IN (SELECT value FROM json_each(?)) AND key GLOB 'knowledge.hint.*' LIMIT ?
    )
    SELECT count(*) total, count(CASE WHEN state IN ('true','false') THEN 1 END) valid,
      count(CASE WHEN state='true' THEN 1 END) confirmed,
      count(CASE WHEN state='false' AND NOT EXISTS(
        SELECT 1 FROM settings s WHERE s.scope=h.scope AND s.key='knowledge.retired.'||substr(h.key,16)
      ) THEN 1 END) active FROM hints h`, JSON.stringify(projects), limit + 1)!;
  return counts.total > limit || counts.valid !== counts.total
    ? { active: null, confirmed: null } : { active: counts.active, confirmed: counts.confirmed };
}

export function hintExpiresAt(lastSeen: number, months: number): number {
  const date = new Date(lastSeen), day = date.getUTCDate();
  date.setUTCDate(1); date.setUTCMonth(date.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date.getTime();
}
function hintDirectory(writer: RecordWriter, projectId: string, create = false): string | undefined {
  return containedDirectory(writer.location.home, ["projects", projectId, "hints"], create);
}
function readHint(directory: string, state: HintState, expectedRevision?: string): { entry: KnowledgeEntry; content: string } | undefined {
  const path = join(directory, state.id + ".md");
  let content;
  if (expectedRevision === undefined) content = readEntryFile(path);
  else {
    const found = readEntryRevision(path);
    if (!found || found.revision !== expectedRevision) throw new KnowledgeError("REVISION_CONFLICT", "The hint changed since it was opened.");
    content = found.content;
  }
  if (!content) return undefined;
  const entry = parseEntry(content);
  checkHintEntry(entry, state);
  return { entry, content };
}
function checkHintEntry(entry: KnowledgeEntry, state: HintState): void {
  if (entry.mex.id !== state.id || entry.mex.kind !== "hint" || entry.mex.source.type !== "agent-memory"
    || entry.mex.evidence !== "observed" || entry.mex.source.ref !== state.ref || entry.mex.checks.length !== 0
    || claimHash(entry.text) !== state.claimHash) throw new KnowledgeError("INVALID_STATE", "A hint does not match its local source observation.");
}
/** Whether these bytes are the active hint MEX generated for this state. */
function ownsHint(found: { content: string; revision: string }, state: HintState, revision: string | null | undefined): boolean {
  if (!revision || found.revision !== revision) return false;
  try {
    const entry = parseEntry(found.content);
    checkHintEntry(entry, state);
    return entry.mex.status === "active";
  } catch { return false; }
}
/**
 * Publish generated bytes only over a copy MEX owns. False leaves the file and
 * its records untouched. A hint recorded before revisions were kept is adopted
 * only when its bytes are exactly what MEX generates for that record.
 */
function publishHint(writer: RecordWriter, projectId: string, directory: string, entry: KnowledgeEntry, state: HintState, previous: HintState | undefined): boolean {
  const recorded = recordedRevision(writer, projectId, state.id);
  if (recorded === null) return false;
  const created = new Date(state.firstSeen).toISOString().slice(0, 10);
  const content = serializeEntry({ ...entry, mex: { ...entry.mex, created } }), revision = revisionOf(content);
  let existing;
  try { existing = readEntryRevision(join(directory, `${state.id}.md`)); } catch { return false; }
  if (existing === undefined) {
    try { createEntryFile(directory, state.id, content); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
  } else {
    if (!previous || previous.confirmed || previous.agent !== state.agent) return false;
    let expected = recorded ?? revision;
    if (recorded === undefined && previous.ref !== state.ref) {
      try { expected = revisionOf(serializeEntry({ ...entry, mex: { ...entry.mex, source: { ...entry.mex.source, ref: previous.ref }, created } })); }
      catch { return false; }
    }
    if (!ownsHint(existing, previous, expected)) return false;
    if (existing.revision !== revision) {
      try { replaceEntryFile(directory, state.id, existing.content, content, expected); }
      catch (error) { if (error instanceof KnowledgeError && error.code === "REVISION_CONFLICT") return false; throw error; }
    }
  }
  if (recorded !== revision) put(writer, projectId, revisionKey(state.id), { version: 1, id: state.id, revision: `sha256:${revision}` });
  return true;
}
/** Remove a retired or confirmed hint's copy only while it is still the bytes MEX generated. False means a file was kept. */
function removeHintFile(writer: RecordWriter, projectId: string, id: string, confirmed = false): boolean {
  const directory = hintDirectory(writer, projectId);
  if (!directory) return true;
  const path = join(directory, `${id}.md`);
  let present = true;
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    present = stat !== undefined;
    if (stat && (!stat.isFile() || stat.isSymbolicLink())) return false;
    const recorded = recordedRevision(writer, projectId, id);
    if (!recorded) return !present;
    const state = parseState(writer.setting(projectId, stateKey(id)), id);
    if (!state || state.confirmed !== confirmed || (!confirmed && !tombstone(writer, projectId, id))) return !present;
    const found = stat && readEntryRevision(path);
    if (stat && found) {
      if (!ownsHint(found, state, recorded)) return false;
      const current = lstatSync(path, { bigint: true });
      if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size
        || current.mtimeNs !== stat.mtimeNs || current.ctimeNs !== stat.ctimeNs) return false;
      unlinkSync(path);
    }
    present = false;
    // The generated copy is gone, so nothing placed at this path later is MEX's.
    writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(projectId, revisionKey(id));
    return true;
  } catch (error) { return !present || (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

/** A read checks only source identity/hash. It never refreshes, rewrites or expires. */
export function readHints(options: MemoryOptions, now = new Date()): HintRead {
  const consumer = normalizeMemoryAgent(options.consumerAgent);
  if (!consumer) return { entries: [], withheld: 0, partial: false };
  const project = knowledgeProject(options), reader = openRecordReadOnly(options);
  if (!reader) return { entries: [], withheld: 0, partial: false };
  try {
    if (reader.diagnostic) throw new KnowledgeError("RECORD_UNAVAILABLE", reader.diagnostic);
    // Turned off in Settings › Privacy or with mex config set knowledge.agent_memory off.
    if (agentMemoryPreference(reader) === "off") return { entries: [], withheld: 0, partial: false };
    const directory = containedDirectory(project.location.home, ["projects", project.projectId, "hints"]);
    if (!directory) return { entries: [], withheld: 0, partial: false };
    const context = references(project.root), months = hintExpiryMonths(reader, project.projectId);
    const forgotten = retiredClaimHashes(reader, project.projectId);
    let roots;
    try { roots = memoryRoots(options); } catch { return { entries: [], withheld: states(reader, project.projectId).length, partial: true }; }
    const checked = new Map<string, boolean>(), entries: HintEntry[] = [];
    let sourceBytes = 0, entryBytes = 0, withheld = 0, partial = false;
    const all = states(reader, project.projectId).sort((a, b) => b.lastSeen - a.lastSeen || a.id.localeCompare(b.id));
    const alreadyLoaded = new Set(all.filter(state => state.agent === consumer && !state.confirmed).map(state => state.claimHash));
    for (const state of all) {
      if (state.confirmed || state.agent === consumer || alreadyLoaded.has(state.claimHash) || project.retired.has(state.id) || forgotten.has(state.claimHash)) continue;
      if (hintExpiresAt(state.lastSeen, months) <= now.getTime()) { withheld++; continue; }
      const found = readHint(directory, state);
      if (!found || found.entry.mex.status !== "active") continue;
      entryBytes += Buffer.byteLength(found.content);
      if (entryBytes > KNOWLEDGE_LIMITS.scanBytes) throw new KnowledgeError("STORE_LIMIT", "Hints exceed the byte scan limit.");
      const key = `${state.agent}\n${state.sourceRoot}\n${state.sourcePath}\n${state.sourceHash}`;
      if (!checked.has(key)) {
        sourceBytes += state.sourceBytes;
        if (sourceBytes > MEMORY_LIMITS.bytes) { partial = true; withheld++; continue; }
        checked.set(key, checkMemorySource(state, options, roots));
      }
      if (!checked.get(key)) { withheld++; continue; }
      try {
        const entry = gateStoredEntry(found.entry, context);
        const observations = state.observations.length;
        entries.push({ level: "hint", label: observations >= 128 ? "[hint, seen at least 128 times]" : entryLabel(entry, "hint", observations), origin: state.agent, observations, entry });
      } catch (error) {
        if (!(error instanceof KnowledgeError) || error.code !== "SECRET_FOUND") throw error;
        withheld++;
      }
    }
    return { entries, withheld, partial };
  } finally { reader.close(); }
}

/** Read a local hint for a person, without the recipient-agent filtering used for delivery. */
export function localHintReader(reader: RecordReader, projectId: string, options: MemoryOptions, now: number) {
  const checked = new Map<string, boolean>();
  let sourceBytes = 0;
  let roots: ReturnType<typeof memoryRoots> | undefined;
  let context: ReturnType<typeof references> | undefined;
  let months: number | undefined;
  let forgotten: Set<string> | undefined;
  let memoryOff: boolean | undefined;
  return (entry: KnowledgeEntry): Pick<HintEntry, "origin" | "observations"> & { entry: KnowledgeEntry } | undefined => {
    if (memoryOff ??= agentMemoryPreference(reader) === "off") return undefined;
    const { id } = entry.mex;
    const row = reader.get<{ value: string | null }>(`SELECT CASE WHEN length(CAST(value AS BLOB))<=32768 THEN value END AS value
      FROM settings WHERE scope=? AND key=?`, projectId, stateKey(id));
    if (row?.value === null) throw new KnowledgeError("STORE_LIMIT", "A hint observation record exceeds its size limit.");
    const state = parseState(row?.value, id);
    if (!state || state.confirmed || entry.mex.status !== "active") return undefined;
    if (hintExpiresAt(state.lastSeen, months ??= hintExpiryMonths(reader, projectId)) <= now
      || (forgotten ??= retiredClaimHashes(reader, projectId)).has(state.claimHash)) return undefined;
    checkHintEntry(entry, state);
    const key = JSON.stringify([state.agent, state.sourceRoot, state.sourcePath, state.sourceHash]);
    if (!checked.has(key)) {
      sourceBytes += state.sourceBytes;
      if (sourceBytes > MEMORY_LIMITS.bytes) throw new KnowledgeError("STORE_LIMIT", "Hints exceed the source read limit.");
      roots ??= memoryRoots(options);
      checked.set(key, checkMemorySource(state, options, roots));
    }
    if (!checked.get(key)) return undefined;
    return { entry: gateEntry(entry, context ??= references(options.projectPath)), origin: state.agent, observations: state.observations.length };
  };
}

/** A confirmed hint keeps its ID when it becomes a personal note. */
export function isObservedHint(reader: RecordReader, projectId: string, id: string): boolean {
  const row = reader.get<{ hint: number }>(`SELECT CASE WHEN length(CAST(value AS BLOB))<=32768 AND json_valid(value)
    THEN json_extract(value,'$.id')=? AND json_extract(value,'$.confirmed')=0 ELSE 0 END AS hint
    FROM settings WHERE scope=? AND key=?`, id, projectId, stateKey(id));
  return row?.hint === 1;
}

/**
 * The hook delivers an observed hint only when this mirror lists it for the
 * agent, unexpired: `<record dir>/delivery-hints/<shortHash(project id)>.json`,
 * `{"version":1,"agents":{"<agent>":[{"id","expires"}]}}`. It is written from
 * readHints, so a listed hint passed the same checks a read does (its source
 * still holds the claim, it isn't the agent's own memory, it isn't forgotten
 * or retired). Observed hints carry no checks; the mirror stands in for their
 * verdict. When it can't be written, it is removed: no mirror means no hints.
 */
export const HINT_MIRROR_AGENTS: readonly MemoryAgent[] = ["claude-code", "codex"];
export function hintMirrorPath(recordDirectory: string, projectId: string): string {
  return join(recordDirectory, "delivery-hints", `${shortHash(projectId)}.json`);
}
export function writeHintMirror(options: MemoryOptions, now = new Date()): void {
  const project = knowledgeProject(options);
  const path = hintMirrorPath(project.location.directory, project.projectId);
  try {
    const reader = openRecordReadOnly(options);
    if (!reader) { removeMirror(path); return; }
    let lastSeen: Map<string, number>, months: number;
    try { lastSeen = new Map(states(reader, project.projectId).map(state => [state.id, state.lastSeen])); months = hintExpiryMonths(reader, project.projectId); }
    finally { reader.close(); }
    const agents: Record<string, Array<{ id: string; expires: string }>> = {};
    for (const agent of HINT_MIRROR_AGENTS) {
      agents[agent] = readHints({ ...options, consumerAgent: agent }, now).entries.flatMap(hint => {
        const seen = lastSeen.get(hint.entry.mex.id);
        return seen === undefined ? [] : [{ id: hint.entry.mex.id, expires: new Date(hintExpiresAt(seen, months)).toISOString() }];
      });
    }
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ version: 1, agents }), { mode: 0o600 });
    renameSync(temp, path);
  } catch {
    removeMirror(path);
  }
}
function removeMirror(path: string): void {
  try { unlinkSync(path); } catch { /* absent already, or the hook reads nothing it can't parse */ }
}

function expireWithWriter(writer: RecordWriter, projectId: string, now: Date, roots: ReturnType<typeof memoryRoots>, retained = new Set<string>()): { expired: number; retainedFiles: number } {
  const directory = hintDirectory(writer, projectId);
  if (!directory) return { expired: 0, retainedFiles: retained.size };
  const cleanup: string[] = [];
  let expired = 0;
  writer.db.exec("BEGIN IMMEDIATE");
  try {
    const months = hintExpiryMonths(writer, projectId);
    const all = states(writer, projectId);
    separateStorage(writer.location.home, projectId, [...roots, ...all.map(state => ({ root: state.sourceRoot }))]);
    for (const state of all) {
      if (state.confirmed) continue;
      const personal = containedDirectory(writer.location.home, ["projects", projectId, "notes"]);
      const note = personal && readEntryFile(join(personal, `${state.id}.md`));
      // A crash after confirmation's file publication cannot age out that note.
      if (note) {
        const personal = parseEntry(note);
        if (personal.mex.id === state.id && personal.mex.status === "active" && personal.mex.source.type === "person" && personal.mex.evidence === "person") continue;
      }
      const marker = tombstone(writer, projectId, state.id);
      if (!marker && hintExpiresAt(state.lastSeen, months) > now.getTime()) continue;
      if (!marker) {
        saveHashedTombstone(writer, projectId, { id: state.id, claim_hash: state.claimHash, retired: { reason: "Hint expired without a repeat.", by: "mex hints expire", at: now.toISOString().slice(0, 10) } });
        expired++;
      }
      cleanup.push(state.id);
    }
    writer.db.exec("COMMIT");
  } finally { try { writer.db.exec("ROLLBACK"); } catch { /* already committed */ } }
  for (const id of cleanup) if (!removeHintFile(writer, projectId, id)) retained.add(id);
  return { expired, retainedFiles: retained.size };
}

export function expireHints(options: MemoryOptions, now = new Date()): { expired: number; retainedFiles: number } {
  const project = knowledgeProject(options), reader = openRecordReadOnly(options);
  if (!reader) return { expired: 0, retainedFiles: 0 };
  const roots = memoryRoots(options);
  try {
    const all = states(reader, project.projectId);
    if (!all.length) return { expired: 0, retainedFiles: 0 };
    separateStorage(project.location.home, project.projectId, [...roots, ...all.map(state => ({ root: state.sourceRoot }))]);
  } finally { reader.close(); }
  const writer = openRecord(options);
  let result: { expired: number; retainedFiles: number };
  try { result = expireWithWriter(writer, writer.checkout(options.projectPath)!.project_id, now, roots); }
  finally { writer.close(); }
  writeHintMirror(options, now);
  return result;
}

function agentMemoryOff(options: MemoryOptions): boolean {
  const reader = openRecordReadOnly(options);
  try { return !reader?.diagnostic && agentMemoryPreference(reader) === "off"; } finally { reader?.close(); }
}

export function refreshHints(options: MemoryOptions, now = new Date(), setting?: number | string) {
  let months: number | undefined;
  if (setting !== undefined) {
    try { months = parseHintExpiryMonths(setting); }
    catch (error) { throw new KnowledgeError("INVALID_SETTING", (error as Error).message); }
  }
  if (setting === undefined && agentMemoryOff(options)) return { imported: 0, expired: 0, retainedFiles: 0, skipped: 0, partial: false, agents: { "claude-code": "missing" as const, codex: "missing" as const } };
  const discovery = discoverMemory(options, now), project = knowledgeProject(options);
  // The repository walk is only needed to check notes; most refreshes find none.
  let walked: ReturnType<typeof references> | undefined;
  const context = () => walked ??= references(project.root);
  const prepared: Array<{ candidate: typeof discovery.candidates[number]; entry: KnowledgeEntry }> = [];
  const sourceChecks = new Map<string, boolean>();
  const allowedRoots = memoryRoots(options);
  separateStorage(project.location.home, project.projectId, allowedRoots);
  for (const candidate of discovery.candidates) {
    try {
      const sourceKey = `${candidate.agent}\n${candidate.sourceRoot}\n${candidate.sourcePath}\n${candidate.sourceHash}`;
      if (!sourceChecks.has(sourceKey)) sourceChecks.set(sourceKey, checkMemorySource(candidate, options, allowedRoots));
      if (!sourceChecks.get(sourceKey)) { discovery.skipped++; discovery.partial = true; continue; }
      const text = sanitizeText(candidate.text, context());
      const id = `mx_${createHash("sha256").update(`${candidate.agent}\n${claimHash(text)}`).digest("hex").slice(0, 32)}`;
      const entry = gateEntry({ mex: { id, kind: "hint", scope: ["**"], source: { type: "agent-memory", ref: candidate.ref }, evidence: "observed", one_line: text,
        checks: [], status: "active", created: new Date(candidate.observedAt).toISOString().slice(0, 10) }, text }, context());
      prepared.push({ candidate, entry });
    } catch (error) {
      if (!(error instanceof KnowledgeError) || !["SECRET_FOUND", "INVALID_ENTRY"].includes(error.code)) throw error;
      discovery.skipped++;
    }
  }
  if (!prepared.length && setting === undefined) {
    const reader = openRecordReadOnly(options);
    let hasState = false;
    try { hasState = !!reader && states(reader, project.projectId).length > 0; } finally { reader?.close(); }
    if (!hasState) return { imported: 0, expired: 0, retainedFiles: 0, skipped: discovery.skipped, partial: discovery.partial, agents: discovery.agents };
  }
  const writer = openRecord(options);
  let imported = 0;
  const retained = new Set<string>();
  try {
    const projectId = writer.checkout(options.projectPath)!.project_id;
    separateStorage(writer.location.home, projectId, allowedRoots);
    writer.db.exec("BEGIN IMMEDIATE");
    try {
      if (months !== undefined) writeSetting(writer.db, "global", HINT_EXPIRY_KEY, String(months));
      const retiredClaims = retiredClaimHashes(writer, projectId);
      for (const { candidate, entry } of prepared) {
        if (tombstone(writer, projectId, entry.mex.id) || retiredClaims.has(claimHash(entry.text))) continue;
        const previous = parseState(writer.setting(projectId, stateKey(entry.mex.id)), entry.mex.id);
        if (previous?.confirmed) continue;
        const observations = previous?.observations ?? [];
        const repeated = !observations.includes(candidate.observation);
        const state: HintState = HintStateSchema.parse({ version: 1, id: entry.mex.id, agent: candidate.agent, confirmed: false, claimHash: claimHash(entry.text),
          firstSeen: previous?.firstSeen ?? candidate.observedAt, lastSeen: repeated ? Math.max(previous?.lastSeen ?? 0, candidate.observedAt) : previous!.lastSeen,
          observations: repeated && observations.length < 128 ? [...observations, candidate.observation] : observations,
          sourceRoot: candidate.sourceRoot, sourcePath: candidate.sourcePath, sourceHash: candidate.sourceHash, sourceBytes: candidate.sourceBytes, ref: candidate.ref });
        const directory = hintDirectory(writer, projectId, true)!;
        if (!publishHint(writer, projectId, directory, entry, state, previous)) { retained.add(state.id); discovery.skipped++; continue; }
        put(writer, projectId, stateKey(state.id), state);
        imported++;
      }
      put(writer, projectId, "knowledge.hints_status", { at: now.toISOString(), partial: discovery.partial, skipped: discovery.skipped, agents: discovery.agents });
      writer.db.exec("COMMIT");
    } finally { try { writer.db.exec("ROLLBACK"); } catch { /* already committed */ } }
    const result = { imported, ...expireWithWriter(writer, projectId, now, allowedRoots, retained), skipped: discovery.skipped, partial: discovery.partial, agents: discovery.agents };
    writer.close();
    writeHintMirror(options, now);
    return result;
  } finally { if (writer.db.isOpen) writer.close(); }
}

export function hintStatus(options: MemoryOptions) {
  const project = knowledgeProject(options), reader = openRecordReadOnly(options);
  if (!reader) return { active: 0, confirmed: 0, expiryMonths: DEFAULT_HINT_EXPIRY_MONTHS, lastRefresh: null };
  try {
    const all = states(reader, project.projectId);
    const raw = reader.setting(project.projectId, "knowledge.hints_status");
    return { active: all.filter(state => !state.confirmed && !project.retired.has(state.id)).length,
      confirmed: all.filter(state => state.confirmed).length, expiryMonths: hintExpiryMonths(reader, project.projectId), lastRefresh: raw ? JSON.parse(raw) : null };
  } finally { reader.close(); }
}

export function confirmHint(id: string, input: NoteInput, options: MemoryOptions, now = new Date(), expectedRevision?: string): PersonalEntry {
  try { return confirmHintNow(id, input, options, now, expectedRevision); } finally { writeHintMirror(options, now); }
}
function confirmHintNow(id: string, input: NoteInput, options: MemoryOptions, now: Date, expectedRevision?: string): PersonalEntry {
  if (!EntryIdSchema.safeParse(id).success) throw new KnowledgeError("INVALID_ID", "Invalid entry id.");
  const project = knowledgeProject(options), context = references(project.root);
  const text = sanitizeText(input.text, context);
  const gated = gateEntry({ mex: { id, kind: input.kind ?? "rule", scope: input.scope ?? ["**"], source: { type: "person", ref: `mex edit ${now.toISOString()}`, quote: text },
    evidence: "person", one_line: input.oneLine ?? text.trim().replace(/\s+/gu, " "), checks: [], status: "active", created: now.toISOString().slice(0, 10) }, text }, context);
  const existing = openRecordReadOnly(options);
  let known: HintState | undefined;
  try { known = existing && parseState(existing.setting(project.projectId, stateKey(id)), id); } finally { existing?.close(); }
  if (!known || known.confirmed || project.retired.has(id)) throw new KnowledgeError("NOT_FOUND", "No active hint has that id.");
  separateStorage(project.location.home, project.projectId, [...memoryRoots(options), { root: known.sourceRoot }]);
  const entry = withPersonalNoteChecks(gated, project, options);
  const writer = openRecord(options);
  try {
    const projectId = writer.checkout(options.projectPath)!.project_id;
    if (projectId !== project.projectId) throw new KnowledgeError("STALE_ENTRY", "The project changed before saving.");
    writer.db.exec("BEGIN IMMEDIATE");
    try {
      const state = parseState(writer.setting(projectId, stateKey(id)), id);
      if (!state || state.confirmed || tombstone(writer, projectId, id) || hintExpiresAt(state.lastSeen, hintExpiryMonths(writer, projectId)) <= now.getTime()) throw new KnowledgeError("NOT_FOUND", "No active hint has that id.");
      if (expectedRevision !== undefined) {
        const from = hintDirectory(writer, projectId);
        if (!from || !readHint(from, state, expectedRevision)) throw new KnowledgeError("REVISION_CONFLICT", "The hint changed since it was opened.");
      }
      const directory = containedDirectory(writer.location.home, ["projects", projectId, "notes"], true)!;
      createEntryFile(directory, id, serializeEntry(entry));
      put(writer, projectId, stateKey(id), { ...state, confirmed: true });
      writer.db.exec("COMMIT");
    } finally { try { writer.db.exec("ROLLBACK"); } catch { /* preserve outcome */ } }
    removeHintFile(writer, projectId, id, true);
    return { level: "personal", label: entryLabel(entry, "personal"), entry };
  } finally { writer.close(); }
}

export function forgetHint(id: string, reason: string, options: MemoryOptions, now = new Date(), action: "forget" | "wrong" = "forget", expectedRevision?: string): Tombstone {
  try { return forgetHintNow(id, reason, options, now, action, expectedRevision); } finally { writeHintMirror(options, now); }
}
function forgetHintNow(id: string, reason: string, options: MemoryOptions, now: Date, action: "forget" | "wrong", expectedRevision?: string): Tombstone {
  if (!EntryIdSchema.safeParse(id).success) throw new KnowledgeError("INVALID_ID", "Invalid entry id.");
  reason = stripHidden(reason);
  if (hasSecret(reason)) throw new KnowledgeError("SECRET_FOUND", "The retirement reason contains a possible secret.");
  const project = knowledgeProject(options), reader = openRecordReadOnly(options);
  let known: HintState | undefined;
  try { known = reader && parseState(reader.setting(project.projectId, stateKey(id)), id); } finally { reader?.close(); }
  if (!known || known.confirmed || project.retired.has(id)) throw new KnowledgeError("NOT_FOUND", "No active hint has that id.");
  separateStorage(project.location.home, project.projectId, [...memoryRoots(options), { root: known.sourceRoot }]);
  const writer = openRecord(options);
  try {
    const projectId = writer.checkout(options.projectPath)!.project_id;
    writer.db.exec("BEGIN IMMEDIATE");
    let marker: Tombstone;
    try {
      const state = parseState(writer.setting(projectId, stateKey(id)), id);
      const directory = hintDirectory(writer, projectId);
      const found = state && directory && readHint(directory, state, expectedRevision);
      if (!found || state!.confirmed) throw new KnowledgeError("NOT_FOUND", "No active hint has that id.");
      marker = saveTombstone(writer, projectId, found.entry, { reason, by: `mex ${action}`, at: now.toISOString().slice(0, 10) });
      writer.db.exec("COMMIT");
    } finally { try { writer.db.exec("ROLLBACK"); } catch { /* already committed */ } }
    removeHintFile(writer, projectId, id);
    return marker!;
  } finally { writer.close(); }
}
