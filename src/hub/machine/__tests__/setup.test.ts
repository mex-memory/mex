import { MachineDeepOfferSchema, MachineDeepRunSchema, MachineJobsSchema, MachineReviewQueueSchema, MachineSetupAnswerResultSchema, MachineSetupLearningSchema,
  MachineSetupSnapshotSchema, MachineSetupStepSchema, type MachineSetupQuestion, type MachineSetupStep } from "@mex/hub-contracts/machine";
import * as children from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as evaluator from "../../../judge/native.js";
import * as checker from "../../../knowledge/check.js";
import * as agents from "../../../model-runner/agents.js";
import { refreshRuleFiles } from "../../../knowledge/rule-cache.js";
import { expand } from "../../../knowledge/store.js";
import { offerLearning } from "../../../learn-deeper/offer.js";
import * as reviewRead from "../../../learn-deeper/review-read.js";
import { Plan, reviewWindow } from "../../../learn-deeper/plan.js";
import type { ReviewRun } from "../../../learn-deeper/review-read.js";
import * as learningQuote from "../../../learn-deeper/quote.js";
import { LEARNING_DISMISSED } from "../../../learn-deeper/queue.js";
import { activityKey, deepRulesKey } from "../../../learn-deeper/activity.js";
import { learningRunPrefix } from "../../../record/learning-rows.js";
import { initialState, reviewRowsKey } from "../../../learn-deeper/pipeline.js";
import { createLearnKind } from "../../../learn-deeper/job.js";
import { ModelRunError } from "../../../model-runner/errors.js";
import { SourceError } from "../../../learn-deeper/forge.js";
import * as model from "../../../model-runner/index.js";
import { openRecord, openRecordReadOnly, projectIdentity, type RecordWriter } from "../../../record/index.js";
import { checkoutKey } from "../../../record/project.js";
import { blockedReason, enqueueJob, jobKind, recoverInterruptedJobs, registerJobKind, requeueReadyJobs, requestJob, runOneBatch, type JobRow } from "../../../record/jobs.js";
import { writeFactFile, type SetupRun } from "../../../repo-start/facts.js";
import { skippedFacts } from "../../../repo-start/history/job.js";
import { readAnswers } from "../../../repo-start/questions/answers.js";
import { createMachineHubApp } from "../app.js";
import { HubSessions } from "../security.js";

vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile), execFileSync: vi.fn(actual.execFileSync),
    execSync: vi.fn(actual.execSync), spawn: vi.fn(actual.spawn), spawnSync: vi.fn(actual.spawnSync) };
});

const ORIGIN = "http://127.0.0.1:41887";
const NOW = Date.parse("2026-11-25T12:00:00.000Z");
const iso = (offset = 0) => new Date(NOW + offset).toISOString();
const childCalls = [children.execFile, children.execFileSync, children.execSync, children.spawn, children.spawnSync];

let base: string, writer: RecordWriter, hooks: DatabaseSync, sessions: HubSessions, auth: ReturnType<typeof signIn>;
let clock: number, app: ReturnType<typeof createMachineHubApp>;
const location = () => ({ home: join(base, ".mex"), isNetwork: () => false });

function signIn() {
  const { session, cookie } = sessions.create();
  return { csrf: session.csrfToken, cookie: `${sessions.cookieName}=${cookie}` };
}

function connect() {
  return createMachineHubApp({ ...location(), sessions, homeId: "setup-test-home", version: "test",
    mode: "terminal", now: () => clock, env: process.env });
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-machine-setup-")));
  clock = NOW;
  vi.stubEnv("MEX_HOME", base);
  vi.stubEnv("MEX_OFF", "0");
  vi.stubEnv("MEX_BACKGROUND", "0");
  vi.stubEnv("GH_TOKEN", "fixture-access");
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("The setup tests do not use external services."); }));
  vi.stubEnv("CODEX_HOME", join(base, "codex"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(base, "claude"));
  writer = openRecord(location());
  hooks = new DatabaseSync(writer.location.hooks);
  const directory = resolve("native/record/schema/hooks");
  for (const file of readdirSync(directory).filter(name => name.endsWith(".sql")).sort()) {
    hooks.exec(readFileSync(join(directory, file), "utf8"));
    hooks.exec(`PRAGMA user_version=${Number(file.slice(0, 4))}`);
  }
  hooks.prepare("PRAGMA journal_mode=WAL").get();
  sessions = new HubSessions(writer.location.home, () => clock);
  auth = signIn();
  app = connect();
});

