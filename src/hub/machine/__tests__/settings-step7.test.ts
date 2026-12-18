import {
  MachineBugReportSchema, MachineHealthSnapshotSchema, MachineHookProblemsSchema, MachineRepoActionResultSchema, MachineSettingsSnapshotSchema,
  MachineUninstallResultSchema, MachineUninstallSnapshotSchema,
} from "@mex/hub-contracts/machine";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { indexDirectory } from "../../../file-index/store.js";
import { installAgents } from "../../../install/index.js";
import { queueJob } from "../../../record/background.js";
import { runRecordBackup } from "../../../record/backups.js";
import { openRecord, projectIdentity, type RecordWriter } from "../../../record/index.js";
import type { JobRow } from "../../../record/jobs.js";
import { getSetting, setSetting } from "../../../settings/index.js";
import { createMachineHubApp } from "../app.js";
import { bugReport, readHealth } from "../health-snapshot.js";
import { readHookProblems } from "../hook-guard-view.js";
import { runRepoAction, stopRepoJobs } from "../repo-data.js";
import { HubSessions } from "../security.js";
import { settingsFingerprint } from "../settings-snapshot.js";
import { agentHookCounts } from "../uninstall-snapshot.js";
import { runBrowserUninstall, stopDeepAnalysis } from "../uninstall-run.js";

const HOST = "127.0.0.1:41917";
const ORIGIN = "http://" + HOST;
let base: string, home: string, entry: string, writer: RecordWriter, hooks: DatabaseSync, env: NodeJS.ProcessEnv;
let app: ReturnType<typeof createMachineHubApp>, sessions: HubSessions, cookie: string, csrf: string;
const location = () => ({ home, isNetwork: () => false });
const claude = () => join(env.CLAUDE_CONFIG_DIR!, "settings.json");
const getJob = (db: DatabaseSync, id: string) => db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as unknown as JobRow | undefined;
const git = (path: string, ...args: string[]) => execFileSync("git", ["-C", path, ...args], { stdio: "pipe" });

function worktree(name = "fixture-repo") {
  const path = join(base, name);
  mkdirSync(path);
  git(path, "init", "-q");
  git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "start " + name);
  const project = writer.register(projectIdentity(path));
  return { path, repoId: project.id };
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-step7-")));
  home = join(base, ".mex");
  entry = join(base, "package", "cli.js");
  mkdirSync(dirname(entry));
  writeFileSync(entry, "// test CLI");
  const agentBin = join(base, "agents");
  mkdirSync(agentBin);
  env = {
    ...process.env, CLAUDE_CONFIG_DIR: join(base, "claude"), CODEX_HOME: join(base, "codex-home"), XDG_CONFIG_HOME: join(base, "xdg"),
    PATH: agentBin, MEX_OFF: "0", MEX_OFFLINE: "1", MEX_TELEMETRY: "0", MEX_BACKGROUND: "0",
  };
  vi.stubEnv("MEX_HOME", base);
  writer = openRecord(location());
  hooks = new DatabaseSync(writer.location.hooks);
  const migrations = resolve("native/record/schema/hooks");
  for (const file of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) {
    hooks.exec(readFileSync(join(migrations, file), "utf8"));
    hooks.exec(`PRAGMA user_version=${Number(file.slice(0, 4))}`);
  }
  hooks.exec("PRAGMA journal_mode=WAL");
  sessions = new HubSessions(home);
  const signed = sessions.create();
  cookie = `${sessions.cookieName}=${signed.cookie}`;
  csrf = signed.session.csrfToken;
  app = createMachineHubApp({ ...location(), homeId: "step7-fixture", sessions, env,
    agentEntry: entry, agentUserHome: base, version: "0.9.0", mode: "terminal" });
});

afterEach(() => {
  app.close();
  try { hooks.close(); } catch { /* closed by the test */ }
  try { writer.close(); } catch { /* closed by the test */ }
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function request(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", HOST);
  if (!headers.has("cookie")) headers.set("cookie", cookie);
  return app.request(ORIGIN + "/api/v1" + path, { ...init, headers });
}

function post(path: string, body: unknown, override: Record<string, string> = {}) {
  return request(path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin",
      "x-mex-csrf": csrf, "idempotency-key": randomUUID(), ...override },
    body: JSON.stringify(body),
  });
}

