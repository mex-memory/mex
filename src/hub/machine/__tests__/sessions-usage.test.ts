import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { MachineAgentSessionDetailSchema, MachineAgentSessionsSchema, MachineUsageSchema } from "@mex/hub-contracts/machine";
import { behaviorHookBinary } from "../../../hooks/__tests__/fixtures/behavior-hook.js";
import { setCheckoutEnabled, setGlobalEnabled } from "../../../controls/index.js";
import { openRecord, type RecordWriter } from "../../../record/index.js";
import { checkoutKey } from "../../../record/project.js";
import { modelBudgetSnapshot } from "../../../model-runner/budget-queue.js";
import { createMachineHubApp } from "../app.js";
import { readHomeMetrics } from "../home-metrics.js";
import { HubSessions } from "../security.js";
import { ensureHomeId } from "../state.js";

const ORIGIN = "http://127.0.0.1:41917";
const DAY = 86_400_000;
const now = () => clock;
const at = (offset = 0) => new Date(clock + offset).toISOString();
const location = () => ({ home, isNetwork: () => false });
let suite: string, native: string;
let base: string, home: string, clock: number, cookie: string, csrf: string;
let writer: RecordWriter, hooks: DatabaseSync, app: ReturnType<typeof createMachineHubApp>;
let repo: ReturnType<typeof checkout>;
const migrations = resolve("native/record/schema/hooks");

beforeAll(async () => {
  suite = realpathSync(mkdtempSync(join(tmpdir(), "mex-activity-suite-")));
  native = await behaviorHookBinary(suite);
}, 300_000);

afterAll(() => { if (suite) rmSync(suite, { recursive: true, force: true }); });

function hooksAt(version = 20) {
  const db = new DatabaseSync(writer.location.hooks);
  for (const file of readdirSync(migrations).filter(file => file.endsWith(".sql") && Number(file.slice(0, 4)) <= version).sort()) {
    db.exec(readFileSync(join(migrations, file), "utf8"));
  }
  db.exec(`PRAGMA user_version=${version}; PRAGMA journal_mode=WAL`);
  return db;
}

function checkout(name: string, path?: string) {
  const folder = path ?? join(base, name);
  if (!path) mkdirSync(folder);
  // An explicit path is a made-up Windows path, stored as given; a real folder is stored the way MEX keys it.
  const root = path ? folder : checkoutKey(folder);
  const id = "f-" + Buffer.from(name).toString("hex").padEnd(24, "0").slice(0, 24);
  writer.db.prepare("INSERT INTO projects VALUES(?,?,'folder',0,?)").run(id, root, at(-20 * DAY));
  writer.db.prepare("INSERT INTO checkouts(project_id,path) VALUES(?,?)").run(id, root);
  writer.writeHookCheckouts();
  return { id, root };
}

function nativeEnv() {
  const isolated = join(base, "user");
  return { ...process.env, MEX_HOME: base, HOME: isolated, USERPROFILE: isolated, CLAUDE_CONFIG_DIR: isolated, CODEX_HOME: isolated,
    MEX_HOOK_BINARY: native, MEX_BACKGROUND: "1", MEX_TELEMETRY: "0", MEX_OFFLINE: "1", MEX_OFF: "" };
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(suite, "case-")));
  home = join(base, ".mex");
  mkdirSync(join(base, "user"));
  clock = Date.now();
  writer = openRecord(location());
  repo = checkout("repo");
  hooks = hooksAt();
  const sessions = new HubSessions(home, now);
  const signed = sessions.create();
  cookie = `${sessions.cookieName}=${signed.cookie}`;
  csrf = signed.session.csrfToken;
  app = createMachineHubApp({ ...location(), sessions, homeId: ensureHomeId(writer), version: "test",
    mode: "background", now, agentUserHome: join(base, "user"), env: { ...nativeEnv(), MEX_SETUP_USE_DEFAULT_SESSIONS: "1" } });
});

afterEach(async () => {
  app.close();
  await setImmediate();
  if (hooks.isOpen) hooks.close();
  writer.close();
  vi.useRealTimers();
  rmSync(base, { recursive: true, force: true });
});

