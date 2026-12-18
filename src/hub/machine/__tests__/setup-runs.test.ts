import { MachineSetupRunsSchema, MachineSetupRunSchema, MachineSetupStartSchema } from "@mex/hub-contracts/machine";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { discoverFiles } from "../../../file-index/discover.js";
import { buildIndex } from "../../../file-index/build.js";
import { openIndex } from "../../../file-index/read.js";
import { discoverGraphReadPaths } from "../../../graph/read-discovery.js";
import { GRAPH_CORPUS_IGNORE_GLOBS, GRAPH_SUPPORTED_SOURCE_GLOB } from "../../../graph/corpus-policy.js";
import { behaviorHookBinary } from "../../../hooks/__tests__/fixtures/behavior-hook.js";
import { cachedVerdicts } from "../../../knowledge/check.js";
import { readRuleFiles } from "../../../knowledge/rule-cache.js";
import { openRecord, projectIdentity, type RecordWriter } from "../../../record/index.js";
import { checkoutKey } from "../../../record/project.js";
import { enqueueJob, ownerId, requeueReadyJobs, runOneBatch, type JobRow } from "../../../record/jobs.js";
import { AGENT_VARIABLES } from "../../../repo-start/caller.js";
import { runRepoStart } from "../../../repo-start/command.js";
import { readFactFile, writeFactFile, type SetupRun } from "../../../repo-start/facts.js";
import * as engine from "../../../repo-start/free-setup.js";
import { setupRecipeId } from "../../../repo-start/recipe-entries.js";
import { REPO_SETUP, setupCheckpoint } from "../../../repo-start/setup-job-state.js";
import type { CodeFactsFile } from "../../../repo-start/history/job.js";
import type { RecipesFile } from "../../../repo-start/recipes/index.js";
import { createMachineHubApp } from "../app.js";
import { HubSessions } from "../security.js";

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return { ...real, readdirSync: vi.fn(real.readdirSync) };
});

// These start real setup runs and child processes; a Windows machine needs more than the default.
if (process.platform === "win32") vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const ADDRESS = "http://127.0.0.1:41917";
const cli = resolve("dist/cli.js");
let temp: string, writer: RecordWriter, home: string;
let app: ReturnType<typeof createMachineHubApp>, headers: Record<string, string>;
const children = new Set<ChildProcess>();
const self = ownerId("background");

function setupEnv(base: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: base, USERPROFILE: base, MEX_HOME: base, MEX_RECORD_HOME: undefined,
    CLAUDE_CONFIG_DIR: join(base, "claude"), CODEX_HOME: join(base, "codex"), MEX_INSTALL_AUTO: "0",
    MEX_BACKGROUND: "0", MEX_TELEMETRY: "0", MEX_OFFLINE: "1", MEX_OFF: "0" };
  for (const key of AGENT_VARIABLES) delete env[key];
  return env;
}

function connect() {
  const sessions = new HubSessions(home);
  const { session, cookie } = sessions.create();
  headers = { host: new URL(ADDRESS).host, origin: ADDRESS, "x-mex-csrf": session.csrfToken, "content-type": "application/json", cookie: `${sessions.cookieName}=${cookie}` };
  app = createMachineHubApp({ home, sessions, homeId: "test-setup-runs", version: "test", mode: "terminal", agentEntry: cli });
}

// Compile before redirecting HOME. Go's read-only module cache belongs
// outside the temporary profile that each test removes.
let setupBinary: string;
beforeAll(async () => {
  const directory = fs.mkdtempSync(join(tmpdir(), "mex-setup-hook-"));
  setupBinary = await behaviorHookBinary(directory);
  return () => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
}, 300_000);

beforeEach(() => {
  temp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "mex-quick-setup-")));
  const env = setupEnv(temp);
  for (const key of ["HOME", "USERPROFILE", "MEX_HOME", "MEX_RECORD_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "MEX_BACKGROUND",
    "MEX_TELEMETRY", "MEX_OFFLINE", "MEX_INSTALL_AUTO", "MEX_OFF"]) vi.stubEnv(key, env[key]);
  writer = openRecord();
  home = writer.location.home;
  connect();
});

afterEach(async () => {
  app.close();
  for (const child of children) {
    const closed = once(child, "exit").catch(() => undefined);
    child.kill("SIGKILL");
    await closed;
  }
  children.clear();
  writer.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
});

function git(path: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.email=mex@example.test", "-c", "user.name=MEX", "-c", "commit.gpgsign=false", ...args],
    { cwd: path, encoding: "utf8", stdio: "pipe", timeout: 5_000, windowsHide: true }).trim();
}

function commit(path: string) {
  git(path, "add", ".");
  git(path, "commit", "-qm", "Record fixture");
}

