import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crossSpawn from "cross-spawn";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openRecord, type RecordWriter } from "../../record/index.js";
import { enqueueJob, registerJobKind, runOneBatch, requeueReadyJobs, requestJob, type JobRow } from "../../record/jobs.js";
import { runModel, ModelRunError, ModelWaitError, type ModelRequest, type ModelResult } from "../../model-runner/index.js";
import { enqueueModelBatch, claimModelBatch, settleModelBatch } from "../../model-runner/budget-queue.js";
import { REFERENCE_BATCH } from "../../model-runner/budget-prices.js";
import { parseEntry, serializeEntry, type EntryCheck, type KnowledgeEntry } from "../../knowledge/entry.js";
import { reportHoldKey } from "../../knowledge/upkeep.js";
import { entry } from "../../knowledge/__tests__/fixtures.js";
import type { NativeReport } from "../../knowledge/check.js";
import { createJudgeKind, judgeCandidates, readJudgement, type JudgeDependencies } from "../job.js";
import { JudgementSchema } from "../result.js";
import { entryFiles, hash, nextBatch, position, uncommittedRules, type Candidate } from "../evidence.js";
import { realPath, shortHash } from "../../record/project.js";

let base: string, root: string, home: string, writer: RecordWriter, projectId: string;
let report: NativeReport, calls: ModelRequest[], deps: JudgeDependencies;
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
const row = (id: string) => writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as unknown as JobRow;
const source = (path: string, value: string) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), value); };
const usage = { input: 100, cache_write: 0, cache_read: 0, output: 20, model: "test", estimated: false };
function answer(request: ModelRequest, result: "still-true" | "cannot-tell" = "still-true"): ModelResult {
  const snapshot = JSON.parse(request.prompt.split("Evidence follows as JSON:\n")[1]!);
  return { text: JSON.stringify({ results: snapshot.entries.map((e: { id: string }) => ({ id: e.id, result })) }), selectedModel: "test-cheap", usage };
}
function add(id: string, path = "src/api.ts", verdict: "changed" | "broken" | "held" = "changed", role: "complete" | "supporting" = "supporting") {
  const check: EntryCheck = { kind: "source", role, target: { file: path }, saw: { hash: hash("old\n") }, files: { [path]: hash("old\n") } };
  const value = entry(id, { kind: "fact", checks: [check], one_line: `${path} uses the old behavior.` }, `${path} uses the old behavior.`);
  const file = join(root, ".mex/learned", `${id}.md`);
  writeFileSync(file, serializeEntry(value));
  report.items!.push({ id, path: file, level: "team", status: "active", kind: "fact", verdict });
  report.results!.push({ entry_id: id, verdict, checks: [{ index: 0, kind: "source", role, status: verdict === "broken" ? "fail" : "pass" }] });
  return file;
}
function queue(near = ["src/api.ts"], sessionId?: string) {
  registerJobKind(createJudgeKind(deps));
  return enqueueJob(writer, { kind: "judge", projectId, params: { checkout: root, agent: "claude", near, ...(sessionId ? { sessionId } : {}) } }).job.id;
}
function evaluated(): NativeReport {
  const current = structuredClone(report);
  for (const item of current.items ?? []) {
    const text = readFileSync(item.path, "utf8"), entry = parseEntry(text);
    item.entry_hash = hash(text);
    const result = current.results!.find(result => result.entry_id === item.id)!;
    result.inputs = Object.fromEntries(entryFiles(entry).map(path => [path,
      existsSync(join(root, path)) ? hash(readFileSync(join(root, path), "utf8")) : "missing"]));
  }
  return current;
}
function markEdit(notBefore = Date.now() + 30_000) {
  const directory = join(writer.location.directory, "judge-pending"); mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${shortHash(root)}.json`), JSON.stringify({ version: 1, project_id: projectId, checkout: root, agent: "claude-code", reason: "edit", generation: "2", near: ["src/api.ts"], not_before: notBefore }));
}
async function run(id: string) { await runOneBatch(writer, "test", { only: new Set([id]) }); }
async function finish(id: string) {
  for (let n = 0; n < 12 && row(id).state === "queued"; n++) await run(id);
  return row(id);
}
beforeEach(() => {
  base = realPath(mkdtempSync(join(tmpdir(), "mex-judge-")));
  root = join(base, "repo"); home = join(base, "home"); mkdirSync(root);
  git("init", "-q", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  source("src/api.ts", "old\n"); git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-qm", "baseline");
  source("src/api.ts", "new\ncaller also changed\n");
  mkdirSync(join(root, ".mex/learned"), { recursive: true });
  vi.stubEnv("MEX_HOME", home);
  writer = openRecord({ home, projectPath: root, isNetwork: () => false });
  projectId = writer.checkout(root)!.project_id;
  report = { ok: true, stored: false, items: [], results: [], problems: [] };
  calls = [];
  deps = {
    evaluate: vi.fn(async () => evaluated()), recordChecks: vi.fn(async () => undefined),
    model: vi.fn(async request => { calls.push(request); return answer(request); }),
  };
});
afterEach(() => { writer.close(); vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }); });

describe("judge job and queue", () => {
  it("leaves bounded but unproved rule evidence as a gap without a model call",async()=>{
    add("mx_pending0");report.items![0]!.rule_evidence=["Rule may have changed"];
    report.items![0]!.rule_evidence_pending=true;
    const id=queue();expect((await finish(id)).state).toBe("done with gaps");
    expect(calls).toHaveLength(0);expect(readJudgement(writer,projectId,root,"mx_pending0")).toBeUndefined();
  });
  it.each(["before", "during"])("honors a session pause %s a model call", async when => {
    add("mx_paused0");
    const hooks = new DatabaseSync(writer.location.hooks);
    try {
      hooks.exec("CREATE TABLE sessions(session_id TEXT,agent TEXT,paused INTEGER); CREATE TABLE epoch_files(path TEXT,project_id TEXT,checkout TEXT,session_id TEXT,epoch INTEGER); PRAGMA user_version=6");
      hooks.prepare("INSERT INTO sessions VALUES('editing','claude-code',?)").run(when === "before" ? 1 : 0);
      if (when === "during") deps.model = vi.fn(async request => { hooks.exec("UPDATE sessions SET paused=1"); return answer(request); });
      const id = queue(["src/api.ts"], "editing"); await run(id);
      expect(deps.model).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
      expect(readJudgement(writer, projectId, root, "mx_paused0")).toBeUndefined();
      await run(id); expect(row(id).state).toBe("waiting");
      expect(row(id).reason).toBe("The judge is paused for this session.");
      hooks.exec("UPDATE sessions SET paused=0");
      deps.model = vi.fn(async request => answer(request)); registerJobKind(createJudgeKind(deps));
      requestJob(writer, id, "resume");
      expect((await finish(id)).state).toBe("done"); expect(deps.model).toHaveBeenCalledTimes(1);
    } finally { hooks.close(); }
  });
  it("waits when the selected model command cannot start", async () => {
    add("mx_launch0");
    deps.model = vi.fn(async () => { throw new ModelRunError("launch", "claude"); });
    const id = queue();
    await run(id);
    expect(row(id)).toMatchObject({ state: "waiting", failures: 0, reason: "The model command could not start." });
    expect(requeueReadyJobs(writer)).toBe(0);
    expect(deps.model).toHaveBeenCalledTimes(1);
  });
  it("keeps legacy evidence without a file out of the changed source's file baselines", async () => {
    const file = add("mx_legacy01"), value = parseEntry(readFileSync(file, "utf8"));
    value.mex.checks.push({ kind: "legacy-grounding", role: "supporting", target: { node: "function:deadbeef" },
      saw: { fingerprint: "mh:1:abcd" }, files: {} });
    writeFileSync(file, serializeEntry(value));
    report.results![0]!.checks.push({ index: 1, kind: "legacy-grounding", role: "supporting", status: "floor" });
    const before = readFileSync(file, "utf8"), id = queue();
    expect((await finish(id)).state).toBe("done");
    expect(calls).toHaveLength(1);
    const snapshot = JSON.parse(calls[0]!.prompt.split("Evidence follows as JSON:\n")[1]!);
    expect(snapshot.files).toEqual([expect.objectContaining({ path: "src/api.ts",
      baselines: [expect.objectContaining({ hash: hash("old\n") })] })]);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("keeps the original branch binding when the first model batch waits above the cap", async () => {
    add("mx_first00"); deps.model = vi.fn(async () => { throw new ModelWaitError("cap"); });
    const id = queue(); await run(id); expect(row(id).state).toBe("waiting");
    git("switch", "-c", "other-branch");
    requestJob(writer, id, "resume");
    deps.model = vi.fn(async request => answer(request)); registerJobKind(createJudgeKind(deps));
    expect((await finish(id)).state).toBe("done with gaps"); expect(deps.model).not.toHaveBeenCalled();
  });
  it("holds an already queued job when a new edit resets idle, then releases it on Stop", async () => {
    add("mx_idle000"); const id = queue(); markEdit();
    await run(id);
    expect(row(id)).toMatchObject({ state: "waiting", results: 0 });
    expect(deps.model).not.toHaveBeenCalled(); expect(requeueReadyJobs(writer)).toBe(0);
    markEdit(0); expect(requeueReadyJobs(writer)).toBe(1);
    await finish(id); expect(deps.model).toHaveBeenCalledTimes(1);
  });
  it("rechecks idle after asynchronous evidence collection", async () => {
    add("mx_idle001");
    deps.evaluate = vi.fn(async () => { const result = evaluated(); markEdit(); return result; });
    const id = queue(); await run(id);
    expect(row(id).state).toBe("waiting"); expect(deps.model).not.toHaveBeenCalled();
  });
  it.each(["entry", "source"])("retries when %s changes between evaluation and evidence", async what => {
    const file = add("mx_eval000");
    deps.evaluate = vi.fn(async () => {
      const result = evaluated();
      if (what === "source") source("src/api.ts", "newer code\n");
      else writeFileSync(file, readFileSync(file, "utf8").replace("old behavior", "newer behavior"));
      return result;
    });
    const id = queue(); await run(id);
    expect(deps.model).not.toHaveBeenCalled(); expect(row(id)).toMatchObject({ state: "queued", results: 0 });
  });
  it.each(['const password = "example-placeholder-value";\n', '{"password":"example-placeholder-value"}\n'])("withholds raw source credentials before prompt serialization", async secret => {
    source("src/api.ts", secret); add("mx_secret0"); const id = queue();
    expect((await finish(id)).state).toBe("done with gaps"); expect(deps.model).not.toHaveBeenCalled();
  });
  it("does not let a model certify an entry that complete checks prove broken", async () => {
    add("mx_proven0", "src/api.ts", "broken", "complete"); const id = queue();
    await finish(id); expect(readJudgement(writer, projectId, root, "mx_proven0")?.result).toBe("cannot-tell");
  });
  it("does not spend on a locally retired entry or an unavailable Git identity", async () => {
    add("mx_retired"); writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(projectId, "knowledge.retired.mx_retired", "{}");
    await finish(queue()); expect(deps.model).not.toHaveBeenCalled();
    writer.db.prepare("DELETE FROM settings WHERE key='knowledge.retired.mx_retired'").run();
    vi.stubEnv("PATH", ""); const id = queue(); await run(id);
    expect(row(id).state).toBe("waiting"); expect(deps.model).not.toHaveBeenCalled();
  });
  it("hides cached results immediately after retirement and refuses an in-flight retired entry", async () => {
    add("mx_retired"); await finish(queue());
    expect(readJudgement(writer, projectId, root, "mx_retired")).toBeDefined();
    writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(projectId, "knowledge.retired.mx_retired", "{}");
    expect(readJudgement(writer, projectId, root, "mx_retired")).toBeUndefined();
    writer.db.prepare("DELETE FROM settings WHERE key='knowledge.retired.mx_retired'").run();
    source("src/api.ts", "after earlier judgment\n");
    deps.model = vi.fn(async request => {
      writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(projectId, "knowledge.retired.mx_retired", "{}");
      return answer(request);
    });
    const id = queue(); await run(id); expect(row(id).results).toBe(0);
  });
  it("does not reuse a judgment when evaluator observations change without a new file hash", async () => {
    add("mx_checks0"); await finish(queue());
    report.results![0]!.checks[0]!.now = 10;
    await finish(queue()); expect(deps.model).toHaveBeenCalledTimes(2);
  });
  it("discards a reply when an index-backed observation changes during the call", async () => {
    add("mx_index00");
    deps.model = vi.fn(async request => { report.results![0]!.checks[0]!.now = 12; return answer(request); });
    const id = queue(); await run(id);
    expect(row(id).results).toBe(0); expect(readJudgement(writer, projectId, root, "mx_index00")).toBeUndefined();
  });
  it("withholds a conflicted claim without buying another confirmation", async () => {
    add("mx_clash00");
    report.items![0]!.conflict = "repository instructions withdraw this guidance in AGENTS.md";
    await finish(queue());
    expect(deps.model).not.toHaveBeenCalled();
  });
  it("skips spare work for an unchanged pinned Setup command only", () => {
    const path = add("mx_setupabcdef", "package.json", "held", "complete");
    source("package.json", JSON.stringify({ scripts: { test: "vitest" }, version: "2" }));
    const check: EntryCheck = { kind: "command", role: "complete", target: { file: "package.json", pointer: "/scripts/test",
      run: "npm run test", checkScript: true }, saw: { exists: true, hash: hash("vitest") }, files: { "package.json": hash("old") } };
    writeFileSync(path, serializeEntry(entry("mx_setupabcdef", { kind: "recipe", checks: [check], one_line: "Test with npm run test.",
      source: { type: "config", ref: "package.json", producer: "setup-recipe" } }, "Test with npm run test.")));
    report.items![0]!.kind = "recipe";
    report.results![0]!.checks[0]!.kind = "command";
    const pending = () => judgeCandidates(evaluated(), { checkout: root, agent: "claude", near: [] }, home, projectId, writer);
    expect(pending()).toHaveLength(0);
    report.items![0]!.verdict = "changed";
    report.results![0]!.checks[0]!.status = "fail";
    expect(pending()).toHaveLength(1);
  });
  describe("a generated CI procedure after an unrelated workflow edit", () => {
    const id = `mx_fact${"a".repeat(32)}`, file = ".github/workflows/ci.yml", run = "npm run test";
    const workflow = `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n`;
    const manifest = JSON.stringify({ name: "demo", scripts: { test: "vitest run" } });
    function addCi(change: (value: KnowledgeEntry) => void = () => {}) {
      source("package.json", manifest);
      source(file, `${workflow}  docs:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo docs\n`);
      const files = { [file]: hash(workflow) }, text = `CI runs \`${run}\` on push (\`${file}\`).`;
      const value = entry(id, { kind: "procedure", evidence: "mined", source: { type: "ci", ref: file, producer: "code-facts" }, one_line: text, checks: [
        { kind: "key", role: "complete", target: { file, pointer: "/on" }, saw: { value: "push" }, files },
        { kind: "command", role: "supporting", target: { run, file: "package.json", pointer: "/scripts/test", checkScript: true },
          saw: { exists: true, hash: hash("vitest run") }, files: { "package.json": hash(manifest) } },
        { kind: "key", role: "supporting", target: { file: "package.json", pointer: "/name" }, saw: { value: "demo" }, files: { "package.json": hash(manifest) } },
        { kind: "command", role: "complete", target: { run, file, pointer: "/jobs/test/steps/0/run", checkScript: true },
          saw: { exists: true, hash: hash(run) }, files },
      ] }, text);
      change(value);
      const path = join(root, ".mex/learned", `${id}.md`);
      writeFileSync(path, serializeEntry(value));
      report.items!.push({ id, path, level: "team", status: "active", kind: "procedure", verdict: "held" });
      report.results!.push({ entry_id: id, verdict: "held", checks: value.mex.checks.map(({ kind, role }, index) => ({ index, kind, role, status: "pass" as const })) });
      return path;
    }
    const selected = () => judgeCandidates(evaluated(), { checkout: root, agent: "claude", near: [] }, home, projectId, writer).map(c => c.item.id);

    it.each(["local", "shared"])("leaves the proven %s entry alone without a model call", async copy => {
      const path = addCi(value => { if (copy === "shared") delete value.mex.source.producer; }), before = readFileSync(path, "utf8");
      expect(selected()).toEqual([]);
      expect((await finish(queue([file]))).state).toBe("done");
      expect(deps.model).not.toHaveBeenCalled();
      expect(readFileSync(path, "utf8")).toBe(before);
    });
    it("accepts a definition that can only be checked for existence beside its pinned step", () => {
      addCi(value => {
        value.mex.checks[1] = { kind: "command", role: "supporting", target: { run, file: "Makefile", pointer: "/test" }, saw: { exists: true }, files: {} };
      });
      expect(selected()).toEqual([]);
    });
    it.each<[string, (value: KnowledgeEntry) => void]>([
      ["no trigger check", value => { value.mex.checks.splice(0, 1); }],
      ["an unpinned step", value => {
        value.mex.checks[3] = { kind: "command", role: "complete", target: { run, file, pointer: "/jobs/test/steps/0/run" }, saw: { exists: true }, files: { [file]: hash(workflow) } };
      }],
      ["a command without its step", value => {
        const check = value.mex.checks[1]!;
        if (check.kind === "command") check.target.run = `${run}:other`;
        value.text = value.mex.one_line = `CI runs \`${run}\`. Locally, run \`${run}:other\`.`;
      }],
      ["text that its checks do not cover", value => { value.text += " Deploys wait for it."; }],
      ["a counted pattern", value => {
        value.mex.checks.push({ kind: "pattern", role: "supporting", target: { scope: file, pattern: "ubuntu" }, saw: { count: 1 }, files: {} });
      }],
      ["another producer", value => { value.mex.source.producer = "judge"; }],
    ])("still offers an entry with %s as spare work", (_name, change) => {
      addCi(change);
      expect(selected()).toEqual([id]);
    });
    it.each(["unobserved", "floor", "rule evidence", "reported"])("still offers the entry when its live proof is incomplete: %s", what => {
      const path = addCi(), { checks } = report.results![0]!;
      if (what === "unobserved") checks.pop();
      if (what === "floor") checks[1]!.status = "floor";
      if (what === "rule evidence") report.items![0]!.rule_evidence = ["Rule may have changed"];
      if (what === "reported") writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(projectId, reportHoldKey(root, id),
        JSON.stringify({ entryHash: hash(readFileSync(path, "utf8")), review: "r", at: new Date().toISOString() }));
      expect(selected()).toEqual([id]);
    });
    it("still judges a changed script", () => {
      addCi();
      report.items![0]!.verdict = "changed";
      report.results![0]!.checks[1]!.status = "fail";
      expect(selected()).toEqual([id]);
    });
  });
  it("requires one file common to every member of a batch", () => {
    const candidate = (id: string, files: string[]) => ({ item: { id }, files, spare: false }) as Candidate;
    const values = [candidate("first", ["a.ts", "b.ts"]), candidate("second", ["a.ts"]), candidate("third", ["b.ts"])];
    expect(nextBatch(values).map(c => c.item.id)).toEqual(["first", "second"]);
  });
  it("judges unresolved entries nearest first, at most five sharing a file, then complete held entries", async () => {
    source("other/a.ts", "new\n");
    add("mx_faraway", "other/a.ts");
    for (let i = 0; i < 6; i++) add(`mx_near00${i}`);
    add("mx_spare00", "src/api.ts", "held", "complete");
    const id = queue();
    expect((await finish(id)).state).toBe("done");
    const groups = calls.map(c => JSON.parse(c.prompt.split("Evidence follows as JSON:\n")[1]!).entries.map((e: { id: string }) => e.id));
    expect(groups).toEqual([["mx_near000", "mx_near001", "mx_near002", "mx_near003", "mx_near004"], ["mx_near005"], ["mx_faraway"], ["mx_spare00"]]);
    expect(calls.every(c => c.role === "maintenance" && c.setup === undefined && c.models === undefined && c.automatic && c.purpose === "judge")).toBe(true);
    expect(readJudgement(writer, projectId, root, "mx_near000")).toMatchObject({ result: "still-true", label: "checked by model", model: "test-cheap" });
  });
  it("includes the claim, check observations and all changes in the file, including the caller", async () => {
    add("mx_context"); const id = queue(); await finish(id);
    const snapshot = JSON.parse(calls[0]!.prompt.split("Evidence follows as JSON:\n")[1]!);
    expect(snapshot.entries[0].entry.text).toContain("old behavior");
    expect(snapshot.entries[0].checks_now).toHaveLength(1);
    expect(snapshot.files[0].baselines[0]).toMatchObject({ hash: hash("old\n"), commit: git("rev-parse", "HEAD") });
    expect(snapshot.files[0].baselines[0].diff).toContain("+caller also changed");
  });
  it("stores a validated rewrite locally with freshly recorded checks, leaving knowledge bytes alone", async () => {
    const file = add("mx_rewrite", "src/api.ts", "broken", "complete"); const before = readFileSync(file, "utf8");
    deps.model = vi.fn(async request => ({ ...answer(request), text: JSON.stringify({ results: [{ id: "mx_rewrite", result: "rewritten", text: "The new behavior includes the caller.", one_line: "New behavior.", checks: [{ kind: "source", role: "supporting", target: { file: "src/api.ts" } }] }] }) }));
    const current = hash(readFileSync(join(root, "src/api.ts"), "utf8"));
    deps.recordChecks = vi.fn(async (): Promise<EntryCheck[]> => [{ kind: "source", role: "supporting", target: { file: "src/api.ts" }, saw: { hash: current }, files: { "src/api.ts": current } }]);
    const id = queue(); await finish(id);
    expect(readJudgement(writer, projectId, root, "mx_rewrite")).toMatchObject({ result: "rewritten", rewrite: { text: "The new behavior includes the caller.", mex: { checks: [{ files: { "src/api.ts": current } }] } } });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(git("status", "--porcelain")).not.toContain("M .mex");
    // Upgrade from slice 1: only the judgement existed. Routing it must not
    // spend again, and still must not touch an unrelated team branch.
    writer.db.prepare("DELETE FROM settings WHERE key LIKE 'judge.fix.%' OR key LIKE 'judge.routes.%'").run();
    writer.db.exec("DELETE FROM review");
    await finish(queue());
    expect(deps.model).toHaveBeenCalledTimes(1);
    expect(writer.db.prepare("SELECT count(*) n FROM review").get()!.n).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
  it("cannot certify a rewrite whose proposed checks cannot be recorded", async () => {
    add("mx_badcheck");
    deps.model = vi.fn(async request => ({ ...answer(request), text: JSON.stringify({ results: [{ id: "mx_badcheck", result: "rewritten", text: "New fact.", one_line: "New fact.", checks: [{ kind: "value", role: "complete", target: { file: "gone.ts", symbol: "missing" } }] }] }) }));
    const id = queue(); expect((await finish(id)).state).toBe("done with gaps");
    expect(readJudgement(writer, projectId, root, "mx_badcheck")).toMatchObject({ result: "cannot-tell" });
  });
  it("skips unavailable or oversized source evidence without calling the model", async () => {
    add("mx_toobig0"); source("src/api.ts", "x".repeat(65 << 10));
    const id = queue(); expect((await finish(id)).state).toBe("done with gaps");
    expect(deps.model).not.toHaveBeenCalled();
    expect(readJudgement(writer, projectId, root, "mx_toobig0")).toBeUndefined();
  });
  it("keeps an unavailable historical baseline explicit", async () => {
    source("untracked.ts", "new uncommitted behavior\n"); add("mx_nobase0", "untracked.ts");
    const id = queue(); await finish(id);
    const snapshot = JSON.parse(calls[0]!.prompt.split("Evidence follows as JSON:\n")[1]!);
    expect(snapshot.files[0].baselines).toEqual([{ hash: hash("old\n"), commit: null, diff: null }]);
  });
  it("resumes without spending again on the same inputs, including a lost job checkpoint", async () => {
    add("mx_restart"); const id = queue(); await run(id);
    expect(calls).toHaveLength(1);
    writer.db.prepare("UPDATE jobs SET checkpoint=NULL WHERE id=?").run(id);
    await finish(id);
    writer.close(); writer = openRecord({ home, isNetwork: () => false });
    await finish(queue());
    expect(calls).toHaveLength(1);
  });
  it("rechecks altered attestations and native identity changes even with identical observations", async () => {
    add("mx_identity");
    report.results![0]!.evaluation_hash=hash("native snapshot one");
    await finish(queue());expect(calls).toHaveLength(1);
    await finish(queue());expect(calls).toHaveLength(1);
    const previous=readJudgement(writer,projectId,root,"mx_identity")!;previous.files=[];
    writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?")
      .run(JSON.stringify(previous),projectId,`judge.${shortHash(root)}.mx_identity`);
    await finish(queue());expect(calls).toHaveLength(2);
    report.results![0]!.evaluation_hash=hash("native snapshot two");
    await finish(queue());expect(calls).toHaveLength(3);
    expect(readJudgement(writer,projectId,root,"mx_identity")?.evaluation_hash).toBe(hash("native snapshot two"));
  });
  it.each(["source", "entry", "branch", "consent"])("discards a model response when %s changes in flight", async what => {
    const file = add("mx_racing0");
    deps.model = vi.fn(async request => {
      if (what === "source") source("src/api.ts", "changed again\n");
      if (what === "entry") writeFileSync(file, serializeEntry(entry("mx_racing0", { kind: "fact" }, "Different claim.")));
      if (what === "branch") git("switch", "-c", "unrelated");
      if (what === "consent") writer.db.prepare("UPDATE checkouts SET state='off' WHERE path=?").run(root);
      return answer(request);
    });
    const id = queue(); await run(id);
    expect(row(id).results).toBe(0);
    expect(readJudgement(writer, projectId, root, "mx_racing0")).toBeUndefined();
    if (what === "branch") { await run(id); expect(row(id).state).toBe("done with gaps"); }
  });
  it("waits above the real cap without launching a model or advancing the batch", async () => {
    add("mx_capped0");
    writer.db.prepare("INSERT INTO settings VALUES('own-usage','status.claude',?)").run(JSON.stringify({ agent: "claude", status: "readable" }));
    // Consume the shared allowance through its real accounting API, with no model.
    for (let i = 0; i < 7; i++) {
      const batch = enqueueModelBatch(writer, { agent: "claude", model: "opus", projectPath: root, automatic: { estimate: REFERENCE_BATCH } });
      expect(claimModelBatch(writer, batch)).toBeUndefined();
      settleModelBatch(writer, batch, { ...REFERENCE_BATCH, model: "opus", estimated: false });
    }
    const spawn = vi.fn(() => { throw new Error("The capped judge must not launch a process"); });
    deps.model = request => runModel({ ...request, __internal: { spawn: spawn as never } });
    const id = queue(); await run(id);
    expect(row(id)).toMatchObject({ state: "waiting", batch: 0, results: 0, failures: 0 });
    expect(row(id).reason).toContain("allowance is used up");
    expect(writer.db.prepare("SELECT count(*) n FROM model_batches WHERE state='running'").get()!.n).toBe(0);
    expect(requeueReadyJobs(writer)).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
  });
  it("records cannot-tell once and rejects duplicate/missing model answers without leaking response text", async () => {
    add("mx_unknown"); deps.model = vi.fn(async request => answer(request, "cannot-tell"));
    const id = queue(); expect((await finish(id)).state).toBe("done with gaps");
    await finish(queue()); expect(deps.model).toHaveBeenCalledTimes(1);
    source("src/api.ts", "later\n");
    deps.model = vi.fn(async () => ({ text: '{"results":[],"private":"not for logs"}', selectedModel: "test", usage }));
    const bad = queue(); expect((await finish(bad)).state).toBe("failed");
    expect(row(bad).reason).toBe("The judge did not return one valid answer per entry.");
  });
});