async function snapshot<T>(path: string, schema: { parse(data: unknown): T }, ready: (value: T) => boolean): Promise<T> {
  return vi.waitFor(async () => {
    const response = await request(path);
    expect(response.status).toBe(200);
    const value = schema.parse(await response.json());
    expect(ready(value), JSON.stringify(value).slice(0, 512)).toBe(true);
    return value;
  }, { timeout: 6_000, interval: 30 });
}

const waitSettings = () => snapshot("/settings", MachineSettingsSnapshotSchema, data => !!data.settings && !data.updatingSince).then(data => data.settings!);
const waitHealth = () => snapshot("/settings/health", MachineHealthSnapshotSchema, data => !!data.health && !data.updatingSince).then(data => data.health!);
const change = (change: unknown, expectedRevision: string) => post("/settings", { change, expectedRevision });

async function installFixture() {
  const fallback = join(base, "fallback.cjs");
  const shim = join(base, "shim");
  writeFileSync(fallback, "// fallback fixture");
  writeFileSync(shim, '#!/bin/sh\nprintf \'{"ok":true}\'', { mode: 0o755 });
  mkdirSync(dirname(claude()), { recursive: true });
  writeFileSync(claude(), '{"env":{"KEEP_ME":"present"},"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"own-check"}]}]}}');
  await installAgents({ ...location(), entry, fallbackFile: fallback, nativeBinary: shim, env, userHome: base,
    selfTest: () => ({ ok: true }), available: () => true, cwd: base });
}

