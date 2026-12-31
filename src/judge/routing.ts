import { dirname, join } from "node:path";
import { runGit } from "../git-run.js";
import { z } from "zod";
import { utcDateTime } from "../offset-datetime.js";
import { automaticWorkEnabled } from "../controls/index.js";
import { EntryIdSchema, KnowledgeError, isLearnedEntry, serializeEntry, parseEntry, type EntryCheck, type KnowledgeEntry } from "../knowledge/entry.js";
import { stageReview, reviewQuiet } from "../review/state.js";
import { learningMetadata } from "../filter/metadata.js";
import { containedDirectory, replaceEntryFile } from "../knowledge/files.js";
import { vetRewrite, type ObserveChecks } from "../knowledge/gate.js";
import { learnedRefusalKey } from "../knowledge/mutations.js";
import { noteKey } from "../learn-deeper/coverage.js";
import { prepareTeamWrite, applyTeamWrite, teamEntry } from "../knowledge/team.js";
import { reportHold } from "../knowledge/agent-report.js";
import type { NativeItem, NativeReport } from "../knowledge/check.js";
import { ownsEntryId, producer } from "../knowledge/producers.js";
import { openHooksReadOnly, type RecordWriter } from "../record/index.js";
import type { JobRow } from "../record/jobs.js";
import { shortHash } from "../record/project.js";
import { git, hash, isNormative, position, readCandidate, readPosition, readSource, samePosition, entryFiles, type Candidate, type Position } from "./evidence.js";
import { JudgementSchema, type Judgement } from "./result.js";
import { ownsChanges, judgeActor } from "./ownership.js";
import type { JudgeParams } from "./pending.js";
import { wakeNotice } from "./notices.js";
import { sessionWorkEnabled } from "./session.js";
import { withCheckoutPublication } from "./publication.js";

export const PREVIEW_WAIT = "Waiting: show the proposed knowledge diff in the editing session";
const PREVIEW_TIMEOUT_MS = 5 * 60_000;
const FixSchema = z.object({
  judgement: JudgementSchema,
  item: z.object({ id: EntryIdSchema, path: z.string().max(4096), level: z.enum(["team", "personal"]) }).strict(),
  before: z.string().max(64 << 10), agent: z.enum(["claude", "codex"]), sessionId: z.string().max(512).optional(),
  renew: z.array(z.number().int().min(0).max(31)).max(32).optional(),
  relink: z.literal(true).optional(),
  state: z.enum(["pending", "preview", "applied", "review", "discarded"]),
  previewAt: utcDateTime.optional(), previewRevision: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
}).strict().refine(fix => fix.item.id === fix.judgement.id && hash(fix.before) === fix.judgement.entry_hash, "Fix identity changed");
type Fix = z.infer<typeof FixSchema>;
const keyFor = (result: Judgement) => `judge.fix.${shortHash(`${result.checkout}\0${result.id}\0${result.inputs_hash}`)}`;
const queueKey = (job: JobRow) => `judge.routes.${job.id}`;
const previewId = (key: string) => `${key}.preview`;
const set = (writer: RecordWriter, scope: string, key: string, value: unknown) => writer.db.prepare(
  "INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value").run(scope, key, JSON.stringify(value));

export function needsRouting(writer: RecordWriter, projectId: string, result: Judgement): boolean {
  return (result.result !== "still-true" || !!result.rewrite) && writer.setting(projectId, keyFor(result)) === undefined;
}