describe("a rule and an uncommitted edit", () => {
  const ruleId = "mx_layer0000", ban: EntryCheck = { kind: "relation", role: "complete", target: { query: "imports", from: "core/**", to: "web/**" }, saw: { count: 0 }, files: {} };
  const clean = "export const TAX = 0.2;\n", violating = 'import { money } from "../web/money.js";\nexport const TAX = 0.2;\nexport const show = c => money(c);\n';
  // The layer rule mined from code, kept in personal storage as setup leaves it.
  function addRule(): string {
    source("core/price.js", clean); source("web/money.js", "export const money = c => `${c}`;\n");
    git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-qm", "layers");
    const value = entry(ruleId, { kind: "rule", scope: ["core/**"], source: { type: "mined", ref: "core/**", label: "mined from code: imports go web to core" }, evidence: "mined",
      one_line: "`core` never imports `web`.", checks: [ban, { kind: "source", role: "supporting", target: { file: "core/price.js" }, saw: { hash: hash(clean) }, files: { "core/price.js": hash(clean) } }] },
    "`core` never imports `web`. Keep the dependency one-way.");
    const directory = join(home, "projects", projectId, "notes"); mkdirSync(directory, { recursive: true });
    const file = join(directory, `${ruleId}.md`); writeFileSync(file, serializeEntry(value));
    report.items!.push({ id: ruleId, path: file, level: "personal", status: "active", kind: "rule", verdict: "broken" });
    report.results!.push({ entry_id: ruleId, verdict: "broken", checks: [{ index: 0, kind: "relation", role: "complete", status: "fail", now: 1 }, { index: 1, kind: "source", role: "supporting", status: "fail" }] });
    deps.model = vi.fn(async request => { calls.push(request); return { ...answer(request), text: JSON.stringify({ results: [{ id: ruleId, result: "rewritten",
      one_line: "`core` imports `web` in one place.", text: "core/price.js imports web/money.js.", checks: [{ kind: "relation", role: "complete", target: ban.target }] }] }) }; });
    deps.recordChecks = vi.fn(async (): Promise<EntryCheck[]> => [{ ...ban, saw: { count: 1 } } as EntryCheck]);
    return file;
  }
  const stillBans = (file: string) => {
    const value = parseEntry(readFileSync(file, "utf8"));
    // What the speed bump needs: an active mined rule with its complete import check, still at zero.
    expect(value.mex).toMatchObject({ kind: "rule", status: "active", evidence: "mined", one_line: "`core` never imports `web`." });
    expect(value.mex.checks.filter(check => check.role === "complete")).toEqual([ban]);
  };

  it("leaves the rule and its checks alone while the edit that breaks it is uncommitted", async () => {
    const file = addRule(), before = readFileSync(file, "utf8");
    source("core/price.js", violating);
    const id = queue(["core/price.js"]);
    expect((await finish(id)).state).toBe("done");
    expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC").get(id)!.summary).toContain("1 rule waits until the edits near it are committed");
    expect(calls).toHaveLength(0);
    expect(readJudgement(writer, projectId, root, ruleId)).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(before); stillBans(file);
    expect(writer.db.prepare("SELECT count(*) n FROM review").get()!.n).toBe(0);
  });
  it("still protects the rule after the edit is reverted", async () => {
    const file = addRule(), before = readFileSync(file, "utf8");
    source("core/price.js", violating); await finish(queue(["core/price.js"]));
    source("core/price.js", clean);
    report.items![0]!.verdict = "held"; report.results![0]!.verdict = "held";
    report.results![0]!.checks = report.results![0]!.checks.map(check => ({ ...check, status: "pass", now: undefined }));
    await finish(queue(["core/price.js"]));
    expect(calls).toHaveLength(0);
    expect(readFileSync(file, "utf8")).toBe(before); stillBans(file);
  });
  it("reads a nested checkout's own edits, waits when Git cannot answer, and never waits on facts", async () => {
    source("app/core/a.js", "a\n"); source("core/a.js", "a\n"); git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-qm", "nested");
    const nested = join(root, "app"), at = await position(nested);
    const candidate = (kind: "rule" | "fact") => ({ item: { id: `mx_${kind}` }, files: [], entry: entry(`mx_${kind}`, { kind, scope: ["core/**"], checks: [ban] }) }) as unknown as Candidate;
    const both = [candidate("rule"), candidate("fact")];
    source("core/a.js", "outside this checkout\n");
    expect([...await uncommittedRules(nested, both, at)]).toEqual([]);
    source("app/core/new.js", "untracked\n");
    expect([...await uncommittedRules(nested, both, at)]).toEqual(["mx_rule"]);
    vi.stubEnv("PATH", "");
    expect([...await uncommittedRules(nested, both, at)]).toEqual(["mx_rule"]);
    expect([...await uncommittedRules(nested, both, { branch: null, head: null })]).toEqual([]);
  });
  it("judges the rule as before once the change is committed, and leaves the rewrite to Review", async () => {
    const file = addRule(), before = readFileSync(file, "utf8");
    source("core/price.js", violating); git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-qm", "price shows money");
    // Unrelated uncommitted work elsewhere does not hold the rule back.
    source("docs/notes.txt", "draft\n");
    await finish(queue(["core/price.js"]));
    expect(calls).toHaveLength(1);
    expect(readJudgement(writer, projectId, root, ruleId)).toMatchObject({ result: "rewritten", rewrite: { mex: { checks: [{ kind: "relation", saw: { count: 1 } }] } } });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(writer.db.prepare("SELECT count(*) n FROM review").get()!.n).toBe(1);
  });
});