describe("Settings writes", () => {
  it("W1: a change saves at once, says saved and writes the same place as mex config set", async () => {
    const { repoId } = worktree();
    const initial = await waitSettings();
    expect(initial.general.aiLimit).toMatchObject({ percent: 3, source: "default" });
    const saved = await change({ type: "aiLimit", percent: 5 }, initial.general.aiLimit.revision!);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ saved: true });
    expect(getSetting("model.capPercent", { home })).toBe(5);

    const memory = await change({ type: "agentMemory", enabled: false }, initial.privacy.agentMemory.revision!);
    expect(memory.status).toBe(200);
    expect(getSetting("knowledge.agent_memory", { home })).toBe("off");

    expect((await change({ type: "hintExpiry", months: 3 }, initial.privacy.hintExpiry.revision!)).status).toBe(200);
    expect(getSetting("knowledge.hint_expiry_months", { home })).toBe(3);
    expect((await change({ type: "background", enabled: false }, initial.general.background.revision!)).status).toBe(200);
    const repo = initial.repos.find(entry => entry.id === repoId)!;
    expect((await change({ type: "weeklyRefresh", repoId, enabled: false }, repo.weeklyRefresh.revision!)).status).toBe(200);
    expect(writer.setting(repoId, "learning.weekly")).toBe("off");
    expect((await change({ type: "deepAgent", repoId, agent: "codex" }, repo.deepAgent.revision!)).status).toBe(200);
    expect((await change({ type: "learnFromTyping", enabled: true }, initial.general.learnFromTyping.revision!)).status).toBe(200);
    expect(writer.setting("global", "learning.statements")).toBe("on");
    expect((await change({ type: "repoPower", repoId, enabled: false }, repo.power.revision!)).status).toBe(200);
    expect(writer.checkout(join(base, "fixture-repo"))?.state).toBe("off");

    const after = await vi.waitFor(async () => {
      const settings = await waitSettings();
      expect(settings.general.aiLimit.percent).toBe(5);
      return settings;
    });
    expect(after.privacy).toMatchObject({ agentMemory: { enabled: false }, hintExpiry: { months: 3 } });
    expect(after.general).toMatchObject({ background: { enabled: false }, learnFromTyping: { enabled: true } });
    expect(after.repos[0]).toMatchObject({ power: { enabled: false }, weeklyRefresh: { enabled: false }, deepAgent: { agent: "codex" } });
    // A stale page can't overwrite a newer value.
    expect((await change({ type: "aiLimit", percent: 10 }, initial.general.aiLimit.revision!)).status).toBe(409);
    expect(getSetting("model.capPercent", { home })).toBe(5);
  });

  it("W3: an invalid value gets a plain message and nothing is saved", async () => {
    const initial = await waitSettings();
    for (const [body, words] of [
      [{ type: "aiLimit", percent: 7 }, /1, 3, 5 or 10|1%|choose/iu],
      [{ type: "hintExpiry", months: 0 }, /whole number between 1 and 120 months/u],
      [{ type: "hintExpiry", months: 1.5 }, /whole number between 1 and 120 months/u],
    ] as const) {
      const response = await change(body, (body.type === "aiLimit" ? initial.general.aiLimit : initial.privacy.hintExpiry).revision!);
      expect(response.status).toBe(400);
      const problem = await response.json() as { code: string; detail: string };
      expect(problem.code).toBe("INVALID_VALUE");
      expect(problem.detail).toMatch(words);
    }
    expect(writer.setting("global", "model.capPercent")).toBeUndefined();
    expect(writer.setting("global", "knowledge.hint_expiry_months")).toBeUndefined();
    // Writes still need the CSRF header and the page's origin.
    expect((await post("/settings", { change: { type: "aiLimit", percent: 5 }, expectedRevision: initial.general.aiLimit.revision }, { "x-mex-csrf": "wrong" })).status).toBe(403);
    expect((await post("/settings", { change: { type: "aiLimit", percent: 5 }, expectedRevision: initial.general.aiLimit.revision }, { origin: "https://evil.example" })).status).toBe(403);
  });

  it("W2: a change made in the terminal updates open pages live", async () => {
    worktree();
    await waitSettings();
    const before = settingsFingerprint(location());
    setSetting("model.capPercent", "10", { home });
    expect(settingsFingerprint(location())).not.toBe(before);
    const stream = await request("/events", { headers: { origin: ORIGIN } });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    setSetting("model.capPercent", "1", { home });
    // The first tick records the baseline; a later terminal change is sent as a settings change.
    setTimeout(() => setSetting("model.capPercent", "5", { home }), 2_500);
    const deadline = Date.now() + 9_000;
    while (!/"topics":\[[^\]]*"settings"/u.test(text) && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    await reader.cancel();
    expect(text).toMatch(/"topics":\[[^\]]*"settings"/u);
    await vi.waitFor(async () => expect((await waitSettings()).general.aiLimit.percent).toBe(5), { timeout: 6_000 });
  }, 20_000);
});

