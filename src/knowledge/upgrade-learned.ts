import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { utcDateTime } from "../offset-datetime.js";
import { automaticCheckoutEnabled } from "../controls/index.js";
import { readProof, noteKey } from "../learn-deeper/coverage.js";
import { PinnedTree, readRemote } from "../learn-deeper/git.js";
import { maintenanceChecks } from "../learn-deeper/maintenance.js";
import { RECENT_SETTING } from "../learn-deeper/recent-decisions.js";
import { LEARNED_TRIAL_LABEL } from "../learn-deeper/trial-outcomes.js";
import { isRecentDecision } from "./recent-decision.js";
import { reviewRows } from "../learn-deeper/pipeline.js";
import { PlanFields } from "../learn-deeper/plan.js";
import { sourceDigest } from "../learn-deeper/source.js";
import type { RecordWriter } from "../record/index.js";
import { realPath } from "../record/project.js";
import { nativeBinary } from "./check.js";
import { EntryIdSchema, parseEntry, reviewGuidanceOnly, serializeEntry, type KnowledgeEntry } from "./entry.js";
import { containedDirectory, readEntryRevision, replaceEntryFile } from "./files.js";
import { learnedRefused } from "./mutations.js";
import { tombstone } from "./state.js";

// A path or review link cannot supply a baseline. Match the original run, its
// review row and the digest of the exact personal note before observing code.
const Pin = PlanFields.pick({ checkout: true, head: true, origin: true, source: true, visibility: true }).strip();
type PinFields = z.infer<typeof Pin>;
// maintenanceChecks bounds its own files and searches, and names the notes it
// had no room for.
const MAX_NOTES = 64;
const MAX_RUNS = 16;
/** Starts no further run after this. A batch already running still publishes. */
const PASS_MS = 10_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RETRY_AFTER_MS = 7 * DAY;
/** A note whose original files could not all be copied waits this long. The
 * file may be unreadable for good, so don't pay for it on every pass. */
const RESTAGE_AFTER_MS = DAY;
/** A run with nothing left is read again after this, for notes accepted or edited since. */
const SETTLED_MS = 60 * MINUTE;
// Revisit earlier misses once after adding structured targets and fixing
// staging failures that older planners classified as unsupported.
const STATE_KEY = "learning.maintenance.v3.";
const REVIEW_KEY = "learning.deep.review.";

/** Progress of one run. `next` is when it is due, `tried` when each note was
 * found unsupported (it is read again RETRY_AFTER_MS later), `trying` a single
 * note whose batch has not finished. */
const State = z.object({
  next: z.number(), failures: z.number().int().min(0).max(16),
  tried: z.record(z.string(), z.number()), trying: z.string().optional(),
}).strip();
type RunState = z.infer<typeof State>;
type Run = { id: string; pin: string | null; state: string | null };
type Target = { review?: string; recent?: boolean; id: string; text: string; quote?: string; scope: string[]; raw: string; revision: string; proof: string };

function parsed<T>(schema: z.ZodType<T>, value: string | null): T | undefined {
  try { return schema.safeParse(JSON.parse(value ?? "")).data; } catch { return undefined; }
}

/** Unreadable progress only costs another attempt. It never blocks a run. */
function readState(value: string | null, now: number): RunState {
  const saved = parsed(State, value);
  const tried = Object.fromEntries(Object.entries(saved?.tried ?? {}).filter(([, at]) => at <= now && at > now - RETRY_AFTER_MS));
  // This note alone stopped the last batch. Let the others go first.
  if (saved?.trying) tried[saved.trying] = now;
  return { next: 0, failures: saved?.failures ?? 0, tried };
}

/** 5 minutes, doubling up to a day. */
const backoff = (failures: number) => failures < 1 ? 0 : Math.min(DAY, 5 * MINUTE * 2 ** (failures - 1));

/** Due runs, the longest waiting first; a run never tried comes before all of
 * them. Starts from the few review lists, not from every job. A malformed
 * value or a `next` from a wrong clock can't fail the query or hide a run. */
function dueRuns(writer: RecordWriter, project: string, checkout: string, now: number): Run[] {
  return writer.db.prepare(`SELECT id, pin, state FROM (
      SELECT j.id, j.created_at, m.value AS state,
        CASE WHEN json_valid(m.value) THEN json_extract(m.value,'$.next') END AS next,
        CASE WHEN j.kind='learn-deeper' THEN j.params
          WHEN json_valid(j.checkpoint) THEN json_extract(j.checkpoint,'$.weeklyPlan') END AS pin
      FROM settings r CROSS JOIN jobs j ON j.id=substr(r.key,${REVIEW_KEY.length + 1})
      LEFT JOIN settings m ON m.scope=r.scope AND m.key='${STATE_KEY}'||j.id
      WHERE r.scope=? AND r.key GLOB '${REVIEW_KEY}*' AND j.project_id=?
        AND j.kind IN ('learn-deeper','learn-deeper-weekly') AND j.state IN ('done','done with gaps') AND j.results>0
        AND (CASE WHEN json_valid(j.params) THEN json_extract(j.params,'$.checkout') END)=?)
    WHERE typeof(next) NOT IN ('integer','real') OR next<=? OR next>?
    ORDER BY next, created_at DESC, id LIMIT ${MAX_RUNS}`)
    .all(project, project, checkout, now, now + RETRY_AFTER_MS) as Run[];
}