function request(path: string, init: RequestInit = {}, signed = true) {
  const headers = new Headers(init.headers);
  headers.set("host", new URL(ORIGIN).host);
  if (signed) headers.set("cookie", cookie);
  return app.request(ORIGIN + "/api/v1" + path, { ...init, headers });
}
function session(id: string, agent = "claude-code", time = at(-1000), target = repo) {
  hooks.prepare("INSERT INTO sessions VALUES(?,?,?,?,?,?,0)").run(id, agent, target.id, target.root, time, time);
  hooks.prepare("INSERT INTO epochs(session_id,epoch,started_at) VALUES(?,0,?)").run(id, time);
}
let deliveryId = 0;
function delivery(id: string, time: string, action: string, options: { entry?: string; title?: string; moment?: string; detail?: string } = {}) {
  hooks.prepare(`INSERT INTO deliveries(id,session_id,agent_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout,title,detail)
    SELECT ?,session_id,'',0,?,?,?,'one-line',0,?,project_id,checkout,?,? FROM sessions WHERE session_id=?`)
    .run(String(++deliveryId), time, options.moment ?? "read", options.entry ?? "mx_rule", action, options.title ?? "Use the shared style", options.detail ?? "", id);
}
async function list(query = "") {
  const response = await request("/sessions" + query);
  expect(response.status, await response.clone().text()).toBe(200);
  return MachineAgentSessionsSchema.parse(await response.json());
}
async function detail(id: string, cursor?: string) {
  const response = await request(`/sessions/${id}${cursor ? "?" + new URLSearchParams({ before: cursor }) : ""}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return MachineAgentSessionDetailSchema.parse(await response.json());
}
function pause(id: string, paused: boolean, header = csrf) {
  return request(`/sessions/${id}/pause`, { method: "POST", body: JSON.stringify({ paused }), headers: {
    "content-type": "application/json", origin: ORIGIN, "x-mex-csrf": header,
  } });
}
function runNative(mode: string, session: string, extra = {}) {
  return JSON.parse(execFileSync(native, [mode], { input: JSON.stringify({ cwd: repo.root, session, ...extra }),
    windowsHide: true, env: nativeEnv(), encoding: "utf8" }));
}

it("pages recent sessions in SQL at 110,000 deliveries and reports bounded counts", async () => {
  session("heavy", "codex", at(-500));
  session("quiet", "claude-code", at(-1000));
  session("older", "codex", at(-8 * DAY));
  hooks.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<110000)
    INSERT INTO deliveries(id,session_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout)
    SELECT 'large-'||x,'heavy',0,?,'read','mx_rule','one-line',0,'given',?,? FROM n`).run(at(-500), repo.id, repo.root);
  const start = performance.now();
  const first = await list("?limit=1");
  expect(first).toMatchObject({ partial: true, sessions: [{ id: "heavy", gave: 400 }] });
  expect(first.next).toBeTruthy();
  const firstMs = performance.now() - start;
  const second = await list("?" + new URLSearchParams({ limit: "1", before: first.next! }));
  expect(second.sessions.map(row => row.id)).toEqual(["quiet"]);
  expect((await list("?days=30")).sessions.map(row => row.id)).toEqual(["heavy", "quiet", "older"]);
  expect(firstMs).toBeLessThan(500);
  const timelineStart = performance.now();
  const timeline = await detail("heavy");
  expect(timeline).toMatchObject({ partial: true, steps: [{ given: Array.from({ length: 50 }, () => expect.objectContaining({ id: "mx_rule" })) }] });
  const timelineMs = performance.now() - timelineStart;
  expect(timelineMs).toBeLessThan(500);
  console.log(`110,000 delivery rows, first session page ${firstMs.toFixed(1)} ms`);
  console.log(`110,000 delivery rows in one call, first timeline page ${timelineMs.toFixed(1)} ms`);
});

