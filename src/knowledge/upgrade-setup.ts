import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseYaml } from "yaml";
import { automaticCheckoutEnabled } from "../controls/index.js";
import { nativeRequest } from "../judge/native.js";
import type { RecordWriter } from "../record/index.js";
import { realPath } from "../record/project.js";
import { record } from "../repo-start/recipes/source.js";
import { CheckSchema, parseEntry, serializeEntry, type EntryCheck, type KnowledgeEntry } from "./entry.js";
import { containedDirectory, readEntryRevision, replaceEntryFile } from "./files.js";
import { assertNoSecrets } from "./gates.js";
import { ownsEntryId, producer } from "./producers.js";
import { repoFile } from "./references.js";
import { tombstone } from "./state.js";

const GATE = "knowledge.gate.";
const PROGRESS = "knowledge.maintenance.setup.v1";
const PAGE = 64;
const MAX_ITEMS = 192;
const MAX_FILE = 256 * 1024;
const RETRY = 60 * 60 * 1000;
const digest = (text: string) => "sha256:" + createHash("sha256").update(text).digest("hex");

type Command = Extract<EntryCheck, { kind: "command" }>;
type Key = Extract<EntryCheck, { kind: "key" }>;
type Row = { key: string; value: string };
type Plan = { row: Row; entry: KnowledgeEntry; raw: string; revision: string; expected: (Key | Command)[] };

/** The old recorder saved the byte digest for each input. There is no safe
 * inference from a path, the existence of a script or a matching Git HEAD. */
function original(root: string, check: Key | Command) {
  const file = check.target.file;
  if (!check.files[file] || Object.keys(check.files).length !== 1) return;
  const path = repoFile(root, file);
  const revision = path && readEntryRevision(path, MAX_FILE);
  if (revision && "sha256:" + revision.revision === check.files[file]) return revision.content;
}

/** Only commands in Setup's unambiguous forms. A name selector must resolve
 * to the declared package name, including in a workflow. Never save the body. */
function script(root: string, check: Command): (Command | Key)[] | undefined {
  const { run, file, pointer, checkScript } = check.target;
  if (checkScript || !check.saw.exists) return;
  const text = original(root, check);
  if (!text) return;
  const pinned: Command = { ...check, target: { ...check.target, checkScript: true } };
  // The native INI reader owns tox's multiline command semantics.
  if (file === "tox.ini") {
    const env = /^tox -e ([\w.-]+)$/u.exec(run)?.[1];
    if (env && (pointer === "/testenv/commands" || pointer === "/testenv:" + env + "/commands")) return [pinned];
    return;
  }
  const name = /^\/scripts\/([\w:.-]+)$/u.exec(pointer)?.[1];
  if (!name || name.startsWith("-") || !/(?:^|\/)package\.json$/u.test(file)) return;
  const manifest = record(JSON.parse(text));
  const body = record(manifest?.scripts)?.[name];
  if (typeof body !== "string" || !body.trim()) return;
  pinned.saw = { exists: true, hash: digest(body) };
  if (file === "package.json") {
    const manager = run.split(" ")[0];
    if (typeof manifest?.packageManager === "string" && manifest.packageManager.split("@")[0] !== manager) return;
    if (["npm", "pnpm", "yarn", "bun"].includes(manager) && run === manager + " run " + name) return [pinned];
    return;
  }
  const folder = file.slice(0, -"/package.json".length);
  if (!/^[\w.@/-]+$/u.test(folder)) return;
  if (run === "npm run " + name + " --workspace " + folder || run === "npm run -w " + folder + " " + name) return [pinned];
  const pkg = manifest?.name;
  if (typeof pkg !== "string" || !/^(?:@[\w.-]+\/)?[\w.-]+$/u.test(pkg)) return;
  if (!["pnpm --filter " + pkg + " run " + name, "yarn workspace " + pkg + " run " + name,
    "bun run --filter " + pkg + " " + name].includes(run)) return;
  return [pinned, { kind: "key", role: "supporting", target: { file, pointer: "/name" }, files: check.files, saw: { value: pkg } }];
}

/** A legacy trigger key alone cannot prove the workflow invoked these
 * commands. Require one exact, unconditional root step per local command. */
