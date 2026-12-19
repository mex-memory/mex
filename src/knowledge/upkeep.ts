import { z } from "zod";
import { EntryIdSchema, isLearnedEntry, supportingLiteral, KnowledgeError, type KnowledgeEntry } from "./entry.js";
import { knowledgeProject, type KnowledgeOptions } from "./context.js";
import { recordVerified } from "./gate.js";
import { openHooksReadOnly, openRecord, type RecordReader, type RecordWriter } from "../record/index.js";
import { shortHash } from "../record/project.js";
import { isAgentCaller } from "../repo-start/caller.js";
import { expand } from "./store.js";
import { ruleUseLedger } from "../learn-deeper/rule-use.js";
import { recordReviewAnswer } from "../review/answers.js";

const DAY = 86_400_000;
export const UNANCHORED_MAX_MS = 90 * DAY;
const noiseKey = (id: string) => `learning.noise.${id}`;
const restoredKey = (id: string) => `learning.noise.restored.${id}`;
export const UpkeepReview = z.object({ version: z.literal(1), status: z.literal("proposed"), kind: z.enum(["report", "noise", "age"]),
  checkout: z.string().max(4096), id: EntryIdSchema, path: z.string().max(4096), level: z.enum(["personal", "team"]),
  entryHash: z.string().regex(/^sha256:[a-f0-9]{64}$/u) }).strict();
type Upkeep = z.infer<typeof UpkeepReview>;
export const upkeepPrefix = "learning.upkeep.";
const reviewPrefix = (kind: Upkeep["kind"], id: string) => `${upkeepPrefix}${kind}.${id}.`;
/** An agent's report holds one rule revision in one checkout until it is judged or a person confirms it. */
export const reportHoldKey = (checkout: string, id: string) => `learning.report.${id}.${shortHash(checkout)}`;
const set = (writer: RecordWriter, project: string, key: string, value: string) => writer.db.prepare(
  "INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value").run(project, key, value);

export function stageUpkeep(writer: RecordWriter, project: string, data: Omit<Upkeep, "version" | "status">,
  reason: string, identity: string, at: number): string {
  const id = reviewPrefix(data.kind, data.id) + shortHash(`${data.checkout}\n${identity}`);
  writer.db.prepare("UPDATE review SET state='dismissed' WHERE project_id=? AND id GLOB ? AND id<>? AND state='pending' AND id IN (SELECT key FROM settings WHERE scope=? AND json_valid(value) AND json_extract(value,'$.checkout')=?)")
    .run(project, `${reviewPrefix(data.kind, data.id)}*`, id, project, data.checkout);
  writer.db.prepare("INSERT OR IGNORE INTO review(id,project_id,entry_id,reason,state,created_at) VALUES(?,?,?,?,'pending',?)")
    .run(id, project, data.id, reason, new Date(at).toISOString());
  set(writer, project, id, JSON.stringify(UpkeepReview.parse({ ...data, version: 1, status: "proposed" })));
  return id;
}

function dismiss(writer: RecordWriter, project: string, kind: Upkeep["kind"], id: string): void {
  writer.db.prepare("UPDATE review SET state='dismissed' WHERE project_id=? AND id GLOB ? AND state='pending'").run(project, `${reviewPrefix(kind, id)}*`);
}

export function stageAgeReview(writer: RecordWriter, project: string, target: Omit<Upkeep, "version" | "status" | "kind">,
  createdDay: string, at: number): void {
  const created = Date.parse(createdDay);
  let verified = created;
  try {
    // Honor recorded follows. Delivery of a prose rule cannot prove it was followed.
    const row = JSON.parse(writer.setting(project, `knowledge.verified.${target.id}`) ?? "null");
    if (row?.how === "person" || row?.how === "judge" || (row?.how === "followed" && (!row.entryHash || row.entryHash === target.entryHash))) {
      verified = Math.max(created, Date.parse(row.at) || 0);
    }
  } catch { /* Creation is the baseline for older entries. */ }
  if (at - verified < UNANCHORED_MAX_MS) { dismiss(writer, project, "age", target.id); return; }
  stageUpkeep(writer, project, { ...target, kind: "age" }, "This rule has gone 90 days without verification.", `${target.entryHash}\n${verified}`, at);
}

