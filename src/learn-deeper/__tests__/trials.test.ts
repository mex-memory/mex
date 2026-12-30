import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { behaviorHookBinary } from "../../hooks/__tests__/fixtures/behavior-hook.js";
import { setCheckoutEnabled } from "../../controls/index.js";
import { buildIndex } from "../../file-index/build.js";
import { createJudgeKind } from "../../judge/job.js";
import { evaluate, nativeRequest, recordChecks } from "../../judge/native.js";
import { runJudgeSync } from "../../judge/sync.js";
import { propose } from "../../knowledge/gate.js";
import { parseEntry } from "../../knowledge/entry.js";
import { tickLearned, untickLearned, wrong } from "../../knowledge/mutations.js";
import { snapshotNotes } from "../../knowledge/personal-store.js";
import { recallLearned } from "../../knowledge/recall-learned.js";
import { ModelRunError, type runModel } from "../../model-runner/index.js";
import { parsePatterns, patternPrompt } from "../write.js";
import { citesRejection } from "../prove.js";
import { gateReply, isGatePrompt, isNormPrompt } from "./fixtures/gate.js";
import { openHooksReadOnly, openRecord } from "../../record/index.js";
import { enqueueJob, ownerId, registerJobKind, requeueReadyJobs, runOneBatch, type JobRow } from "../../record/jobs.js";
import { shortHash } from "../../record/project.js";
import { ZERO } from "../../record/usage.js";
import type { Candidate, HarvestPlan } from "../harvest/types.js";
import { ForgeClient } from "../forge.js";
import { createLearnKind } from "../job.js";
import * as gitReads from "../git.js";
import { historySample } from "../history-sample.js";
import { MIRROR_SETTING, mirrorProposal } from "../mirrors.js";
import { initialState, reviewRows, trialReceiptKey } from "../pipeline.js";
import { prUnits } from "../pr-units.js";
import { sourceDigest } from "../source.js";
import { LEARN_KIND, Plan } from "../plan.js";
import { refreshLearnedPractice } from "../practice-refresh.js";
import { procedureEstimate, procedureGroups, procedureSamples } from "../procedures.js";
import { createStopCheckKind, diffLocations, queueStopChecks, STOP_CHECK, stopCheckFlags } from "../stop-check.js";
import { setLearningTrial } from "../trial-settings.js";
import { promptObservations } from "./fixtures/observations.js";

let suite: string, binary: string;
beforeAll(async () => {
  suite = mkdtempSync(join(tmpdir(), "mex-learning-trials-"));
  binary = await behaviorHookBinary(suite);
}, 250_000);
afterAll(() => { if (suite) rmSync(suite, { recursive: true, force: true }); });

function fixture() {
  const base = mkdtempSync(join(suite, "case-"));
  const root = join(base, "repo"), home = join(base, ".mex");
  mkdirSync(root);
  const env = { ...process.env, MEX_HOME: base, MEX_HOOK_BINARY: binary, MEX_BACKGROUND: "0", MEX_OFFLINE: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env }).trim();
  git("init", "-qb", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("remote", "add", "origin", "https://github.com/acme/service.git");
  for (const area of ["api", "sdk"]) mkdirSync(join(root, area));
  for (let i = 0; i < 3; i++) {
    writeFileSync(join(root, "api", "endpoint.ts"), `export const endpoint = ${i};\n`);
    writeFileSync(join(root, "sdk", "client.ts"), `export const client = ${i};\n`);
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-qm", `Update endpoint and client ${i}`);
  }
  vi.stubEnv("MEX_HOOK_BINARY", binary);
  vi.stubEnv("MEX_HOME", base);
  const writer = openRecord({ home, projectPath: root, isNetwork: () => false });
  const checkout = setCheckoutEnabled(writer, root, true);
  const project = checkout.project_id, head = git("rev-parse", "HEAD");
  const close = () => { writer.close(); vi.unstubAllEnvs(); };
  const index = () => buildIndex({ root, projectId: project, recordDirectory: writer.location.directory, workers: 0 });
  const hook = (session: string, name: string, extra: Record<string, unknown> = {}, agent = "claude-code") => execFileSync(binary, [agent, name], {
    env, cwd: root, encoding: "utf8", timeout: 20_000, input: JSON.stringify({ session_id: session, cwd: root, hook_event_name: name, ...extra }),
  });
  return { base, home, root, checkout: checkout.path, project, head, writer, index, close, hook, git };
}
type Fixture = ReturnType<typeof fixture>;
const modelReply = (value: unknown) => ({ text: JSON.stringify(value), selectedModel: "fixture", usage: { ...ZERO, model: "fixture", estimated: false } }) as Awaited<ReturnType<typeof runModel>>;
const knowledgeOptions = (f: Fixture) => ({ home: f.home, projectPath: f.checkout });
const judgeRequest = (f: Fixture) => ({ checkout: f.checkout, project_id: f.project, mex_home: f.home,
  record_directory: f.writer.location.directory });

it.each([
  ["unrelated edit", "held", 0],
  ["reworded passage", "changed", 1],
  ["removed passage", "broken", 1],
] as const)("checks a learned doc rule after an %s", async (change, verdict, calls) => {
  const f = fixture();
  try {
    const doc = "CONTRIBUTING.md", file = join(f.root, doc);
    const passage = "Route all public requests through the stable adapter so offline callers get the same response.";
    const claim = "Use the stable adapter for public requests.";
    const options = knowledgeOptions(f);
    const original = "# Adapters\n\n" + passage + "\n\n# Setup\n\nUse the sample workspace.\n";
    writeFileSync(file, original);
    f.git("add", doc);
    f.git("-c", "commit.gpgsign=false", "commit", "-qm", "Document the adapter");
    await f.index();
    const [saved] = await propose([{ producer: "learn-deeper", key: doc, kind: "rule", text: claim,
      source: { type: "docs", ref: doc }, evidenceClass: "docs", model: "none", anchors: { scope: [doc] },
      checks: [{ kind: "scope", role: "complete", target: { glob: doc } },
        { kind: "quote", role: "complete", target: { file: doc, exact: passage, heading: "Adapters", prefix: "", suffix: "" } }],
    }], options);
    expect(saved).toMatchObject({ status: "accepted" });
    if (saved?.status !== "accepted") throw Error(JSON.stringify(saved));
    const id = saved.entryId;
    expect(recallLearned(id, options)).toMatchObject({ verdict: "held", action: "given", claim });
    const updated = change === "unrelated edit" ? original.replace("sample workspace", "shared workspace")
      : original.replace(passage, change === "removed passage" ? "The examples below illustrate release tags." : passage.replace("same response", "same result"));
    writeFileSync(file, updated);
    await f.index();
    await nativeRequest({ ...judgeRequest(f), action: "evaluate", store: true });
    const action = verdict === "held" ? "given" : verdict === "changed" ? "replaced" : "withheld";
    expect(recallLearned(id, options)).toMatchObject({ verdict, action });
    f.hook("doc", "SessionStart", { source: "startup" });
    const advice = f.hook("doc", "PostToolBatch", { tool_calls: [{ tool_name: "Read", tool_input: { file_path: file }, tool_response: updated }] });
    if (verdict === "held") expect(advice).toContain(claim);
    else expect(advice).not.toContain(claim);
    if (verdict === "changed") expect(advice).toContain(`mex recall ${id}`);
    if (verdict === "broken") expect(advice).not.toContain(id);
    const model = vi.fn<typeof runModel>(async request => {
      expect(request.prompt).toContain(id);
      expect(request.prompt).toContain(verdict === "changed" ? "the quoted passage was edited" : "the quoted passage no longer exists");
      return modelReply({ results: [{ id, result: "cannot-tell" }] });
    });
    registerJobKind(createJudgeKind({ evaluate, recordChecks, model }));
    expect((await runJudgeSync(options, { available: () => true, write: () => {} }))?.state).toMatch(/^done/u);
    expect(model).toHaveBeenCalledTimes(calls);
  } finally { registerJobKind(createJudgeKind()); f.close(); }
}, 60_000);