function repo(name: string, initialize = true) {
  const path = join(temp, name);
  fs.mkdirSync(path, { recursive: true });
  fs.writeFileSync(join(path, "entry.ts"), "export const value = 1;\n");
  if (initialize) { git(path, "init", "-q"); git(path, "add", "."); git(path, "commit", "-qm", "Initialize " + name); }
  return path;
}

function request(path: string, body?: unknown, over: Record<string, string> = {}) {
  return app.request(ADDRESS + "/api/v1/setup" + path, {
    headers: { ...headers, ...over },
    ...(body !== undefined ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
}

async function start(repos: Array<{ path: string; withoutGit?: boolean; rerunFor?: string }>, requestId = randomUUID()) {
  const response = await request("/start", { requestId, repos });
  expect(response.status, await response.clone().text()).toBe(200);
  return MachineSetupStartSchema.parse(await response.json()).repos;
}

async function list() {
  const response = await request("/runs");
  expect(response.status, await response.clone().text()).toBe(200);
  return MachineSetupRunsSchema.parse(await response.json()).runs;
}

const row = (id: string) => writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as unknown as JobRow;
const setupCount = () => writer.db.prepare("SELECT count(*) AS n FROM jobs WHERE kind=?").get(REPO_SETUP)?.n;

async function action(id: string, action: "retry" | "skipFolder") {
  const run = (await list()).find(run => run.runId === id)!;
  const response = await request("/runs/" + id, { action, expectedRevision: run.revision });
  expect(response.status, await response.clone().text()).toBe(200);
  return MachineSetupRunSchema.parse(await response.json());
}

async function step() {
  requeueReadyJobs(writer);
  return runOneBatch(writer, self);
}

async function drain() {
  for (let i = 0; i < 80; i++) if (await step() === "idle") return;
  throw new Error("Fixture setup did not reach a stable state");
}

function terminal(path: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: path, env: { ...setupEnv(temp), ...env }, encoding: "utf8", timeout: 20_000, windowsHide: true,
  });
}

function background(path: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [cli, "__background", home], {
    cwd: path, env: { ...setupEnv(temp), MEX_BACKGROUND: "1", MEX_BACKGROUND_POLL_MS: "40",
      MEX_BACKGROUND_HEARTBEAT_MS: "50", MEX_BACKGROUND_IDLE_MS: "300", ...env },
    stdio: "ignore", windowsHide: true,
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

function indexPaths(path: string, projectId: string) {
  const index = openIndex({ recordDirectory: writer.location.directory, projectId, checkout: path })!;
  try { return index.indexedPaths(); } finally { index.close(); }
}

it("R2 canonicalizes aliases and refuses queued or completed duplicates", async () => {
  const path = repo("project"), alias = join(temp, "alias");
  fs.symlinkSync(path, alias, process.platform === "win32" ? "junction" : "dir");
  const [first, duplicate] = await start([{ path }, { path: alias }]);
  expect(duplicate).toMatchObject({ outcome: "alreadySettingUp", reason: "Already in the queue", runId: first!.runId });
  expect(setupCount()).toBe(1);
  await drain();
  expect(await start([{ path: alias }])).toMatchObject([{ outcome: "alreadySetUp", reason: "Already set up" }]);
});

it("only repeats free setup for the requested checkout, once per request", async () => {
  const path = fs.realpathSync.native(repo("restore"));
  await start([{ path }]);
  await drain();
  const [current] = await start([{ path }]);
  expect(current?.outcome).toBe("alreadySetUp");
  const rerunFor = current!.repoId!;
  expect(await start([{ path, rerunFor: "g-" + "0".repeat(24) }])).toMatchObject([{ outcome: "refused" }]);
  expect(await start([{ path: repo("new"), rerunFor }])).toMatchObject([{ outcome: "refused" }]);
  const nested = join(path, "src");
  fs.mkdirSync(nested);
  expect(await start([{ path: nested, rerunFor }])).toMatchObject([{ outcome: "refused" }]);
  const id = randomUUID();
  const queued = await start([{ path, rerunFor }], id);
  expect(queued).toMatchObject([{ outcome: "queued" }]);
  expect(await start([{ path, rerunFor }])).toMatchObject([{ outcome: "alreadySettingUp" }]);
  await drain();
  expect(await start([{ path, rerunFor }], id)).toEqual(queued);
  expect(await start([{ path }])).toMatchObject([{ outcome: "alreadySetUp" }]);
  expect(setupCount()).toBe(2);
});

it("R3 gives a nested Git repo its own index, code map and rule and command inputs", async () => {
  const outer = repo("outer");
  const inner = repo("outer/inner", false);
  fs.writeFileSync(join(outer, "package.json"), JSON.stringify({ name: "outer", workspaces: ["inner"], scripts: { test: "node --test" } }));
  fs.writeFileSync(join(inner, "package.json"), JSON.stringify({ name: "inner", scripts: { test: "node --test" } }));
  fs.writeFileSync(join(inner, "AGENTS.md"), "# Tests\n\nRun `npm test`.\n");
  commit(outer); // Git already tracks the inner files in the outer checkout.
  git(inner, "init", "-q"); commit(inner);
  await start([{ path: outer }, { path: inner }]);
  await drain();
  const runs = await list();
  expect(runs[0]!.groupId).toBeTruthy();
  expect(runs[1]!.groupId).toBe(runs[0]!.groupId);
  const outerId = runs.find(run => run.path === checkoutKey(outer))!.repoId!;
  const innerId = runs.find(run => run.path === checkoutKey(inner))!.repoId!;
  expect(outerId).not.toBe(innerId);
  expect(indexPaths(outer, outerId)).toEqual(["entry.ts", "package.json"]);
  expect(indexPaths(inner, innerId)).toContain("entry.ts");
  expect(readRuleFiles({ home, projectId: outerId })?.files).toEqual([]);
  expect(readRuleFiles({ home, projectId: innerId })?.files.map(file => file.path)).toContain("AGENTS.md");
  expect(readFactFile<RecipesFile>(writer.location, outerId, "recipes.json")?.packages.map(pkg => pkg.name)).toEqual(["outer"]);
  expect(discoverGraphReadPaths(GRAPH_SUPPORTED_SOURCE_GLOB, {
    cwd: outer, absolute: false, dot: false, follow: false, nodir: true, ignore: [...GRAPH_CORPUS_IGNORE_GLOBS],
  }, 100)).toEqual(["entry.ts"]);
});

it("R4 shows the new repo's place and advances several repos before finishing the first", async () => {
  const [a] = await start([{ path: repo("first") }]);
  await step();
  const [b, c] = await start([{ path: repo("second") }, { path: repo("third") }]);
  const initial = await list();
  expect(initial.find(run => run.runId === c!.runId)).toMatchObject({ state: "queued", ahead: 2 });
  expect(initial.find(run => run.runId === b!.runId)).toMatchObject({ state: "queued", ahead: 1 });
  for (let i = 0; i < 5; i++) await step();
  expect(row(b!.runId!).batch).toBeGreaterThan(0);
  expect(row(c!.runId!).batch).toBeGreaterThan(0);
  expect(row(a!.runId!).state).not.toBe("done");
  await drain();
  expect((await list()).every(run => ["done", "doneWithGaps"].includes(run.state))).toBe(true);
});

it.each(engine.KILL_POINTS)("S1 S2 S10 resumes a killed process after %s with the same jobs and complete stores", async point => {
  const path = repo("resume");
  const [queued] = await start([{ path }]);
  app.close(); // Closing the page/server has no ownership of this run.
  const killed = terminal(path, ["jobs", "run"], { [engine.KILL_AT_VARIABLE]: point });
  expect(process.platform === "win32" ? killed.status : killed.signal, killed.stderr).toBe(process.platform === "win32" ? 1 : "SIGKILL");
  const id = queued!.runId!;
  const before = setupCheckpoint(row(id));
  const finished = terminal(path, ["jobs", "run"]);
  expect(finished.status, finished.stderr).toBe(0);
  connect();
  const [run] = await list();
  expect(run).toMatchObject({ runId: id, repoId: expect.stringMatching(/^g-/u), state: expect.stringMatching(/^done/u) });
  if (before.jobs) expect(setupCheckpoint(row(id)).jobs).toEqual(before.jobs);
  expect(writer.db.prepare("SELECT kind,count(*) AS n FROM jobs WHERE kind IN ('repo-setup','file-index','code-facts','graph-build') GROUP BY kind").all())
    .toEqual(expect.arrayContaining(["repo-setup", "file-index", "code-facts", "graph-build"].map(kind => ({ kind, n: 1 }))));
  expect(writer.db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  expect(readFactFile<SetupRun>(writer.location, run!.repoId!, "setup.json")?.caller).toBe("person");
  expect(indexPaths(path, run!.repoId!)).toContain("entry.ts");
  expect(fs.readFileSync(join(path, ".git", "info", "exclude"), "utf8").match(/# mex: repo-start end/gu)).toHaveLength(1);
}, 30_000);

it("S3 browser and terminal share a run and refuse either second start", async () => {
  const path = repo("browser-first");
  const [first] = await start([{ path }]);
  const duplicate = terminal(path, ["setup", "--terminal"]);
  expect(duplicate.status, duplicate.stderr).toBe(1);
  expect(duplicate.stdout).toContain("Already setting up · see it here");
  expect(duplicate.stdout).toMatch(/http:\/\/127\.0\.0\.1:\d+/u);
  expect((await list()).map(run => run.runId)).toEqual([first!.runId]);

  const terminalPath = repo("terminal-first");
  const release = vi.spyOn(engine, "installHooks").mockImplementation(async () => {
    await new Promise<void>(resolve => setTimeout(resolve, 250));
    return { notices: [], absent: true };
  });
  const started = runRepoStart({ cwd: terminalPath, caller: "script", install: true, wait: false, freeOnly: true, write: () => {} });
  try {
    await vi.waitFor(() => expect(release).toHaveBeenCalled());
    const [refused] = await start([{ path: terminalPath }]);
    expect(refused).toMatchObject({ outcome: "alreadySettingUp", reason: "Already setting up · see it here" });
    expect((await list()).some(run => run.runId === refused!.runId)).toBe(true);
    expect(setupCount()).toBe(2);
  } finally { await started; }
});

it("S4 double-click replays the identical answer across dashboard restart", async () => {
  const path = repo("double-click");
  const requestId = randomUUID();
  const [a, b] = await Promise.all([start([{ path }], requestId), start([{ path }], requestId)]);
  expect(b).toEqual(a);
  app.close();
  connect();
  expect(await start([{ path: join(path, "gone") }], requestId)).toEqual(a);
  expect(setupCount()).toBe(1);
});

it("S5 rereads a changed branch and adds a note to the run", async () => {
  const path = repo("changes");
  const [startResult] = await start([{ path }]);
  const id = startResult!.runId!;
  for (let i = 0; i < 5; i++) await step();
  expect(setupCheckpoint(row(id)).next).toBe("finish");
  git(path, "checkout", "-qb", "new-work");
  fs.writeFileSync(join(path, "new.ts"), "export const newer = true;\n");
  fs.writeFileSync(join(path, "package.json"), JSON.stringify({ name: "changes", scripts: { build: "tsc" } }));
  commit(path);
  await drain();
  const [run] = await list();
  expect(run?.note).toBe("The repo changed during setup. mex read the changed files again.");
  expect(run?.steps.find(step => step.kind === "rules")?.text).toContain("Found 1 command");
  expect(indexPaths(path, run!.repoId!)).toContain("new.ts");
  expect(readFactFile<CodeFactsFile>(writer.location, run!.repoId!, "code-facts.json")?.head).toBe(git(path, "rev-parse", "HEAD"));
});

it("S5 reads a repo that keeps changing again only once, so setup still finishes", async () => {
  const path = repo("busy-repo");
  const [queued] = await start([{ path }]);
  const id = queued!.runId!;
  let commits = 0;
  for (let i = 0; i < 80 && !["done", "done with gaps"].includes(row(id).state); i++) {
    if (["finish", "children"].includes(setupCheckpoint(row(id)).next)) {
      fs.writeFileSync(join(path, `change-${commits++}.ts`), "export {};\n");
      commit(path);
    }
    if (await step() === "idle") await new Promise(done => setTimeout(done, 20));
  }
  expect(commits).toBeGreaterThan(2);
  expect(row(id).state).toMatch(/^done/u);
  expect((await list())[0]?.note).toContain("changed during setup");
}, 30_000);

it("says why a finished setup has gaps when its commands couldn't be saved", async () => {
  const path = repo("unsaved");
  fs.writeFileSync(join(path, "package.json"), JSON.stringify({ name: "unsaved", scripts: { test: "node --test" } }));
  vi.spyOn(engine, "saveSetupCommands").mockResolvedValue({ saved: 0, selected: 1, incomplete: true, capped: false });
  await start([{ path }]);
  await drain();
  const [run] = await list();
  expect(run?.state).toBe("doneWithGaps");
  expect(run?.steps.find(step => step.kind === "rules")).toMatchObject({ state: "gaps", text: "Found 1 command and 0 rule files. Some commands couldn't be saved." });
});

it("S7 finishes the old helper's batch at handover and the new helper continues it", async () => {
  vi.stubEnv("MEX_INSTALL_AUTO", "1");
  const path = repo("handover");
  const [queued] = await start([{ path }]);
  const id = queued!.runId!;
  const old = background(path, { MEX_TEST_HOOK_DELAY_MS: "650" });
  const stopped = once(old, "exit");
  await vi.waitFor(() => expect(row(id).state).toBe("running"), { timeout: 8_000 });
  writer.db.exec("UPDATE background SET version='old-test-build',request='exit' WHERE id=1");
  await stopped;
  expect(row(id).state).toBe("queued");
  expect(setupCheckpoint(row(id)).next).toBe("register");
  const fresh = background(path);
  const finished = once(fresh, "exit");
  await vi.waitFor(() => expect(row(id).state).toMatch(/^done/u), { timeout: 12_000 });
  await finished;
  expect(writer.db.prepare("SELECT count(*) AS n FROM job_results WHERE job_id=? AND batch=0").get(id)?.n).toBe(1);
}, 30_000);

it("S8 isolates an unreadable folder and keeps it skipped on later index refreshes", async () => {
  const bad = repo("notes", false), good = repo("good");
  const blocked = join(bad, "blocked");
  fs.mkdirSync(blocked);
  fs.writeFileSync(join(blocked, "hidden.ts"), "export const hidden = 1;\n");
  // MEX reads folders by the path it stored, which Windows keeps lowercased.
  const isBlocked = (path: unknown) => process.platform === "win32" ? String(path).toLowerCase() === blocked.toLowerCase() : path === blocked;
  const readdir = fs.readdirSync;
  const original = (await vi.importActual<typeof import("node:fs")>("node:fs")).readdirSync;
  const fault = vi.mocked(readdir).mockImplementation(((path: string, flags?: unknown) => {
    if (isBlocked(path)) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return Reflect.apply(original, undefined, [path, flags]);
  }) as typeof fs.readdirSync);
  await expect(discoverFiles(bad, { reportUnreadable: true })).rejects.toThrow("blocked");
  const [broken] = await start([{ path: bad, withoutGit: true }, { path: good }]);
  await drain();
  const id = broken!.runId!;
  const runs = await list();
  expect(runs.find(run => run.path === checkoutKey(good))?.state).toMatch(/^done/u);
  const failed = runs.find(run => run.runId === id)!;
  const indexJob = setupCheckpoint(row(id)).jobs?.find(job => job.kind === "file-index");
  expect(JSON.parse(row(indexJob!.id).params)).toHaveProperty("setup.runId", id);
  expect(fault.mock.calls.some(([path]) => isBlocked(path))).toBe(true);
  expect(failed).toMatchObject({ state: "needsYou", problem: { folder: "blocked", actions: ["retry", "skipFolder"] } });
  expect(await action(id, "skipFolder")).toMatchObject({ runId: id });
  await drain();
  fault.mockImplementation(original);
  const [after] = (await list()).filter(run => run.runId === id);
  expect(after?.state).toBe("doneWithGaps");
  const build = { root: bad, projectId: failed.repoId!, recordDirectory: writer.location.directory };
  await buildIndex(build);
  expect(indexPaths(bad, failed.repoId!)).not.toContain("blocked/hidden.ts");
  await buildIndex({ ...build, clearSkips: true });
  expect(indexPaths(bad, failed.repoId!)).toContain("blocked/hidden.ts");
});

it("S9 pauses on disk full and continues the same checkpoint after space is available", async () => {
  const path = repo("space");
  const [queued] = await start([{ path }]);
  const id = queued!.runId!;
  const protect = vi.spyOn(engine, "protectSetup").mockRejectedValueOnce(Object.assign(new Error("test disk"), { code: "ENOSPC" }));
  for (let i = 0; i < 3; i++) await step();
  expect(protect).toHaveBeenCalledTimes(1);
  const [waiting] = await list();
  expect(waiting).toMatchObject({ state: "waiting", problem: { message: "Not enough disk space to finish setup" } });
  expect(setupCheckpoint(row(id)).next).toBe("protect");
  expect(writer.db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  // Move the test clock past the recorded retry, without editing the checkpoint.
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6_000);
  try { await drain(); } finally { now.mockRestore(); }
  expect(row(id).state).toMatch(/^done/u);
});

it("S9 G2 gives the five-second database wait a plain failure and accepts retry", async () => {
  const path = repo("busy");
  writer.db.exec("BEGIN IMMEDIATE");
  try {
    const before = performance.now();
    const response = await request("/start", { requestId: randomUUID(), repos: [{ path }] });
    expect(performance.now() - before).toBeGreaterThanOrEqual(4_900);
    expect(response.status).toBe(503);
    const problem = await response.json();
    expect(JSON.stringify(problem)).toContain("Couldn't save; try again");
    expect(JSON.stringify(problem)).toContain("MEX is busy, retrying");
    expect(JSON.stringify(problem)).not.toMatch(/SQLITE|database is locked/u);
  } finally { writer.db.exec("ROLLBACK"); }
  expect(await start([{ path }])).toMatchObject([{ outcome: "queued" }]);
}, 15_000);

it("L5 stops after three identical failures and retry resumes the same run", async () => {
  const [queued] = await start([{ path: repo("strikes") }]);
  const id = queued!.runId!;
  const protect = vi.spyOn(engine, "protectSetup").mockRejectedValue(Object.assign(new Error("test permissions"), { code: "EACCES" }));
  await drain();
  expect(protect).toHaveBeenCalledTimes(3);
  expect(row(id)).toMatchObject({ failures: 3, state: "failed" });
  expect((await list())[0]?.problem?.actions).toEqual(["retry"]);
  protect.mockRestore();
  await action(id, "retry");
  expect(row(id).failures).toBe(0);
  await drain();
  expect(row(id).state).toMatch(/^done/u);
});

it("C5 Q-home refuses home and drive roots, and requires confirmation without Git", async () => {
  const folder = repo("no-git", false);
  const [user, root, missing, bad, agreed] = await start([
    { path: temp, withoutGit: true }, { path: parse(temp).root, withoutGit: true },
    { path: join(temp, "missing") }, { path: folder }, { path: folder, withoutGit: true },
  ]);
  expect(user).toMatchObject({ outcome: "refused", reason: expect.stringContaining("home folder") });
  expect(root).toMatchObject({ outcome: "refused", reason: expect.stringContaining("drive roots") });
  expect(missing).toMatchObject({ outcome: "refused", reason: expect.stringContaining("doesn't exist") });
  expect(bad).toMatchObject({ outcome: "refused", reason: expect.stringContaining("Confirm setup without Git") });
  expect(agreed?.outcome).toBe("queued");
});

it("runs all browser work as manual while background work is off", async () => {
  writer.db.exec("INSERT INTO settings(scope,key,value) VALUES('background','enabled','false')");
  const path = repo("manual");
  const [queued] = await start([{ path }]);
  const id = queued!.runId!;
  for (let i = 0; i < 4; i++) await step();
  const children = setupCheckpoint(row(id)).jobs!;
  for (const jobId of [id, ...children.map(child => child.id)]) {
    expect(writer.setting("manual-job", jobId)).toBe("true");
  }
  const worker = background(path);
  const stopped = once(worker, "exit");
  await vi.waitFor(() => expect(row(id).state).toMatch(/^done/u), { timeout: 10_000 });
  await stopped;
  expect(writer.db.prepare("SELECT 1 FROM jobs WHERE kind='learn-deeper'").get()).toBeUndefined();
}, 20_000);

it("refuses a start while MEX is off everywhere, and the same click works once it is back on", async () => {
  const path = repo("off");
  const requestId = randomUUID();
  writer.db.exec("INSERT INTO settings(scope,key,value) VALUES('global','enabled','false')");
  expect(await start([{ path }], requestId)).toMatchObject([{ outcome: "refused", reason: expect.stringContaining("mex on --all") }]);
  expect(setupCount()).toBe(0);
  writer.db.exec("DELETE FROM settings WHERE scope='global'");
  expect(await start([{ path }], requestId)).toMatchObject([{ outcome: "queued" }]);
});

it("protects setup writes with the existing Host, sign-in, Origin and CSRF checks", async () => {
  const path = repo("secure");
  const rejected: Record<string, string>[] = [{ host: "evil.example" }, { cookie: "" }, { origin: "http://evil.example" }, { "x-mex-csrf": "" }];
  for (const bad of rejected) {
    const denied = await request("/start", { requestId: randomUUID(), repos: [{ path }] }, bad);
    expect(denied.status).toBeGreaterThanOrEqual(400);
  }
  expect(setupCount()).toBe(0);
});

it("offers Deep analysis to a signed-in person after agent setup without queuing model work", async () => {
  const path = repo("agent");
  const result = await runRepoStart({ cwd: path, caller: "agent", install: false, wait: false, freeOnly: true, write: () => {} });
  await drain();
  await vi.waitFor(async () => {
    const res = await app.request(ADDRESS + "/api/v1/setup?repo=" + result.projectId, { headers });
    expect(res.status).toBe(200);
    const snapshot = await res.json();
    expect(snapshot.repo?.offerRevision).toMatch(/^[a-f0-9]{64}$/u);
  });
  expect(readFactFile<SetupRun>(writer.location, result.projectId!, "setup.json")?.caller).toBe("agent");
  expect(writer.db.prepare("SELECT 1 FROM jobs WHERE kind='learn-deeper'").get()).toBeUndefined();
});

it("M4 reports agent setup gaps when the native hooks cannot run", async () => {
  vi.stubEnv("MEX_INSTALL_AUTO", "1");
  vi.spyOn(engine, "installHooks").mockResolvedValue({ notices: [], names: ["Codex"], off: true });
  const path = repo("unverified-hooks");
  await start([{ path }]);
  await drain();
  expect((await list())[0]).toMatchObject({ state: "doneWithGaps", steps: [
    { kind: "agents", state: "gaps", text: "mex couldn't connect your agents" },
    expect.any(Object), expect.any(Object), expect.any(Object), expect.any(Object),
  ] });
});

it("checks machine hooks once for a group and checks again when a later repo is added", async () => {
  vi.stubEnv("MEX_INSTALL_AUTO", "1");
  const install = vi.spyOn(engine, "installHooks").mockResolvedValue({
    notices: [], names: ["Claude Code", "Codex"], agents: ["claude-code", "codex"], installedAgents: ["claude-code", "codex"],
  });
  const first = repo("hook-one"), second = repo("hook-two");
  await start([{ path: first }, { path: second }]);
  await drain();
  expect(install).toHaveBeenCalledTimes(1);
  expect((await list()).map(run => run.steps[0]?.text)).toEqual([
    "Set up hooks for Claude Code and Codex", "Set up hooks for Claude Code and Codex",
  ]);
  await start([{ path: repo("hook-later") }]);
  await drain();
  expect(install).toHaveBeenCalledTimes(2);
});

it("saves checks before the first session for dashboard, terminal and handed-off setup", async () => {
  vi.stubEnv("MEX_HOOK_BINARY", setupBinary);
  expect(fs.existsSync(writer.location.hooks)).toBe(false);
  for (const mode of ["browser", "terminal", "no-wait"] as const) {
    const path = repo(mode);
    fs.writeFileSync(join(path, "package.json"), JSON.stringify({ scripts: {
      test: "node --test", build: "node build.js",
    } }));
    commit(path);
    if (mode === "browser") {
      await start([{ path }]);
      await drain();
    } else {
      await runRepoStart({ cwd: path, caller: "person", install: false, wait: mode === "terminal",
        interactive: false, freeOnly: true, write: () => {} });
      if (mode === "no-wait") await drain();
    }
    // Read the native store directly. Opening Knowledge or invoking a check
    // here would hide a missing write at setup completion.
    const { path: checkout, project_id: id } = writer.checkout(path)!;
    const saved = cachedVerdicts({ home, projectPath: checkout }, id, checkout);
    for (const role of ["test", "build"]) expect(saved?.get(setupRecipeId("", role)), mode + " " + role).toBe("held");
  }
}, 300_000);

it("Parity stores the same checkouts, commands, rule scan, hints, excludes, agent rules and child kinds", async () => {
  vi.stubEnv("MEX_INSTALL_AUTO", "1");
  vi.spyOn(engine, "installHooks").mockResolvedValue({
    notices: [], names: ["Claude Code", "Codex"], agents: ["claude-code", "codex"], installedAgents: ["claude-code", "codex"],
  });
  const terminalPath = repo("parity-terminal"), browserPath = repo("parity-browser");
  for (const path of [terminalPath, browserPath]) {
    fs.writeFileSync(join(path, "package.json"), JSON.stringify({ name: "parity", scripts: { test: "node --test" } }));
    fs.writeFileSync(join(path, "CLAUDE.md"), "# Commands\n\nRun `npm test` before pushing.\n");
    commit(path);
    const memory = join(process.env.CLAUDE_CONFIG_DIR!, "projects", path.replace(/[^a-zA-Z0-9]/gu, "-"), "memory");
    fs.mkdirSync(memory, { recursive: true });
    fs.writeFileSync(join(memory, "fixture.md"), "---\nname: Fixtures\ndescription: Reproducible fixture guidance\ntype: project\n---\nFixtures use fixed inputs because failures must reproduce.\n");
  }
  const terminalSetup = await runRepoStart({ cwd: terminalPath, caller: "person", install: true, wait: false,
    interactive: false, freeOnly: true, write: () => {} });
  const [browserSetup] = await start([{ path: browserPath }]);
  await drain();
  const aId = terminalSetup.projectId!;
  const bId = setupCheckpoint(row(browserSetup!.runId!)).repoId!;
  expect(aId).not.toBe(bId);
  const project = (id: string) => writer.db.prepare(`SELECT state,off_until,provisional FROM checkouts WHERE project_id=?`).all(id);
  expect(project(aId)).toEqual(project(bId));
  const a = readFactFile<SetupRun>(writer.location, aId, "setup.json")!;
  const b = readFactFile<SetupRun>(writer.location, bId, "setup.json")!;
  expect(a.found).toEqual(b.found);
  expect(b.found).toMatchObject({ hints: 1, rule_files: 1, recipes: 1 });
  expect(b.caller).toBe("person");
  expect(a.commands_saved).toBe(b.commands_saved);
  expect((await list()).find(run => run.path === checkoutKey(browserPath))?.steps.find(step => step.kind === "rules")).toMatchObject({ details: ["CLAUDE.md"] });
  const recipes = (id: string) => readFactFile<RecipesFile>(writer.location, id, "recipes.json")?.recipes
    .map(recipe => [recipe.package, recipe.purpose, recipe.command, recipe.origin]);
  expect(recipes(aId)).toEqual(recipes(bId));
  const ruleFiles = (id: string) => readRuleFiles({ home, projectId: id })?.files.map(file => [file.path, file.format]);
  expect(ruleFiles(aId)).toEqual(ruleFiles(bId));
  const bytes = (path: string, relative: string) => fs.readFileSync(join(path, relative), "utf8");
  expect(bytes(terminalPath, ".git/info/exclude").replaceAll(terminalPath, "<repo>"))
    .toEqual(bytes(browserPath, ".git/info/exclude").replaceAll(browserPath, "<repo>"));
  for (const name of ["AGENTS.md", ".claude/rules/mex-local.md"]) {
    expect(bytes(terminalPath, name).replaceAll(terminalPath, "<repo>")).toEqual(bytes(browserPath, name).replaceAll(browserPath, "<repo>"));
  }
  const kinds = (id: string) => writer.db.prepare("SELECT DISTINCT kind FROM jobs WHERE project_id=? ORDER BY kind").all(id);
  expect(kinds(aId)).toEqual(kinds(bId));
  expect(kinds(bId)).toEqual(["code-facts", "file-index", "graph-build"].map(kind => ({ kind })));
});

it("publishes setup changes as the background job advances and a new page catches up", async () => {
  const path = repo("updates");
  const response = await app.request(ADDRESS + "/api/v1/events", { headers });
  expect(response.status).toBe(200);
  const stream = response.body!.getReader();
  const decode = new TextDecoder();
  const nextSetupEvent = async () => {
    for (;;) {
      const event = await stream.read();
      if (event.done) throw new Error("MEX closed the event stream");
      const text = decode.decode(event.value);
      if (text.includes('event: change') && text.includes('"setup"')) return;
    }
  };
  // Bound delivery of both events separately from the real file index
  // and graph builds that run after the stream closes.
  const deadline = setTimeout(() => { void stream.cancel(); }, 10_000);
  try {
    const [queued] = await start([{ path }]);
    await nextSetupEvent();
    await step();
    await nextSetupEvent();
    expect((await list())[0]).toMatchObject({ runId: queued!.runId, state: "running" });
  } finally {
    clearTimeout(deadline);
    await stream.cancel();
  }
  app.close();
  await drain();
  connect();
  expect((await list())[0]?.state).toMatch(/^done/u);
}, 30_000);

it("shows an earlier terminal setup's pending project jobs after an upgrade", async () => {
  const path = checkoutKey(repo("earlier"));
  const { id: repoId } = writer.register(projectIdentity(path));
  const child = enqueueJob(writer, { kind: "file-index", projectId: repoId, manual: true, params: { checkout: path } }).job;
  writeFactFile(writer.location, repoId, "setup.json", {
    version: 1, caller: "person", checkout: path, last_run: child.created_at, ms: 20,
    found: { packages: 0, recipes: 0, rule_files: 0, rule_conflicts: 0, hints: 0 }, exclude: { file: null, block: true },
  } satisfies SetupRun);
  const [run] = await list();
  expect(run).toMatchObject({ path, repoId, git: true, state: "running" });
  expect(setupCount()).toBe(0);
  expect(await start([{ path }])).toMatchObject([{ outcome: "alreadySettingUp", reason: "Already setting up · see it here", runId: run!.runId }]);
  await drain();
  expect(await list()).toEqual([]);
});

it("C4 locates a moved repo: checks it's the same repo, sets the new folder up and forgets the old path", async () => {
  const old = repo("moved-from");
  const [queued] = await start([{ path: old }]);
  await drain();
  const repoId = setupCheckpoint(row(queued!.runId!)).repoId!;
  // Windows stores checkout paths in one case; the page sends back the stored path.
  const stored = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const from = stored(old);
  const moved = join(temp, "moved-to");
  fs.renameSync(old, moved);
  const other = repo("someone-else");
  const plain = join(temp, "plain");
  fs.mkdirSync(plain);
  const locate = (body: Record<string, unknown>, key = randomUUID()) => app.request(`${ADDRESS}/api/v1/projects/${repoId}/locate`, {
    method: "POST", headers: { ...headers, "Idempotency-Key": key }, body: JSON.stringify({ requestId: randomUUID(), from, ...body }),
  });
  const problem = async (response: Response) => ({ status: response.status, ...(await response.json() as { detail: string }) });

  expect(await problem(await locate({ path: other }))).toMatchObject({ status: 409, detail: "That folder holds a different repo. Use Add repo to set it up." });
  expect(await problem(await locate({ path: plain }))).toMatchObject({ status: 400 });
  expect(await problem(await locate({ path: join(temp, "nowhere") }))).toMatchObject({ status: 400, detail: "This folder doesn't exist." });
  expect(await problem(await locate({ path: moved, from: join(temp, "never-registered") }))).toMatchObject({ status: 404 });
  expect(writer.db.prepare("SELECT path FROM checkouts WHERE project_id=?").all(repoId)).toEqual([{ path: from }]);

  const key = randomUUID();
  const body = { requestId: randomUUID(), path: moved };
  const first = await locate(body, key);
  expect(first.status, await first.clone().text()).toBe(200);
  expect(await first.json()).toMatchObject({ path: stored(moved), outcome: "queued" });
  // A double click replays the same answer and queues nothing new.
  const again = await locate(body, key);
  expect(again.status).toBe(200);
  expect(setupCount()).toBe(2);
  await drain();
  expect(writer.db.prepare("SELECT path FROM checkouts WHERE project_id=? ORDER BY path").all(repoId)).toEqual([{ path: stored(moved) }]);
  expect(projectIdentity(moved).id).toBe(repoId);

  fs.mkdirSync(old);
  writer.db.prepare("INSERT INTO checkouts(project_id,path) VALUES(?,?)").run(repoId, from);
  expect(await problem(await locate({ path: moved }))).toMatchObject({ status: 409, detail: "mex can see this folder again. Reload the page." });
});