it("pages long timelines and projects saved output size, checks, edits and plain problems", async () => {
  session("long", "claude-code", at(-115_000));
  for (let i = 0; i < 110; i++) delivery("long", at(-112_000 + i * 1000), "given");
  const shortened = at(-500);
  delivery("long", shortened, "control", { moment: "lever-observation", entry: "mex:lever:outline",
    detail: JSON.stringify({ original_bytes: 24176, content: "PRIVATE_FILE_CONTENT", kind: "saving" }) });
  hooks.prepare("INSERT INTO journal(session_id,ts,kind,text) VALUES(?,?,?,?)").run("long", at(-400), "typed", "PRIVATE_PROMPT");
  hooks.prepare("INSERT INTO journal(session_id,ts,kind,text) VALUES(?,?,?,?)").run("long", at(-300), "edit", "src\\atlas.ts");
  hooks.prepare("INSERT INTO journal(session_id,ts,kind,text) VALUES(?,?,?,?)").run("long", at(-200), "command", "PRIVATE_COMMAND");
  const saved = at(-100);
  hooks.prepare(`INSERT INTO session_events(session_id,agent,agent_id,project_id,checkout,epoch,created,kind,rule_id,
    check_kind,title,files,reason,proof,outcome) VALUES('long','claude-code','',?,?,0,?,?,?,?,?,?,?,?,'missed')`)
    .run(repo.id, repo.root, saved, "stop_send_back", "mx_check", "command", "Run the checks", '["src/atlas.ts"]', "PRIVATE_REASON", '["PRIVATE_PROOF"]');
  hooks.prepare(`INSERT INTO session_events(session_id,agent,agent_id,project_id,checkout,epoch,created,kind,rule_id,
    check_kind,title,files,reason,proof,outcome) VALUES('long','claude-code','sub',?,?,0,?,?,?,?,?,?,?,?,'deliberate')`)
    .run(repo.id, repo.root, at(-250), "edit_stop", "mx_generated", "edit", "Keep generated files intact", '["src/generated.ts"]', "", "[]");
  hooks.prepare("INSERT INTO epochs(session_id,epoch,started_at,reason) VALUES('long',1,?,'compact')").run(at(-450));
  writeFileSync(join(home, "hook-errors.json"), JSON.stringify({ version: 1, first: saved, counts: { delivery: 1 }, recent: [{
    at: saved, agent: "claude-code", event: "Stop", kind: "delivery", code: "stop-check", detail: "PRIVATE_DIAGNOSTIC",
    activity: { session: "long", project: repo.id, step_at: saved },
  }] }));
  const newest = await detail("long");
  expect(newest.steps).toHaveLength(50);
  expect(newest.steps.at(-1)).toMatchObject({ moment: "finish", sentBack: [{ outcome: "skipped" }], problem: { code: "stop-check" } });
  expect(newest.steps.find(step => step.at === shortened)?.shortened).toEqual({ bytes: 24176 });
  expect(newest.steps.find(step => step.at === at(-300))?.files).toEqual(["src\\atlas.ts"]);
  expect(newest.steps.find(step => step.stopped)).toMatchObject({
    subagent: true, stopped: [{ id: "mx_generated", outcome: "deliberate" }], files: ["src/generated.ts"],
  });
  expect(newest.steps.find(step => step.at === at(-450))).toMatchObject({ moment: "compact" });
  expect(newest.session.problems).toBe(1);
  expect(JSON.stringify(newest)).not.toMatch(/PRIVATE_/u);
  const middle = await detail("long", newest.next);
  const older = await detail("long", middle.next);
  const steps = [...older.steps, ...middle.steps, ...newest.steps];
  expect(older.next).toBeUndefined();
  expect(new Set(steps.map(step => step.id)).size).toBe(steps.length);
  expect(steps.map(step => step.at)).toEqual(steps.map(step => step.at).sort());
});

it("G7 reads a consistent WAL snapshot and shows a committed hook step once", async () => {
  session("s");
  hooks.exec("BEGIN IMMEDIATE");
  delivery("s", at(), "given");
  delivery("s", at(), "withheld");
  expect((await detail("s")).steps.flatMap(step => step.given)).toEqual([]);
  hooks.exec("COMMIT");
  const saved = (await detail("s")).steps.filter(step => step.at === at());
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ given: [{ id: "mx_rule" }], heldBack: [{ id: "mx_rule" }] });
});

it("scopes activity to the signed-in local record and removes sensitive text", async () => {
  session("s");
  session("removed", "codex", at(), { id: "f-removed", root: "/removed" });
  delivery("s", at(), "given", { title: "g\u200Dhp_123456789012345678901234567890" });
  expect((await request("/sessions", {}, false)).status).toBe(401);
  expect((await request("/usage", {}, false)).status).toBe(401);
  expect((await request("/sessions/removed")).status).toBe(404);
  expect((await list()).sessions.map(row => row.id)).toEqual(["s"]);
  expect((await detail("s")).steps.at(-1)?.given).toEqual([{ id: "mx_rule", title: "Knowledge from mex" }]);
  expect((await request("/sessions")).headers.get("content-security-policy")).toContain("connect-src 'self'");
});