const Recent = z.object({
  expires: utcDateTime,
  targets: z.array(z.object({ id: EntryIdSchema, hash: z.string(), confirmed: z.string().optional() }).strict()).max(8),
}).strict();

// A decision has a short lease on the exact note bytes. An upgrade may replace
// the two digests in that lease, never create, revive or extend it.
function recentTarget(writer: RecordWriter, project: string, id: string, raw: string) {
  const saved = writer.setting(project, RECENT_SETTING);
  if (!saved || Buffer.byteLength(saved) > 4096) return;
  const lease = parsed(Recent, saved);
  if (!lease || Date.parse(lease.expires) <= Date.now()) return;
  const matches = lease.targets.filter(t => t.id === id);
  if (matches.length !== 1 || matches[0]!.hash !== sourceDigest(raw)) return;
  return { lease, target: matches[0]! };
}

function confirmedDigest(raw: string) {
  const entry = parseEntry(raw);
  const label = entry.mex.source.label;
  if (!label?.startsWith(LEARNED_TRIAL_LABEL)) return;
  entry.mex.source.label = label.slice(LEARNED_TRIAL_LABEL.length);
  return sourceDigest(serializeEntry(entry));
}

function targets(writer: RecordWriter, project: string, dir: string, job: string, pin: PinFields, skip: Readonly<Record<string, number>>, limit: number) {
  const found: Target[] = [];
  for (const row of reviewRows(writer, project, job)) {
    if (found.length >= limit) break;
    const id = row?.entryId;
    if (!EntryIdSchema.safeParse(id).success || Object.hasOwn(skip, id)) continue;
    try {
      const value = writer.setting(project, noteKey(id));
      if (!value || blocked(writer, project, id)) continue;
      const file = readEntryRevision(join(dir, id + ".md"));
      if (!file) continue;
      const proof = readProof(value, file.content);
      if (!proof || !isDeepStrictEqual(proof.origin, pin.origin) || !isDeepStrictEqual(proof.source, pin.source)
        || proof.visibility !== pin.visibility) continue;
      const entry = parseEntry(file.content), { mex } = entry;
      const recent = isRecentDecision(entry);
      if (recent && (mex.source.type !== "review" || mex.status !== "active" || mex.practice
        || !mex.checks.some(c => c.kind === "scope")
        || !mex.checks.every(c => c.kind === "scope" || (c.kind === "source" && "url" in c.target))
        || !recentTarget(writer, project, id, file.content))) continue;
      if (mex.id !== id || mex.status === "retired" || mex.source.producer !== "learn-deeper"
        || (!recent && !reviewGuidanceOnly(entry)) || mex.checks.some(check => check.kind === "pattern") || learnedRefused(writer, project, entry, file.content)
        || mex.one_line !== row.claim || mex.source.ref !== row.link || serializeEntry(entry) !== file.content) continue;
      found.push({ id, recent, review: mex.source.ref, text: mex.one_line, quote: mex.source.quote, scope: mex.scope, raw: file.content, revision: file.revision, proof: value });
    } catch { /* A malformed entry can't authorize an upgrade. */ }
  }
  return found;
}

function blocked(writer: RecordWriter, project: string, id: string) {
  // A changed digest must never accidentally clear an outstanding report.
  return tombstone(writer, project, id) || writer.setting(project, "learning.deep.refused." + id)
    || writer.db.prepare("SELECT 1 FROM settings WHERE scope=? AND key GLOB ? LIMIT 1")
      .get(project, "learning.report." + id + ".*");
}

function publish(writer: RecordWriter, project: string, checkout: string, dir: string, item: Target, after: string) {
  const { id, raw, revision, proof } = item;
  writer.db.exec("BEGIN IMMEDIATE");
  let written = false;
  try {
    if (!automaticCheckoutEnabled(writer, project, checkout) || blocked(writer, project, id)
      || writer.setting(project, noteKey(id)) !== proof) {
      writer.db.exec("ROLLBACK");
      return false;
    }
    if (item.recent) {
      const current = recentTarget(writer, project, id, raw);
      if (!current) { writer.db.exec("ROLLBACK"); return false; }
      const { target, lease } = current;
      if (target.confirmed !== undefined) {
        if (target.confirmed !== confirmedDigest(raw)) { writer.db.exec("ROLLBACK"); return false; }
        target.confirmed = confirmedDigest(after);
      }
      target.hash = sourceDigest(after);
      writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?")
        .run(JSON.stringify(lease), project, RECENT_SETTING);
    }
    writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?")
      .run(JSON.stringify({ ...JSON.parse(proof), hash: sourceDigest(after) }), project, noteKey(id));
    replaceEntryFile(dir, id, raw, after, revision);
    written = true;
    writer.db.exec("COMMIT");
    return true;
  } catch {
    if (written) {
      try { replaceEntryFile(dir, id, after, raw); } catch { /* Never overwrite a concurrent edit. */ }
    }
    try { writer.db.exec("ROLLBACK"); } catch { /* Already closed. */ }
    return false;
  }
}