afterEach(() => {
  app.close();
  hooks.close();
  writer.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

function request(path: string, init: RequestInit = {}, login: typeof auth | null = auth) {
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", new URL(ORIGIN).host);
  if (login) headers.set("cookie", login.cookie);
  return app.request(ORIGIN + "/api/v1" + path, { ...init, headers });
}

function post(path: string, body: unknown, key: string | null = randomUUID(), overrides: Record<string, string> = {}, login: typeof auth | null = auth) {
  return request(path, {
    method: "POST", headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", "x-mex-csrf": login?.csrf ?? auth.csrf,
      "content-type": "application/json", ...(key === null ? {} : { "idempotency-key": key }), ...overrides },
    body: JSON.stringify(body),
  }, login);
}

function git(cwd: string, ...args: string[]) {
  return children.execFileSync("git", ["-C", cwd, "-c", "user.email=t@example.test", "-c", "user.name=Tester",
    "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: "pipe", timeout: 5_000, windowsHide: true }).trim();
}

type Repo = { id: string; path: string };
const setupPath = (repo: Repo, suffix: string) => "/setup/" + repo.id + "/" + suffix;

function setRun(repo: Repo, fields: Partial<SetupRun> = {}) {
  writeFactFile(writer.location, repo.id, "setup.json", {
    version: 1, last_run: iso(), caller: "person", checkout: repo.path, ms: 314, commands_saved: true,
    found: { packages: 2, recipes: 3, rule_files: 2, rule_conflicts: 1, hints: 3 },
    exclude: { file: null, block: true }, ...fields,
  } satisfies SetupRun);
}

function project(name = "repo", scanned = true) {
  const path = join(base, name);
  mkdirSync(path);
  git(path, "init", "-q");
  writeFileSync(join(path, "README.md"), "# " + name + "\n");
  writeFileSync(join(path, "package.json"), '{"scripts":{"test":"node --test"}}\n');
  writeFileSync(join(path, "Makefile"), "test:\n\ttrue\n");
  git(path, "add", ".");
  git(path, "commit", "-qm", "Initial files");
  git(path, "remote", "add", "origin", "https://github.com/example/setup-docs.git");
  const { id } = writer.register(projectIdentity(path));
  const repo = { id, path: checkoutKey(path) };
  if (scanned) setRun(repo);
  return repo;
}

function ruleQuestion(repo: Repo) {
  writeFileSync(join(repo.path, "AGENTS.md"), "## Testing\n\nRun `npm test` before pushing.\n");
  writeFileSync(join(repo.path, "CLAUDE.md"), "## Testing\n\nRun `make test` before pushing.\n");
  refreshRuleFiles({ ...location(), projectPath: repo.path }, new Date(NOW));
}

function moreQuestions(repo: Repo) {
  const names = ["first.ts", "second.ts"];
  for (const name of names) writeFileSync(join(repo.path, name), "// generated file\n");
  writeFactFile(writer.location, repo.id, "code-facts.json", {
    ...skippedFacts("no commits"), checkout: repo.path, skipped: null,
    generated: names.map(path => ({ path, signal: "marker" })),
    hand_edited: names.map(path => ({ path, commits: 3 })),
  });
}

function seedJob(repo: Repo, kind: string, fields: Partial<JobRow> = {}) {
  const id = fields.id ?? randomUUID(), created = fields.created_at ?? iso(-1_000);
  writer.db.prepare(`INSERT INTO jobs(id,project_id,kind,state,reason,request,created_at,updated_at,finished_at,progress,params)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, repo.id, kind, fields.state ?? "queued", fields.reason ?? null, fields.request ?? null,
    created, created, fields.finished_at ?? null, fields.progress ?? null, fields.params ?? JSON.stringify({ checkout: repo.path }));
  return id;
}

function readJob(id: string) {
  return writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as unknown as JobRow | undefined;
}

function consent(repo: Repo) {
  return writer.db.prepare("SELECT key,value FROM settings WHERE scope=? AND key LIKE 'hub.setup.consent.%'").all(repo.id)
    .map(({ value }) => JSON.parse(String(value)));
}

async function snapshot(path: string, ready: (data: ReturnType<typeof MachineSetupSnapshotSchema.parse>) => boolean) {
  return vi.waitFor(async () => {
    const response = await request(path);
    expect(response.status).toBe(200);
    const data = MachineSetupSnapshotSchema.parse(await response.json());
    expect(!data.updatingSince && ready(data), JSON.stringify(data).slice(0, 650)).toBe(true);
    return data;
  }, { interval: 20, timeout: 2_500 });
}

async function setup(repo: Repo) {
  return (await snapshot("/setup?repo=" + repo.id, data => !!data.repo)).repo!;
}

const source = { host: "github.com", slug: "example/setup-docs" } as const;

function offerAccess() {
  const bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, process.platform === "win32" ? "codex.cmd" : "codex"), "", { mode: 0o755 });
  const detect = agents.detectAgents;
  vi.spyOn(agents, "detectAgents").mockImplementation(options => detect({ ...options, userHome: base, env: { PATH: bin } }));
  vi.stubEnv("MEX_HOOK_BINARY", process.execPath);
  vi.spyOn(learningQuote, "deepAgentStatus").mockResolvedValue([
    { id: "codex", name: "Codex" }, { id: "claude-code", name: "Claude Code" },
  ]);
  return vi.spyOn(reviewRead, "selectReviewAccess").mockResolvedValue({ source, visibility: "private", parent: false });
}

async function offer(repo: Repo) {
  const response = await post(setupPath(repo, "analysis-offer"), {});
  return MachineDeepOfferSchema.parse(await response.json());
}

async function quote(repo: Repo, agent: "claude-code" | "codex" = "codex") {
  const { revision } = await offer(repo);
  const response = await post(setupPath(repo, "quote"), { expectedRevision: revision, agent });
  expect(response.status).toBe(200);
  const raw = await response.text();
  expect(raw).not.toMatch(/tokens|ceiling|unlimited|recentUse|seconds|minutes/iu);
  const data = MachineSetupLearningSchema.parse(JSON.parse(raw));
  if (data.state !== "offered" || !data.quote.revision) throw new Error("Expected a bound quote: " + JSON.stringify(data));
  return { ...data.quote, revision: data.quote.revision };
}

function act(repo: Repo, step: MachineSetupStep, action: "pause" | "resume" | "cancel", key?: string) {
  return post(setupPath(repo, "steps/" + step.jobId), { action, expectedRevision: step.revision }, key);
}

function ref({ id, revision }: MachineSetupQuestion) { return { id, revision }; }

describe("machine Setup reads", () => {
  it("reads both snapshots and an older job without changing bytes, spawning, or preparing a quote", async () => {
    const repo = project();
    ruleQuestion(repo);
    moreQuestions(repo);
    const old = seedJob(repo, "graph-build", { state: "done", finished_at: iso(-5_000), created_at: iso(-6_000) });
    writer.db.prepare("INSERT INTO job_results VALUES(?,0,?)").run(old, "Code map built: 12 files");
    for (let i = 0; i < 101; i++) seedJob(repo, "graph-refresh", { created_at: iso(i) });
    writer.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const files = [writer.location.record, writer.location.hooks, ...readdirSync(repo.path, { recursive: true, withFileTypes: true })
      .filter(file => file.isFile()).map(file => join(file.parentPath, file.name)),
      ...readdirSync(join(writer.location.home, "projects", repo.id)).map(file => join(writer.location.home, "projects", repo.id, file))];
    const before = files.map(file => readFileSync(file));
    const quotePath = vi.spyOn(learningQuote, "prepareLearningQuote");
    const runModel = vi.spyOn(model, "runModel");
    const network = vi.fn(() => { throw new Error("network on GET"); });
    vi.stubGlobal("fetch", network);
    for (const call of childCalls) vi.mocked(call).mockClear();

    expect((await snapshot("/setup", data => !!data.repos)).repos).toEqual([
      { repoId: repo.id, checkout: repo.path, status: "done" },
    ]);
    const data = await setup(repo);
    expect(data).toMatchObject({ checkout: repo.path, summary: { elapsedMs: 314, commandsSaved: true },
      steps: [{ jobId: old, state: "done", summary: "Code map built: 12 files" }] });
    expect(data.questions).toHaveLength(3);
    expect(data.questions[0]).toMatchObject({ type: "rule-conflict" });
    expect(data.questions[0]?.suggested).toBeUndefined();
    expect(data.offerRevision).toMatch(/^[a-f0-9]{64}$/u);
    expect(data.learnDeeper).toBeUndefined();
    expect(MachineJobsSchema.parse(await (await request("/jobs")).json()).some(job => job.id === old)).toBe(false);
    const focused = MachineJobsSchema.parse(await (await request("/jobs?job=" + old)).json());
    expect(focused).toHaveLength(100);
    expect(focused.at(-1)).toMatchObject({ id: old, repoId: repo.id, state: { phase: "done" } });

    expect(files.map(file => readFileSync(file))).toEqual(before);
    for (const call of [...childCalls, network, quotePath, runModel]) expect(call).not.toHaveBeenCalled();
    expect((await request("/setup?repo=../repo")).status).toBe(400);
    expect((await request("/setup?repo=" + repo.id + "&other=1")).status).toBe(400);
    expect((await request("/setup", {}, null)).status).toBe(401);
  });

  it("shows the most recent setup worktree and preserves each step's checkout", async () => {
    const repo = project();
    const folder = join(base, "later worktree");
    git(repo.path, "worktree", "add", "-qb", "later", folder);
    writer.register(projectIdentity(folder));
    const worktree = checkoutKey(folder);
    seedJob(repo, "file-index", { state: "done", finished_at: iso(-900) });
    const map = seedJob({ ...repo, path: worktree }, "graph-build", { created_at: iso(-100), progress: "41 of 72 files" });
    setRun(repo, { checkout: worktree });
    const data = await setup(repo);
    expect(data.checkout).toBe(worktree);
    expect(data.steps).toMatchObject([{ scope: repo.path }, { jobId: map, scope: worktree, progress: { done: 41, total: 72 } }]);

    app.close();
    setRun(repo, { checkout: undefined });
    app = connect();
    expect((await setup(repo)).checkout).toBe(worktree);

    app.close();
    git(repo.path, "worktree", "remove", worktree);
    app = connect();
    const missing = await setup(repo);
    expect(missing).toMatchObject({ checkout: worktree, missingCheckout: true });
    expect(missing.offerRevision).toBeUndefined();
  });

  it("keeps the last good setup when a later sample cannot read the record", async () => {
    const repo = project();
    const job = seedJob(repo, "graph-build");
    const state = await setup(repo);
    const step = state.steps[0]!;
    expect((await act(repo, step, "pause")).status).toBe(200);
    writer.db.exec("ALTER TABLE jobs RENAME TO jobs_away");
    try {
      const data = await snapshot("/setup?repo=" + repo.id, value => !!value.issue);
      expect(data.repo?.steps[0]).toMatchObject({ jobId: job, state: "paused" });
    } finally {
      writer.db.exec("ALTER TABLE jobs_away RENAME TO jobs");
    }
  });
});

describe("machine Setup job controls", () => {
  it("S11 pauses, replays, resumes and cancels a real code map row and publishes the change", async () => {
    const repo = project();
    const { job } = enqueueJob(writer, { kind: "graph-build", projectId: repo.id, params: { checkout: repo.path } });
    const before = (await setup(repo)).steps[0]!;
    const stream = (await request("/events")).body!.getReader();
    try {
      await stream.read();
      const response = await act(repo, before, "pause", "pause");
      expect(response.status).toBe(200);
      const paused = MachineSetupStepSchema.parse(await response.json());
      expect(paused.state).toBe("paused");
      const change = new TextDecoder().decode((await stream.read()).value);
      expect(change).toContain('event: change\ndata: {"topics":["setup","jobs"]}');
      expect(await (await act(repo, before, "pause", "pause")).json()).toEqual(paused);
      expect((await act(repo, before, "cancel")).status).toBe(409);
      const resumed = MachineSetupStepSchema.parse(await (await act(repo, paused, "resume")).json());
      expect(resumed.state).toBe("queued");
      expect(await (await act(repo, resumed, "cancel")).json()).toMatchObject({ state: "cancelled" });
      expect(readJob(job.id)?.state).toBe("cancelled");
    } finally { await stream.cancel(); }
  });

  it.each(["graph-build", "learn-deeper"])("honours pending pause and cancel for the %s stand-in", async kind => {
    const repo = project();
    const original = jobKind(kind)!;
    let started!: () => void, finish!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    const finishBatch = new Promise<void>(resolve => { finish = resolve; });
    registerJobKind({ name: kind, label: original.label, scope: "project", sideEffects: "none", async runBatch({ progress }) {
      progress?.("1 of 4 batches");
      started();
      await finishBatch;
      return { checkpoint: { done: 1 }, done: false, progress: "1 of 4 batches" };
    } });
    const { job } = enqueueJob(writer, { kind, projectId: repo.id, params: { checkout: repo.path } });
    const batch = runOneBatch(writer, "stand-in", { only: new Set([job.id]) });
    try {
      await running;
      const step = (await setup(repo)).steps[0]!;
      expect(step.state).toBe("running");
      expect(await (await act(repo, step, "pause")).json()).toMatchObject({ state: "running", pending: "pause" });
      expect(readJob(job.id)?.request).toBe("pause");
      finish();
      await batch;
      const paused = (await setupAfterChange(repo, "paused")).steps[0]!;
      const resumed = MachineSetupStepSchema.parse(await (await act(repo, paused, "resume")).json());
      expect(resumed.state).toBe("queued");
      expect(await (await act(repo, resumed, "cancel")).json()).toMatchObject({ state: "cancelled" });
      const index = await snapshot("/setup", data => !!data.repos);
      expect(index.repos?.find(row => row.repoId === repo.id)?.status).toBe(kind === "learn-deeper" ? "done" : "stopped");
    } finally {
      finish();
      await batch;
      registerJobKind(original);
    }
  }, 18_000);

  it("rejects unsafe writes and caps the body before changing a job", async () => {
    const repo = project();
    const jobId = seedJob(repo, "file-index");
    const step = (await setup(repo)).steps[0]!;
    const path = setupPath(repo, "steps/" + jobId);
    const body = { action: "pause", expectedRevision: step.revision };
    for (const [headers, status] of [
      [{ host: "example.test" }, 400], [{ origin: "http://example.test" }, 403],
      [{ "sec-fetch-site": "cross-site" }, 403], [{ "x-mex-csrf": "wrong" }, 403],
    ] as const) expect((await post(path, body, undefined, headers)).status).toBe(status);
    expect((await post(path, body, undefined, {}, null)).status).toBe(401);
    expect((await post(path, body, null)).status).toBe(400);
    const large = await post(path, { ...body, extra: "x".repeat(64 << 10) });
    expect(large.status).toBe(400);
    expect(await large.json()).toMatchObject({ detail: expect.stringContaining("64 KiB") });
    expect(readJob(jobId)?.state).toBe("queued");
  });

  it("returns a retryable 503 when the record stays busy", async () => {
    const repo = project();
    seedJob(repo, "graph-build");
    const step = (await setup(repo)).steps[0]!;
    writer.db.exec("BEGIN IMMEDIATE");
    try {
      const response = await act(repo, step, "pause", "retryable");
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "MEX_BUSY" });
    } finally { writer.db.exec("ROLLBACK"); }
    expect((await act(repo, step, "pause", "retryable")).status).toBe(200);
  });
});

async function setupAfterChange(repo: Repo, state: JobRow["state"]) {
  return vi.waitFor(async () => {
    const response = await request("/setup?repo=" + repo.id);
    const { repo: data } = MachineSetupSnapshotSchema.parse(await response.json());
    expect(data?.steps[0]?.state).toBe(state);
    return data!;
  }, { interval: 75, timeout: 12_000 });
}

describe("learning approval", () => {
  it("reports a preparing offer only while the checkout is waiting for its local scan to start", async () => {
    const repo = project("registering", false);
    offerAccess();
    expect((await offer(repo)).preparing).toBeUndefined();
    const job = seedJob(repo, "repo-setup", { state: "running", params: JSON.stringify({ path: repo.path }) });
    const pending = await offer(repo);
    expect(pending).toMatchObject({ preparing: true, blocked: "Waiting for the local scan…" });
    const response = await post(setupPath(repo, "quote"), { expectedRevision: pending.revision, agent: "codex" });
    expect(await response.json()).toMatchObject({ state: "unavailable", reason: pending.blocked });
    writer.db.prepare("UPDATE jobs SET state='paused' WHERE id=?").run(job);
    expect((await offer(repo)).preparing).toBeUndefined();
    writer.db.prepare("UPDATE jobs SET state='running' WHERE id=?").run(job);
    seedJob(repo, "graph-build");
    expect((await offer(repo)).preparing).toBe(true);
    setRun(repo);
    const ready = await offer(repo);
    expect(ready.preparing).toBeUndefined();
    expect(ready.blocked).toBeUndefined();
  });

  it("B6 binds the terminal plan, records consent, queues one job and waits for the earlier map", async () => {
    const repo = project();
    const graph = seedJob(repo, "graph-build");
    const access = offerAccess();
    const prepare = vi.spyOn(learningQuote, "prepareLearningQuote");
    const shown = await quote(repo);
    const preflight = await prepare.mock.results[0]!.value;
    expect(preflight).toMatchObject({ state: "offered", plan: {
      agent: "codex", ceiling: "unlimited", reviewRead: true, harvest: { budget: "unlimited", source },
    } });
    expect(shown).toMatchObject({ agent: "Codex", privateRepo: true, checkout: repo.path,
      branch: git(repo.path, "symbolic-ref", "--short", "HEAD"),
      remote: { name: "origin", host: "github.com", slug: "example/setup-docs" },
      source: { host: "github.com", slug: "example/setup-docs", parent: false }, refresh: true, partial: true,
      sources: [
      { kind: "reviews" }, { kind: "docs", count: 1 }, { kind: "fixes", count: 0 }, { kind: "history" },
    ] });
    expect(shown.cost).toMatch(/ChatGPT subscription or by API usage/u);
    expect(shown.cost).toMatch(/cannot see that sign-in's permissions/u);
    expect(shown.cost).not.toMatch(/bill you \$|tokens|ceiling/iu);
    expect(shown.limits).toMatch(/18 months/u);
    expect(shown.head).toBe(git(repo.path, "rev-parse", "HEAD"));
    const body = { quoteRevision: shown.revision };
    expect((await post(setupPath(repo, "learn"), { ...body, ceiling: "unlimited" })).status).toBe(400);
    expect(consent(repo)).toEqual([]);
    expect(writer.db.prepare("SELECT id FROM jobs WHERE kind='learn-deeper'").all()).toEqual([]);
    expect(writer.setting("own-usage", "status.claude")).toBeUndefined();
    const logs = join(base, "claude", "projects", "test");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "test.jsonl"), JSON.stringify({ timestamp: iso(), type: "assistant", requestId: "req",
      message: { id: "reply", usage: { input_tokens: 1200, output_tokens: 100 } } }) + "\n");
    const [response, duplicate] = await Promise.all([post(setupPath(repo, "learn"), body, "learn"), post(setupPath(repo, "learn"), body, "learn")]);
    // No session scan on the approval request itself. Only a later follow-up reads the profile.
    expect(writer.setting("own-usage", "status.claude")).toBeUndefined();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(writer.db.prepare("SELECT input,output FROM own_usage WHERE agent='claude'").get()).toMatchObject({ input: 1200, output: 100 });
    expect(response.status).toBe(200);
    const raw = await response.text();
    const step = MachineSetupStepSchema.parse(JSON.parse(raw));
    expect(raw).not.toMatch(/tokens|ceiling|unlimited|recentUse|cost/iu);
    expect(await duplicate.json()).toEqual(step);
    expect(step).toMatchObject({ state: "queued", kind: "learn-deeper", scope: repo.path });
    expect(await (await post(setupPath(repo, "learn"), body, "learn")).json()).toEqual(step);
    expect(access).toHaveBeenCalledTimes(2);
    expect(writer.db.prepare("SELECT count(*) AS n FROM jobs WHERE kind='learn-deeper'").get()?.n).toBe(1);
    const job = readJob(step.jobId)!;
    const plan = Plan.parse(JSON.parse(job.params));
    expect(plan).toMatchObject({ agent: "codex", refresh: true, waitForSetup: true, reviewRead: true, ceiling: "unlimited",
      harvest: { budget: "unlimited", source, recentDecisions: true }, head: git(repo.path, "rev-parse", "HEAD") });
    expect(Number.isSafeInteger(plan.estimate) && plan.estimate > 0).toBe(true);
    expect(consent(repo)).toEqual([{
      version: 2, scope: "full-run", ...reviewWindow(new Date(NOW)), source: "from the dashboard", action: "learn-deeper",
      at: iso(), checkout: repo.path, jobId: step.jobId, agent: "codex", tokensEstimate: plan.estimate, revision: shown.revision, weekly: true,
    }]);
    const only = new Set([job.id]);
    expect(await runOneBatch(writer, "test", { only })).toBe("idle");
    requestJob(writer, graph, "pause");
    expect(await runOneBatch(writer, "test", { only })).toBe("idle");
    requestJob(writer, graph, "resume");
    expect(await runOneBatch(writer, "test", { only })).toBe("idle");
    requestJob(writer, graph, "cancel");
    const reader = openRecordReadOnly(location())!;
    try { expect(blockedReason(reader, job)).toBeUndefined(); } finally { reader.close(); }
  });

  it("L8 keeps the approved runner after a preference change and rejects an expired quote", async () => {
    const repo = project();
    offerAccess();
    const expired = await quote(repo);
    clock += 5 * 60_000;
    expect((await post(setupPath(repo, "learn"), { quoteRevision: expired.revision })).status).toBe(409);
    const approved = await quote(repo, "claude-code");
    expect(approved.agent).toBe("Claude Code");
    const started = await post(setupPath(repo, "learn"), { quoteRevision: approved.revision });
    expect(started.status).toBe(200);
    const { jobId } = await started.json();
    expect(writer.setting(repo.id, "learning.agent")).toBe("claude-code");
    expect(Plan.parse(JSON.parse(readJob(jobId)!.params))).toMatchObject({
      agent: "claude-code", ceiling: "unlimited", reviewRead: true, harvest: { budget: "unlimited" },
    });
    expect(consent(repo)).toEqual([expect.objectContaining({ agent: "claude-code", scope: "full-run", revision: approved.revision })]);
    writer.db.prepare("UPDATE settings SET value='codex' WHERE scope=? AND key='learning.agent'").run(repo.id);
    const run = MachineDeepRunSchema.parse(await (await request("/repos/" + repo.id + "/deep-analysis")).json()).run;
    expect(run).toMatchObject({ id: jobId, agent: "Claude Code" });
  });

  it("S6 rechecks offline offers and tells a signed-out user how to continue", async () => {
    const repo = project();
    const access = offerAccess();
    access.mockRejectedValueOnce(new SourceError("offline")).mockRejectedValueOnce(new SourceError("login"));
    const { revision } = await offer(repo);
    const check = async () => (await post(setupPath(repo, "quote"), { expectedRevision: revision, agent: "codex" })).json();
    expect(await check()).toMatchObject({ state: "unavailable", retry: true, reason: expect.stringContaining("needs internet to start") });
    expect(await check()).toMatchObject({ state: "unavailable", retry: true, reason: expect.stringContaining("Sign in") });
    expect(await check()).toMatchObject({ state: "offered" });
    expect(consent(repo)).toEqual([]);
  });

  it("rolls consent back if writing the paid job fails", async () => {
    const repo = project();
    offerAccess();
    const shown = await quote(repo);
    writer.db.exec("CREATE TRIGGER refuse_learning BEFORE INSERT ON jobs WHEN new.kind='learn-deeper' BEGIN SELECT raise(ABORT, 'test failure'); END");
    expect((await post(setupPath(repo, "learn"), { quoteRevision: shown.revision })).status).toBe(500);
    expect(consent(repo)).toEqual([]);
    expect(writer.db.prepare("SELECT id FROM jobs WHERE kind='learn-deeper'").all()).toEqual([]);
  });

  it("requires fresh confirmation when a capped quote becomes a full run for the same sources", async () => {
    const repo = project();
    offerAccess();
    const prepare = learningQuote.prepareLearningQuote;
    vi.spyOn(learningQuote, "prepareLearningQuote").mockImplementationOnce(async (...args) => {
      const current = await prepare(...args);
      if (current.state !== "offered") return current;
      return { ...current, plan: { ...current.plan, ceiling: 1_440_000, harvest: { ...current.plan.harvest, budget: 960_000 } } };
    });
    const capped = await quote(repo);
    const stale = await post(setupPath(repo, "learn"), { quoteRevision: capped.revision });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "REVISION_CONFLICT" });
    expect(consent(repo)).toEqual([]);
    expect(writer.db.prepare("SELECT id FROM jobs WHERE kind='learn-deeper'").all()).toEqual([]);
    const full = await quote(repo);
    expect(full.sources).toEqual(capped.sources);
    expect(full.revision).not.toBe(capped.revision);
  });

  it("rejects another session and a quote whose source privacy changed at the same price", async () => {
    const repo = project();
    const access = offerAccess();
    const shown = await quote(repo);
    const body = { quoteRevision: shown.revision };
    expect((await post(setupPath(repo, "learn"), body, undefined, {}, signIn())).status).toBe(409);
    access.mockResolvedValue({ source, visibility: "public", parent: false });
    const stale = await post(setupPath(repo, "learn"), body);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "REVISION_CONFLICT" });
    expect(consent(repo)).toEqual([]);
    const next = await quote(repo);
    expect(next).not.toHaveProperty("seconds");
    expect(next.sources).toEqual(shown.sources);
    expect(next.privateRepo).toBe(false);
    expect(next.revision).not.toBe(shown.revision);
  });

  it("refuses a quote after Git HEAD changes and requires a separate confirmation", async () => {
    const repo = project();
    offerAccess();
    const shown = await quote(repo);
    git(repo.path, "commit", "--allow-empty", "-qm", "Change the checked-out revision");
    const stale = await post(setupPath(repo, "learn"), { quoteRevision: shown.revision });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "REVISION_CONFLICT", detail: expect.stringContaining("Request a new quote") });
    expect(consent(repo)).toEqual([]);
    const refreshed = await quote(repo);
    expect(refreshed.revision).not.toBe(shown.revision);
    const response = await post(setupPath(repo, "learn"), { quoteRevision: refreshed.revision });
    expect(response.status).toBe(200);
    const step = MachineSetupStepSchema.parse(await response.json());
    app.close();
    app = connect();
    const replay = await post(setupPath(repo, "learn"), { quoteRevision: refreshed.revision });
    expect(await replay.json()).toMatchObject({ jobId: step.jobId });
    expect(consent(repo)).toHaveLength(1);
  });

  it("refuses a quote after the branch changes and accepts a detached checkout quote", async () => {
    const repo = project();
    offerAccess();
    const branch = git(repo.path, "symbolic-ref", "--short", "HEAD");
    const shown = await quote(repo);
    git(repo.path, "checkout", "-qb", "topic");
    expect((await post(setupPath(repo, "learn"), { quoteRevision: shown.revision })).status).toBe(409);
    expect(consent(repo)).toEqual([]);
    git(repo.path, "checkout", "-q", branch);
    const attached = await quote(repo);
    git(repo.path, "checkout", "-q", "--detach");
    expect(git(repo.path, "rev-parse", "HEAD")).toBe(attached.head);
    expect((await post(setupPath(repo, "learn"), { quoteRevision: attached.revision })).status).toBe(409);
    expect(consent(repo)).toEqual([]);
    const detached = await quote(repo);
    expect(detached).toMatchObject({ detached: true, head: git(repo.path, "rev-parse", "HEAD") });
    expect(detached.branch).toBeUndefined();
    expect((await post(setupPath(repo, "learn"), { quoteRevision: detached.revision })).status).toBe(200);
  });

  it("quotes a single non-origin GitHub remote and refuses an ambiguous pair", async () => {
    const renamed = project("renamed-remote");
    git(renamed.path, "remote", "rename", "origin", "github");
    offerAccess();
    const shown = await quote(renamed);
    expect(shown.remote).toEqual({ name: "github", host: "github.com", slug: "example/setup-docs" });
    const ambiguous = project("two-remotes");
    git(ambiguous.path, "remote", "rename", "origin", "github");
    git(ambiguous.path, "remote", "add", "upstream", "https://github.com/example/other.git");
    const { revision } = await offer(ambiguous);
    const response = await post(setupPath(ambiguous, "quote"), { expectedRevision: revision, agent: "codex" });
    expect(await response.json()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("More than one GitHub or GitLab remote") });
  });

  it("gives plain reasons for unsupported remotes and turned-off repos", async () => {
    const noRemote = project("no-remote");
    git(noRemote.path, "remote", "remove", "origin");
    const revision = (await setup(noRemote)).offerRevision;
    const access = offerAccess();
    const rejected = await post(setupPath(noRemote, "quote"), { expectedRevision: revision, agent: "codex" });
    expect(await rejected.json()).toEqual({ state: "no-review-remote" });
    expect(access).not.toHaveBeenCalled();
    expect((await post(setupPath(noRemote, "learn"), { quoteRevision: "a".repeat(64) })).status).toBe(409);

    const script = project("script");
    setRun(script, { caller: "script" });
    expect((await setup(script)).offerRevision).toBeUndefined();
    expect((await post(setupPath(script, "quote"), { expectedRevision: "a".repeat(64), agent: "codex" })).status).toBe(409);

    const off = project("off");
    const quoted = await quote(off);
    writer.db.prepare("UPDATE checkouts SET state='off' WHERE project_id=?").run(off.id);
    expect((await post(setupPath(off, "learn"), { quoteRevision: quoted.revision })).status).toBe(409);
    expect(consent(off)).toEqual([]);
  });

  it("remembers Not now after restart and clears it when the terminal starts learning", async () => {
    const repo = project();
    const access = offerAccess();
    const shown = await quote(repo);
    const body = { quoteRevision: shown.revision };
    const { revision } = await offer(repo);
    const skip = () => post(setupPath(repo, "skip-learning"), { expectedRevision: revision }, "skip");
    expect(await (await skip()).json()).toEqual({ saved: true });
    expect(await (await skip()).json()).toEqual({ saved: true });
    expect(writer.setting(repo.id, LEARNING_DISMISSED)).toBe(iso());
    expect(consent(repo)).toEqual([]);
    expect((await post(setupPath(repo, "learn"), body)).status).toBe(409);

    app.close();
    app = connect();
    expect((await setup(repo)).learnDeeper).toEqual({ state: "skipped" });
    access.mockClear();
    const messages: string[] = [];
    vi.stubEnv("MEX_SETUP_BACKGROUND_AGENTS", undefined);
    await offerLearning({ root: repo.path, projectId: repo.id, interactive: false, write: line => messages.push(line) });
    expect(access).not.toHaveBeenCalled();
    expect(messages).toContain("Deep analysis: skipped · `mex learn` starts it any time");
    expect(writer.setting(repo.id, LEARNING_DISMISSED)).toBe(iso());
    writeFileSync(join(repo.path, "CONTRIBUTING.md"), "# Development\n\nYou must run tests before releasing.\n");
    git(repo.path, "add", "CONTRIBUTING.md");
    git(repo.path, "commit", "-qm", "Add contributor guide");
    const stop = new AbortController();
    const reviewRun: ReviewRun = {
      window: reviewWindow(), signal: stop.signal, stop: () => stop.abort(), progress: {},
      result: Promise.resolve({ kind: "ready", snapshot: { access: { source, visibility: "private" },
        items: [], rows: new Map(), listed: 0, checkedAt: Date.now() } }),
    };
    const confirm = vi.fn(async () => true);
    await offerLearning({ root: repo.path, projectId: repo.id, interactive: true, explicit: true, confirm, reviewRun, write: line => messages.push(line) });
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining([
      expect.stringContaining("private repo"),
    ]), expect.arrayContaining([expect.stringContaining("nothing is shared")]));
    const queued = writer.db.prepare("SELECT params FROM jobs WHERE project_id=? AND kind='learn-deeper'").get(repo.id);
    expect(Plan.parse(JSON.parse(String(queued?.params)))).toMatchObject({
      refresh: true, reviewRead: true, ceiling: "unlimited", harvest: { source, budget: "unlimited" },
    });
    expect(JSON.parse(String(queued?.params)).waitForSetup).toBeUndefined();
    expect(writer.setting(repo.id, LEARNING_DISMISSED)).toBeUndefined();
    expect(consent(repo)).toEqual([]);
  });
});

describe("machine Setup question decisions", () => {
  it("saves one checked answer through the gate and remembers all remaining skips", async () => {
    const repo = project();
    ruleQuestion(repo);
    moreQuestions(repo);
    const check = vi.spyOn(checker, "runNative").mockImplementation((_binary, request) => ({
      ok: true, results: (request.items as Array<Record<string, unknown>>).map(item => ({
        ok: true, check: { ...item, files: {}, saw: { hash: "sha256:" + "a".repeat(64) } },
      })),
    }) as unknown as ReturnType<typeof checker.runNative>);
    const refresh = vi.spyOn(evaluator, "nativeRequest").mockResolvedValue({ ok: true, stored: true });
    vi.stubEnv("MEX_HOOK_BINARY", join(repo.path, "README.md"));
    const [first, ...rest] = (await setup(repo)).questions;
    expect(rest).toHaveLength(2);
    const path = setupPath(repo, "questions");
    const requestBody = { action: "answer", question: ref(first!), choice: "1" };
    const response = await post(path, requestBody, "answer");
    expect(response.status).toBe(200);
    const result = MachineSetupAnswerResultSchema.parse(await response.json());
    expect(result.questions).toMatchObject([{ outcome: { status: "saved", line: 'Settled: the test command is `npm test` · your agents get it as "you said"' } }]);
    expect(check).toHaveBeenCalledOnce();
    expect(await (await post(path, requestBody, "answer")).json()).toEqual(result);
    expect((await post(path, requestBody)).status).toBe(409);
    const saved = readAnswers(writer.location, repo.id).answers[first!.id]!;
    const { entry } = expand(saved.entries![0]!, { ...location(), projectPath: repo.path });
    expect(entry.mex.source).toMatchObject({ type: "person", label: "you said, at setup", producer: "setup-question" });
    expect(entry.mex.checks.map(({ kind }) => kind)).toEqual(["section", "section"]);
    expect(refresh).toHaveBeenCalledWith({
      action: "evaluate", checkout: repo.path, project_id: repo.id, store: true,
      mex_home: writer.location.home, record_directory: writer.location.directory,
    }, undefined);
    expect((await post(path, { action: "skipAll", questions: [ref(rest[0]!)] })).status).toBe(409);
    const skipped = await post(path, { action: "skipAll", questions: rest.map(ref) });
    expect(skipped.status).toBe(200);
    expect((await skipped.json()).questions.map((question: MachineSetupQuestion) => question.outcome)).toEqual([
      { status: "skipped" }, { status: "skipped" },
    ]);
    app.close();
    app = connect();
    expect((await setup(repo)).questions).toEqual([]);
    expect(Object.values(readAnswers(writer.location, repo.id).answers).map(answer => answer.choice)).toEqual(["1", "skip", "skip"]);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("moves skipped setup questions to Review and saves the same answer only once", async () => {
    const repo = project();
    moreQuestions(repo);
    const [first] = (await setup(repo)).questions;
    expect(first).toBeDefined();
    const skip = await post(setupPath(repo, "questions"), { action: "answer", question: ref(first!), choice: "skip" });
    expect(skip.status).toBe(200);
    const review = async () => MachineReviewQueueSchema.parse(await (await request("/review?repo=" + repo.id)).json());
    const card = await vi.waitFor(async () => {
      const current = (await review()).cards.find(card => card.category === "question");
      expect(current).toBeDefined();
      return current!;
    });
    expect(card.claim).toBe(first!.question);
    expect(card.choices?.map(choice => choice.label)).toEqual(first!.choices.map(choice => choice.label));
    const path = "/review/cards/" + encodeURIComponent(card.key) + "/answer";
    const body = { choice: first!.choices[0].key, expectedRevision: card.revision };
    const results = await Promise.all([post(path, body, "review-answer"), post(path, body, "review-answer")]);
    expect(results.map(response => response.status)).toEqual([200, 200]);
    expect(readAnswers(writer.location, repo.id).answers[first!.id]).toMatchObject({ choice: body.choice, label: first!.choices[0].label });
    const after = await review();
    expect(after.cards).toEqual([]);
    expect(after.answered?.items).toMatchObject([{ choice: first!.choices[0].label }]);
    expect((await setup(repo)).questions.some(question => question.id === first!.id)).toBe(false);
  });

  it("saves different answers to current questions as one repo request and rejects a stale batch without writing", async () => {
    const repo = project();
    moreQuestions(repo);
    const [first, second] = (await setup(repo)).questions;
    const path = setupPath(repo, "questions");
    const answers = [{ question: ref(first!), choice: "1" }, { question: ref(second!), choice: "2" }];
    const stale = [{ ...answers[0], question: { ...answers[0]!.question, revision: "0".repeat(64) } }, answers[1]];
    expect((await post(path, { action: "answerMany", answers: stale })).status).toBe(409);
    expect(readAnswers(writer.location, repo.id).answers).toEqual({});
    const body = { action: "answerMany", answers };
    const response = await post(path, body, "two-answers");
    expect(response.status).toBe(200);
    const result = MachineSetupAnswerResultSchema.parse(await response.json());
    expect(result.questions.map(({ outcome }) => outcome?.status)).toEqual(["noted", "noted"]);
    expect(await (await post(path, body, "two-answers")).json()).toEqual(result);
    expect(Object.values(readAnswers(writer.location, repo.id).answers).map(answer => answer.choice)).toEqual(["1", "2"]);
  });

  it("accepts an unchanged question after the running setup records its completion", async () => {
    const repo = project();
    moreQuestions(repo);
    const [first] = (await setup(repo)).questions;
    setRun(repo, { last_run: iso(1_000) });
    const response = await post(setupPath(repo, "questions"), {
      action: "answerMany", answers: [{ question: ref(first!), choice: "1" }],
    });
    expect(response.status).toBe(200);
    expect(readAnswers(writer.location, repo.id).answers[first!.id]?.choice).toBe("1");
  });

  it("skips one question using the same answer file, and refuses stale evidence", async () => {
    const repo = project();
    ruleQuestion(repo);
    moreQuestions(repo);
    const [first, one, other] = (await setup(repo)).questions;
    writeFileSync(join(repo.path, "AGENTS.md"), "## Testing\n\nUse the current CI checks.\n");
    expect((await post(setupPath(repo, "questions"), { action: "answer", question: ref(first!), choice: "skip" })).status).toBe(409);
    expect((await post(setupPath(repo, "questions"), { action: "answer", question: ref(one!), choice: "skip" })).status).toBe(200);
    app.close();
    app = connect();
    expect((await setup(repo)).questions.map(({ id }) => id)).toEqual([other!.id]);
    expect(readAnswers(writer.location, repo.id).answers).toMatchObject({ [one!.id]: { choice: "skip" } });
  });
});

const runPath = (repo: Repo) => "/repos/" + repo.id + "/deep-analysis";
const liveAnalysis = async (repo: Repo) => MachineDeepRunSchema.parse(await (await request(runPath(repo))).json()).run;
async function startAnalysis(repo: Repo) {
  const shown = await quote(repo);
  const response = await post(setupPath(repo, "learn"), { quoteRevision: shown.revision });
  expect(response.status).toBe(200);
  return MachineSetupStepSchema.parse(await response.json()).jobId;
}

describe("Deep analysis live read", () => {
  it("shows an empty run, masks private text and returns bounded rules and counted progress", async () => {
    const repo = project();
    expect(await liveAnalysis(repo)).toBeNull();
    offerAccess();
    const id = await startAnalysis(repo);
    writer.db.prepare("UPDATE jobs SET state='running', owner=?, tokens_used=94832 WHERE id=?").run("foreground:" + process.pid + ":fixture", id);
    const save = writer.db.prepare("INSERT INTO settings VALUES(?,?,?)");
    save.run(repo.id, activityKey(id), JSON.stringify({
      stage: 0, done: 2, total: 5, unit: "pull requests", tokens: 94832, current: { subject: "PR #21", title: "<img src=x> @reviewer bumps @types/node" },
    }));
    save.run(repo.id, deepRulesKey(id), JSON.stringify(Array.from({ length: 70 }, (_, index) => ({
      id: "rule-" + index, text: index === 0 ? "Example password=not-a-real-secret" : index === 1 ? "Mark services with @Injectable" : "Rule " + index,
      status: index === 9 ? "checking" : index > 7 ? "trial" : "question", entryId: "mx_example" + index,
    }))));
    const body = await (await request(runPath(repo))).text();
    expect(body).not.toMatch(/94832|tokens|not-a-real-secret|@reviewer/iu);
    const { run } = MachineDeepRunSchema.parse(JSON.parse(body));
    expect(run).toMatchObject({ current: { subject: "PR #21", title: "<img src=x> [name hidden] bumps @types/node" }, progress: { done: 2, total: 5 }, stage: "Read sources" });
    expect(run?.questions).toHaveLength(5);
    expect(run?.rules).toHaveLength(60);
    expect(run?.rules[0]?.text).toBe("[Private text hidden]");
    expect(run?.rules[1]?.text).toBe("Mark services with @Injectable");
    expect(run?.rules.filter(rule => rule.status === "checking")).toHaveLength(1);
    const jobs = await (await request("/jobs")).text();
    expect(jobs).not.toMatch(/94832|estimatedTokens|usedTokens|"seconds"|"estimate"/iu);
    expect(MachineJobsSchema.parse(JSON.parse(jobs))[0]?.progress).toEqual({ completed: 2, total: 5 });
    writer.db.prepare("UPDATE jobs SET state='done', owner=NULL WHERE id=?").run(id);
    expect((await liveAnalysis(repo))?.rules.filter(rule => rule.status === "checking")).toEqual([]);
  });

  it("restores all published rules past the mixed feed and groups coverage limits without adding batch counts", async () => {
    const repo = project();
    offerAccess();
    const id = await startAnalysis(repo);
    const rows = Array.from({ length: 56 }, (_, i) => ({ entryId: "mx_example" + i, claim: "Saved rule " + i, status: "active" }));
    const save = writer.db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?,?)");
    save.run(repo.id, reviewRowsKey(id), JSON.stringify(rows));
    save.run(repo.id, deepRulesKey(id), JSON.stringify([
      ...rows.slice(-49).map(({ entryId, claim }, i) => ({ id: "rule-" + i, text: claim, entryId, status: "trial" })),
      ...Array.from({ length: 11 }, (_, i) => ({ id: "drop-" + i, text: "Candidate " + i, status: "dropped" })),
    ]));
    save.run(repo.id, activityKey(id), JSON.stringify({ stage: 0, reading: { done: 2, total: 9, unit: "pull requests" } }));
    writer.db.prepare("UPDATE jobs SET state='done with gaps', results=56, checkpoint=? WHERE id=?").run(JSON.stringify({
      recovered: 1, outcome: { sources: 1517, learned: 56, keptAutomatically: 56, toConfirm: 0, dropped: 20 },
      gaps: [
        "Local history was limited to the newest 2000 commits.",
        "Some changed paths exceeded the file page limit.",
        "Some authors' write access could not be verified.",
        "The thread page limit left 1 review threads unread.",
        "Privacy checks withheld 2 source texts.",
        "Privacy checks withheld 1 source text.",
        "Some discussion comments or reviews exceeded the page limit.",
        "The thread page limit left 2 review threads unread.",
        "Privacy checks withheld 3 source texts.",
        "Analyses 1,625 of the 2,089 pull requests with comments from people (the newest); the rest would pass the run's limit.",
        "Recent merged pull requests could not be read, so process rules keep their last check.",
      ],
    }), id);
    const run = await liveAnalysis(repo);
    expect(run?.outcome).toEqual({ sources: 1517, learned: 56, trials: 56, dropped: 20 });
    expect(run?.rulesIncomplete).toBe(false);
    expect(run?.rules).toHaveLength(67);
    expect(new Set(run?.rules.filter(rule => rule.status === "trial").map(rule => rule.entryId))).toEqual(new Set(rows.map(row => row.entryId)));
    expect(run?.rules.filter(rule => rule.status === "dropped")).toHaveLength(11);
    expect(run?.gaps?.map(row => row.label)).toEqual(["Pull requests", "Commit history", "Permissions", "Privacy", "Process rules", "Page limits"]);
    expect(run?.gaps?.[0]?.detail).toMatch(/1,625 of 2,089.*old limit.*Run Deep analysis again.*remaining 464.*18-month window/u);
    expect(run?.gaps?.[1]?.detail).toContain("2,000 commits");
    expect(run?.gaps?.[3]?.detail).not.toMatch(/\d/u);
    expect(run?.gaps?.[4]?.detail).toContain("recent merges");
    expect(run?.gaps?.[5]?.detail).toMatch(/changed files.*review threads.*comments.*reviews/u);
    expect(run?.progress).toBeUndefined();
    expect(run?.stage).toBeUndefined();
    expect(run?.resumed).toBeFalsy();
    expect(MachineJobsSchema.parse(await (await request("/jobs")).json()).find(job => job.id === id)?.progress).toBeUndefined();
  });

  it("flags a partial report beyond the saved review page, including a legacy run without totals", async () => {
    const repo = project();
    offerAccess();
    const id = await startAnalysis(repo);
    const rows = Array.from({ length: 205 }, (_, i) => ({ entryId: "mx_example" + i, claim: "Saved rule " + i, status: "active" }));
    const save = writer.db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?,?)");
    save.run(repo.id, reviewRowsKey(id), JSON.stringify(rows.slice(-200)));
    save.run(repo.id, reviewRowsKey(id) + ".overflow", JSON.stringify(rows.slice(0, 5)));
    save.run(repo.id, deepRulesKey(id), JSON.stringify(Array.from({ length: 60 }, (_, i) =>
      ({ id: "drop-" + i, text: "Candidate " + i, status: "dropped" }))));
    const finish = writer.db.prepare("UPDATE jobs SET state='done', checkpoint=? WHERE id=?");
    finish.run(JSON.stringify({ outcome: { learned: 205, keptAutomatically: 205, dropped: 3 } }), id);
    const run = await liveAnalysis(repo);
    expect(run?.rules).toHaveLength(260);
    expect(run?.rulesIncomplete).toBe(true);
    expect(run?.outcome).toMatchObject({ learned: 205, trials: 205, dropped: 60 });
    finish.run(JSON.stringify({ v2: { counts: {
      "harvested.doc": 6, "harvested.adr": 1, "gate.drop-stale": 47, "gate.drop-generic": 18, "gate.drop-invalid": -99,
    } } }), id);
    expect(await liveAnalysis(repo)).toMatchObject({ rulesIncomplete: true, outcome: { sources: 7, trials: 200, dropped: 65 } });
  });

  it("deduplicates legacy entries and withholds malformed gaps, private text and cancelled results", async () => {
    const repo = project();
    offerAccess();
    const id = await startAnalysis(repo);
    const save = writer.db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?,?)");
    const entryId = "mx_example1";
    const saved = { entryId, status: "active", claim: "<private>private excerpt</private>", link: "internal-link" };
    const drop = { id: "worker diagnostic", text: "Candidate", status: "dropped", reason: "password=private-reason" };
    save.run(repo.id, reviewRowsKey(id), JSON.stringify([saved, saved, null, { entryId: "mx_example2", status: "active", claim: {} },
      { entryId: "mx_example3", status: "proposed", claim: "New rule", source: "internal-link" }]));
    save.run(repo.id, deepRulesKey(id), JSON.stringify([null, {}, drop, drop,
      { id: "bad", status: "invalid", text: "worker diagnostic" },
      { id: "trial1", status: "trial", entryId, text: "private excerpt" },
      { id: "trial2", status: "trial", entryId, text: "private excerpt" },
      { id: "checking", status: "checking", text: "worker diagnostic" }]));
    writer.db.prepare("UPDATE jobs SET state='done with gaps', checkpoint=? WHERE id=?").run(JSON.stringify({
      outcome: { sources: -1, learned: "unknown", keptAutomatically: -1, dropped: {} },
      gaps: [null, "worker diagnostic", "Learning left out private excerpt to stay within its limit.",
        "Local history was limited to the newest 3,00 commits."],
      wouldFire: [null, { entryId, commit: "abcd123", path: "C:/private excerpt" },
        { entryId, commit: "abc1234", path: "src/file.ts", line: -1 }],
    }), id);
    const run = await liveAnalysis(repo);
    expect(run?.outcome).toEqual({ sources: 0, learned: 2, trials: 1, dropped: 1 });
    expect(run?.rules).toHaveLength(3);
    expect(run?.rulesIncomplete).toBe(true);
    expect(run?.questions).toHaveLength(1);
    expect(run?.wouldFire).toEqual([{ entryId, commit: "abc1234", path: "src/file.ts" }]);
    expect(run?.gaps?.map(row => row.label)).toEqual(["Run limit", "Other checks"]);
    expect(JSON.stringify(run)).not.toMatch(/private excerpt|private-reason|worker diagnostic|internal-link/u);
    save.run(repo.id, reviewRowsKey(id), "{");
    writer.db.prepare("UPDATE jobs SET checkpoint='{}' WHERE id=?").run(id);
    const summary = writer.db.prepare("INSERT INTO job_results(job_id,batch,summary) VALUES(?,?,?)");
    summary.run(id, 0, "worker diagnostic");
    expect((await liveAnalysis(repo))?.gaps).toEqual([{ label: "Other checks", detail: expect.not.stringContaining("worker diagnostic") }]);
    summary.run(id, 1, "Source access changed. Run mex learn to start it again.");
    expect((await liveAnalysis(repo))?.gaps?.[0]?.label).toBe("Source access");
    writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({ rawPurged: true }), id);
    expect((await liveAnalysis(repo))?.gaps?.[0]?.label).toBe("Interrupted run");
    writer.db.prepare("UPDATE jobs SET state='cancelled' WHERE id=?").run(id);
    const stopped = await liveAnalysis(repo);
    expect(stopped).toMatchObject({ state: "cancelled", rules: [], questions: [] });
    expect(stopped?.gaps).toBeUndefined();
    expect(stopped?.outcome).toBeUndefined();
  });

  it("L1 finishes the first repo before the second and keeps their order across worker restart", async () => {
    const first = project("first"), second = project("second");
    expect(first.id).not.toBe(second.id);
    offerAccess();
    const a = await startAnalysis(first), b = await startAnalysis(second);
    const kind = jobKind("learn-deeper")!;
    const order: string[] = [];
    registerJobKind({ ...kind, async runBatch({ job }) {
      order.push(job.id);
      return { checkpoint: { gaps: [] }, done: job.batch >= 1, results: 1 };
    } });
    try {
      expect((await liveAnalysis(second))?.wait).toMatchObject({ position: 2, ahead: { name: source.slug } });
      const only = new Set([a, b]);
      await runOneBatch(writer, "foreground:" + process.pid + ":before", { only });
      writer.db.prepare("UPDATE jobs SET state='running', owner='background:999999:dead', progress='Reading reviews' WHERE id=?").run(a);
      writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(first.id, learningRunPrefix(a) + "stream.1",
        JSON.stringify({ state: initialState(), gaps: [] }));
      writer.close();
      writer = openRecord(location());
      expect(recoverInterruptedJobs(writer, "foreground:" + process.pid + ":after", () => false, true)).toBe(1);
      expect((await liveAnalysis(first))?.resumed).toBe(true);
      expect((await liveAnalysis(second))?.wait?.position).toBe(2);
      for (let batch = 0; batch < 3; batch++) await runOneBatch(writer, "foreground:" + process.pid + ":after", { only });
      expect(order).toEqual([a, a, b, b]);
    } finally { registerJobKind(kind); }
  });

  it.each([
    ["offline", new SourceError("offline"), "Offline."],
    ["source sign-in", new SourceError("login"), "Sign in to GitHub"],
    ["source rate limit", new SourceError("rate-limit", NOW + 60_000), "Limit reached."],
    ["agent sign-in", new ModelRunError("authentication", "codex"), "Sign in to the selected agent"],
    ["limit reset", new ModelRunError("usage_limit", "codex", "2026-11-25T12:05:00Z"), "Limit reached."],
  ])("reports %s as a single wait and requeues when it clears", async (_label, error, expected) => {
    const repo = project();
    offerAccess();
    const id = await startAnalysis(repo);
    const kind = jobKind("learn-deeper")!;
    registerJobKind(createLearnKind({ now: () => clock, client: async () => { throw error; } }));
    try {
      expect(await runOneBatch(writer, "fixture", { only: new Set([id]) })).toBe("ran");
      const run = await liveAnalysis(repo);
      expect(run?.wait?.reason).toContain(expected);
      expect(run?.state).toBe("waiting");
      expect(readJob(id)?.wait_hold).toBe("soon");
      if (error instanceof ModelRunError && error.category === "usage_limit") expect(run?.wait?.until).toBe(iso(5 * 60_000));
      clock += 10 * 60_000;
      expect(requeueReadyJobs(writer, id)).toBe(1);
    } finally { registerJobKind(kind); }
  });

  it("offers Try again after three identical failures and keeps results", async () => {
    const repo = project();
    offerAccess();
    const id = await startAnalysis(repo);
    const kind = jobKind("learn-deeper")!;
    let fail = false;
    registerJobKind({ ...kind, async runBatch() {
      if (fail) throw new ModelRunError("timeout");
      return { checkpoint: { gaps: [] }, results: 1 };
    } });
    try {
      await runOneBatch(writer, "fixture");
      fail = true;
      for (let attempt = 0; attempt < 3; attempt++) await runOneBatch(writer, "fixture");
      expect(await liveAnalysis(repo)).toMatchObject({ state: "failed", canRetry: true, error: "The selected agent took too long to answer." });
      const response = await post("/jobs/" + id + "/actions", { action: "reset", expectedState: "failed" });
      expect(response.status).toBe(200);
      expect(readJob(id)).toMatchObject({ state: "queued", failures: 0, results: 1 });
    } finally { registerJobKind(kind); }
  });
});