it("updates the target and scope of a personal learned rule when its indexed symbol moves", async () => {
  const f = fixture();
  try {
    const original = "api/endpoint.ts", moved = "api/moved.ts", options = knowledgeOptions(f);
    await f.index();
    const [saved] = await propose([{ producer: "learn-deeper", key: "endpoint-move", kind: "rule",
      text: "Use the named endpoint so handlers share the same route.",
      source: { type: "review", ref: "https://github.com/acme/service/pull/1" }, evidenceClass: "review", model: "none",
      anchors: { scope: [original], symbols: [{ file: original, symbol: "endpoint" }] },
      checks: [{ kind: "scope", role: "complete", target: { glob: original } }],
    }], options);
    expect(saved).toMatchObject({ status: "accepted" });
    if (saved?.status !== "accepted") throw Error(JSON.stringify(saved));
    const id = saved.entryId;
    f.git("mv", original, moved);
    f.git("-c", "commit.gpgsign=false", "commit", "-qm", "Move the endpoint");
    await f.index();
    const report = await evaluate(judgeRequest(f));
    expect(report.results?.find(result => result.entry_id === id)?.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "symbol", status: "pass", relink: { file: moved, symbol: "endpoint" } }),
    ]));
    const model = vi.fn<typeof runModel>(async () => { throw Error("Relocation requires no judge call."); });
    registerJobKind(createJudgeKind({ evaluate, recordChecks, model }));
    expect((await runJudgeSync(options, { available: () => true, write: () => {} }))?.state).toBe("done");
    expect(model).not.toHaveBeenCalled();
    const refreshed = parseEntry(snapshotNotes(f.writer, f.project).files.get(id)!);
    expect(refreshed.mex.scope).toEqual([moved]);
    expect(refreshed.mex.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "symbol", target: { file: moved, symbol: "endpoint" } }),
      expect.objectContaining({ kind: "scope", target: { glob: moved } }),
    ]));
    expect(recallLearned(id, options)).toMatchObject({ verdict: "held", action: "given" });
  } finally { registerJobKind(createJudgeKind()); f.close(); }
}, 60_000);

const ACME_METADATA_URL = "https://api.github.com/repos/acme/service";

/** Resume revalidates GitHub identity and visibility. This client answers only that metadata read. */
function acmeGithubClient() {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url !== ACME_METADATA_URL) throw new Error(`Unexpected forge request ${url}`);
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer forge-fixture-token");
    return Response.json({ full_name: "acme/service", private: false });
  });
  return {
    fetch,
    client: async (plan: { origin: ConstructorParameters<typeof ForgeClient>[0] }) => {
      expect(plan.origin).toEqual({ host: "github.com", slug: "acme/service" });
      return new ForgeClient(plan.origin, "forge-fixture-token", fetch, 0);
    },
  };
}

async function runLearning(f: Fixture, model: typeof runModel, state: ReturnType<typeof initialState>, candidates: Candidate[] = [], procedures = false,
  expectedState = "done") {
  const { writer, project, checkout, head } = f;
  const repo = { host: "github.com", slug: "acme/service" } as const;
  const sources = { mode: "backfill", ...(candidates.some(candidate => candidate.kind === "issue") ? { issues: true } : {}) } as HarvestPlan;
  const plan = Plan.parse({ checkout, head, origin: repo, source: repo, visibility: "public", agent: "codex", setup: "best-only",
    since: "2026-01-01T00:00:00.000Z", until: new Date().toISOString(), preferred: [], pulls: [], docs: [],
    sessions: [], refresh: false, gaps: [], estimate: 100_000, ceiling: 150_000, harvest: sources, ...(procedures ? { procedures: true } : {}) });
  const github = acmeGithubClient();
  registerJobKind(createLearnKind({ model, client: github.client }));
  const job = enqueueJob(writer, { kind: LEARN_KIND, projectId: project, params: plan }).job;
  writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({ pull: 0, doc: 0, gaps: [], v2: state }), job.id);
  if (candidates.length) {
    const put = writer.db.prepare("INSERT INTO settings VALUES(?,?,?)");
    put.run(project, `learning.deep.v2.${job.id}.cand.0`, JSON.stringify(candidates));
    put.run(project, `learning.deep.v2.${job.id}.triage.units.0`, JSON.stringify(prUnits(candidates)));
  }
  for (let i = 0; i < 8; i++) {
    if (await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) }) === "idle") break;
  }
  const result = writer.db.prepare("SELECT state,reason FROM jobs WHERE id=?").get(job.id) as unknown as JobRow;
  expect(result.state, String(result.reason)).toBe(expectedState);
  expect(github.fetch).toHaveBeenCalled();
  for (const [input, init] of github.fetch.mock.calls) {
    expect(String(input)).toBe(ACME_METADATA_URL);
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
  }
  const summary = String(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id)?.summary);
  const raw = writer.setting(project, trialReceiptKey(job.id));
  return { job, summary, receipt: raw ? JSON.parse(raw) : undefined };
}