const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value && typeof value === "object" ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`
  : JSON.stringify(value);
const counted = (check: EntryCheck) => "saw" in check && typeof (check.saw as { count?: unknown }).count === "number" ? (check.saw as { count: number }).count : undefined;

/** A model rewrite must not quietly loosen a rule or decision: drop one of its
 * complete checks, or let a check that allowed none of something allow some.
 * Such a change waits in Review for the person. A renewal after the model
 * confirmed the rule keeps every check in place and only takes today's
 * observation (a moved quote, a new hash), so only a count may not open up. */
export function loosensRule(before: KnowledgeEntry, after: KnowledgeEntry, renewal = false): boolean {
  if (!isNormative(before)) return false;
  const opens = (old: EntryCheck, now: EntryCheck) => counted(old) === 0 && counted(now) !== 0;
  if (renewal) return before.mex.checks.some((old, i) => old.role === "complete" && (!after.mex.checks[i] || opens(old, after.mex.checks[i]!)));
  return before.mex.checks.some(old => old.role === "complete" && !after.mex.checks.some(now => now.role === "complete" && now.kind === old.kind
    && canonical(now.target) === canonical(old.target) && !opens(old, now)));
}

type Observed = NonNullable<NativeReport["results"]>[number];

/** The setup step that wrote an entry. A shared copy leaves its producer out but keeps the id. */
function setupProducer({ id, source }: KnowledgeEntry["mex"]): "setup-recipe" | "code-facts" | undefined {
  if (source.type === "person") return undefined;
  return (["setup-recipe", "code-facts"] as const).find(name => source.producer ? source.producer === name : ownsEntryId(id, producer(name)));
}

/** Whether this evaluation proves a generated command entry as it is written.
 * Then an edit elsewhere in its files leaves a model nothing to decide, and
 * its wording may not replace the entry. Every check must pass now, every
 * command must be pinned, and nobody may have reported the entry wrong. */
export function setupProofHolds(reader: Pick<RecordWriter, "setting">, projectId: string, checkout: string,
  { entry, content }: Pick<Candidate, "entry" | "content">, item: NativeItem, observed: Observed | undefined): boolean {
  const { mex, text } = entry, { checks } = mex, owner = setupProducer(mex), entryHash = hash(content);
  if (!owner || mex.status !== "active" || text !== mex.one_line || item.verdict !== "held" || item.entry_hash !== entryHash
    || item.conflict || item.rule_evidence_pending || item.rule_evidence?.length || observed?.checks.length !== checks.length
    || !checks.every((check, i) => observed.checks.some(now => now.index === i && now.kind === check.kind && now.role === check.role && now.status === "pass"))
    || reportHold(reader, projectId, checkout, mex.id, entryHash)) return false;
  const commands = checks.flatMap(check => check.kind === "command" ? [check] : []);
  const pinned = (check: typeof commands[number]) => check.target.checkScript === true && check.saw.exists && !!check.saw.hash;
  if (!commands.length || !commands.every(check => text.includes(check.target.run))) return false;
  if (owner === "setup-recipe") {
    // A package recipe names only its script and, where needed, a workspace.
    return mex.kind === "recipe" && checks.every(check => check.kind === "command"
      ? pinned(check) && /(?:^|\/)package\.json$/u.test(check.target.file) && check.target.pointer.startsWith("/scripts/")
      : check.kind === "key" && check.target.pointer === "/name");
  }
  if (mex.kind !== "procedure" || mex.source.type !== "ci") return false;
  // A CI entry also says when the workflow runs, and that it runs each command.
  const workflow = mex.source.ref;
  const steps = commands.filter(check => check.role === "complete" && pinned(check) && check.target.file === workflow);
  return checks.some(check => check.kind === "key" && check.role === "complete" && check.target.file === workflow
      && /^\/(?:on|true)(?:\/|$)/u.test(check.target.pointer))
    // Some definitions, such as a make target, can only be checked for existence. The pinned step still proves the command.
    && commands.every(check => steps.some(step => step.target.run === check.target.run) && (pinned(check) || check.role === "supporting"))
    && checks.every(check => check.kind === "command" || check.kind === "key" || (check.kind === "source" && "file" in check.target));
}

/** A rewrite of a generated entry must keep each check it was saved with and
 * still name each command. Otherwise the model's words would replace the
 * evidence, so the change waits in Review. */
export function losesSetupProof(before: KnowledgeEntry, after: KnowledgeEntry): boolean {
  if (!setupProducer(before.mex)) return false;
  return before.mex.checks.some(old => !after.mex.checks.some(now => now.kind === old.kind && (now.role === old.role || now.role === "complete")
      && canonical(now.target) === canonical(old.target))
    || (old.kind === "command" && ![after.text, after.mex.one_line].every(text => text.includes(old.target.run))));
}

/** Queue drafts in the judgement transaction. Routing vets them before offering a preview or Review. */
export function stageFixes(writer: RecordWriter, job: JobRow, results: Judgement[], candidates: Candidate[], params: JudgeParams,
  sessionId?: string, relinks?: ReadonlyMap<string, number[]>): void {
  const keys: string[] = [];
  for (const result of results) {
    if (result.result === "still-true" && !result.rewrite) continue;
    const candidate = candidates.find(candidate => candidate.item.id === result.id)!;
    const relink = relinks?.get(result.id);
    const renew = relink ?? (result.result === "still-true" ? candidate.checks.filter(c => c.status === "fail").map(c => c.index) : undefined);
    const key = keyFor(result);
    const fix = FixSchema.parse({ judgement: result, item: { id: result.id, path: candidate.item.path, level: candidate.item.level },
      before: candidate.content, agent: params.agent, ...(sessionId ? { sessionId } : {}),
      ...(renew ? { renew } : {}), ...(relink ? { relink: true } : {}), state: "pending" });
    const raw = JSON.stringify(fix);
    if (Buffer.byteLength(raw) > 256 << 10) throw new Error("The judge fix exceeds its storage bound.");
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO NOTHING").run(job.project_id!, key, raw);
    keys.push(key);
  }
  if (keys.length) set(writer, job.project_id!, queueKey(job), keys);
}

function pendingKeys(writer: RecordWriter, job: JobRow): string[] {
  const raw = writer.setting(job.project_id!, queueKey(job));
  return raw ? z.array(z.string().regex(/^judge\.fix\.[a-f0-9]{24}$/u)).max(5).parse(JSON.parse(raw)) : [];
}
export function hasPendingFixes(writer: RecordWriter, job: JobRow): boolean { return pendingKeys(writer, job).length > 0; }
function readFix(writer: RecordWriter, job: JobRow, key: string): Fix {
  const raw = writer.db.prepare("SELECT CASE WHEN length(CAST(value AS BLOB))<=? THEN value ELSE NULL END value FROM settings WHERE scope=? AND key=?")
    .get(256 << 10, job.project_id!, key)?.value;
  return FixSchema.parse(JSON.parse(typeof raw === "string" ? raw : ""));
}
function shown(writer: RecordWriter, key: string, sessionId?: string): boolean {
  if (!sessionId) return false;
  const hooks = openHooksReadOnly({ home: writer.location.home });
  try { return !!hooks && !hooks.diagnostic && !!hooks.get("SELECT 1 FROM notices_shown WHERE notice_id=? AND session_id=?", previewId(key), sessionId); }
  finally { hooks?.close(); }
}
export function fixPreviewReady(writer: RecordWriter, job: JobRow): boolean {
  return pendingKeys(writer, job).some(key => {
    const fix = readFix(writer, job, key);
    return sessionWorkEnabled(writer, fix.agent, fix.sessionId) && shown(writer, key, fix.sessionId);
  });
}

/** Inspect local AND fetched branches without checking one out or fetching. */
export async function existingFixBranch(checkout: string, id: string): Promise<string | null | undefined> {
  const suffix = `/mex/fix-${id}`;
  const refs = await git(checkout, ["for-each-ref", "--format=%(refname)", `refs/heads/mex/fix-${id}`, "refs/remotes"], 32 << 10);
  return refs === undefined ? undefined : refs.split("\n").find(ref => ref.endsWith(suffix)) ?? null;
}
function syncPosition(checkout: string): Position {
  return readPosition(checkout);
}
/** False when no fix branch exists. Undefined when git did not answer: that must not publish. */
function fixBranchNow(checkout: string, id: string): boolean | undefined {
  const result = runGit({
    args: ["-C", checkout, "for-each-ref", "--format=%(refname)", `refs/heads/mex/fix-${id}`, "refs/remotes"],
    maxBuffer: 32 << 10,
  });
  if (result.kind !== "ok") return undefined;
  return result.stdout.split("\n").some(ref => ref.endsWith(`/mex/fix-${id}`));
}
function enabled(writer: RecordWriter, job: JobRow, checkout: string, fix: Fix): boolean {
  const c = writer.checkout(checkout);
  const j = writer.db.prepare("SELECT state,owner,request FROM jobs WHERE id=?").get(job.id);
  return c?.project_id === job.project_id && c.state !== "off" && !(c.state === "off until" && Date.parse(c.off_until ?? "") > Date.now())
    && automaticWorkEnabled(writer, job.project_id!) && sessionWorkEnabled(writer, fix.agent, fix.sessionId)
    && j?.state === "running" && j.owner === job.owner && j.request === null;
}
function filesMatch(fix: Fix): boolean {
  return fix.judgement.files.every(file => { const text = readSource(fix.judgement.checkout, file.path); return (text === null ? null : hash(text)) === file.hash; });
}
function original(fix: Fix, writer: RecordWriter, projectId: string) {
  return readCandidate({ ...fix.item, status: "active", kind: "fact", verdict: "changed" }, fix.judgement.checkout, writer.location.home, projectId);
}
function freshChecks(fix: Fix, report: NativeReport): boolean {
  const item = report.items?.find(item => item.id === fix.item.id && item.path === fix.item.path && item.level === fix.item.level);
  if(item?.rule_evidence_pending) return false;
  const observed = report.results?.find(result => result.entry_id === fix.item.id);
  const verdict = fix.judgement.result === "still-true" && item?.label === "checked by model" ? "changed" : item?.verdict;
  return item?.entry_hash === fix.judgement.entry_hash && !!observed && observed.evaluation_hash === fix.judgement.evaluation_hash
    && hash(JSON.stringify({ verdict, checks: observed.checks, inputs: observed.inputs,
    ...(item.rule_evidence?.length ? { rule_evidence: item.rule_evidence } : {}) })) === fix.judgement.checks_hash;
}
/** A queued fix may predate this evaluation, or an older build may have staged it for an entry that still holds. */
function stillProved(writer: RecordWriter, projectId: string, fix: Fix, report: NativeReport): boolean {
  const items = report.items?.filter(item => item.id === fix.item.id) ?? [];
  const results = report.results?.filter(result => result.entry_id === fix.item.id) ?? [];
  const item = items[0];
  // Results carry no level, so a personal and a team copy of one id prove neither.
  if (!item || items.length !== 1 || results.length !== 1 || item.path !== fix.item.path || item.level !== fix.item.level) return false;
  const found = original(fix, writer, projectId);
  return !!found && found.content === fix.before && setupProofHolds(writer, projectId, fix.judgement.checkout, found, item, results[0]);
}
/** Drop the queued fix without a final state: if the same code change comes back, its judgement can be routed again. */
function release(writer: RecordWriter, job: JobRow, key: string): void {
  set(writer, job.project_id!, queueKey(job), pendingKeys(writer, job).filter(other => other !== key));
  writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(job.project_id!, key);
  writer.db.prepare("DELETE FROM notices WHERE id=?").run(previewId(key));
}
function notice(writer: RecordWriter, key: string, fix: Fix, type: "preview" | "updated", text: string): void {
  if (!fix.sessionId) return;
  const actor = judgeActor(fix.judgement.checkout, fix.agent, fix.sessionId);
  writer.db.prepare("INSERT INTO notices(id,kind,text,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING").run(`${key}.${type}`,
    `judge-${type}.${actor}`,
    JSON.stringify({ version: 1, position: fix.judgement.position, text }), new Date().toISOString());
  wakeNotice(writer, actor, `${key}.${type}`);
}
function review(writer: RecordWriter, job: JobRow, key: string, fix: Fix, reason: string, rewrite?: KnowledgeEntry): void {
  stageReview(writer, job.project_id!, key, rewrite ?? parseEntry(fix.before),
    { producer: "judge", key, checkout: fix.judgement.checkout, level: fix.item.level, path: fix.item.path, original_hash: fix.judgement.entry_hash },
    fix.relink ? reason : `${reason} (checked by model)`, fix.item.level === "team" || !!learningMetadata(writer, job.project_id!, fix.item.id).sources?.length, Date.parse(fix.judgement.at));
  fix.state = "review"; set(writer, job.project_id!, key, fix);
  writer.db.prepare("DELETE FROM notices WHERE id=?").run(previewId(key));
}

/** Resume routing before spending again. Only this project's running job writes. */
export async function routeFixes(writer: RecordWriter, job: JobRow, report: NativeReport, observeChecks?: ObserveChecks): Promise<{ waiting: boolean; gaps: boolean }> {
  let waiting = false, gaps = false;
  for (const key of pendingKeys(writer, job)) {
    const fix = readFix(writer, job, key), result = fix.judgement, checkout = result.checkout;
    if (["applied", "review", "discarded"].includes(fix.state)) { gaps ||= fix.state === "review"; continue; }
    // Do the branch check before even a personal update, and repeat at publication.
    const branch = await existingFixBranch(checkout, fix.item.id);
    const at = await position(checkout);
    writer.db.exec("BEGIN IMMEDIATE");
    let rolledBack = false, vettedRewrite: KnowledgeEntry | undefined;
    try {
      if (!enabled(writer, job, checkout, fix)) { waiting = true; continue; }
      const suppressed = () => writer.setting(job.project_id!, `knowledge.retired.${fix.item.id}`)
        || writer.setting(job.project_id!, learnedRefusalKey(fix.item.id));
      if (reviewQuiet(writer, job.project_id!, fix.judgement.rewrite ?? parseEntry(fix.before))) {
        fix.state = "discarded"; set(writer, job.project_id!, key, fix); writer.db.prepare("DELETE FROM notices WHERE id=?").run(previewId(key)); continue;
      }
      if (suppressed()) {
        // A retirement is final; no rewrite or Review resurrection.
        fix.state = "discarded"; set(writer, job.project_id!, key, fix); writer.db.prepare("DELETE FROM notices WHERE id=?").run(previewId(key)); continue;
      }
      if (stillProved(writer, job.project_id!, fix, report)) { release(writer, job, key); continue; }
      if (result.result === "cannot-tell" || !result.rewrite) {
        review(writer, job, key, fix, "The judge could not resolve the entry");
        gaps = true; continue;
      }
      const method = fix.relink ? "symbol moved" : "checked by model";
      const vetted = vetRewrite(result.rewrite, parseEntry(fix.before), fix.relink ? "none" : { id: result.model, version: result.model_version ?? result.model },
        { projectPath: checkout, home: writer.location.home, observeChecks }, writer, fix.renew ? new Set(fix.renew) : undefined);
      if (!("entry" in vetted)) {
        review(writer, job, key, fix, `The rewrite did not pass the producer gate (${vetted.reason})`);
        gaps = true; continue;
      }
      const rewrite = vettedRewrite = vetted.entry;
      const reviewRewrite = (reason: string) => review(writer, job, key, fix, reason, rewrite);
      // A move only re-points checks; a judged rewrite may not loosen a rule on its own.
      if (!fix.relink && loosensRule(parseEntry(fix.before), rewrite, result.result === "still-true")) {
        reviewRewrite(`The proposed wording would loosen this ${parseEntry(fix.before).mex.kind}. MEX keeps it as it is until you accept or reject the change`);
        gaps = true; continue;
      }
      if (!fix.relink && losesSetupProof(parseEntry(fix.before), rewrite)) {
        reviewRewrite("The proposed change would drop a check or command from this setup entry. MEX keeps it as it is until you accept or reject the change");
        gaps = true; continue;
      }
      if (branch !== null) { reviewRewrite(branch ? `An existing mex/fix-${fix.item.id} branch already owns this fix` : "Fix branches could not be checked"); gaps = true; continue; }
      if (!samePosition(result.position, at) || !samePosition(result.position, syncPosition(checkout)) || !filesMatch(fix)) {
        reviewRewrite("The checkout or judge inputs changed before the fix could land"); gaps = true; continue;
      }
      const found = original(fix, writer, job.project_id!);
      // Team files are written without local provenance fields.
      const team = fix.item.level === "team" ? teamEntry(rewrite) : undefined;
      if (team && isLearnedEntry(rewrite.mex) && team.mex.source.type !== "person") delete team.mex.source.quote;
      const after = serializeEntry(team ?? rewrite);
      const renewReceipt = () => {
        if (fix.item.level !== "personal" || result.result !== "still-true") return;
        const beforeHash = hash(fix.before), afterHash = hash(after);
        for (const receipt of [noteKey(fix.item.id), `knowledge.gate.${fix.item.id}`]) {
          writer.db.prepare(`UPDATE settings SET value=json_set(value,'$.hash',?)
            WHERE scope=? AND key=? AND CASE WHEN json_valid(value) THEN json_extract(value,'$.hash')=? ELSE 0 END`)
            .run(afterHash, job.project_id!, receipt, beforeHash);
        }
      };
      // Recover a crash after atomic file publication but before the DB commit.
      if (found?.content === after) {
        renewReceipt();
        notice(writer, key, fix, "updated", fix.item.level === "team"
          ? `MEX fix for ${fix.item.id} is present in this working tree (${method}); include it in the same PR.`
          : `MEX fix for personal entry ${fix.item.id} is present locally (${method}).`);
        fix.state = "applied"; set(writer, job.project_id!, key, fix); writer.db.prepare("DELETE FROM notices WHERE id=?").run(previewId(key)); continue;
      }
      if (!found || found.content !== fix.before || hash(found.content) !== result.entry_hash || !freshChecks(fix, report)) {
        reviewRewrite("The entry or its checks changed before the fix could land"); gaps = true; continue;
      }
      if (fix.item.level === "team") {
        const owns = () => ownsChanges(writer.location.directory, job.project_id!, checkout, fix.agent, fix.sessionId, at,
          { entry: found.entry, files: [...new Set([...entryFiles(found.entry), ...Object.keys(report.results?.find(r => r.entry_id === fix.item.id)?.inputs ?? {})])] }, result.files);
        if (!owns()) {
          reviewRewrite("The code change was not proved to belong to this session; keep the team fix in Review"); gaps = true; continue;
        }
        const preview = prepareTeamWrite(team!, { projectPath: checkout, home: writer.location.home });
        if (join(checkout, preview.path) !== fix.item.path || preview.before !== fix.before) throw new Error("The fix no longer names the same entry.");
        if (preview.after !== after || (fix.previewRevision && fix.previewRevision !== preview.revision)) {
          reviewRewrite("The proposed diff changed at the entry's write gates"); gaps = true; continue;
        }
        if (!shown(writer, key, fix.sessionId)) {
          if (fix.previewAt && Date.now() - Date.parse(fix.previewAt) >= PREVIEW_TIMEOUT_MS) {
            reviewRewrite("The editing session did not receive its preview; keep the fix in Review"); gaps = true; continue;
          }
          notice(writer, key, fix, "preview", `MEX proposes updating ${fix.item.id} in this working tree (${method}). The exact diff follows; it will apply only while this session's branch and inputs still match.\n${preview.diff}`);
          fix.state = "preview"; fix.previewAt ??= new Date().toISOString(); fix.previewRevision = preview.revision;
          set(writer, job.project_id!, key, fix); waiting = true; continue;
        }
        if (fix.previewRevision !== preview.revision) { reviewRewrite("No receipt exists for this exact proposed diff"); gaps = true; continue; }
        // Refuse a ref created while the asynchronous checks above were running.
        const appeared = fixBranchNow(checkout, fix.item.id);
        if (appeared !== false) { reviewRewrite(appeared ? "A fix branch appeared before the update could land" : "Fix branches could not be checked"); gaps = true; continue; }
        await withCheckoutPublication(checkout, result.position, () => {
          if (!samePosition(result.position, syncPosition(checkout)) || !filesMatch(fix) || !enabled(writer, job, checkout, fix) || !owns()) {
            throw new KnowledgeError("STALE_PREVIEW", "The checkout or consent changed before publication.");
          }
          applyTeamWrite(preview, preview.revision, { projectPath: checkout, home: writer.location.home });
        });
        notice(writer, key, fix, "updated", `MEX updated ${preview.path} in this working tree (${method}); include it in the same PR.`);
      } else {
        const directory = containedDirectory(writer.location.home, ["projects", job.project_id!, "notes"]);
        if (!directory || dirname(fix.item.path) !== directory) throw new Error("Personal fix storage changed.");
        const personalBranch = fixBranchNow(checkout, fix.item.id);
        if (personalBranch !== false || !samePosition(result.position, syncPosition(checkout)) || !filesMatch(fix)) {
          reviewRewrite(personalBranch === undefined ? "Fix branches could not be checked" : "The checkout or fix branch changed before the personal update"); gaps = true; continue;
        }
        // A note the person wrote is never rewritten for them: it stays held
        // back by its own checks, and the proposed wording waits in Review.
        if (parseEntry(fix.before).mex.source.type === "person") {
          reviewRewrite(`Your note ${fix.item.id} no longer matches the code. MEX holds it back; accept this wording, edit it with mex edit, or remove it with mex forget`);
          notice(writer, key, fix, "updated", `Your note ${fix.item.id} no longer matches the code, so MEX holds it back. A proposed update is in mex review.`);
          fix.state = "review"; set(writer, job.project_id!, key, fix);
          continue;
        }
        replaceEntryFile(directory, fix.item.id, fix.before, after);
        renewReceipt();
        notice(writer, key, fix, "updated", `MEX updated personal entry ${fix.item.id} locally (${method}).`);
      }
      fix.state = "applied"; set(writer, job.project_id!, key, fix);
      writer.db.prepare("DELETE FROM notices WHERE id=?").run(previewId(key));
    } catch (error) {
      writer.db.exec("ROLLBACK"); rolledBack = true;
      if (!(error instanceof KnowledgeError)) throw error;
      writer.db.exec("BEGIN IMMEDIATE");
      try {
        if (enabled(writer, job, checkout, fix) && !writer.setting(job.project_id!, `knowledge.retired.${fix.item.id}`)
          && !writer.setting(job.project_id!, learnedRefusalKey(fix.item.id))) {
          review(writer, job, key, fix, error.code === "GIT_BUSY" ? "Git was busy or could not guard this checkout; keep the fix in Review" : "The fix no longer passes the entry's write gates", filesMatch(fix) ? vettedRewrite : undefined); gaps = true;
        } else waiting = true;
        writer.db.exec("COMMIT");
      } catch (error) { writer.db.exec("ROLLBACK"); throw error; }
    } finally {
      // Files publish atomically. Their exact after-bytes make DB replay safe.
      if (!rolledBack) writer.db.exec("COMMIT");
    }
  }
  if (!waiting) writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(job.project_id!, queueKey(job));
  return { waiting, gaps };
}