describe("bounded rewrite check repair", () => {
  const rewrite = (id: string) => ({ id, result: "rewritten", one_line: "The current behavior is new.", text: "The current behavior is new.",
    checks: [{ kind: "pattern", role: "supporting", target: { scope: "src/api.ts", pattern: "new", match: "literal" } }] });
  const minted = (): EntryCheck[] => [{ kind: "source", role: "supporting", target: { file: "src/api.ts" }, saw: { hash: hash(readFileSync(join(root, "src/api.ts"), "utf8")) }, files: { "src/api.ts": hash(readFileSync(join(root, "src/api.ts"), "utf8")) } }];
  it("repairs only rejected siblings, preserves the semantic rewrite and accounts for both calls", async () => {
    add("mx_repair00"); add("mx_repair01");
    const diagnostics: unknown[] = []; deps.diagnostic = e => diagnostics.push(e);
    deps.recordChecksDetailed = vi.fn(async (_request, checks) => (checks[0] as any).kind === "pattern"
      ? { errors: [{ index: 0, reason: "The file index does not count this pattern yet" }] } : { checks: minted(), errors: [] });
    deps.model = vi.fn(async request => {
      calls.push(request);
      if (request.purpose === "judge") return { ...answer(request), text: JSON.stringify({ results: [{ id: "mx_repair00", result: "still-true" }, rewrite("mx_repair01")] }) };
      const data = JSON.parse(request.prompt.split("Evidence follows as JSON:\n")[1]!);
      expect(data.entries.map((e: any) => e.id)).toEqual(["mx_repair01"]);
      expect(request.prompt).toContain("does not count this pattern");
      return { selectedModel: "test-cheap", usage, text: JSON.stringify({ results: [{ id: "mx_repair01", checks: [{ kind: "source", role: "supporting", target: { file: "src/api.ts" } }] }] }) };
    });
    const id = queue(); await run(id);
    expect(row(id).tokens_used).toBe(240); expect(calls.map(c => c.purpose)).toEqual(["judge", "judge.check-repair"]);
    expect(calls.map(c => [c.role, c.setup, c.models])).toEqual([["maintenance", undefined, undefined], ["maintenance", undefined, undefined]]);
    expect(calls.map(c => [c.isolatedText, c.readOnlyTools])).toEqual([[true, undefined], [true, undefined]]);
    expect(readJudgement(writer, projectId, root, "mx_repair00")?.result).toBe("still-true");
    expect(readJudgement(writer, projectId, root, "mx_repair01")?.rewrite?.text).toBe("The current behavior is new.");
    expect(diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "mx_repair01", phase: "answer", model_answer: "rewritten", outcome: "cannot-tell", reason: "checks-rejected" }),
      expect.objectContaining({ id: "mx_repair01", phase: "repair", outcome: "rewritten", reason: "repaired" }),
    ]));
    await finish(id); expect(calls).toHaveLength(2);
  });
  it.each([
    ["claude", ["--model", "claude-haiku-5-5", "--effort", "high"]],
    ["codex", ["--model", "gpt-6-luna", "-c", 'model_reasoning_effort="high"']],
  ] as const)("launches %s judge and check repair on the pinned maintenance model", async (agent, pinned) => {
    add("mx_pinned00");
    deps.recordChecksDetailed = vi.fn(async (_request, checks) => (checks[0] as any).kind === "pattern"
      ? { errors: [{ index: 0, reason: "The file index does not count this pattern yet" }] } : { checks: minted(), errors: [] });
    const replies = [{ results: [rewrite("mx_pinned00")] },
      { results: [{ id: "mx_pinned00", checks: [{ kind: "source", role: "supporting", target: { file: "src/api.ts" } }] }] }];
    let launched = 0;
    const spawn = vi.fn((_command: string, _args: readonly string[], options: Parameters<typeof crossSpawn>[2]) => {
      const text = JSON.stringify(replies[launched++] ?? {});
      const events = agent === "claude"
        ? [{ type: "result", subtype: "success", result: text, usage: { input_tokens: 10, output_tokens: 3 } }]
        : [{ type: "item.completed", item: { type: "agent_message", text } }, { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 3 } }];
      const out = events.map(e => JSON.stringify(e) + "\n").join("");
      return crossSpawn(process.execPath, ["-e", `process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(${JSON.stringify(out)}));`], options);
    });
    deps.model = request => { calls.push(request); return runModel({ ...request, __internal: { spawn } }); };
    registerJobKind(createJudgeKind(deps));
    const id = enqueueJob(writer, { kind: "judge", projectId, params: { checkout: root, agent, near: ["src/api.ts"] } }).job.id;
    await finish(id);
    expect(calls.map(c => c.purpose)).toEqual(["judge", "judge.check-repair"]);
    expect(spawn).toHaveBeenCalledTimes(2);
    for (const [command, args] of spawn.mock.calls) {
      expect(command).toBe(agent);
      expect(args.filter(arg => arg === "--model")).toHaveLength(1);
      expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 4)).toEqual(pinned);
      // Both calls must reach the command line as text only: no tools and no user instructions.
      if (agent === "claude") expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual(["--tools", ""]);
      else {
        expect(args.filter(arg => arg.startsWith("model_reasoning_effort="))).toEqual([pinned[3]]);
        expect(args.slice(args.indexOf("--sandbox"), args.indexOf("--sandbox") + 2)).toEqual(["--sandbox", "read-only"]);
        expect(args).toEqual(expect.arrayContaining(["--ignore-user-config", "--ignore-rules", "shell_tool", "mcp_servers={}", 'web_search="disabled"']));
        expect(args[args.indexOf("shell_tool") - 1]).toBe("--disable");
        expect(args.some(arg => arg.startsWith("model_instructions_file="))).toBe(true);
      }
    }
    expect(readJudgement(writer, projectId, root, "mx_pinned00")).toMatchObject({ result: "rewritten", model: pinned[1] });
  });
  it.each(["source", "symbol", "pattern"])("repairs an overstrong generated %s role before minting a check", async kind => {
    const original = add("mx_rolefix0"), before = readFileSync(original, "utf8");
    const events: unknown[] = []; deps.diagnostic = e => events.push(e);
    deps.recordChecksDetailed = vi.fn(async (_request, checks) => ({ checks: minted().map(c => ({ ...c, role: (checks[0] as any).role })), errors: [] }));
    deps.model = vi.fn(async request => {
      calls.push(request);
      if (request.purpose === "judge") {
        const value = rewrite("mx_rolefix0"), target = kind === "pattern" ? { scope: "src/api.ts", pattern: "new", match: "literal" } : kind === "symbol" ? { file: "src/api.ts", symbol: "api" } : { file: "src/api.ts" };
        return { selectedModel: "test-cheap", usage, text: JSON.stringify({ results: [{ ...value, checks: [{ kind, role: "complete", target }] }] }) };
      }
      expect(request.prompt).toContain("supporting");
      return { selectedModel: "test-cheap", usage, text: JSON.stringify({ results: [{ id: "mx_rolefix0", checks: [{ kind: "source", role: "supporting", target: { file: "src/api.ts" } }] }] }) };
    });
    await finish(queue());
    expect(calls.map(c => c.purpose)).toEqual(["judge", "judge.check-repair"]);
    expect(deps.recordChecksDetailed).toHaveBeenCalledTimes(1);
    expect((deps.recordChecksDetailed as any).mock.calls[0][1][0].role).toBe("supporting");
    expect(readJudgement(writer, projectId, root, "mx_rolefix0")?.rewrite?.mex.checks[0]?.role).toBe("supporting");
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ phase: "answer", reason: "checks-rejected" })]));
    expect(readFileSync(original, "utf8")).toBe(before);
  });
  it.each(["source", "consent", "owner", "request", "idle", "checks", "retired"])("does not spend repair after %s changes", async what => {
    add("mx_repair02");
    const id = queue();
    deps.model = vi.fn(async request => { calls.push(request); return { ...answer(request), text: JSON.stringify({ results: [rewrite("mx_repair02")] }) }; });
    deps.recordChecksDetailed = vi.fn(async () => {
      if (what === "source") source("src/api.ts", "raced source\n");
      if (what === "consent") writer.db.prepare("UPDATE checkouts SET state='off' WHERE path=?").run(root);
      if (what === "owner") writer.db.prepare("UPDATE jobs SET owner='new-owner' WHERE id=?").run(id);
      if (what === "request") writer.db.prepare("UPDATE jobs SET request='pause' WHERE id=?").run(id);
      if (what === "idle") markEdit();
      if (what === "retired") writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(projectId, "knowledge.retired.mx_repair02", "true");
      if (what === "checks") report.results![0]!.checks[0]!.status = "fail";
      return { errors: [{ index: 0, reason: "Not indexed" }] };
    });
    registerJobKind(createJudgeKind(deps)); await run(id);
    expect(calls.map(c => c.purpose)).toEqual(["judge"]);
    if (what !== "idle") expect(readJudgement(writer, projectId, root, "mx_repair02")).toBeUndefined();
  });
  it.each(["rejected", "invalid", "denied"])("stops after one %s repair without semantic retries", async mode => {
    add("mx_repair03");
    deps.model = vi.fn(async request => {
      calls.push(request);
      if (request.purpose === "judge") return { ...answer(request), text: JSON.stringify({ results: [rewrite("mx_repair03")] }) };
      if (mode === "denied") throw new ModelWaitError("cap");
      return { selectedModel: "test-cheap", usage, text: JSON.stringify({ results: [{ id: "mx_repair03", ...(mode === "invalid" ? { text: "changed claim" } : {}), checks: [{ kind: "source", role: "supporting", target: { file: "src/api.ts" } }] }] }) };
    });
    const id = queue(); expect((await finish(id)).state).toBe("done with gaps");
    expect(calls).toHaveLength(2); expect(readJudgement(writer, projectId, root, "mx_repair03")?.result).toBe("cannot-tell");
  });
  it("keeps model abstention distinct and ignores a failing diagnostic observer", async () => {
    add("mx_abstain0"); deps.diagnostic = () => { throw new Error("observer"); };
    deps.model = vi.fn(async request => answer(request, "cannot-tell"));
    const id = queue(); await finish(id);
    expect(deps.model).toHaveBeenCalledTimes(1); expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch LIMIT 1").get(id)?.summary).toContain("model-abstained");
  });
});