it("filters Claude Code and Codex and distinguishes observed settings folders and Windows checkouts", async () => {
  const windows = checkout("windows", "C:\\Users\\Ada\\Work Repo");
  session("claude-personal", "claude-code", at(-4000));
  session("claude-work", "claude-code", at(-2000));
  session("codex", "codex", at(-1000), windows);
  const add = hooks.prepare("INSERT INTO session_profiles VALUES(?,?,?,?)");
  add.run("claude-personal", "claude-code", "main", "C:\\Users\\Ada\\Claude Personal");
  add.run("claude-work", "claude-code", "work/feature", "C:\\Users\\Ada\\Claude Work");
  add.run("codex", "codex", "main", "C:\\Users\\Ada\\Codex");
  expect((await list("?agent=claude-code")).sessions.map(s => [s.id, s.branch, s.agentHome])).toEqual([
    ["claude-work", "work/feature", "C:\\Users\\Ada\\Claude Work"],
    ["claude-personal", "main", "C:\\Users\\Ada\\Claude Personal"],
  ]);
  expect((await list("?agent=codex")).sessions).toEqual([expect.objectContaining({ checkout: windows.root, agent: { id: "codex", name: "Codex" } })]);
  expect((await detail("codex")).session.agentHome).toBeUndefined();
});

it("returns setup date with no sessions and leaves missing and legacy stores untouched", async () => {
  hooks.close();
  rmSync(writer.location.hooks);
  const before = readdirSync(home).sort();
  expect(await list(`?repo=${repo.id}`)).toEqual({ sessions: [], setUpAt: at(-20 * DAY) });
  expect((await request("/usage")).status).toBe(200);
  expect(readdirSync(home).sort()).toEqual(before);
  hooks = hooksAt(18);
  session("legacy");
  const bytes = [writer.location.record, writer.location.hooks, writer.location.hooks + "-wal"].map(path => readFileSync(path));
  await list();
  expect((await detail("legacy")).session.branch).toBeUndefined();
  expect((await request("/usage")).status).toBe(200);
  expect([writer.location.record, writer.location.hooks, writer.location.hooks + "-wal"].map(path => readFileSync(path))).toEqual(bytes);
  expect(hooks.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 18 });
});

it("reads closed WAL databases without creating any sidecar files", async () => {
  session("saved");
  delivery("saved", at(), "given");
  hooks.close();
  writer.close();
  const before = readdirSync(home).sort();
  expect(before.filter(path => path.endsWith("-wal") || path.endsWith("-shm"))).toEqual([]);
  const bytes = [writer.location.record, writer.location.hooks].map(path => readFileSync(path));
  expect((await list()).sessions[0]).toMatchObject({ id: "saved", gave: 1 });
  expect((await detail("saved")).steps.at(-1)?.given).toHaveLength(1);
  expect((await request("/usage")).status).toBe(200);
  expect(readdirSync(home).sort()).toEqual(before);
  expect([writer.location.record, writer.location.hooks].map(path => readFileSync(path))).toEqual(bytes);
});

it("returns safe problems for newer, locked and broken hook databases", async () => {
  hooks.exec("PRAGMA user_version=99");
  let response = await request("/sessions");
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "NEEDS_NEWER_MEX" });
  hooks.exec("PRAGMA user_version=20; PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
  response = await request("/sessions");
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "MEX_BUSY" });
  hooks.exec("ROLLBACK");
  hooks.close();
  writeFileSync(writer.location.hooks, "private raw sqlite database bytes");
  response = await request("/sessions");
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "RECORD_UNAVAILABLE" });
  expect(await (await request("/usage")).text()).not.toContain("sqlite");
});

it("shares Given and Held back semantics with mex what and Home", async () => {
  session("s");
  delivery("s", at(-500), "given");
  delivery("s", at(-500), "replaced");
  delivery("s", at(-500), "withheld");
  delivery("s", at(-500), "withheld", { detail: "a different track" });
  delivery("s", at(-500), "given", { entry: "mex:slot" });
  delivery("s", at(-500), "given", { moment: "correction" });
  delivery("s", at(-500), "shadow");
  delivery("s", at(-500), "held-back");
  const terminal = runNative("--what", "s");
  const browser = (await list()).sessions[0];
  const homeWeek = (await readHomeMetrics(location(), "UTC", clock, new AbortController().signal)).activity.at(-1)!;
  expect([terminal.gave, terminal.withheld]).toEqual([2, 1]);
  expect([browser.gave, browser.heldBack]).toEqual([terminal.gave, terminal.withheld]);
  expect([homeWeek.gave, homeWeek.heldBack]).toEqual([terminal.gave, terminal.withheld]);
});