describe("Privacy", () => {
  it("J5: what left this computer lists model calls by agent and purpose, GitHub reads and reports, with no token counts", async () => {
    const { repoId } = worktree();
    const now = new Date().toISOString();
    writer.db.prepare("INSERT INTO model_calls(ts,purpose,agent,model,input,cache_write,cache_read,output,estimated,project_id) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(now, "Check a learned rule", "claude-code", "m", 900, 0, 0, 40, 0, repoId);
    writer.db.prepare("INSERT INTO model_calls(ts,purpose,agent,model,input,cache_write,cache_read,output,estimated,project_id) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(new Date(Date.now() - 9 * 86_400_000).toISOString(), "Too old", "codex", "m", 1, 0, 0, 1, 0, repoId);
    const job = queueJob(writer, { kind: "learn-deeper", projectId: repoId, params: {} }).job;
    writer.db.prepare("UPDATE jobs SET state='done', finished_at=? WHERE id=?").run(now, job.id);
    const { sent } = (await waitSettings()).privacy;
    expect(sent.agents).toEqual([{ agent: "Claude Code", purposes: ["Check a learned rule"], repos: ["fixture-repo"] }]);
    expect(sent.github).toEqual([{ repo: "fixture-repo" }]);
    expect(JSON.stringify(sent)).not.toMatch(/token|900/iu);
  });
});

describe("Storage and repo removal", () => {
  it("I4: clearing a repo's cache stops its cache jobs, deletes the index only and queues the rebuild", async () => {
    const { repoId } = worktree();
    const index = indexDirectory(writer.location.directory, repoId);
    mkdirSync(index, { recursive: true });
    writeFileSync(join(index, "files.db"), "x".repeat(4096));
    const notes = join(home, "projects", repoId, "notes");
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, "note.md"), "keep me");
    const job = queueJob(writer, { kind: "graph-build", projectId: repoId, params: { checkout: join(base, "fixture-repo") } }).job;
    writer.db.prepare("UPDATE jobs SET state='running' WHERE id=?").run(job.id);
    // The job holds the store: MEX asks it to stop first and waits, and the job lets go.
    const notice = await runRepoAction(location(), repoId, { action: "clearCache", confirmed: true }, {
      env, sleep: async () => { writer.db.prepare("UPDATE jobs SET state='cancelled' WHERE id=?").run(job.id); },
    });
    expect(getJob(writer.db, job.id)?.request).toBe("cancel");
    expect(notice).toMatch(/^Cleared 4 KB\. MEX is rebuilding the code map and file index/u);
    expect(existsSync(join(index, "files.db"))).toBe(false);
    expect(readFileSync(join(notes, "note.md"), "utf8")).toBe("keep me");
    const queued = writer.db.prepare("SELECT kind FROM jobs WHERE project_id=? AND state='queued' ORDER BY kind").all(repoId).map(row => row.kind);
    expect(queued).toEqual(expect.arrayContaining(["file-index"]));
  });

  it("I4: a job that won't let go is named and nothing is deleted", async () => {
    const { repoId } = worktree();
    const index = indexDirectory(writer.location.directory, repoId);
    mkdirSync(index, { recursive: true });
    writeFileSync(join(index, "files.db"), "x");
    const job = queueJob(writer, { kind: "file-index", projectId: repoId, params: {} }).job;
    writer.db.prepare("UPDATE jobs SET state='running' WHERE id=?").run(job.id);
    await expect(runRepoAction(location(), repoId, { action: "clearCache", confirmed: true }, { env, stopWaitMs: 50, sleep: async () => {} }))
      .rejects.toMatchObject({ status: 409, code: "JOB_STILL_RUNNING" });
    expect(existsSync(join(index, "files.db"))).toBe(true);
  });

  it("I4: the browser route needs confirmation, CSRF and a real repo", async () => {
    const { repoId } = worktree();
    expect((await post(`/settings/repos/${repoId}/actions`, { action: "clearCache" })).status).toBe(400);
    expect((await post(`/settings/repos/${repoId}/actions`, { action: "clearCache", confirmed: true }, { "x-mex-csrf": "nope" })).status).toBe(403);
    expect((await post("/settings/repos/g-000000000000000000000000/actions", { action: "clearCache", confirmed: true })).status).toBe(404);
    const done = await post(`/settings/repos/${repoId}/actions`, { action: "clearCache", confirmed: true });
    expect(done.status).toBe(200);
    expect(MachineRepoActionResultSchema.parse(await done.json()).notice).toMatch(/^Cleared /u);
  });

  it("I4: removing a repo with its data stops MEX there only and deletes its records and folder", async () => {
    const kept = worktree("kept-repo");
    const { repoId, path } = worktree();
    const folder = join(home, "projects", repoId);
    mkdirSync(join(folder, "notes"), { recursive: true });
    writeFileSync(join(folder, "notes", "a.md"), "personal");
    writer.db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?,?)").run(repoId, "learning.weekly", "off");
    const storage = (await waitSettings()).storage.repos?.find(repo => repo.repoId === repoId);
    expect(storage).toMatchObject({ personalItems: expect.any(Number), deepAnalysisRunning: false });
    const notice = await runRepoAction(location(), repoId, { action: "remove", keepData: false, confirmed: true }, { env });
    expect(notice).toMatch(/^MEX stopped in this repo and deleted its data/u);
    expect(writer.checkout(path)).toBeUndefined();
    expect(writer.project(repoId)).toBeUndefined();
    expect(writer.setting(repoId, "learning.weekly")).toBeUndefined();
    expect(existsSync(folder)).toBe(false);
    expect(writer.project(kept.repoId)).toBeDefined();
    expect(writer.checkout(kept.path)).toBeDefined();
  });

  it("I4: removing a repo and keeping its data hides it until mex runs there again", async () => {
    const { repoId, path } = worktree();
    const folder = join(home, "projects", repoId);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "keep.md"), "personal");
    const notice = await runRepoAction(location(), repoId, { action: "remove", keepData: true, confirmed: true }, { env });
    expect(notice).toBe("MEX stopped in this repo. Its data is kept; run mex there to bring it back.");
    expect(writer.checkout(path)).toBeUndefined();
    expect(readFileSync(join(folder, "keep.md"), "utf8")).toBe("personal");
    const projects = await (await request("/projects")).json() as { projects: Array<{ id: string }> };
    expect(projects.projects.map(project => project.id)).not.toContain(repoId);
    writer.register(projectIdentity(path));
    expect(writer.setting(repoId, "repo.removed")).toBeUndefined();
  });

  it("I6: a running deep analysis stops before a repo's data is deleted", async () => {
    const { repoId } = worktree();
    const job = queueJob(writer, { kind: "learn-deeper", projectId: repoId, params: {} }).job;
    writer.db.prepare("UPDATE jobs SET state='running' WHERE id=?").run(job.id);
    expect((await waitSettings()).storage.repos?.find(repo => repo.repoId === repoId)?.deepAnalysisRunning).toBe(true);
    const order: string[] = [];
    await stopRepoJobs(location(), repoId, undefined, { sleep: async () => {
      order.push(getJob(writer.db, job.id)!.request ?? "none");
      writer.db.prepare("UPDATE jobs SET state='cancelled' WHERE id=?").run(job.id);
    } });
    expect(order).toEqual(["cancel"]);
  });
});