function invocations(root: string, trigger: Key, commands: Command[]): Command[] | undefined {
  const { file, pointer } = trigger.target;
  if (!/^\.github\/workflows\/[\w.-]+\.ya?ml$/u.test(file) || !/^\/on(?:\/(?:pull_request|push)\/paths)?$/u.test(pointer)) return;
  const text = original(root, trigger);
  if (!text) return;
  const workflow = record(parseYaml(text, { maxAliasCount: 0, prettyErrors: false }));
  const jobs = record(workflow?.jobs);
  if (!jobs || workflow?.defaults !== undefined) return;
  const found = new Map<string, Command>();
  const wanted = new Set(commands.map(c => c.target.run));
  for (const [jobId, value] of Object.entries(jobs)) {
    const job = record(value);
    if (!Array.isArray(job?.steps)) continue;
    for (const [index, item] of job.steps.entries()) {
      const step = record(item), run = step?.run;
      if (!step || typeof run !== "string" || !wanted.has(run)) continue;
      if (found.has(run) || !/^[\w-]+$/u.test(jobId) || job.if !== undefined || job.defaults !== undefined
        || step.if !== undefined || step["working-directory"] !== undefined || step.uses !== undefined) return;
      found.set(run, {
        kind: "command", role: "complete", files: trigger.files, saw: { exists: true, hash: digest(run) },
        target: { file, pointer: "/jobs/" + jobId + "/steps/" + index + "/run", run, checkScript: true },
      });
    }
  }
  if (found.size === commands.length) return [...found.values()];
}

function plan(root: string, dir: string, row: Row): Plan | undefined {
  const id = row.key.slice(GATE.length);
  const recipe = ownsEntryId(id, producer("setup-recipe"));
  if (!recipe && !ownsEntryId(id, producer("code-facts"))) return;
  const receipt = JSON.parse(row.value);
  const file = readEntryRevision(join(dir, id + ".md"));
  if (!file || receipt?.hash !== "sha256:" + file.revision || !Array.isArray(receipt.evidence)) return;
  const entry = parseEntry(file.content);
  const { source, evidence, checks, kind, status } = entry.mex;
  if (id !== entry.mex.id || status !== "active" || checks.some(c => c.kind === "command" && c.target.checkScript)) return;
  const [first, ...rest] = checks;
  if (!first || first.role !== "complete" || (first.kind !== "command" && first.kind !== "key") || first.target.file !== source.ref) return;
  let expected: (Key | Command)[] | undefined;
  if (recipe) {
    if (source.producer !== "setup-recipe" || source.type !== "config" || evidence !== "docs" || kind !== "recipe"
      || first.kind !== "command" || rest.length) return;
    expected = script(root, first);
  } else {
    if (source.producer !== "code-facts" || source.type !== "ci" || evidence !== "mined" || kind !== "procedure"
      || first.kind !== "key" || !rest.length || rest.length > 10
      || !rest.every((c): c is Command => c.kind === "command" && c.role === "supporting" && !c.target.checkScript)) return;
    const steps = invocations(root, first, rest);
    if (!steps) return;
    expected = [first];
    for (const command of rest) {
      const local = script(root, command);
      if (!local) return;
      expected.push(...local);
    }
    expected.push(...steps);
  }
  if (expected && serializeEntry(entry) === file.content) return { row, entry, raw: file.content, revision: file.revision, expected };
}

function publish(writer: RecordWriter, project: string, dir: string, item: Plan, checks: EntryCheck[], allowed: () => boolean) {
  const { entry, raw, revision, row } = item, id = entry.mex.id;
  assertNoSecrets(checks);
  const after = serializeEntry({ ...entry, mex: { ...entry.mex, checks } });
  writer.db.exec("BEGIN IMMEDIATE");
  let written = false;
  try {
    if (!allowed() || tombstone(writer, project, id)
      || writer.db.prepare("SELECT 1 FROM settings WHERE scope=? AND key GLOB ? LIMIT 1").get(project, "learning.report." + id + ".*")
      || !writer.db.prepare("UPDATE settings SET value=json_set(value,'$.hash',?) WHERE scope=? AND key=? AND value=?")
        .run(digest(after), project, row.key, row.value).changes) {
      writer.db.exec("ROLLBACK");
      return false;
    }
    replaceEntryFile(dir, id, raw, after, revision);
    written = true;
    writer.db.exec("COMMIT");
    return true;
  } catch {
    if (written) try { replaceEntryFile(dir, id, after, raw); } catch { /* Preserve a concurrent edit. */ }
    try { writer.db.exec("ROLLBACK"); } catch { /* Already closed. */ }
    return false;
  }
}