it("pauses the exact session idempotently and hears terminal pause through the open event stream", async () => {
  session("named", "codex", at(-2000));
  session("recent", "codex", at(-1000));
  expect((await pause("named", true, "bad")).status).toBe(403);
  const replies = await Promise.all([pause("named", true), pause("named", true)]);
  for (const reply of replies) {
    expect(reply.status, await reply.clone().text()).toBe(200);
    expect(await reply.json()).toMatchObject({ id: "named", paused: true });
  }
  expect((await detail("recent")).session.paused).toBe(false);
  expect((await pause("named", false)).status).toBe(200);

  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const stream = (await request("/events")).body!.getReader();
  expect(new TextDecoder().decode((await stream.read()).value)).toContain("connected");
  runNative("--session-pause", "named", { paused: true });
  clock += 10_000;
  await vi.advanceTimersByTimeAsync(10_000);
  const update = new TextDecoder().decode((await stream.read()).value);
  expect(update).toContain('"sessions"');
  expect(update).toContain('"usage"');
  await stream.cancel();
  expect((await detail("named")).session.paused).toBe(true);
});

it("blocks pause for ended sessions and when MEX is switched off", async () => {
  session("ended", "claude-code");
  session("s");
  const beats = join(home, "heartbeats", "claude-code");
  mkdirSync(beats, { recursive: true });
  writeFileSync(join(beats, "ended"), JSON.stringify({ session_id: "ended", agent: "claude-code", ended: at() }));
  expect((await detail("ended")).session.running).toBe(false);
  expect((await pause("ended", true)).status).toBe(409);
  setCheckoutEnabled(writer, repo.root, false);
  expect((await detail("s")).pauseBlocked).toContain("off here");
  expect((await pause("s", true)).status).toBe(409);
  setCheckoutEnabled(writer, repo.root, true);
  setGlobalEnabled(writer, false);
  expect((await detail("s")).pauseBlocked).toContain("off everywhere");
  expect((await pause("s", true)).status).toBe(409);
});

it("refreshes local usage on request, without reading profile suggestions or session text into the response", async () => {
  const refresh = (key: string, body = "{}", header = csrf) => request("/usage/refresh", {
    method: "POST", body, headers: { "content-type": "application/json", origin: ORIGIN, "x-mex-csrf": header, "idempotency-key": key },
  });
  const usage = async () => {
    const response = await request("/usage");
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(raw).not.toMatch(/PRIVATE|token|100000|projects|jsonl/iu);
    return MachineUsageSchema.parse(JSON.parse(raw));
  };
  const sessionFile = (root: string) => {
    const dir = join(root, "projects", "PRIVATE_PROJECT");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "PRIVATE_SESSION.jsonl"), JSON.stringify({ timestamp: at(), type: "assistant", requestId: "req",
      message: { content: "PRIVATE_TEXT", id: "reply", usage: { input_tokens: 100000, output_tokens: 10 } } }) + "\n");
  };
  sessionFile(join(base, "user", ".claude"));
  writer.db.prepare("INSERT INTO model_batches(id,agent,requested_model,automatic,state,owner,pid,created_at,reserved_units,charged_units,pricing) VALUES(1,'claude','opus',0,'done','owner',1,?,0,0,'{}')").run(at());
  writer.db.prepare("INSERT INTO model_calls(ts,project_id,purpose,agent,model,input,cache_write,cache_read,output,estimated,kind,batch_id) VALUES(?,?,'learn-deeper','claude','opus',1000,0,0,0,0,'headless',1)").run(at(), repo.id);
  expect(await usage()).toMatchObject({ baseline: "unmeasured", percent: null, jobs: [{ mode: "requested", percent: null }] });
  expect((await refresh(crypto.randomUUID(), "{}", "bad")).status).toBe(403);
  expect((await refresh(crypto.randomUUID(), JSON.stringify({ claudeConfigDir: join(base, "user", ".claude") }))).status).toBe(400);
  expect(writer.setting("own-usage", "status.claude")).toBeUndefined();
  const key = crypto.randomUUID();
  expect(await (await refresh(key)).json()).toEqual({ refreshed: true });
  expect(await usage()).toMatchObject({ baseline: "empty", percent: null });
  sessionFile(join(base, "user"));
  // Neither GET nor a replay reads the newly added file.
  expect((await refresh(key)).status).toBe(200);
  expect(await usage()).toMatchObject({ baseline: "empty", percent: null });
  expect((await refresh(crypto.randomUUID())).status).toBe(200);
  const after = await usage();
  expect(after.baseline).toBeUndefined();
  expect(after.percent).toBeGreaterThan(0);
  expect(after.jobs[0].percent).toBe(after.percent);
  expect(after.weeks[3].percent).toBe(after.percent);
  expect(after.weeks[0].percent).toBeNull();
});