it("uses one cheap call for an opted-in, three-commit procedure and leaves it unticked", async () => {
  const f = fixture();
  try {
    await f.index();
    const model = vi.fn<typeof runModel>(async request => {
      expect(request).toMatchObject({ purpose: "learn-deeper-procedure", setup: "mixed", role: "cheap", projectRoot: f.checkout, automatic: { measuredUsageOnly: true } });
      expect(readdirSync(request.executionDirectory!)).toEqual([]);
      expect(request.prompt).toContain("Update endpoint and client 2");
      expect(request.prompt).toContain("api/endpoint.ts");
      expect(request.prompt).not.toContain("export const");
      return modelReply({ name: "Update an endpoint", steps: ["Update the endpoint.", "Update the SDK client."] });
    });
    const start = { ...initialState(), phase: "finish" as const };
    expect((await runLearning(f, model, start)).receipt.entries).toEqual([]);
    expect(model).not.toHaveBeenCalled();
    expect(procedureEstimate("codex")).toBeGreaterThan(0);
    setLearningTrial(f.writer, "learning.procedures", "on", f.root);
    const result = await runLearning(f, model, start, [], true);
    expect(model).toHaveBeenCalledTimes(1);
    const post = [...snapshotNotes(f.writer, f.project).files.values()].map(parseEntry);
    const entry = post.find(entry => entry.mex.kind === "procedure");
    expect(entry?.mex).toMatchObject({ status: "proposed", source: { label: "Named by a model from 3 commits" },
      when: [{ type: "creates", match: "literal", pattern: "api/*.ts" }, { type: "creates", match: "literal", pattern: "sdk/*.ts" }],
      checks: [{ kind: "scope", role: "complete" }] });
    expect(reviewRows(f.writer, f.project, result.job.id)).toMatchObject([{ entryId: entry!.mex.id, status: "proposed", route: "procedure" }]);
    expect(result.receipt).toMatchObject({ counts: { "trial.procedures": 1 }, entries: [{ id: entry!.mex.id, procedure: true }] });
    expect(result.summary).toContain("Counted 1 procedure waiting for a tick.");

    const create = (session: string, path: string) => {
      const file = join(f.root, path);
      writeFileSync(file, "export {};\n");
      return f.hook(session, "PostToolBatch", { tool_calls: [{ tool_name: "Write", tool_input: { file_path: file, content: "export {};\n" },
        tool_response: "File created successfully", tool_use_id: path }] });
    };
    expect(create("unticked", "api/other.ts")).not.toContain("Update an endpoint");
    tickLearned(entry!.mex.id, { home: f.home, projectPath: f.checkout });
    f.hook("followed", "SessionStart", { source: "startup" });
    expect(create("followed", "api/new.ts")).toContain("Update an endpoint");
    create("followed", "sdk/new.ts");
    f.hook("followed", "SessionEnd", { reason: "other" });
    f.hook("ignored", "SessionStart", { source: "startup" });
    expect(create("ignored", "api/another.ts")).toContain("Update an endpoint");
    f.hook("ignored", "SessionEnd", { reason: "other" });
    const hooks = openHooksReadOnly({ home: f.home });
    try {
      expect(hooks?.all(`SELECT d.session_id,w.acted,w.settled FROM deliveries d JOIN surface_windows w ON w.delivery_id=d.id
        WHERE d.entry_id=? AND d.moment='create' AND d.action='given' ORDER BY d.session_id`, entry!.mex.id)).toEqual([
        { session_id: "followed", acted: 1, settled: 1 }, { session_id: "ignored", acted: 0, settled: 1 },
      ]);
    } finally { hooks?.close(); }
  } finally { f.close(); }
}, 60_000);

it("discards tests-only, lockfile and generated associations", () => {
  const commits = [1, 2, 3].map(n => ({ hash: String(n), files: ["tests/a.test.ts", "specs/b.spec.ts", "package-lock.json", "gen/a.ts"] }));
  expect(procedureGroups(commits, () => true, new Set(["gen/a.ts"]))).toEqual([]);
});

it("uses complete commits from an oversized procedure history sample", async () => {
  const f = fixture();
  const head = await gitReads.PinnedTree.open(f.root, f.head);
  const complete = f.git("log", "--no-merges", "--no-renames", "--name-only", "--format=%x1e%H%x1f%ct%x1f%s");
  const mock = vi.spyOn(gitReads, "historyPrefix").mockResolvedValue({
    text: complete + "\n\x1e" + "a".repeat(40) + "\x1f1690000000\x1fIncomplete commit\napi/endpoint.ts",
    truncated: true,
  });
  try {
    const samples = await procedureSamples(head!, (await historySample(f.writer, f.project, head!))!);
    expect(samples).toHaveLength(1);
    expect(samples[0]?.commits).toEqual(f.git("rev-list", "HEAD").split(/\s+/u));
  } finally { mock.mockRestore(); f.close(); }
});