describe("Health", () => {
  it("M8: every problem has a code with its plain meaning and what to do, and the bug report hides paths", async () => {
    const at = new Date().toISOString();
    writeFileSync(join(writer.location.directory, "hook-errors.json"), JSON.stringify({
      version: 1, counts: { delivery: 2 }, codes: { deadline: 2 }, code_since: { deadline: at }, first: at,
      recent: [
        { at, agent: "claude-code", event: "PreToolUse", kind: "delivery", code: "deadline", detail: join(base, "secret", "file.ts") },
        { at: new Date(Date.parse(at) - 60_000).toISOString(), agent: "claude-code", event: "Stop", kind: "delivery", code: "deadline", detail: "x" },
      ],
    }));
    expect(readHookProblems({ ...location(), now: Date.now() }).problems).toEqual([expect.objectContaining({
      agent: "claude-code", code: "deadline", count: 2, fix: "If this keeps happening, run mex doctor", escalated: expect.any(Boolean),
    })]);
    const health = await waitHealth();
    expect(health.problems).toEqual([expect.objectContaining({
      code: "deadline", agent: "Claude Code", times: 2, meaning: "A hook ran out of time, so MEX skipped it", action: "If this keeps happening, run mex doctor",
    })]);
    for (const code of ["panic", "RECORD_DB_UNREADABLE", "not-installed", "INVALID_VALUE", "JOB_STILL_RUNNING"]) {
      expect(health.codes.find(entry => entry.code === code)?.meaning.length).toBeGreaterThan(5);
    }
    const report = MachineBugReportSchema.parse(await (await request("/settings/health/report")).json()).text;
    expect(report).toContain("deadline · Claude Code · 2 times");
    expect(report).not.toContain(base);
    expect(report).not.toContain(home);
    expect(bugReport({ ...health, checks: [{ id: "x", state: "warn", text: `Broken at ${join(base, "a", "b.txt")}` }] }, { version: "0.9.0", home }))
      .not.toContain(base);
  });

  it("Health and the Agents page read one list of hook problems", async () => {
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    writeFileSync(join(writer.location.directory, "hook-errors.json"), JSON.stringify({ version: 1, counts: { busy: 2, delivery: 1 }, first: at(100), recent: [
      { at: at(5), agent: "claude-code", event: "PreToolUse", kind: "busy", code: "locked", detail: "x" },
      { at: at(6), agent: "claude-code", event: "PreToolUse", kind: "busy", code: "locked", detail: "x" },
      { at: at(7), agent: "codex", event: "Stop", kind: "delivery", code: "deadline", detail: "x" },
      { at: at(60 * 24 * 8), agent: "codex", event: "Stop", kind: "delivery", code: "panic", detail: "too old" },
    ] }));
    const agents = MachineHookProblemsSchema.parse(await (await request("/hook-problems")).json()).problems;
    expect(agents.map(row => row.code)).toEqual(["locked", "deadline"]);
    const health = (await waitHealth()).problems;
    const names: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };
    expect(health.map(row => ({ code: row.code, agent: row.agent, times: row.times, last: row.last, meaning: row.meaning })))
      .toEqual(agents.map(row => ({ code: row.code, agent: names[row.agent], times: row.count, last: row.lastAt, meaning: row.meaning })));
  });

  it("H3: another mex first on PATH is a Health warning with the order", async () => {
    const other = join(base, "old-install");
    mkdirSync(other);
    const name = process.platform === "win32" ? "mex.exe" : "mex";
    writeFileSync(join(other, name), "#!/bin/sh\n", { mode: 0o755 });
    const health = readHealth({ ...location(), env: { ...env, PATH: [other, env.PATH].join(delimiter) }, now: Date.now, version: "0.9.0", entry, userHome: base });
    expect(health.checks.find(check => check.id === "path")).toMatchObject({ state: "warn" });
    expect(health.pathWarning?.paths[0]?.toLowerCase()).toBe(join(other, name).toLowerCase());
  });

  it("M6: an unreadable database is a full-page state with a dated copy to restore", async () => {
    worktree();
    const day = new Date().toISOString().slice(0, 10);
    expect(await runRecordBackup({ ...location(), now: new Date(day + "T12:00:00Z") })).toBe("created");
    const record = writer.location.record;
    writer.close();
    hooks.close();
    for (const suffix of ["-wal", "-shm"]) rmSync(record + suffix, { force: true });
    writeFileSync(record, "this is not a database");
    const page = await request("/home");
    expect(page.status).toBe(503);
    expect(await page.json()).toMatchObject({ code: expect.stringMatching(/^RECORD_DB_/u) });
    const health = await waitHealth();
    expect(health.database).toMatchObject({ readable: false, copies: [day] });
    expect(health.checks.find(check => check.id === "database")).toMatchObject({ state: "fail" });
    expect((await post("/settings/health/restore", { date: day, requestId: randomUUID() })).status).toBe(400);
    const restored = await post("/settings/health/restore", { date: day, requestId: randomUUID(), confirmed: true });
    expect(restored.status, await restored.clone().text()).toBe(200);
    expect((await request("/home")).status).toBe(200);
    expect((await waitHealth()).database.readable).toBe(true);
  });

  it("H2: a database from a newer MEX keeps its plain upgrade message", async () => {
    writer.db.exec("PRAGMA user_version=9999");
    const response = await request("/home");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "NEEDS_NEWER_MEX" });
  });

  it("M7: the checks say what to do when something is off", async () => {
    setSetting("background.enabled", "off", { home });
    const health = await waitHealth();
    const background = health.checks.find(check => check.id === "background")!;
    expect(background.state).toBe("warn");
    expect(background.action?.label).toBeTruthy();
  });
});

