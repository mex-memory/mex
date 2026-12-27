import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openRecord, type RecordWriter } from "../../record/index.js";
import { enqueueJob, type JobRow } from "../../record/jobs.js";
import { realPath, shortHash } from "../../record/project.js";
import { entry } from "../../knowledge/__tests__/fixtures.js";
import { parseEntry, serializeEntry, type EntryCheck } from "../../knowledge/entry.js";
import type { ObserveChecks } from "../../knowledge/gate.js";
import type { NativeReport } from "../../knowledge/check.js";
import { hash, position, type Candidate } from "../evidence.js";
import type { Judgement } from "../result.js";
import { existingFixBranch, fixPreviewReady, hasPendingFixes, losesSetupProof, needsRouting, routeFixes, stageFixes } from "../routing.js";
import "../job.js";
import * as teamWrites from "../../knowledge/team.js";
import { judgeActor } from "../ownership.js";
import { learnedRefusalKey } from "../../knowledge/mutations.js";
import { rebaselineFailedCheck } from "../replies.js";

const observeChecks: ObserveChecks = items => items.map(() => ({ check: check(readFileSync(join(root, "api.ts"), "utf8")) }));
const route = (writer: RecordWriter, job: JobRow, report: NativeReport) => routeFixes(writer, job, report, observeChecks);