/** The native recorder must independently return the same targets, roles,
 * input digests, script hashes, selectors and trigger. The INI parser is
 * native-only. Its script hash is trusted only on the exact original bytes. */
function verified(expected: Key | Command, observed: unknown): Key | Command | undefined {
  const result = CheckSchema.safeParse(observed);
  if (!result.success) return;
  const check = result.data;
  if (check.kind !== "command" && check.kind !== "key") return;
  if (expected.kind === "command" && expected.target.file === "tox.ini" && check.kind === "command") {
    if (!check.saw.hash) return;
    expected = { ...expected, saw: { exists: true, hash: check.saw.hash } };
  }
  if (isDeepStrictEqual(check, expected)) return check;
}

/** Scan one page of producer receipts per background turn. Settled checkouts
 * wait an hour. No repository commands, Git history, index or network needed. */
export async function upgradeSetupChecks(writer: RecordWriter, project: string, checkout: string, signal?: AbortSignal): Promise<number> {
  const now = Date.now();
  const progress = PROGRESS + "." + digest(checkout);
  const state = writer.setting(project, progress);
  let cursor = "";
  if (state) {
    try {
      const { next, after } = JSON.parse(state);
      if (typeof next === "number" && next > now && next <= now + RETRY) return 0;
      if (typeof after === "string" && after.startsWith(GATE) && after.length < 100) cursor = after;
    } catch { /* Start a fresh pass. */ }
  }
  const timeout = AbortSignal.timeout(5_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const allowed = () => !stop.aborted && automaticCheckoutEnabled(writer, project, checkout) && realPath(checkout) === checkout;
  if (!allowed()) return 0;
  const dir = containedDirectory(writer.location.home, ["projects", project, "notes"]);
  if (!dir) return 0;
  const rows = writer.db.prepare("SELECT key,value FROM settings WHERE scope=? AND key>? AND " +
    "(key GLOB 'knowledge.gate.mx_setup*' OR key GLOB 'knowledge.gate.mx_fact*') AND length(CAST(value AS BLOB))<=65536 ORDER BY key LIMIT ?")
    .all(project, cursor, PAGE + 1) as Row[];
  if (!rows.length && !cursor) return 0;
  const batch: Plan[] = [];
  let items = 0, scanned = 0;
  for (const row of rows.slice(0, PAGE)) {
    if (signal?.aborted) return 0;
    if (Date.now() - now > 1000 && scanned) break;
    try {
      const item = plan(checkout, dir, row);
      if (item) {
        if (items + item.expected.length > MAX_ITEMS) break;
        batch.push(item);
        items += item.expected.length;
      }
    } catch { /* Malformed or missing inputs do not authorize migration. */ }
    scanned++;
  }
  let upgraded = 0;
  if (batch.length && allowed()) {
    const items = batch.flatMap(item => item.expected.map(({ kind, role, target }) => ({ kind, role, target })));
    const reply = await nativeRequest({ action: "record-batch", checkout, project_id: project,
      record_directory: writer.location.directory, items }, stop) as { results?: { ok?: boolean; check?: unknown }[] };
    if (reply.results?.length !== items.length) return 0;
    let index = 0;
    for (const item of batch) {
      if (!allowed()) return upgraded;
      const results = reply.results.slice(index, index + item.expected.length);
      index += item.expected.length;
      try {
        const checks = item.expected.map((c, i) => results[i]?.ok ? verified(c, results[i].check) : undefined);
        if (!checks.every(c => c !== undefined)) continue;
        // No checkout edit during the asynchronous recording pass may
        // replace the original evidence, including a renamed workspace.
        if (!item.entry.mex.checks.every(c => (c.kind === "key" || c.kind === "command") && original(checkout, c))) continue;
        if (publish(writer, project, dir, item, checks, allowed)) upgraded++;
      } catch { /* Skip a note whose ownership or observations could not be verified. */ }
    }
  }
  if (allowed()) {
    const saved = scanned < rows.length ? { after: rows[scanned - 1]!.key } : { next: now + RETRY };
    writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)").run(project, progress, JSON.stringify(saved));
  }
  return upgraded;
}