export function upkeepAction(action: "restore" | "verify", id: string, options: KnowledgeOptions, at = Date.now(), validate?: (writer: RecordWriter) => void): string {
  if (isAgentCaller(options.env)) throw new KnowledgeError("INVALID_OPTION", "A person must make this Review decision.");
  const project = knowledgeProject(options);
  const { entry, level } = expand(id, options);
  if (!isLearnedEntry(entry.mex)) throw new KnowledgeError("INVALID_OPTION", "This is not a learned rule.");
  const key = `${project.projectId}:${level === "team" ? "team" : "onlyYou"}:${id}`;
  const writer = openRecord(options);
  try {
    writer.db.exec("BEGIN IMMEDIATE");
    validate?.(writer);
    if (action === "restore") {
      if (writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(project.projectId, noiseKey(id)).changes === 0) {
        throw new KnowledgeError("NOT_FOUND", "This rule's speed bump is already on.");
      }
      set(writer, project.projectId, restoredKey(id), new Date(at).toISOString());
      dismiss(writer, project.projectId, "noise", id);
    } else {
      recordVerified(writer, project.projectId, id, "person", new Date(at));
      dismiss(writer, project.projectId, "age", id);
      // A person's confirmation answers an agent's report too, so the rule is delivered again.
      writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(project.projectId, reportHoldKey(project.root, id));
      dismiss(writer, project.projectId, "report", id);
    }
    recordReviewAnswer(writer, project.projectId, `upkeep.${action}.${id}`, at,
      action === "restore" ? "Restored" : "Verified", entry.mex.one_line, key);
    writer.db.exec("COMMIT");
    return key;
  } catch (error) { writer.db.exec("ROLLBACK"); throw error; }
  finally { writer.close(); }
}

export function unanchored(entry: KnowledgeEntry): boolean {
  return !entry.mex.checks.some(check => {
    switch (check.kind) {
      case "pattern": return !supportingLiteral(check);
      case "fixture": case "symbol": case "quote": case "until": case "key": case "value": case "command": case "section": case "relation": return true;
      case "source": return "file" in check.target;
      case "scope": return false; // Matching a path says nothing about a rule’s continued validity.
      default: return false;
    }
  });
}

export function upkeepScan(writer: RecordWriter, project: string, checkout: string,
  items: Array<{ id: string; entry_hash: string; path: string; level: "team" | "personal"; entry: KnowledgeEntry }>, at = Date.now()): void {
  const candidates = items.filter(item => isLearnedEntry(item.entry.mex) && !writer.setting(project, `knowledge.retired.${item.id}`));
  if (!candidates.length) return;
  const hooks = openHooksReadOnly({ home: writer.location.home });
  try { scanRuleUse(writer, hooks, project, checkout, candidates, at); }
  finally { hooks?.close(); }
}

function scanRuleUse(writer: RecordWriter, hooks: RecordReader | undefined, project: string, checkout: string,
  candidates: Array<{ id: string; entry_hash: string; path: string; level: "team" | "personal"; entry: KnowledgeEntry }>, at: number): void {
  for (const { entry, id, path, level, entry_hash: entryHash } of candidates) {
    const target = { checkout, id, path, level, entryHash };
    const restored = Date.parse(writer.setting(project, restoredKey(id)) ?? "") || 0;
    const commands = entry.mex.kind === "procedure" && !entry.mex.when?.length
      ? [...new Set(entry.mex.checks.flatMap(check => check.kind === "command" ? [check.target.run.trim()] : []))]
      : [];
    const use = ruleUseLedger(hooks, project, checkout, id, entryHash, new Date(restored).toISOString(),
      commands.length <= 16 ? commands : []);
    if (use) {
      const key = `learning.use.${id}.${shortHash(checkout)}`;
      const value = JSON.stringify({ entryHash, checkout, ...use });
      const old = writer.setting(project, key);
      if (old !== value && (old || use.heeded || use.ignored || use.wrong || use.unresolved || use.reports || use.followedAt)) set(writer, project, key, value);
      if (use.followedAt && Date.parse(use.followedAt) <= at) {
        recordVerified(writer, project, id, "followed", new Date(use.followedAt), entryHash);
      }
    }
    const count = use && { stops: use.heeded + use.ignored + use.wrong + use.unresolved, ignored: use.ignored + use.wrong };
    if (count && count.stops >= 20 && count.ignored * 10 > count.stops && !writer.setting(project, noiseKey(id))) {
      const when = entry.mex.when?.some(trigger => trigger.type === "anti" || trigger.type === "rejected")
        || entry.mex.checks.some(check => check.kind === "relation" && check.target.query === "imports");
      if (when) {
        const time = new Date(at).toISOString();
        set(writer, project, noiseKey(id), JSON.stringify({ ...count, at: time }));
        stageUpkeep(writer, project, { ...target, kind: "noise" }, `The speed bump was ignored or reported wrong on ${count.ignored} of ${count.stops} stops.`, time, at);
      }
    }
    if (!unanchored(entry)) { dismiss(writer, project, "age", id); continue; }
    stageAgeReview(writer, project, target, entry.mex.created, at);
  }
}