describe("one-hop source evidence", () => {
  function helperClaim() {
    source("src/api.ts", "import { build as make } from './helper.js';\nexport class Client { run() { return make(); } }\n");
    source("src/helper.ts", "import { deeper } from './deeper';\nexport function build() { return { value: deeper() }; }\n");
    source("src/deeper.ts", "export function deeper() { return 1; }\n");
    const file = add("mx_helper00"), value = parseEntry(readFileSync(file, "utf8"));
    value.mex.checks.push({ kind: "symbol", role: "supporting", target: { file: "src/api.ts", symbol: "Client.run" }, saw: { fingerprint: "mh:1:abcd" }, files: { "src/api.ts": hash("old\n") } });
    writeFileSync(file, serializeEntry(value));
  }
  it("withholds a direct-call assertion even if the judge accepts an equivalent replacement", async () => {
    source("src/api.ts", "export function deliver() { other.send() } // client.send()\n");
    const file = add("mx_direct00"), value = parseEntry(readFileSync(file, "utf8"));
    value.mex.one_line = value.text = "deliver calls client.send directly.";
    value.mex.checks = [{ kind: "symbol", role: "supporting", target: { file: "src/api.ts", symbol: "deliver" },
      saw: { fingerprint: "mh:1:abcd" }, files: { "src/api.ts": hash("old\n") } }];
    writeFileSync(file, serializeEntry(value));
    report.results![0]!.checks = [{ index: 0, kind: "symbol", role: "supporting", status: "fail", missing_direct_call: true }];
    await finish(queue());
    expect(calls).toHaveLength(1);
    expect(readJudgement(writer, projectId, root, "mx_direct00")?.result).toBe("cannot-tell");
  });
  it("includes called import aliases only one hop, without inventing helper history", async () => {
    helperClaim(); const id = queue(); await run(id);
    const snapshot = JSON.parse(calls[0]!.prompt.split("Evidence follows as JSON:\n")[1]!);
    expect(snapshot.files.map((f: any) => f.path)).toEqual(["src/api.ts", "src/helper.ts"]);
    expect(snapshot.files[1]).toMatchObject({ baselines: [], current_hash: hash(readFileSync(join(root, "src/helper.ts"), "utf8")) });
    expect(readJudgement(writer, projectId, root, "mx_helper00")?.files).toHaveLength(2);
    source("src/helper.ts", "export function build() { return 2; }\n");
    await finish(id); expect(calls).toHaveLength(2);
  });
  it.each(["directory", "explicit-js"])("resolves %s helpers without probing a directory as a source file", async mode => {
    helperClaim();
    rmSync(join(root, "src/helper.ts"));
    const imported = mode === "directory" ? "./helpers" : "./helper.js";
    const helper = mode === "directory" ? "src/helpers/index.ts" : "src/helper.js";
    source("src/api.ts", `import { build as make } from '${imported}';\nexport class Client { run() { return make(); } }\n`);
    source(helper, "export function build() { return {}; }\n");
    await finish(queue());
    expect(calls).toHaveLength(1);
    const snapshot = JSON.parse(calls[0]!.prompt.split("Evidence follows as JSON:\n")[1]!);
    expect(snapshot.files.map((f: any) => f.path)).toEqual(["src/api.ts", helper]);
    expect(readJudgement(writer, projectId, root, "mx_helper00")?.result).toBe("still-true");
  });
  it.each([
    "export class Client { run() { return 1; } } make();",
    "export class Client { run() { return 1; } other() { return make(); } }",
  ])("excludes a helper called outside the checked method on the same line: %s", async code => {
    helperClaim(); source("src/api.ts", `import { build as make } from './helper';\n${code}\n`);
    await finish(queue());
    expect(calls).toHaveLength(1);
    const snapshot = JSON.parse(calls[0]!.prompt.split("Evidence follows as JSON:\n")[1]!);
    expect(snapshot.files.map((f: any) => f.path)).toEqual(["src/api.ts"]);
  });
  it.each([
    "export class Client { run(make: () => number) { return make(); } }",
    "export class Client { run() { const { make } = { make: () => 1 }; return make(); } }",
  ])("excludes a shadowed import from helper evidence: %s", async code => {
    helperClaim(); source("src/api.ts", `import { build as make } from './helper';\n${code}\n`);
    await finish(queue());
    expect(calls).toHaveLength(1);
    const snapshot = JSON.parse(calls[0]!.prompt.split("Evidence follows as JSON:\n")[1]!);
    expect(snapshot.files.map((f: any) => f.path)).toEqual(["src/api.ts"]);
  });
  it("does not read an oversized candidate when helper resolution is ambiguous", async () => {
    helperClaim(); source("src/helper.js", "x".repeat(65 << 10));
    source("src/api.ts", "import { build as make } from './helper';\nexport class Client { run() { return make(); } }\n");
    await finish(queue());
    expect(calls).toHaveLength(1);
    const snapshot = JSON.parse(calls[0]!.prompt.split("Evidence follows as JSON:\n")[1]!);
    expect(snapshot.files.map((f: any) => f.path)).toEqual(["src/api.ts"]);
  });
  it("discards a reply when only the added helper changes in flight", async () => {
    helperClaim(); deps.model = vi.fn(async request => { source("src/helper.ts", "export function build() { return 2; }\n"); return answer(request); });
    const id = queue(); await run(id);
    expect(readJudgement(writer, projectId, root, "mx_helper00")).toBeUndefined();
  });
  it.each(["secret", "oversize"])("withholds %s helper evidence before a model call", async mode => {
    const events: unknown[] = []; deps.diagnostic = e => events.push(e);
    helperClaim(); source("src/helper.ts", mode === "secret" ? 'const password = "example-placeholder-value";\n' : "x".repeat(65 << 10));
    expect((await finish(queue())).state).toBe("done with gaps"); expect(deps.model).not.toHaveBeenCalled();
    expect(events).toEqual([expect.objectContaining({ phase: "evidence", model_answer: "not-called", reason: "evidence-unavailable" })]);
  });
  it("leaves ambiguous helpers unresolved and excludes uncalled imports", async () => {
    helperClaim(); source("src/helper.js", "export function build() { return 99; }\n");
    source("src/api.ts", "import { build } from './helper';\nimport { deeper } from './deeper';\nexport class Client { run() { return build(); } }\n");
    await run(queue());
    const snapshot = JSON.parse(calls[0]!.prompt.split("Evidence follows as JSON:\n")[1]!);
    expect(snapshot.files.map((f: any) => f.path)).toEqual(["src/api.ts"]);
  });
  it.skipIf(process.platform === "win32")("never follows a helper symlink outside the checkout", async () => {
    helperClaim(); rmSync(join(root, "src/helper.ts")); source("../outside.ts", "private outside marker\n");
    symlinkSync(join(base, "outside.ts"), join(root, "src/helper.ts"));
    await finish(queue()); expect(calls).toHaveLength(0);
  });
});

it("keeps a no-seconds UTC judgement time and rejects an offset", () => {
  const at = JudgementSchema.shape.at;
  expect(at.parse("2026-12-01T08:30Z")).toBe("2026-12-01T08:30Z");
  expect(at.parse("2026-12-01T08:30:00.000Z")).toBe("2026-12-01T08:30:00.000Z");
  expect(at.safeParse("2026-12-01T08:30:00+00:00").success).toBe(false);
  expect(at.safeParse("2026-12-01T08:30").success).toBe(false);
});