it("delivers only current package locators on confirmed reads through both native adapters", async () => {
  const f = fixture();
  try {
    const area = "packages/client-v2", doc = area + "/README.rst", manifest = area + "/pyproject.toml";
    const notice = "Client\n======\n\n.. note::\n\n   This package is being migrated to\n"
      + "   `other/client <https://github.com/example/other/tree/main/client>`_.\n   Future development will happen there.\n";
    const config = '[project]\nname = "client"\nreadme = "README.rst"\n';
    const write = (name: string, raw: string) => writeFileSync(join(f.root, name), raw);
    for (const dir of [area + "/src/lib", area + "/tests", "packages/sibling/src/lib"]) mkdirSync(join(f.root, dir), { recursive: true });
    const code = area + "/src/lib/run.py", test = area + "/tests/test_run.py", sibling = "packages/sibling/src/lib/run.py";
    for (const path of [code, test, sibling]) write(path, "run()\n");
    write(doc, notice);
    write(manifest, config);
    const model = vi.fn<typeof runModel>(async () => { throw new Error("Unexpected model call"); });
    const finish = { ...initialState(), phase: "finish" as const };
    const learn = async (state = finish) => {
      f.git("add", "packages");
      f.git("-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Update guidance");
      return runLearning({ ...f, head: f.git("rev-parse", "HEAD") }, model, state);
    };
    const notes = () => [...snapshotNotes(f.writer, f.project).files.values()].map(parseEntry);
    await learn({ ...finish, version: 32 });
    expect(notes()).toEqual([]);
    const first = await learn();
    const text = "Package guidance · " + doc + "#L4-L8";
    expect(notes(), first.summary).toMatchObject([{ text, mex: { kind: "rule", status: "active", evidence: "docs",
      source: { ref: doc, quote: "Future development will happen there." },
      scope: [area + "/{src,tests}/**/*.py"] } }]);
    const id = notes()[0]!.mex.id;
    expect(reviewRows(f.writer, f.project, first.job.id)).toMatchObject([{ entryId: id, route: "package-notice" }]);
    await f.index();
    await nativeRequest({ ...judgeRequest(f), action: "evaluate", store: true });
    const read = (path: string) => ({ tool_name: "Read", tool_input: { file_path: join(f.root, path) }, tool_response: "run()\n" });
    const edit = { tool_name: "Edit", tool_input: { file_path: join(f.root, code), old_string: "run()", new_string: "run(1)" },
      tool_response: "File updated successfully" };
    const batch = (session: string, ...tools: unknown[]) => f.hook(session, "PostToolBatch", { tool_calls: tools });
    const claude = (id: string, path = code) => {
      expect(f.hook(id, "SessionStart", { source: "startup" })).not.toContain(doc);
      return batch(id, read(path));
    };
    const codex = (session: string, path: string, response = "Exit code: 0\nOutput:\nrun()\n") =>
      f.hook(session, "PostToolUse", { tool_name: "exec_command", tool_use_id: session + "-read",
        tool_input: { command: "cat " + path }, tool_response: response }, "codex");
    expect(claude("first")).toContain(text + " — Migration notice. Check where the fix belongs.");
    expect(recallLearned(id, knowledgeOptions(f))).toMatchObject({ action: "given", claim: text });
    expect(batch("first", read(test))).not.toContain(doc);
    expect(claude("other", sibling)).not.toContain(doc);
    expect(batch("write", edit)).not.toContain(doc);
    expect(batch("write", read(test))).not.toContain(doc);
    expect(batch("mixed", read(code), edit)).not.toContain(doc);
    expect(batch("seen", read(code), read(doc))).not.toContain(doc);
    expect(batch("seen", read(code))).not.toContain(doc);
    expect(batch("source-first", read(doc))).not.toContain(doc);
    expect(batch("source-first", read(test))).not.toContain(doc);
    expect(batch("failed-source", { ...read(doc), tool_response: "" })).not.toContain(doc);
    expect(batch("failed-source", read(test))).toContain(text);
    expect(codex("source-codex", doc, "Exit code: 0\nOutput:\n" + notice)).not.toContain(text);
    expect(codex("source-codex", code)).not.toContain(text);
    expect(claude("test", test)).toContain(text);
    expect(codex("other-codex", sibling)).not.toContain(doc);
    expect(codex("failed", code, "Exit code: 1\nOutput:\nerror")).not.toContain(doc);
    expect(codex("unconfirmed", code, "Output:\nrun()\n")).not.toContain(doc);
    expect(codex("codex", code)).toContain(text + " — Migration notice. Check where the fix belongs.");
    write(area + "/src/pyproject.toml", config);
    expect(claude("nested")).not.toContain(doc);
    rmSync(join(f.root, area, "src/pyproject.toml"));
    write(manifest, config + '\n[tool.changelog]\ndirectory = ".changes"\n');
    expect(claude("tool-setting")).toContain(text);
    expect(codex("tool-setting-c", code)).toContain(text);
    expect(recallLearned(id, knowledgeOptions(f))).toMatchObject({ action: "given", claim: text });
    write(manifest, config.replace('"client"', '"other"'));
    expect(claude("renamed")).not.toContain(doc);
    write(manifest, config + "[project]\n");
    expect(claude("malformed")).not.toContain(doc);
    write(manifest, config.replace("README.rst", "OTHER.rst"));
    expect(claude("redirect")).not.toContain(id);
    expect(codex("redirect-c", code)).not.toContain(doc);
    write(manifest, config);
    write(doc, notice + "\n\n");
    expect(claude("trailing-lines")).toContain(text);
    expect(codex("trailing-lines-c", code)).toContain(text);
    expect(recallLearned(id, knowledgeOptions(f))).toMatchObject({ action: "given", claim: text });
    write(doc, "\n" + notice);
    expect(claude("moved")).not.toContain(doc);
    expect(recallLearned(id, knowledgeOptions(f))).toMatchObject({ action: "withheld" });
    write(doc, notice + "\nCorrection. Development has resumed here.\n");
    expect(claude("reversed")).not.toContain(doc);
    expect(codex("reversed-c", code)).not.toContain(id);
    await learn();
    expect(notes()).toMatchObject([{ mex: { id, status: "retired" } }]);
    write(doc, "\n" + notice);
    await learn();
    expect(notes()).toMatchObject([{ text: "Package guidance · " + doc + "#L5-L9", mex: { id, status: "active" } }]);
    expect(claude("updated")).toContain(doc + "#L5-L9");
    untickLearned(id, knowledgeOptions(f));
    await learn();
    expect(claude("refused")).not.toContain(doc);
    tickLearned(id, knowledgeOptions(f));
    expect(claude("confirmed")).toContain(doc);
    write(doc, notice);
    await learn();
    expect(notes()).toMatchObject([{ text, mex: { id, status: "active", source: { label: "Package migration notice" } } }]);
    expect(claude("confirmed-moved")).toContain(text);
    rmSync(join(f.root, doc));
    expect(claude("deleted")).not.toContain(doc);
    write(doc, notice);
    wrong(id, "Keep the local copy", knowledgeOptions(f));
    await learn();
    expect(notes().some(item => item.mex.status === "active")).toBe(false);
    expect(model).not.toHaveBeenCalled();
  } finally { f.close(); }
}, 120_000);