/**
 * One bounded, local batch. Never read today's code as the original evidence.
 * Each run keeps its own next turn in the record, so a call reads only runs
 * that are due: one that is unavailable, malformed or too heavy waits without
 * holding back the others, also after a restart. A disabled project needs no
 * writes. Returns how many notes changed.
 */
export async function upgradeLearnedChecks(writer: RecordWriter, project: string, checkout: string, signal?: AbortSignal): Promise<number> {
  const started = Date.now();
  const allowed = () => !signal?.aborted && automaticCheckoutEnabled(writer, project, checkout) && realPath(checkout) === checkout;
  const dir = containedDirectory(writer.location.home, ["projects", project, "notes"]);
  if (!dir || !allowed() || !nativeBinary()) return 0;
  const put = writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)");
  let upgraded = 0;
  let remote: Awaited<ReturnType<typeof readRemote>> | undefined;
  for (const run of dueRuns(writer, project, checkout, started)) {
    const now = Date.now();
    if (now - started >= PASS_MS || !allowed()) break;
    const state = readState(run.state, now);
    const save = (next: number) => { put.run(project, STATE_KEY + run.id, JSON.stringify({ ...state, next })); };
    const pin = parsed(Pin, run.pin);
    if (!pin || pin.checkout !== checkout) { save(now + RETRY_AFTER_MS); continue; }

    // A batch that didn't finish is retried with a quarter of the notes, down to one.
    const limit = Math.max(1, MAX_NOTES >> 2 * Math.min(state.failures, 3));
    const items = targets(writer, project, dir, run.id, pin, state.tried, limit);
    if (!items.length) {
      state.failures = 0;
      // Unsupported notes come back after a week, in case the indexer was unavailable.
      save(Object.values(state.tried).reduce((next, at) => Math.min(next, at + RETRY_AFTER_MS), now + SETTLED_MS));
      continue;
    }
    remote ??= await readRemote(checkout, signal);
    if (!allowed()) break;
    if (!remote.ok) { save(now + backoff(1)); break; } // Git gave no answer, so no run can be matched.
    if (!isDeepStrictEqual(remote.repo, pin.origin)) { save(now + SETTLED_MS); continue; }

    // Count the attempt before starting it. A timeout, a throw or a stopped
    // process then leaves a smaller, later batch instead of the same one.
    state.failures = Math.min(16, state.failures + 1);
    save(now + backoff(state.failures - 1));
    try {
      const tree = await PinnedTree.open(checkout, pin.head);
      if (!allowed()) break;
      if (!tree) { save(Date.now() + backoff(state.failures)); continue; }
      if (limit === 1) {
        state.trying = items[0]!.id;
        save(now + backoff(state.failures - 1));
      }
      const deferred = new Map<string, "budget" | "staging">();
      const checks = await maintenanceChecks(tree, items, { home: writer.location.home, jobId: randomUUID(),
        defer: (id, why) => { deferred.set(id, why); } });
      if (!allowed()) break;
      const after = await readRemote(checkout, signal);
      if (!after.ok || !isDeepStrictEqual(after.repo, pin.origin)) break;
      let progress = false;
      for (const item of items) {
        if (!allowed()) return upgraded;
        const why = deferred.get(item.id);
        // The next pass takes it. A full batch always decided another note.
        if (why === "budget") continue;
        if (why === "staging") {
          state.tried[item.id] = Date.now() - RETRY_AFTER_MS + RESTAGE_AFTER_MS;
          progress = true;
          continue;
        }
        const content = withChecks(item, checks.get(item.id));
        if (content === undefined) { state.tried[item.id] = Date.now(); progress = true; }
        // A concurrent edit or a busy store is not an unsupported note.
        else if (publish(writer, project, checkout, dir, item, content)) { upgraded++; progress = true; }
      }
      // Without progress the longer wait saved above stands.
      if (progress && allowed()) {
        state.failures = Math.max(0, state.failures - 2);
        delete state.trying;
        save(Date.now());
      }
    } catch { /* The attempt is already counted. */ }
    break;
  }
  return upgraded;
}

/** Undefined when the note has no supported dependency, or no room for one. */
function withChecks(item: Target, extra: KnowledgeEntry["mex"]["checks"] | undefined): string | undefined {
  if (!extra?.length) return undefined;
  try {
    const entry = parseEntry(item.raw);
    entry.mex.checks.push(...extra);
    return serializeEntry(entry);
  } catch { return undefined; }
}