it("uses the cap's rolling UTC windows and exposes only headless shares, plain job labels and speed", async () => {
  clock = Date.parse("2026-12-12T15:00:00Z");
  const other = checkout("api");
  writer.db.prepare("INSERT INTO settings VALUES('own-usage','status.claude',?)").run(
    JSON.stringify({ agent: "claude", status: "readable", files: 1, bytes: 100, pending: false }));
  writer.db.exec("INSERT INTO settings VALUES('global','model.capPercent','5')");
  const own = writer.db.prepare("INSERT INTO own_usage VALUES(?,'claude',100000,0,0,0,0)");
  for (const days of [27, 20, 13, 6, 0]) own.run(at(-days * DAY).slice(0, 10));
  const call = writer.db.prepare(`INSERT INTO model_calls(ts,project_id,purpose,agent,model,input,cache_write,cache_read,output,estimated,kind,batch_id)
    VALUES(?,?,?,'claude','opus',?,0,0,0,?,?,?)`);
  writer.db.prepare(`INSERT INTO jobs(id,project_id,kind,state,created_at,updated_at)
    VALUES('weekly',?,'learn-deeper-weekly','running',?,?)`).run(other.id, at(), at());
  writer.db.prepare(`INSERT INTO model_batches(id,agent,requested_model,automatic,state,owner,pid,project_id,job_id,created_at,reserved_units,charged_units,pricing)
    VALUES(1,'claude','opus',1,'running','owner',1,?,'weekly',?,0,0,'{}')`).run(other.id, at());
  call.run(at(-27 * DAY), repo.id, "learn-deeper-filter", 1000, 0, "headless", null);
  call.run(at(-20 * DAY), repo.id, "learn-stop-check", 2000, 0, "headless", null);
  call.run(at(-6 * DAY), other.id, "learn-deeper", 1000, 1, "headless", 1);
  call.run(at(-28 * DAY), repo.id, "learn-deeper", 99999, 1, "headless", null);
  call.run(at(), repo.id, "PRIVATE_INTERACTIVE", 990000, 1, "interactive", null);
  hooks.prepare("INSERT INTO hook_speed VALUES(?,1,?,4,99),(?,1,?,40,1),(?,1,?,60,1)").run(
    repo.id, at().slice(0, 10), repo.id, at().slice(0, 10), repo.id, at().slice(0, 10));
  const get = async (query = "") => {
    const response = await request("/usage" + query);
    expect(response.status, await response.clone().text()).toBe(200);
    const raw = await response.text();
    expect(raw).not.toMatch(/token|cost|saving|price|PRIVATE_|990000|99999/iu);
    return MachineUsageSchema.parse(JSON.parse(raw));
  };
  const usage = await get();
  const budget = modelBudgetSnapshot({ all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never,
    setting: (scope, key) => writer.setting(scope, key) }, clock);
  expect(usage.limitPercent).toBe(budget.capPercent);
  expect(usage.percent).toBeCloseTo(100 * (4000 * 4000) / budget.lastFourWeeksUnits);
  expect(usage.weeks.map(week => week.from)).toEqual(["2026-11-15", "2026-11-22", "2026-11-29", "2026-12-06"]);
  expect(usage.weeks[3].percent).toBeCloseTo(100 * 4000 * 1000 / budget.lastSevenUnits);
  expect(usage.estimated).toBe(true);
  expect(usage.speed).toEqual({ usualMs: 4, slowMs: 40 });
  expect(usage.jobs.map(job => job.label)).toEqual([
    "Checks before your agent finishes", "Deep analysis · repo", "Weekly refresh · api",
  ]);
  expect(usage.jobs[2]).toMatchObject({ mode: "automatic", running: true, jobId: "weekly", repoId: other.id, agents: [{ id: "claude-code" }] });
  const scoped = await get(`?repo=${other.id}`);
  expect(scoped.percent).toBeCloseTo(usage.percent! / 4);
  expect(scoped.speed).toBeUndefined();
  writer.db.exec("DELETE FROM settings WHERE scope='own-usage'");
  expect(await get()).toMatchObject({ percent: null, weeks: Array.from({ length: 4 }, () => expect.objectContaining({ percent: null })),
    jobs: Array.from({ length: 3 }, () => expect.objectContaining({ percent: null })) });
});