it("publishes a folder mirror without a model, reuses history, updates by key, and withdraws a deleted mirror", async () => {
  const f = fixture();
  const logs = vi.spyOn(gitReads, "historyPrefix");
  try {
    const paths = ["manual/source", "handbook"];
    for (const path of paths) mkdirSync(join(f.root, path, "topics"), { recursive: true });
    const add = (name: string, version: number) => {
      writeFileSync(join(f.root, paths[0]!, "topics", name + ".rst"), `A public guide, revision ${version}.\n`);
      writeFileSync(join(f.root, paths[1]!, "topics", name + ".md"), `A public guide, revision ${version}.\n`);
      f.git("add", ...paths);
      f.git("-c", "commit.gpgsign=false", "commit", "-qm", "Keep both guides current");
      return f.git("rev-parse", "HEAD");
    };
    ["setup", "options", "usage", "setup"].forEach(add);
    const head = add("usage", 5);
    f.git("rm", "api/endpoint.ts", "sdk/client.ts");
    f.git("-c", "commit.gpgsign=false", "commit", "-qm", "Remove the old clients");
    const atHead = () => ({ ...f, head: f.git("rev-parse", "HEAD") });
    const entries = () => [...snapshotNotes(f.writer, f.project).files.values()].map(parseEntry);
    const model = vi.fn<typeof runModel>(async () => { throw new Error("Unexpected model call"); });
    const finish = { ...initialState(), phase: "finish" as const };
    setLearningTrial(f.writer, MIRROR_SETTING, "off", f.root);
    await runLearning(atHead(), model, finish);
    expect(entries()).toEqual([]);
    expect(logs).not.toHaveBeenCalled();
    f.writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(f.project, MIRROR_SETTING);
    setLearningTrial(f.writer, "learning.procedures", "on", f.root);
    const learned = await runLearning(atHead(), model, finish, [], true);
    expect(logs).toHaveBeenCalledTimes(1);
    expect(logs.mock.calls[0]?.[1]).toContain("--name-only");
    expect(entries()).toMatchObject([{ mex: { kind: "rule", source: { type: "mined", ref: head },
      scope: ["handbook/**", "manual/source/**"], evidence: "mined", status: "active",
      when: [{ type: "hand-in" }], practice: { verdict: "unchecked", check: { form: "co-change", when: "handbook/**", also: ["manual/source/**"] } },
      checks: [{ kind: "scope", role: "complete" }, { kind: "scope", role: "complete" }],
    } }]);
    const first = entries()[0]!;
    expect(reviewRows(f.writer, f.project, learned.job.id)).toMatchObject([{ entryId: first.mex.id, support: 5, route: "folder-mirror" }]);
    expect(first.mex.source.model).toBeUndefined();
    expect(first.text).toContain("(`.md`, `.rst`)");
    await f.index();
    expect(await nativeRequest({ ...judgeRequest(f), action: "evaluate", store: true }))
      .toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: first.mex.id, verdict: "held" })]) });
    const changed = join(f.writer.location.directory, "changed", "claude-code");
    mkdirSync(changed, { recursive: true });
    const handIn = (session: string, paths: string[]) => {
      f.hook(session, "SessionStart", { source: "startup" });
      writeFileSync(join(changed, session + ".json"), JSON.stringify({
        lines: Object.fromEntries(paths.map(path => [path, [{ from: 1, to: 1 }]])),
      }));
      return f.hook(session, "PreToolUse", { tool_name: "Bash", tool_input: { command: "git commit -m save" } });
    };
    const left = "manual/source/topics/setup.rst", right = "handbook/topics/setup.md";
    for (const [session, path] of [["mirror-left", left], ["mirror-right", right]] as const) {
      const hint = handIn(session, [path]);
      expect(hint).toContain("Before you hand this in");
      expect(hint).toContain("have a twin at the same relative path");
      expect(hint).not.toContain('"deny"');
    }
    expect(handIn("mirror-complete", [left, right])).not.toContain("have a twin at the same relative path");
    expect(handIn("mirror-unrelated", ["another/place.md"])).not.toContain("have a twin at the same relative path");

    // An empty, successful sample updates the practice only. It must not make
    // the producer lose ownership or be reset by an offline rerun.
    const until = "2026-07-01T00:00:00.000Z";
    await refreshLearnedPractice({ writer: f.writer, project: f.project, until, at: until, gaps: new Set(),
      client: { anonymous: false, repo: { host: "github.com", slug: "acme/service" }, graphql: async query =>
        query.includes("PracticeCount") ? { search: { issueCount: 0 } } : { search: { nodes: [], pageInfo: { hasNextPage: false } } } },
    });
    expect(entries()[0]?.mex.practice?.verdict).toBe("too-few");
    const next = add("usage", 6);
    await runLearning(atHead(), model, finish, [], false, "done with gaps");
    expect(entries()).toMatchObject([{ mex: { id: first.mex.id, source: { ref: next }, practice: { verdict: "too-few" } } }]);
    f.git("rm", "-r", "handbook");
    f.git("-c", "commit.gpgsign=false", "commit", "-qm", "Remove the old handbook");
    logs.mockResolvedValueOnce({ text: "", truncated: true });
    await runLearning(atHead(), model, finish, [], false, "done with gaps");
    expect(entries()).toMatchObject([{ mex: { id: first.mex.id, status: "active" } }]);
    await runLearning(atHead(), model, finish, [], false, "done with gaps");
    expect(entries()).toMatchObject([{ mex: { id: first.mex.id, status: "retired" } }]);
    f.git("restore", "--source=" + next, "--staged", "--worktree", "handbook");
    const restored = add("setup", 7);
    await runLearning(atHead(), model, finish, [], false, "done with gaps");
    expect(entries()).toMatchObject([{ mex: { id: first.mex.id, status: "active", source: { ref: restored } } }]);
    expect(model).not.toHaveBeenCalled();
  } finally { logs.mockRestore(); f.close(); }
}, 60_000);

it("names every folder in one mutual group's proposal and keeps evidence out of its identity", () => {
  const roots = ["docs/sdks/kotlin", "docs/sdks/rest", "docs/sdks/swift", "docs/sdks/typescript"];
  const commits = Array.from({ length: 34 }, (_, i) => i.toString(16).padStart(40, "0"));
  const plan = { origin: { host: "github.com", slug: "acme/service" } } as const;
  const proposal = mirrorProposal({ roots, commits, extensions: [".mdx"], pairs: [] }, plan)!;
  expect(proposal).toMatchObject({ model: "none", kind: "rule", evidence: commits.slice(0, 32),
    source: { type: "mined", ref: commits[0] },
    anchors: { scope: roots.map(root => root + "/**") },
    practice: { check: { form: "co-change", when: roots[0] + "/**", also: roots.slice(1).map(root => root + "/**") } },
  });
  for (const root of roots) expect(proposal.text).toContain("`" + root + "/`");
  expect(mirrorProposal({ roots: [...roots].reverse(), commits: commits.slice(1), extensions: [".ts"], pairs: [] }, plan)?.key).toBe(proposal.key);
});

it("binds a rejection to the exact option and a stated reason", () => {
  const accepted = (quote: string) => citesRejection(quote, "moment", "doubled the bundle");
  expect(accepted("We rejected moment because it doubled the bundle.")).toBe(true);
  expect(accepted("We rejected moment-timezone because it doubled the bundle.")).toBe(false);
  expect(accepted("We rejected moment for licensing reasons, not because it doubled the bundle.")).toBe(false);
  expect(accepted("We rejected moment because we doubted that it doubled the bundle.")).toBe(false);
  expect(accepted("We never rejected moment because it doubled the bundle.")).toBe(false);
});

it("accepts only the offered option with the same reason, its own literal and a complete fixture", () => {
  const base = { id: "dates", stop: "rejected" as const, claim: "Use Temporal instead of moment.", scope: ["src/**"], pairs: [] };
  const alternative = { option: "moment", reason: "doubled the bundle" };
  const input = [{ ...base, alternative }];
  const full = { ...alternative, rejected: { match: "literal", pattern: "from 'moment'" } };
  const row = { id: "p1", alternative: full, fix: { pair: 0, start: 1, end: 1 }, examples: { flag: "moment", ok: "Temporal" } };
  const reply = (patch = {}) => JSON.stringify({ patterns: [{ ...row, ...patch }] });
  expect(patternPrompt([base])).not.toContain("supplied alternative");
  expect(patternPrompt(input)).toContain("supplied alternative");
  expect(parsePatterns(reply(), [base]).fields.size).toBe(0);
  expect(parsePatterns(reply(), input).nested.has("dates")).toBe(true);
  const mixed = parsePatterns(reply({ when: [] }), input);
  expect(mixed.fields.get("dates")?.when).toEqual([]);
  expect(mixed.failures.size).toBe(0);
  expect(mixed.nested.size).toBe(0);
  const disabled = parsePatterns(reply({ when: [] }), [base]);
  expect(disabled.fields.get("dates")?.when).toEqual([]);
  expect(disabled.failures.size).toBe(0);
  for (const patch of [{ fix: undefined }, { examples: undefined },
    { alternative: { ...full, reason: "another reason" } }, { alternative: { ...full, option: "another" } },
    { alternative: { ...full, rejected: { match: "literal", pattern: "from 'momentary'" } } }]) {
    expect(parsePatterns(reply(patch), input).fields.size).toBe(0);
  }
});