let base: string, root: string, home: string, writer: RecordWriter, projectId: string, hooks: DatabaseSync;
const id = "mx_route00", oldCode = "old behavior\n", newCode = "new behavior\n";
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
const write = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const check = (baseline: string): EntryCheck => ({ kind: "source", role: "complete", target: { file: "api.ts" }, saw: { hash: hash(baseline) }, files: { "api.ts": hash(baseline) } });
beforeEach(() => {
  base = realPath(mkdtempSync(join(tmpdir(), "mex-fix-routing-"))); root = join(base, "repo"); home = join(base, "home"); mkdirSync(root);
  git("init", "-q", "-b", "work"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  write(join(root, "api.ts"), oldCode); git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-qm", "baseline");
  write(join(root, "api.ts"), newCode);
  writer = openRecord({ home, projectPath: root, isNetwork: () => false }); projectId = writer.checkout(root)!.project_id;
  hooks = new DatabaseSync(writer.location.hooks);
  hooks.exec("CREATE TABLE notices_shown(notice_id TEXT PRIMARY KEY,session_id TEXT,ts TEXT); CREATE TABLE sessions(session_id TEXT PRIMARY KEY,agent TEXT,paused INTEGER); PRAGMA user_version=6");
  hooks.prepare("INSERT INTO sessions VALUES('session','claude-code',0)").run();
});
afterEach(() => { vi.restoreAllMocks(); hooks.close(); writer.close(); rmSync(base, { recursive: true, force: true }); });

async function staged(level: "team" | "personal" = "team", outcome: "rewritten" | "cannot-tell" = "rewritten") {
  const beforeEntry = entry(id, { kind: "fact", scope: ["api.ts"], checks: [check(oldCode)] }, "The API uses the old behavior.");
  const before = serializeEntry(beforeEntry), rewrite = { ...beforeEntry, text: "The API uses the new behavior.", mex: { ...beforeEntry.mex, one_line: "New API behavior.", checks: [check(newCode)] } };
  const path = level === "team" ? join(root, ".mex/learned", `${id}.md`) : join(home, "projects", projectId, "notes", `${id}.md`);
  write(path, before);
  if (level === "team") { git("add", ".mex"); git("-c", "commit.gpgsign=false", "commit", "-qm", "knowledge baseline"); }
  const at = await position(root);
  const observation = { entry_id: id, verdict: "broken" as const, checks: [{ index: 0, kind: "source", role: "complete" as const, status: "fail" as const }], inputs: { "api.ts": hash(newCode) } };
  const item = { id, path, level, status: "active" as const, kind: "fact", verdict: "broken" as const, entry_hash: hash(before) };
  const report: NativeReport = { ok: true, stored: false, items: [item], results: [observation], problems: [] };
  const judgement: Judgement = { version: 1, id, inputs_hash: hash(before+JSON.stringify(at)), checkout: root, position: at, entry_hash: hash(before),
    checks_hash: hash(JSON.stringify({ verdict: item.verdict, checks: observation.checks, inputs: observation.inputs })), files: [{ path: "api.ts", hash: hash(newCode) }],
    result: outcome, label: "checked by model", model: "fixture-cheap", model_version: "fixture-version", at: new Date().toISOString(), ...(outcome === "rewritten" ? { rewrite } : {}) };
  const queued = enqueueJob(writer, { kind: "judge", projectId, params: {} }).job;
  writer.db.prepare("UPDATE jobs SET state='running',owner='fixture' WHERE id=?").run(queued.id);
  const job = writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(queued.id) as unknown as JobRow;
  stageFixes(writer, job, [judgement], [{ item, entry: beforeEntry, content: before, files: ["api.ts"], checks: observation.checks, spare: false, distance: 0 } as Candidate],
    { checkout: root, agent: "claude", near: ["api.ts"] }, "session");
  const proof = (over: Record<string, unknown> = {}) => write(join(writer.location.directory, "judge-edits", `${shortHash(root)}.json`), JSON.stringify({
    version: 1, project_id: projectId, checkout: root, agent: "claude-code", session_id: "session", position: at,
    edits: [{ path: "api.ts", before: hash(oldCode), after: hash(newCode) }], ...over,
  }));
  const preview = () => writer.db.prepare("SELECT id,text FROM notices WHERE kind LIKE 'judge-preview.%'").get() as { id: string; text: string } | undefined;
  const acknowledge = (session = "session") => hooks.prepare("INSERT OR REPLACE INTO notices_shown VALUES(?,?,?)").run(preview()!.id, session, new Date().toISOString());
  const reviews = () => writer.db.prepare("SELECT * FROM review").all();
  // Personal entries keep the judge's provenance; tracked team files leave it out.
  const after = level === "team" ? serializeEntry(rewrite) : serializeEntry({ ...rewrite, mex: { ...rewrite.mex, source: { ...rewrite.mex.source, producer: "judge",
    model: { id: "fixture-cheap", version: "fixture-version" } } } });
  return { job, report, path, before, after, proof, preview, acknowledge, reviews };
}

describe("where judge fixes land", () => {
  it("discards an already staged update after refusal", async () => {
    const fix = await staged("personal");
    writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(projectId, learnedRefusalKey(id), "true");
    expect(await route(writer, fix.job, fix.report)).toEqual({ waiting: false, gaps: false });
    expect(readFileSync(fix.path, "utf8")).toBe(fix.before);
    expect(fix.reviews()).toEqual([]);
  });

  it("rebaselines file hashes, literals, fingerprints and counts from failed observations", () => {
    const file = "api.ts", files = { [file]: hash(oldCode) }, current = { [file]: hash(newCode) };
    const baseline = { role: "supporting", files } as const;
    const checks: Array<[EntryCheck, unknown, unknown]> = [
      [{ ...baseline, kind: "key", target: { file, pointer: "/setting" }, saw: { value: true } }, false, { value: false }],
      [{ ...baseline, kind: "value", target: { file, symbol: "CONFIG" }, saw: { value: "old" } }, null, { value: null }],
      [{ ...baseline, kind: "source", target: { file }, saw: { hash: hash(oldCode) } }, hash(newCode), { hash: hash(newCode) }],
      [{ ...baseline, kind: "section", target: { file, heading: "Rules" }, saw: { hash: hash(oldCode) } }, hash(newCode), { hash: hash(newCode) }],
      [{ ...baseline, kind: "symbol", target: { file, symbol: "CONFIG" }, saw: { fingerprint: "first" } }, "next", { fingerprint: "next" }],
      [{ ...baseline, kind: "pattern", target: { scope: file, pattern: "load()" }, saw: { count: 1 } }, 2, { count: 2 }],
      [{ ...baseline, kind: "relation", target: { query: "imports", from: "src/**", to: "lib/**" }, saw: { count: 1 } }, 2, { count: 2 }],
      [{ ...baseline, kind: "quote", target: { file, exact: "Old wording.", prefix: "", suffix: "" }, saw: { hash: hash("Old wording.") } },
        "New wording.", { hash: hash("New wording.") }],
    ];
    for (const [check, now, saw] of checks) {
      const observed = { status: "fail", now, files_changed: [file] };
      expect(rebaselineFailedCheck(check, observed, current)).toMatchObject({ saw, files: current });
      expect(rebaselineFailedCheck(check, { ...observed, status: "pass" }, current)).toBe(check);
    }
    const expiry: EntryCheck = { ...baseline, kind: "until", target: { file, pointer: "/version", version: "2.0.0" }, saw: { value: "1.0.0" } };
    expect(rebaselineFailedCheck(expiry, { status: "fail", now: "2.0.0" }, current)).toBe(expiry);
  });

  it("never turns a changed pinned script or a removed dependency into a new baseline", () => {
    const files = { "package.json": hash(oldCode) }, current = { "package.json": hash(newCode) };
    const pinned: EntryCheck[] = [
      { kind: "command", role: "supporting", target: { run: "npm run test", file: "package.json", pointer: "/scripts/test", checkScript: true },
        saw: { exists: true, hash: hash("vitest run") }, files },
      { kind: "key", role: "complete", target: { file: "package.json", pointer: "/dependencies", member: "zod" }, saw: { value: true }, files },
    ];
    for (const [check, now] of [[pinned[0]!, true], [pinned[1]!, false]] as const) {
      expect(rebaselineFailedCheck(check, { status: "fail", now, files_changed: ["package.json"] }, current)).toBe(check);
    }
  });

  describe("a queued rewrite of a generated CI procedure", () => {
    const file = ".github/workflows/ci.yml", run = "npm run test", ciId = `mx_fact${"a".repeat(32)}`;
    async function queued(live: "held" | "changed", outcome: "rewritten" | "cannot-tell" = "rewritten") {
      const workflow = `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n`;
      const edited = `${workflow}  docs:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo docs\n`;
      const manifest = JSON.stringify({ scripts: { test: live === "held" ? "vitest run" : "jest" } });
      write(join(root, file), edited); write(join(root, "package.json"), manifest);
      const text = `CI runs \`${run}\` on push (\`${file}\`).`;
      const beforeEntry = entry(ciId, { kind: "procedure", evidence: "mined", source: { type: "ci", ref: file, producer: "code-facts" }, one_line: text, checks: [
        { kind: "key", role: "complete", target: { file, pointer: "/on" }, saw: { value: "push" }, files: { [file]: hash(workflow) } },
        { kind: "command", role: "supporting", target: { run, file: "package.json", pointer: "/scripts/test", checkScript: true },
          saw: { exists: true, hash: hash("vitest run") }, files: { "package.json": hash(manifest) } },
        { kind: "command", role: "complete", target: { run, file, pointer: "/jobs/test/steps/0/run", checkScript: true },
          saw: { exists: true, hash: hash(run) }, files: { [file]: hash(workflow) } },
      ] }, text);
      const before = serializeEntry(beforeEntry), path = join(home, "projects", projectId, "notes", `${ciId}.md`);
      write(path, before);
      // Commentary about the entry, backed only by the file it came from.
      const comment = "The workflow gained another job and the earlier guidance is still accurate.";
      const support: EntryCheck = { kind: "source", role: "supporting", target: { file }, saw: { hash: hash(edited) }, files: { [file]: hash(edited) } };
      const rewrite = { ...beforeEntry, text: comment, mex: { ...beforeEntry.mex, one_line: comment, checks: [support] } };
      const at = await position(root), inputs = { [file]: hash(edited), "package.json": hash(manifest) };
      const item = { id: ciId, path, level: "personal" as const, status: "active", kind: "procedure", verdict: live, entry_hash: hash(before) };
      const observed = { entry_id: ciId, verdict: live, inputs, checks: beforeEntry.mex.checks.map(({ kind, role }, index) => ({ index, kind, role,
        status: live === "changed" && index === 1 ? "fail" as const : "pass" as const })) };
      const report: NativeReport = { ok: true, stored: false, items: [item], results: [observed], problems: [] };
      const judgement: Judgement = { version: 1, id: ciId, inputs_hash: hash(before), checkout: root, position: at, entry_hash: hash(before),
        checks_hash: hash(JSON.stringify({ verdict: live, checks: observed.checks, inputs })), files: Object.entries(inputs).map(([path, hash]) => ({ path, hash })),
        result: outcome, label: "checked by model", model: "fixture-cheap", at: new Date().toISOString(), ...(outcome === "rewritten" ? { rewrite } : {}) };
      const id = enqueueJob(writer, { kind: "judge", projectId, params: {} }).job.id;
      writer.db.prepare("UPDATE jobs SET state='running',owner='fixture' WHERE id=?").run(id);
      const job = writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as unknown as JobRow;
      stageFixes(writer, job, [judgement], [{ item, entry: beforeEntry, content: before, files: [file], checks: observed.checks, spare: live === "held", distance: 0 }],
        { checkout: root, agent: "claude", near: [file] }, "session");
      const echo: ObserveChecks = checks => checks.map(() => ({ check: support }));
      return { job, report, judgement, path, before, route: () => routeFixes(writer, job, report, echo),
        fixes: () => writer.db.prepare("SELECT key,value FROM settings WHERE key LIKE 'judge.fix.%'").all() as Array<{ key: string; value: string }>,
        reviews: () => writer.db.prepare("SELECT reason FROM review").all() as Array<{ reason: string }> };
    }

    it.each(["rewritten", "preview", "cannot-tell"] as const)("drops a %s result while live checks prove the entry", async what => {
      const f = await queued("held", what === "cannot-tell" ? what : "rewritten");
      if (what === "preview") {
        const [{ key, value }] = f.fixes() as [{ key: string; value: string }];
        writer.db.prepare("UPDATE settings SET value=? WHERE key=?").run(JSON.stringify({ ...JSON.parse(value), state: "preview", previewAt: new Date().toISOString() }), key);
        writer.db.prepare("INSERT INTO notices(id,kind,text,created_at) VALUES(?,?,?,?)").run(`${key}.preview`, "judge-preview.fixture", "{}", new Date().toISOString());
      }
      expect(await f.route()).toEqual({ waiting: false, gaps: false });
      expect(readFileSync(f.path, "utf8")).toBe(f.before);
      expect(f.reviews()).toEqual([]);
      expect(writer.db.prepare("SELECT id FROM notices").all()).toEqual([]);
      expect(hasPendingFixes(writer, f.job)).toBe(false);
      // The judgement stays routable if the same change returns.
      expect(needsRouting(writer, projectId, f.judgement)).toBe(true);
    });
    it("sends a rewrite that drops pinned checks to Review when the script changed", async () => {
      const f = await queued("changed");
      expect(await f.route()).toEqual({ waiting: false, gaps: true });
      expect(readFileSync(f.path, "utf8")).toBe(f.before);
      expect(f.reviews()).toEqual([{ reason: expect.stringContaining("would drop a check or command") }]);
    });
    it("does not trust a held verdict whose checks did not all pass", async () => {
      const f = await queued("held");
      f.report.results![0]!.checks[1]!.status = "floor";
      expect(await f.route()).toEqual({ waiting: false, gaps: true });
      expect(readFileSync(f.path, "utf8")).toBe(f.before);
      expect(f.reviews()).toHaveLength(1);
    });
    it("keeps a retirement final", async () => {
      const f = await queued("held");
      writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(projectId, `knowledge.retired.${ciId}`, "{}");
      expect(await f.route()).toEqual({ waiting: false, gaps: false });
      expect(JSON.parse(f.fixes()[0]!.value).state).toBe("discarded");
      expect(f.reviews()).toEqual([]);
    });
  });

  it("requires a setup rewrite to keep every check and name every command", () => {
    const script: EntryCheck = { kind: "command", role: "complete", target: { run: "npm run test", file: "package.json", pointer: "/scripts/test", checkScript: true },
      saw: { exists: true, hash: hash("vitest run") }, files: {} };
    const before = entry(`mx_setup${"a".repeat(24)}`, { kind: "recipe", evidence: "docs", source: { type: "config", ref: "package.json", producer: "setup-recipe" }, checks: [script] }, "Tests: `npm run test`");
    const after = (text: string, check: EntryCheck) => ({ ...before, text, mex: { ...before.mex, one_line: text, checks: [check] } });
    const fresh: EntryCheck = { ...script, saw: { exists: true, hash: hash("jest") } };
    expect(losesSetupProof(before, after("Run the suite with `npm run test`.", fresh))).toBe(false);
    expect(losesSetupProof(before, after("The test guidance is unchanged.", fresh))).toBe(true);
    expect(losesSetupProof(before, after("Tests: `npm run test`", { ...fresh, role: "supporting" }))).toBe(true);
    const { checkScript: _pin, ...target } = script.target;
    expect(losesSetupProof(before, after("Tests: `npm run test`", { ...script, target, saw: { exists: true } }))).toBe(true);
    const note = { ...before, mex: { ...before.mex, id: "mx_route00", source: { type: "docs" as const, ref: "README.md" } } };
    expect(losesSetupProof(note, after("The test guidance is unchanged.", fresh))).toBe(false);
  });

  it.each(["confirmation", "personal move", "team move"] as const)("routes a learned %s through fresh observations", async mode => {
    const learnedId = `mx_deep${"b".repeat(32)}`;
    const level = mode === "team move" ? "team" : "personal";
    const move = mode !== "confirmation";
    const target = { file: "api.ts", symbol: "load" };
    const oldCheck: EntryCheck = move
      ? { kind: "symbol", role: "supporting", target, saw: { fingerprint: "fixture-fingerprint" }, files: { "api.ts": hash(oldCode) } }
      : { ...check(oldCode), role: "supporting" };
    const untouched: EntryCheck = { kind: "scope", role: "complete", target: { glob: "api.ts" }, saw: { count: 1 }, files: {} };
    const beforeEntry = entry(learnedId, { kind: "rule", scope: ["api.ts"], source: { type: "docs", ref: "api.ts" }, evidence: "docs",
      checks: [oldCheck, untouched] }, "Read through the checked loader.");
    const path = level === "team" ? join(root, ".mex/learned", `${learnedId}.md`) : join(home, "projects", projectId, "notes", `${learnedId}.md`);
    const before = serializeEntry(beforeEntry);
    write(path, before);
    if (level === "team") {
      git("add", ".mex");
      git("commit", "-qm", "Add the loader rule");
    }
    const at = await position(root);
    const newTarget = { ...target, file: "new-api.ts" };
    const renewed: EntryCheck = move ? {
      kind: "symbol", role: "supporting", target: newTarget, saw: { fingerprint: "fixture-fingerprint" }, files: { "new-api.ts": hash(newCode) },
    } : { ...check(newCode), role: "supporting" };
    const moveScope = { ...untouched, target: { glob: "new-api.ts" } };
    if (move) write(join(root, "new-api.ts"), newCode);
    const rewrite = { ...beforeEntry, mex: { ...beforeEntry.mex, ...(move ? { scope: ["new-api.ts"] } : {}),
      checks: move ? [renewed, moveScope] : [renewed, untouched] } };
    const item = { id: learnedId, path, level: level as "team" | "personal", status: "active", kind: "rule",
      verdict: move ? "held" as const : "changed" as const, entry_hash: hash(before) };
    const observed = { entry_id: learnedId, verdict: item.verdict,
      checks: [{ index: 0, kind: oldCheck.kind, role: oldCheck.role, status: move ? "pass" as const : "fail" as const }],
      inputs: { "api.ts": hash(newCode) } };
    const report: NativeReport = { ok: true, stored: false, items: [item], results: [observed], problems: [] };
    const judgement: Judgement = { version: 1, id: learnedId, inputs_hash: hash(before), checkout: root, position: at,
      entry_hash: hash(before), files: [{ path: "api.ts", hash: hash(newCode) }],
      checks_hash: hash(JSON.stringify({ verdict: item.verdict, checks: observed.checks, inputs: observed.inputs })),
      result: move ? "rewritten" : "still-true", at: new Date().toISOString(), label: "checked by model", model: "fixture", rewrite };
    const queued = enqueueJob(writer, { kind: "judge", projectId, params: {} }).job;
    writer.db.prepare("UPDATE jobs SET state='running',owner='fixture' WHERE id=?").run(queued.id);
    const job = writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(queued.id) as unknown as JobRow;
    stageFixes(writer, job, [judgement], [{ item, entry: beforeEntry, content: before, files: ["api.ts"], checks: observed.checks, spare: false, distance: 0 }],
      { checkout: root, agent: "claude", near: ["api.ts"] }, "session", move ? new Map([[learnedId, [0, 1]]]) : undefined);
    if (level === "team") {
      write(join(writer.location.directory, "judge-edits", `${shortHash(root)}.json`), JSON.stringify({
        version: 1, project_id: projectId, checkout: root, agent: "claude-code", session_id: "session", position: at,
        edits: [{ path: "api.ts", before: hash(oldCode), after: hash(newCode) }],
      }));
    }
    const observe: ObserveChecks = checks => checks.map(c => ({ check: c.kind === "scope" ? moveScope : renewed }));
    const result = await routeFixes(writer, job, report, observe);
    if (level === "team") {
      expect(result).toEqual({ waiting: true, gaps: false });
      expect(readFileSync(path, "utf8")).toBe(before);
      const notice = writer.db.prepare("SELECT text FROM notices WHERE kind LIKE 'judge-preview.%'").get();
      expect(JSON.parse(notice!.text as string).text).toContain("new-api.ts");
      expect(JSON.parse(notice!.text as string).text).toContain("symbol moved");
    } else {
      expect(result).toEqual({ waiting: false, gaps: false });
      const after = parseEntry(readFileSync(path, "utf8"));
      expect(after.mex.checks).toEqual(move ? [renewed, moveScope] : [renewed, untouched]);
      expect(after.mex.scope).toEqual(move ? ["new-api.ts"] : ["api.ts"]);
      expect(after.text).toBe(beforeEntry.text);
      expect(after.mex.source).toEqual(beforeEntry.mex.source);
    }
  });

  it.each([
    ["personal", "allows one"], ["personal", "drops the ban"], ["team", "allows one"], ["personal", "keeps the ban"],
  ] as const)("never lets a judged rewrite loosen a %s rule on its own: it %s", async (level, change) => {
    const ruleId = `mx_layer${"c".repeat(32)}`, clean = "export const TAX = 0.2;\n", violating = 'import { m } from "../web/m.js";\nexport const TAX = 0.2;\n';
    write(join(root, "core/price.js"), clean); write(join(root, "web/m.js"), "export const m = 1;\n");
    git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-qm", "layers");
    const ban: EntryCheck = { kind: "relation", role: "complete", target: { query: "imports", from: "core/**", to: "web/**" }, saw: { count: 0 }, files: {} };
    const support = (text: string): EntryCheck => ({ kind: "source", role: "supporting", target: { file: "core/price.js" }, saw: { hash: hash(text) }, files: { "core/price.js": hash(text) } });
    const beforeEntry = entry(ruleId, { kind: "rule", scope: ["core/**"], source: { type: "mined", ref: "core/**", label: "mined from code" }, evidence: "mined",
      one_line: "`core` never imports `web`.", checks: [ban, support(clean)] }, "`core` never imports `web`.");
    const path = level === "team" ? join(root, ".mex/learned", `${ruleId}.md`) : join(home, "projects", projectId, "notes", `${ruleId}.md`);
    const before = serializeEntry(beforeEntry);
    write(path, before);
    if (level === "team") { git("add", ".mex"); git("-c", "commit.gpgsign=false", "commit", "-qm", "rule"); }
    write(join(root, "core/price.js"), violating);
    const at = await position(root);
    const checks = change === "allows one" ? [{ ...ban, saw: { count: 1 } } as EntryCheck, support(violating)] : change === "drops the ban" ? [support(violating)] : [ban, support(violating)];
    const rewrite = { ...beforeEntry, text: "`core` imports `web` in one place.", mex: { ...beforeEntry.mex, one_line: change === "keeps the ban" ? "`core` never imports `web`; prices stay in core." : "`core` imports `web` in one place.", checks } };
    const item = { id: ruleId, path, level, status: "active" as const, kind: "rule", verdict: "broken" as const, entry_hash: hash(before) };
    const observed = { entry_id: ruleId, verdict: item.verdict, checks: [{ index: 0, kind: "relation", role: "complete" as const, status: "fail" as const, now: 1 },
      { index: 1, kind: "source", role: "supporting" as const, status: "fail" as const }], inputs: { "core/price.js": hash(violating) } };
    const report: NativeReport = { ok: true, stored: false, items: [item], results: [observed], problems: [] };
    const judgement: Judgement = { version: 1, id: ruleId, inputs_hash: hash(before), checkout: root, position: at, entry_hash: hash(before),
      checks_hash: hash(JSON.stringify({ verdict: item.verdict, checks: observed.checks, inputs: observed.inputs })), files: [{ path: "core/price.js", hash: hash(violating) }],
      result: "rewritten", label: "checked by model", model: "fixture-cheap", at: new Date().toISOString(), rewrite };
    const queued = enqueueJob(writer, { kind: "judge", projectId, params: {} }).job;
    writer.db.prepare("UPDATE jobs SET state='running',owner='fixture' WHERE id=?").run(queued.id);
    const job = writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(queued.id) as unknown as JobRow;
    stageFixes(writer, job, [judgement], [{ item, entry: beforeEntry, content: before, files: ["core/price.js"], checks: observed.checks, spare: false, distance: 0 } as Candidate],
      { checkout: root, agent: "claude", near: ["core/price.js"] }, "session");
    // The editing session made the change and saw the preview: only the loosening itself may stop the update.
    write(join(writer.location.directory, "judge-edits", `${shortHash(root)}.json`), JSON.stringify({ version: 1, project_id: projectId, checkout: root, agent: "claude-code",
      session_id: "session", position: at, edits: [{ path: "core/price.js", before: hash(clean), after: hash(violating) }] }));
    const echo: ObserveChecks = requested => requested.map(c => ({ check: { files: {}, ...c } as EntryCheck }));
    await routeFixes(writer, job, report, echo);
    const preview = writer.db.prepare("SELECT id FROM notices WHERE kind LIKE 'judge-preview.%'").get() as { id: string } | undefined;
    if (preview) { hooks.prepare("INSERT OR REPLACE INTO notices_shown VALUES(?,?,?)").run(preview.id, "session", new Date().toISOString()); await routeFixes(writer, job, report, echo); }
    const reviews = writer.db.prepare("SELECT reason FROM review").all() as Array<{ reason: string }>;
    if (change === "keeps the ban") {
      expect(reviews).toEqual([]);
      expect(parseEntry(readFileSync(path, "utf8")).mex.checks[0]).toEqual(ban);
      expect(readFileSync(path, "utf8")).not.toBe(before);
    } else {
      expect(readFileSync(path, "utf8")).toBe(before);
      expect(reviews).toEqual([{ reason: expect.stringContaining("would loosen this rule") }]);
    }
  });

  it("shows the exact team diff before changing tracked bytes, then updates this working tree once", async () => {
    const f = await staged(); f.proof();
    expect(await route(writer, f.job, f.report)).toEqual({ waiting: true, gaps: false });
    expect(readFileSync(f.path, "utf8")).toBe(f.before); expect(f.reviews()).toHaveLength(0);
    const notice = JSON.parse(f.preview()!.text); expect(notice.text).toContain("-The API uses the old behavior."); expect(notice.text).toContain("+The API uses the new behavior.");
    expect(fixPreviewReady(writer, f.job)).toBe(false); f.acknowledge(); expect(fixPreviewReady(writer, f.job)).toBe(true);
    expect(await route(writer, f.job, f.report)).toEqual({ waiting: false, gaps: false });
    expect(readFileSync(f.path, "utf8")).toBe(f.after); expect(git("status", "--porcelain")).toContain("M .mex/learned/");
    expect(f.after).not.toMatch(/producer:|model:/u);
    expect(writer.db.prepare("SELECT text FROM notices WHERE kind LIKE 'judge-updated.%'").get()!.text).toContain("same PR");
    await route(writer, f.job, f.report); expect(f.reviews()).toHaveLength(0);
  });
  it("never rewrites a person's personal note; the judge's wording waits in Review", async () => {
    const f = await staged("personal"); expect(await route(writer, f.job, f.report)).toEqual({ waiting: false, gaps: false });
    expect(readFileSync(f.path, "utf8")).toBe(f.before); expect(git("status", "--porcelain")).toBe("M api.ts"); expect(f.preview()).toBeUndefined();
    expect(f.reviews()).toHaveLength(1);
  });
  it.each(["missing", "other-session", "other-checkout", "other-host", "unpaired", "wrong-before", "wrong-after", "wrong-head"])("keeps a team fix in Review with %s ownership", async what => {
    const f = await staged();
    if (what !== "missing") f.proof(what === "other-session" ? { session_id: "other" } : what === "other-checkout" ? { checkout: `${root}-other` } : what === "other-host" ? { agent: "codex" }
      : what === "unpaired" ? { pending: { tool: hash("tool"), files: [] } } : what === "wrong-head" ? { position: { branch: "refs/heads/work", head: "0".repeat(40) } }
      : { edits: [{ path: "api.ts", before: hash(what === "wrong-before" ? "pulled stale code\n" : oldCode), after: hash(what === "wrong-after" ? "another edit\n" : newCode) }] });
    expect(await route(writer, f.job, f.report)).toEqual({ waiting: false, gaps: true });
    expect(readFileSync(f.path, "utf8")).toBe(f.before); expect(f.reviews()).toHaveLength(1); expect(f.preview()).toBeUndefined();
    await route(writer, f.job, f.report); expect(f.reviews()).toHaveLength(1);
    const row = f.reviews()[0]!; expect(row.reason).toContain("checked by model");
    expect(JSON.parse(writer.setting(projectId, row.id as string)!).judgement.rewrite.text).toContain("new behavior");
  });
  it.each(["branch", "head", "source", "entry", "checks", "pending-rule-proof", "ownership", "retired", "consent", "cancelled", "other-receipt", "fix-branch"])("re-proves %s after showing a preview", async what => {
    const f = await staged(); f.proof(); await route(writer, f.job, f.report); f.acknowledge(what === "other-receipt" ? "other-session" : "session");
    if (what === "branch") git("switch", "-c", "unrelated");
    if (what === "head") git("-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "new head");
    if (what === "source") write(join(root, "api.ts"), "changed again\n");
    if (what === "entry") write(f.path, f.before+"Someone edited this.\n");
    if (what === "checks") f.report.results![0]!.checks[0]!.now = "new index observation";
    if (what === "pending-rule-proof") f.report.items![0]!.rule_evidence_pending=true;
    if (what === "ownership") f.proof({ session_id: "other-session" });
    if (what === "retired") writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(projectId, `knowledge.retired.${id}`, "{}");
    if (what === "consent") writer.db.prepare("UPDATE checkouts SET state='off' WHERE path=?").run(root);
    if (what === "cancelled") writer.db.prepare("UPDATE jobs SET request='cancel' WHERE id=?").run(f.job.id);
    if (what === "fix-branch") git("branch", `mex/fix-${id}`);
    await route(writer, f.job, f.report);
    expect(readFileSync(f.path, "utf8")).toBe(what === "entry" ? f.before+"Someone edited this.\n" : f.before);
    if (["consent", "cancelled", "other-receipt", "retired"].includes(what)) expect(f.reviews()).toHaveLength(0); else expect(f.reviews()).toHaveLength(1);
  });
  it.each(["local", "remote", "nested-remote"])("checks existing %s fix branches before any personal or team fix", async where => {
    const f = await staged("personal");
    git("update-ref", where === "local" ? `refs/heads/mex/fix-${id}` : `refs/remotes/${where === "nested-remote" ? "team/origin" : "origin"}/mex/fix-${id}`, "HEAD");
    expect(await existingFixBranch(root, id)).toContain(`/mex/fix-${id}`);
    await route(writer, f.job, f.report); expect(readFileSync(f.path, "utf8")).toBe(f.before); expect(f.reviews()).toHaveLength(1);
  });
  it("puts cannot-tell in Review and never edits an entry", async () => {
    const f = await staged("personal", "cannot-tell"); await route(writer, f.job, f.report);
    expect(f.reviews()).toHaveLength(1); expect(readFileSync(f.path, "utf8")).toBe(f.before);
  });
  it("moves an undelivered preview to Review after its bounded wait", async () => {
    const f = await staged(); f.proof(); await route(writer, f.job, f.report);
    const key = writer.db.prepare("SELECT key,value FROM settings WHERE key LIKE 'judge.fix.%'").get()!;
    writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?").run(JSON.stringify({ ...JSON.parse(key.value as string), previewAt: new Date(Date.now() - 301_000).toISOString() }), projectId, key.key!);
    expect(await route(writer, f.job, f.report)).toEqual({ waiting: false, gaps: true });
    expect(f.reviews()).toHaveLength(1); expect(f.preview()).toBeUndefined(); expect(readFileSync(f.path, "utf8")).toBe(f.before);
  });
  it("refuses a receipted diff when repository write-gate context changes", async () => {
    const f = await staged(); f.proof();
    const key = writer.db.prepare("SELECT key,value FROM settings WHERE key LIKE 'judge.fix.%'").get()!;
    const fix = JSON.parse(key.value as string); fix.judgement.rewrite.text += " Run `npm test`.";
    writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?").run(JSON.stringify(fix), projectId, key.key!);
    write(join(root, "package.json"), '{"scripts":{"test":"echo fixture"}}');
    expect((await route(writer, f.job, f.report)).waiting).toBe(true); f.acknowledge();
    write(join(root, "package.json"), '{"scripts":{}}');
    await route(writer, f.job, f.report);
    expect(f.reviews()).toHaveLength(1); expect(readFileSync(f.path, "utf8")).toBe(f.before);
  });
  it("recovers exact after-bytes left by a crash without applying twice", async () => {
    const f = await staged("personal"); write(f.path, f.after); await route(writer, f.job, f.report);
    expect(f.reviews()).toHaveLength(0); expect(parseEntry(readFileSync(f.path, "utf8")).text).toContain("new behavior");
  });
  it("requires ownership for every evaluator input, including reads absent from authored baselines", async () => {
    const f = await staged(); f.proof();
    write(join(root, "other.ts"), "a pulled dependency\n");
    const observation = f.report.results![0]!;
    observation.inputs!["other.ts"] = hash("a pulled dependency\n");
    const key = writer.db.prepare("SELECT key,value FROM settings WHERE key LIKE 'judge.fix.%'").get()!;
    const fix = JSON.parse(key.value as string);
    fix.judgement.checks_hash = hash(JSON.stringify({ verdict: "broken", checks: observation.checks, inputs: observation.inputs }));
    fix.judgement.files.push({ path: "other.ts", hash: hash("a pulled dependency\n") });
    writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?").run(JSON.stringify(fix), projectId, key.key!);
    expect(await route(writer, f.job, f.report)).toEqual({ waiting: false, gaps: true });
    expect(f.reviews()).toHaveLength(1); expect(f.preview()).toBeUndefined(); expect(readFileSync(f.path, "utf8")).toBe(f.before);
  });
  it.each(["record", "mirror"])("honors a session pause in the %s after its preview was shown", async where => {
    const f = await staged(); f.proof(); await route(writer, f.job, f.report); f.acknowledge();
    if (where === "record") hooks.prepare("UPDATE sessions SET paused=1 WHERE session_id='session'").run();
    else write(join(writer.location.directory, "hook-paused", shortHash("claude-code\0session")), "");
    expect((await route(writer, f.job, f.report)).waiting).toBe(true);
    expect(fixPreviewReady(writer, f.job)).toBe(false);
    expect(readFileSync(f.path, "utf8")).toBe(f.before);
  });
  it("removes dead notice hints before admitting a new preview", async () => {
    const f = await staged(); f.proof();
    const marker = join(writer.location.directory, "judge-notices", `${judgeActor(root, "claude", "session")}.json`);
    const dead = Array.from({ length: 16 }, (_, i) => `judge.fix.${i.toString(16).padStart(24, "0")}.preview`);
    write(marker, JSON.stringify(dead));
    await route(writer, f.job, f.report);
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual([f.preview()!.id]);
  });
  it("admits a required preview when old live status lines fill the hints", async () => {
    const f = await staged(); f.proof();
    const actor = judgeActor(root, "claude", "session");
    const marker = join(writer.location.directory, "judge-notices", `${actor}.json`);
    const statuses = Array.from({ length: 16 }, (_, i) => `judge.fix.${i.toString(16).padStart(24, "0")}.updated`);
    for (const status of statuses) writer.db.prepare("INSERT INTO notices VALUES(?,?,?,?)").run(status, `judge-updated.${actor}`, "{}", new Date().toISOString());
    write(marker, JSON.stringify(statuses));
    await route(writer, f.job, f.report);
    const hints = JSON.parse(readFileSync(marker, "utf8"));
    expect(hints).toHaveLength(16); expect(hints).toContain(f.preview()!.id);
  });
  it("protects publication from a concurrent Git branch switch", async () => {
    const f = await staged(); f.proof(); await route(writer, f.job, f.report); f.acknowledge();
    const apply = teamWrites.applyTeamWrite;
    let switched = false;
    vi.spyOn(teamWrites, "applyTeamWrite").mockImplementationOnce((...args) => {
      try { git("switch", "-c", "unrelated"); switched = true; } catch { /* publication owns Git's HEAD lock */ }
      return apply(...args);
    });
    await route(writer, f.job, f.report);
    expect(switched).toBe(false); expect(git("branch", "--show-current")).toBe("work");
    expect(readFileSync(f.path, "utf8")).toBe(f.after);
  });
  it("re-proves edit ownership after preparing the exact write", async () => {
    const f = await staged(); f.proof(); await route(writer, f.job, f.report); f.acknowledge();
    const prepare = teamWrites.prepareTeamWrite;
    vi.spyOn(teamWrites, "prepareTeamWrite").mockImplementationOnce((...args) => {
      const preview = prepare(...args); f.proof({ session_id: "another session" }); return preview;
    });
    await route(writer, f.job, f.report);
    expect(readFileSync(f.path, "utf8")).toBe(f.before); expect(f.reviews()).toHaveLength(1);
  });
});