describe("Uninstall", () => {
  it("I1, I8: the preview counts each agent's hooks, warns about running sessions and puts back the agent settings", async () => {
    await installFixture();
    const now = new Date().toISOString();
    hooks.prepare("INSERT INTO sessions(agent,session_id,project_id,checkout,started_at,last_seen_at) VALUES(?,?,?,?,?,?)")
      .run("claude-code", "s1", "g-000000000000000000000001", base, now, now);
    const preview = (await snapshot("/settings/uninstall", MachineUninstallSnapshotSchema, data => !!data.preview && !data.updatingSince)).preview!;
    expect(preview.agents).toEqual(agentHookCounts(preview.changes));
    expect(agentHookCounts([
      { id: "1", group: "Claude Code", path: claude(), entry: "Hook entries", before: null, restores: null, mexValue: "MEX hook on 12 events: SessionStart, Stop" },
      { id: "2", group: "Codex", path: "hooks.json", entry: "Session hooks", before: null, restores: null, mexValue: "mex-hook codex · SessionStart, SessionEnd, Stop, SubagentStart" },
      { id: "3", group: "MEX runtime", path: "launcher.json", entry: "launcher.json", before: null, restores: null, mexValue: "MEX hook on 3 events: x" },
    ])).toEqual([{ name: "Claude Code", hooks: 12 }, { name: "Codex", hooks: 4 }]);
    expect(preview.runningSessions).toBe(1);
    expect(preview.deepAnalysis).toEqual([]);
    const done = await post("/settings/uninstall", { purge: false });
    expect(done.status, await done.clone().text()).toBe(200);
    const result = MachineUninstallResultSchema.parse(await done.json());
    expect(result).toMatchObject({ removed: true, purged: false, programCommand: "npm uninstall -g mex-agent" });
    const restored = JSON.parse(readFileSync(claude(), "utf8"));
    expect(restored.env).toEqual({ KEEP_ME: "present" });
    expect(JSON.stringify(restored)).not.toContain("mex");
    expect(existsSync(writer.location.record)).toBe(true);
  });

  it("I7: other open tabs see MEX was removed", async () => {
    await installFixture();
    expect((await post("/settings/uninstall", { purge: false })).status).toBe(200);
    const other = await request("/home");
    expect(other.status).toBe(410);
    expect(await other.json()).toMatchObject({ code: "MEX_REMOVED" });
  });

  it("I2: deleting all data needs the typed word, then removes MEX's folder", async () => {
    await installFixture();
    const refused = await post("/settings/uninstall", { purge: true, typed: "yes" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: "INVALID_VALUE", title: "Type delete to confirm" });
    const record = writer.location.record;
    expect(existsSync(record)).toBe(true);
    writer.close();
    hooks.close();
    const result = await runBrowserUninstall(location(), { purge: true, typed: "delete", deepStopMs: 0 });
    expect(result.purged).toBe(true);
    expect(existsSync(record)).toBe(false);
  });

  it("I6: a running deep analysis stops before uninstall, and the preview says so", async () => {
    const { repoId } = worktree();
    const job = queueJob(writer, { kind: "learn-deeper", projectId: repoId, params: {} }).job;
    writer.db.prepare("UPDATE jobs SET state='running' WHERE id=?").run(job.id);
    const preview = (await snapshot("/settings/uninstall", MachineUninstallSnapshotSchema, data => !!data.preview && !data.updatingSince)).preview!;
    expect(preview.deepAnalysis).toEqual(["fixture-repo"]);
    const calls: string[] = [];
    const asked = await stopDeepAnalysis(location(), async () => {
      calls.push(getJob(writer.db, job.id)!.request ?? "none");
      writer.db.prepare("UPDATE jobs SET state='cancelled' WHERE id=?").run(job.id);
    }, 5_000);
    expect(asked).toBe(1);
    expect(calls).toEqual(["cancel"]);
    let uninstalledAfter = "";
    await runBrowserUninstall(location(), { purge: false, deepStopMs: 0, uninstall: async () => {
      uninstalledAfter = getJob(writer.db, job.id)!.state;
      return { restored: [], conflicts: [], notes: [], purged: false };
    } });
    expect(uninstalledAfter).toBe("cancelled");
  });
});