it.each(["off", "on", "abstain", "unsupported", "negated", "resume v34"])("proves a cited alternative through publication and edit (%s)", async scenario => {
  const previous = scenario === "resume v34";
  const mode = previous ? "on" : scenario;
  const f = fixture();
  try {
    if (mode !== "off") setLearningTrial(f.writer, "learning.rejectedAlternatives", "on", f.root);
    const path = "sdk/client.ts";
    const land = (text: string) => {
      writeFileSync(join(f.root, path), text + "\n");
      f.git("add", path);
      f.git("-c", "commit.gpgsign=false", "commit", "-qm", "Update date handling");
      f.head = f.git("rev-parse", "HEAD");
      return { path, commit: f.head, start: 1, end: 1, text, hash: sourceDigest(text) };
    };
    const before = land("import moment from 'moment';");
    const after = land("import { Temporal } from 'temporal-polyfill';");
    const norm = "Use Temporal instead of moment for dates.";
    const why = "Temporal keeps time zones.";
    const text = norm + " " + why + (mode === "negated" ? " We never rejected moment because it doubled the bundle."
      : mode === "unsupported" ? " Someone mentioned moment because it doubled the bundle."
      : " We rejected moment because it doubled the bundle.");
    const candidate: Candidate = { id: "gh:thread:1", kind: "review-thread", pull: 1, path, text, hash: sourceDigest(text),
      link: "https://github.com/acme/service/pull/1#discussion_r1", at: "2026-05-01T00:00:00Z", nodeIds: [],
      reviewers: [sourceDigest("reviewer")], signal: "strong", code: { before, after, anchor: before.text },
      weights: { actedOn: true, familiar: false, guidelineLink: false, generalising: true, smallPr: true, hotUnknown: false } };
    const alternative = { option: "moment", reason: "doubled the bundle" };
    const rejected = { match: "literal", pattern: "from 'moment'" };
    const prompts: string[] = [];
    const model = vi.fn<typeof runModel>(async request => {
      if (request.role === "cheap") return modelReply({ o: [{ i: "i1", q: text, n: norm, w: why,
        k: "api-design", s: [path], f: "decision", g: true, r: "changed" }] });
      if (isGatePrompt(request.prompt)) return modelReply(gateReply(request.prompt));
      if (isNormPrompt(request.prompt)) return modelReply({ norms: [{
        ...(previous ? { text: norm + " " + why } : { text: norm, reason: "This keeps time zones." }),
        kind: "api-design", scope: [path], support: ["o1"], patternable: true,
        alternatives: [{ ...alternative, rejected }],
      }] });
      prompts.push(request.prompt);
      return modelReply({ patterns: [{ id: "p1", ...(mode !== "on" ? { when: [] }
        : { alternative: { ...alternative, rejected }, fix: { pair: 0, start: 1, end: 1 }, examples: { flag: before.text, ok: after.text } }) }] });
    });
    const result = await runLearning(f, model, { ...initialState(), ...(previous ? { version: 34 as const } : {}),
      phase: "triage", chunks: 1, batches: 1, harvestDone: true }, [candidate]);
    expect(prompts, result.summary).toHaveLength(1);
    expect(prompts[0]!.includes("supplied alternative")).toBe(mode === "on" || mode === "abstain");
    const [entry] = [...snapshotNotes(f.writer, f.project).files.values()].map(parseEntry);
    expect(entry, result.summary).toBeDefined();
    if (mode === "negated" || mode === "unsupported") expect(entry!.text).not.toContain("Considered and ruled out");
    await f.index();
    if (entry!.mex.status === "proposed") tickLearned(entry!.mex.id, knowledgeOptions(f));
    f.hook("dates", "SessionStart", { source: "startup" });
    const reply = f.hook("dates", "PreToolUse", { tool_name: "Write", tool_use_id: "reintroduce",
      tool_input: { file_path: join(f.root, path), content: before.text + "\n" } });
    expect(reply.includes("deny"), reply).toBe(mode === "on");
    if (mode === "on") {
      expect(reply).toContain("keeps time zones");
      expect(reply).toContain("doubled the bundle");
    }
  } finally { f.close(); }
}, 60_000);

it.each(["located", "removed", "duplicate", "example", "retired", "configured", "resume v40"])(
  "checks a reviewed target against the pinned tree before publication (%s)", async scenario => {
  const f = fixture();
  try {
    const at = "2026-05-01T00:00:00Z", file = "sdk/client.ts", other = "api/endpoint.ts";
    const retired = scenario === "retired", configured = scenario === "configured";
    const quote = retired ? "Use InternalEventDecoder to read events here."
      : configured ? "Never add bypassScopes to this configuration."
      : "`handleRetry` and `handleDelivery` now check `isReplayEvent` before writing to the queue.";
    const claim = retired ? "Use `InternalEventDecoder` to read events."
      : configured ? "Never add `bypassScopes` to the workspace configuration."
      : "In all event handlers, check `isReplayEvent` before writing to the queue.";
    const config = "workspace.yml";
    const path = retired ? "api/retired.ts" : configured ? config : undefined;
    const code = "function handleRetry(){ return isReplayEvent(); }\nfunction handleDelivery(){ return isReplayEvent(); }\n";
    writeFileSync(join(f.root, file), scenario === "example" ? 'const example = "handleRetry(); handleDelivery(); isReplayEvent()";' : code);
    if (scenario === "duplicate") writeFileSync(join(f.root, other), code);
    if (configured) writeFileSync(join(f.root, config), "bypassScopes:\n  - abc\n");
    f.git("add", ".");
    f.git("-c", "commit.gpgsign=false", "commit", "-qm", "Install event handling");
    f.head = f.git("rev-parse", "HEAD");
    const reviewer = sourceDigest("reviewer"), hash = sourceDigest(quote);
    const candidate: Candidate = { id: "gh:thread:1", kind: path ? "review-thread" : "conversation", pull: 1,
      path, text: quote, hash, link: "https://github.com/acme/service/pull/1#discussion_r1", at, nodeIds: ["r1"],
      lines: [{ id: "r1", at, path, text: quote, role: "maintainer", reviewer, hash }],
      prState: "merged", changedPaths: [path ?? file], reviewers: [reviewer], signal: "strong",
      weights: { actedOn: true, familiar: false, guidelineLink: false, generalising: true, smallPr: true, hotUnknown: false } };
    const scope = configured ? [config] : ["api/"];
    const model = vi.fn<typeof runModel>(async request => {
      if (request.role === "cheap") return modelReply({ o: [{ i: "i1", q: quote, n: claim,
        k: "api-design", s: scope, f: "stated", g: true, r: "changed" }] });
      if (isGatePrompt(request.prompt)) return modelReply(gateReply(request.prompt));
      if (isNormPrompt(request.prompt)) return modelReply({ norms: [{
        text: claim, kind: "api-design", scope, support: ["o1"], patternable: false,
      }] });
      throw Error("Unexpected paid stage");
    });
    const result = await runLearning(f, model, { ...initialState(), ...(scenario === "resume v40" ? { version: 40 as const } : {}),
      phase: "triage", chunks: 1, batches: 1, harvestDone: true }, [candidate]);
    const [entry] = [...snapshotNotes(f.writer, f.project).files.values()].map(parseEntry);
    expect(entry, result.summary).toBeDefined();
    expect(entry!.mex.status, result.summary).toBe(retired || configured ? "proposed" : "active");
    if (retired || configured) return;
    const relocated = scenario === "located" || scenario === "removed";
    expect(entry!.mex.scope).toEqual([relocated ? file : "api/**"]);
    if (!relocated) return;
    expect(entry!.mex.one_line).toBe("In `handleRetry` and `handleDelivery`, check `isReplayEvent` before writing to the queue.");
    expect(entry!.mex.checks).toContainEqual(expect.objectContaining({ kind: "symbol", role: "complete",
      target: { file, symbol: "handleRetry" } }));
    expect(entry!.mex.checks).toContainEqual(expect.objectContaining({ kind: "pattern", role: "complete",
      target: expect.objectContaining({ scope: file, pattern: "isReplayEvent" }) }));
    await f.index();
    if (scenario === "removed") {
      writeFileSync(join(f.root, file), "export const client = 1; // isReplayEvent\n");
      await f.index();
      await nativeRequest({ ...judgeRequest(f), action: "evaluate", store: true });
    }
    f.hook("replay", "SessionStart", { source: "startup" });
    const read = (name: string) => f.hook("replay", "PostToolBatch", { tool_calls: [{ tool_name: "Read",
      tool_input: { file_path: join(f.root, name) }, tool_response: readFileSync(join(f.root, name), "utf8") }] });
    expect(read(other)).not.toContain(claim);
    expect(read(file).includes("isReplayEvent")).toBe(scenario === "located");
  } finally { f.close(); }
}, 60_000);

it("keeps a separate count of issue candidates that pass sorting", async () => {
  const f = fixture();
  try {
    const issue = (n: number): Candidate => ({ id: `gh:issue:${n}`, kind: "issue", link: `https://github.com/acme/service/issues/${n}`,
      hash: `sha256:${"a".repeat(64)}`, nodeIds: [], at: "2026-05-01T00:00:00Z", text: "The old protocol omits the version handshake.",
      signal: "weak", reviewers: [], weights: { actedOn: false, familiar: false, guidelineLink: false, generalising: false, smallPr: false, hotUnknown: false } });
    const model = vi.fn<typeof runModel>(async request => {
      if (request.role === "best") return modelReply({ policies: [], norms: [] });
      return modelReply({ o: [{ i: "i1", q: "The old protocol omits the version handshake.",
        k: "api-design", s: "repo", n: "Require the version handshake.", f: "stated", g: false, r: "unknown" }] });
    });
    const result = await runLearning(f, model, { ...initialState(), phase: "triage", chunks: 1, batches: 1, harvestDone: true }, [issue(1), issue(2)]);
    expect(model).toHaveBeenCalledTimes(2);
    expect(result.summary).toContain("Counted 1 issue source kept.");
    expect(result.receipt).toMatchObject({ counts: { "trial.issues": 1 }, entries: [] });
  } finally { f.close(); }
}, 60_000);

it.each([
  ["absent", "no-console", undefined, 1],
  ["mid-run setting change", "no-console", undefined, 1],
  ["old checkpoint", "no-console", undefined, 1],
  ["disabled", "no-console", "off", 1],
  ["disabled array", "@plugin/a~b", [0, { option: "private" }], 1],
  ["enabled", "no-console", "error", 0],
  ["unknown", "no-console", "unknown", 0],
  ["default", "no-console", "off", 0],
  ["opt out", "no-console", "off", 0],
  ["enabled while off", "no-console", "error", 0],
] as const)("receipts linter suggestions and alternatives only after the gate saves them (%s)", async (mode, rule, severity, count) => {
  const f = fixture();
  try {
    if (mode !== "default" && mode !== "old checkpoint") {
      setLearningTrial(f.writer, "learning.linter", "on", f.root);
      if (mode === "opt out" || mode === "enabled while off") setLearningTrial(f.writer, "learning.linter", "off", f.root);
    }
    const config = join(f.root, ".eslintrc.json");
    const writeRule = (value: unknown) => writeFileSync(config, JSON.stringify({ rules: { eqeqeq: "error", [rule]: value } }) + "\n");
    writeRule(severity);
    f.git("add", ".eslintrc.json");
    f.git("-c", "commit.gpgsign=false", "commit", "-qm", "Add lint settings");
    f.head = f.git("rev-parse", "HEAD");
    const review = (n: number, text: string, path: string): Candidate => ({ id: `gh:thread:${n}`, kind: "review-thread",
      link: `https://github.com/acme/service/pull/${n}#discussion_r${n}`, pull: n, hash: `sha256:${"a".repeat(64)}`, nodeIds: [],
      at: "2026-05-01T00:00:00Z", text, path, signal: "strong", reviewers: [sourceDigest("reviewer")],
      weights: { actedOn: false, familiar: false, guidelineLink: true, generalising: true, smallPr: true, hotUnknown: false } });
    const lint = review(1, "Avoid console output in `api/endpoint.ts`. It bypasses the structured log.", "api/endpoint.ts");
    const decision = review(2, "Use the local client in `sdk/client.ts`. The team ruled out a remote proxy because offline requests must work.", "sdk/client.ts");
    const model = vi.fn<typeof runModel>(async request => {
      if (request.role === "cheap") return modelReply({ o: [lint, decision].map((item, i) => ({
        i: "i" + (i + 1), q: item.text, n: item.text.split(". ")[0] + ".", ...(i ? { w: "Offline requests must work." } : {}),
        k: "api-design", s: [item.path], f: i ? "decision" : "stated", g: true, r: "unknown",
      })) });
      if (isNormPrompt(request.prompt)) {
        if (mode === "mid-run setting change") setLearningTrial(f.writer, "learning.linter", "off", f.root);
        const observations = promptObservations(request.prompt);
        return modelReply({ policies: [], norms: observations.map(item => ({
          text: item.norm, kind: item.kind, scope: item.scope, support: [item.id], patternable: false,
          ...(item.pr === 1 ? { lint: { config: ".eslintrc.json", rule } }
            : { alternatives: [{ option: "Remote proxy", reason: "offline requests must work" }] }),
        })) });
      }
      return modelReply({ verdicts: [] });
    });
    const state = initialState();
    if (mode === "old checkpoint") state.version = 28;
    const result = await runLearning(f, model, { ...state, phase: "triage", chunks: 1, batches: 1, harvestDone: true }, [lint, decision]);
    expect(result.receipt?.counts["trial.linter"] ?? 0, JSON.stringify(result.receipt)).toBe(count);
    expect(result.receipt.entries).toContainEqual(expect.objectContaining({ alternatives: 1 }));
    expect(result.summary).toContain("Counted 1 alternative stored.");
    const entries = [...snapshotNotes(f.writer, f.project).files.values()].map(parseEntry);
    const found = entries.find(entry => entry.text.includes("enable `" + rule + "`"));
    if (!count) {
      expect(found).toBeUndefined();
      expect(entries.some(entry => entry.text.includes("Avoid console output"))).toBe(severity !== "error");
      return;
    }
    expect(result.summary).toContain("Counted 1 linter suggestion saved.");
    const id = found!.mex.id;
    expect(result.receipt.entries).toContainEqual(expect.objectContaining({ id, linter: true }));
    if (severity === undefined) return;
    expect(found!.mex.checks).toContainEqual(expect.objectContaining({
      kind: "key", role: "complete", target: { file: ".eslintrc.json", pointer: rule === "no-console" ? "/rules/no-console" : "/rules/@plugin~1a~0b/0" },
      saw: { value: Array.isArray(severity) ? 0 : "off" },
    }));
    expect(JSON.stringify(found)).not.toContain("private");
    const options = knowledgeOptions(f);
    await f.index();
    if (found!.mex.status === "proposed") tickLearned(id, options);
    expect(recallLearned(id, options)).toMatchObject({ verdict: "held", action: "given" });
    writeFileSync(config, JSON.stringify({ rules: { eqeqeq: "warn", [rule]: severity } }));
    await f.index();
    await nativeRequest({ ...judgeRequest(f), action: "evaluate", store: true });
    expect(recallLearned(id, options)).toMatchObject({ verdict: "held", action: "given" });
    writeRule(Array.isArray(severity) ? ["error"] : "error");
    await f.index();
    await nativeRequest({ ...judgeRequest(f), action: "evaluate", store: true });
    expect(recallLearned(id, options)).toMatchObject({ verdict: "broken", action: "withheld" });
  } finally { f.close(); }
}, 60_000);

it("checks a scoped diff only when idle and settles a once-delivered pointer by rule id", async () => {
  const f = fixture();
  try {
    // Keep api below the broad-scope cutoff so this exercises scoped prose.
    writeFileSync(join(f.root, "sdk", "config.ts"), "export const config = {};\n");
    writeFileSync(join(f.root, "sdk", "types.ts"), "export type Client = { id: string };\n");
    await f.index();
    const accepted = await propose([{ producer: "learn-deeper", key: "prose-rule", kind: "rule", text: "Use a named endpoint value so logs show the full route.",
      source: { type: "mined", ref: "api/endpoint.ts" }, evidenceClass: "mined", model: "none", anchors: { scope: ["api/**"] },
      checks: [{ kind: "scope", role: "complete", target: { glob: "api/**" } }] }], { home: f.home, projectPath: f.checkout });
    expect(accepted[0]).toMatchObject({ status: "accepted" });
    const id = (accepted[0] as { entryId: string }).entryId;
    const now = Date.now(), file = join(f.root, "api", "endpoint.ts");
    setLearningTrial(f.writer, "learning.stopCheck", "on", f.root);
    const payload = { tool_name: "Edit", tool_input: { file_path: file, old_string: "endpoint = 2", new_string: "endpoint = 3" }, tool_response: "Edited file" };
    f.hook("first", "SessionStart", { source: "startup" });
    f.hook("first", "PreToolUse", payload);
    writeFileSync(file, "export const endpoint = 3;\n");
    f.hook("first", "PostToolUse", payload);
    expect(f.hook("first", "Stop")).not.toContain("deny");
    let clock = now;
    const model = vi.fn<typeof runModel>(async request => {
      expect(request).toMatchObject({ purpose: STOP_CHECK, setup: "mixed", role: "cheap", automatic: { measuredUsageOnly: true } });
      expect(readdirSync(request.executionDirectory!)).toEqual([]);
      expect(request.prompt).toContain("+export const endpoint = 3;");
      return modelReply({ rules: [{ id, verdict: "likely-broken", line: "api/endpoint.ts:1" }] });
    });
    registerJobKind(createStopCheckKind(model, () => clock));
    queueStopChecks(f.writer, enqueueJob, now);
    const job = f.writer.db.prepare("SELECT id FROM jobs WHERE kind=?").get(STOP_CHECK);
    expect(job).toBeTruthy();
    const only = new Set([String(job!.id)]);
    await runOneBatch(f.writer, ownerId("foreground"), { only });
    expect(model).not.toHaveBeenCalled();
    clock += 11 * 60_000;
    model.mockImplementationOnce(async () => { throw new ModelRunError("launch", "claude"); });
    f.writer.db.prepare("UPDATE jobs SET state='queued' WHERE id=?").run(job!.id);
    await runOneBatch(f.writer, ownerId("foreground"), { only });
    expect(model).toHaveBeenCalledTimes(1);
    expect(f.writer.db.prepare("SELECT state,reason FROM jobs WHERE id=?").get(job!.id)).toMatchObject({
      state: "waiting", reason: "The model command could not start.",
    });
    expect(requeueReadyJobs(f.writer, String(job!.id))).toBe(0);
    clock += 30_000;
    expect(requeueReadyJobs(f.writer, String(job!.id))).toBe(1);
    await runOneBatch(f.writer, ownerId("foreground"), { only });
    expect(model).toHaveBeenCalledTimes(2);
    const pointerDir = join(f.writer.location.directory, "learn-stop-pointers"), name = shortHash(f.checkout);
    const pointer = JSON.parse(readFileSync(join(pointerDir, `${name}.json`), "utf8"));
    expect(pointer.flags).toMatchObject([{ id, path: "api/endpoint.ts", line: 1 }]);
    expect(JSON.stringify(pointer)).not.toContain("export const");
    f.hook("next", "SessionStart", { source: "startup" });
    expect(f.hook("next", "UserPromptSubmit", { prompt: "Continue with the API" })).toContain(`mex recall ${id}`);
    expect(f.hook("next", "UserPromptSubmit", { prompt: "Continue with the API" })).not.toContain(`mex recall ${id}`);
    writeFileSync(file, "export const endpoint = 4;\n");
    f.hook("next", "SessionEnd", { reason: "other" });
    queueStopChecks(f.writer, enqueueJob, clock);
    const count = `learning.stopCheck.counts.${id}`;
    expect(JSON.parse(f.writer.setting(f.project, count)!)).toEqual({ followed: 1, ignored: 0 });
    writeFileSync(join(pointerDir, `${name}.shown`), JSON.stringify({ ...pointer, at: now, session: "ignored", agent: "claude-code",
      flags: [{ ...pointer.flags[0], hash: diffLocations("api/endpoint.ts", "@@ -1 +1 @@\n+export const endpoint = 4;\n").get("api/endpoint.ts:1") }] }));
    queueStopChecks(f.writer, enqueueJob, clock);
    expect(JSON.parse(f.writer.setting(f.project, count)!)).toEqual({ followed: 1, ignored: 1 });
  } finally { f.close(); }
}, 60_000);

it("rejects a likely break outside the supplied new-side diff and the rule's scope", () => {
  const id = "mx_deep" + "d".repeat(32);
  const lines = diffLocations("api/file.ts", "--- a/api/file.ts\n+++ b/api/file.ts\n@@ -4,2 +4 @@\n-removed\n-old\n+new\n");
  const flags = (line: string, paths = ["api/file.ts"]) => stopCheckFlags(JSON.stringify({ rules: [{ id, verdict: "likely-broken", line }] }), new Map([[id, paths]]), lines);
  expect(flags("api/file.ts:4")).toHaveLength(1);
  expect(flags("api/file.ts:5")).toEqual([]);
  expect(flags("api/file.ts:4", ["sdk/file.ts"])).toEqual([]);
});
