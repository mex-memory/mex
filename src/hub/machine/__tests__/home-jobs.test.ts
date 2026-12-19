import { BackgroundAgentsDisabledError, ModelRunError } from "../../../model-runner/errors.js";
import { ModelWaitError } from "../../../model-runner/budget-queue.js";
import { MachineChangeEventSchema, MachineHomeSchema, MachineJobActionResponseSchema, MachineJobConflictSchema, MachineJobsSchema } from "@mex/hub-contracts/machine";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hash } from "../../../judge/evidence.js";
import { serializeEntry, type KnowledgeEntry } from "../../../knowledge/entry.js";
import { saveTombstone } from "../../../knowledge/state.js";
import { openRecord, projectIdentity, type JobState, type RecordWriter } from "../../../record/index.js";
import { checkoutKey } from "../../../record/project.js";
import * as background from "../../../record/background.js";
import * as recordJobs from "../../../record/jobs.js";
import * as setupRuns from "../setup-runs.js";
import { stageConflict } from "../../../review/conflicts.js";
import { stageReview, learningReviewId } from "../../../review/state.js";
import { activityKey } from "../../../learn-deeper/activity.js";
import { saveWeeklySchedule } from "../../../learn-deeper/weekly-schedule.js";
import { learnedTrialKey } from "../../../learn-deeper/pipeline.js";
import { readHomeMetrics } from "../home-metrics.js";
import { createMachineHubApp } from "../app.js";
import { HubSessions } from "../security.js";
import { startMachineHub } from "../serve.js";
import { ensureHomeId } from "../state.js";

const ORIGIN = "http://127.0.0.1:41917";
const NOW = Date.parse("2026-11-24T18:00:00.000Z");
const at = (offset = 0) => new Date(NOW + offset).toISOString();

let base: string;
let home: string;
let clock: number;
let writer: RecordWriter;
let hooks: DatabaseSync;
let app: ReturnType<typeof createMachineHubApp>;
let cookie: string;
let csrfToken: string;
const location = () => ({ home, isNetwork: () => false });
const now = () => clock;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-hub-home-jobs-")));
  home = join(base, "home");
  clock = NOW;
  writer = openRecord(location());
  hooks = new DatabaseSync(writer.location.hooks);
  const schema = resolve("native/record/schema/hooks");
  for (const file of readdirSync(schema).filter((name) => name.endsWith(".sql")).sort()) {
    hooks.exec(readFileSync(join(schema, file), "utf8"));
    hooks.exec(`PRAGMA user_version=${Number(file.slice(0, 4))}`);
  }
  hooks.exec("PRAGMA journal_mode=WAL");
  const sessions = new HubSessions(home, now);
  const signed = sessions.create();
  cookie = `${sessions.cookieName}=${signed.cookie}`;
  csrfToken = signed.session.csrfToken;
  app = createMachineHubApp({
    ...location(), sessions, homeId: ensureHomeId(writer), version: "test", mode: "background", env: { MEX_OFF: "1" }, now,
  });
});

afterEach(async () => {
  app.close();
  await setImmediate();
  hooks.close();
  writer.close();
  rmSync(base, { recursive: true, force: true });
  vi.useRealTimers();
});

function request(path: string, init: RequestInit = {}, signed = true) {
  const headers = new Headers(init.headers);
  headers.set("host", new URL(ORIGIN).host);
  if (signed) headers.set("cookie", cookie);
  return app.request(ORIGIN + "/api/v1" + path, { ...init, headers });
}

function project(name: string) {
  const path = join(base, name);
  mkdirSync(path);
  const registered = writer.register(projectIdentity(path, () => ""));
  return { id: registered.id, path: registered.root_path };
}

function checkout(projectId: string, name: string, state: "on" | "off" = "on", exists = true) {
  const folder = join(base, name);
  if (exists) mkdirSync(folder);
  const path = checkoutKey(folder);
  writer.db.prepare("INSERT INTO checkouts(project_id,path,state) VALUES(?,?,?)").run(projectId, path, state);
  return path;
}

function session(id: string, repo: ReturnType<typeof project>, agent: string, time: string) {
  hooks.prepare("INSERT INTO sessions VALUES(?,?,?,?,?,?,0)").run(id, agent, repo.id, repo.path, time, time);
  hooks.prepare("INSERT INTO epochs(session_id,epoch,started_at) VALUES(?,0,?)").run(id, time);
}

let deliveryId = 0;
function receipt(id: string, time: string, action: string, options: { moment?: string; entry?: string; detail?: string; agent?: string } = {}) {
  const agent = options.agent ?? "";
  if (agent) hooks.prepare("INSERT OR IGNORE INTO epochs(session_id,agent_id,epoch,started_at) VALUES(?,?,0,?)").run(id, agent, time);
  hooks.prepare(`INSERT INTO deliveries(id,session_id,agent_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout,detail)
    SELECT ?,session_id,?,0,?,?,?,'one-line',0,?,project_id,checkout,? FROM sessions WHERE session_id=?`)
    .run(String(deliveryId++), agent, time, options.moment ?? "read", options.entry ?? "mx_fixture", action, options.detail ?? "", id);
}

async function getHome(zone = "UTC") {
  const response = await request(`/home?${new URLSearchParams({ tz: zone })}`);
  expect(response.status).toBe(200);
  return MachineHomeSchema.parse(await response.json());
}

async function waitForActivity(zone = "UTC") {
  for (let attempt = 0; attempt < 30; attempt++) {
    await setImmediate();
    const data = await getHome(zone);
    if (data.activityReady && !data.activityUpdating) return data;
  }
  throw new Error("Home activity did not settle");
}

async function waitForSnapshot() {
  for (let attempt = 0; attempt < 30; attempt++) {
    await setImmediate();
    const data = await getHome();
    if (!data.pending && !Object.values(data.knowledge).some((entry) => entry.updatingSince)) return data;
  }
  throw new Error("Home snapshot did not settle");
}

function entry(id: string, kind: KnowledgeEntry["mex"]["kind"], text = "Run the project checks", status: "active" | "proposed" = "active"): KnowledgeEntry {
  return {
    mex: { id: `mx_${id}`, kind, scope: ["**"], evidence: "person",
      source: { type: "person", ref: "fixture", quote: text, producer: "note" },
      one_line: text, checks: [], status, created: at().slice(0, 10) },
    text,
  };
}

function recordScopeCheck(item: KnowledgeEntry) {
  item.mex.checks.push({ kind: "scope", role: "complete", target: { glob: "src/**" }, saw: { count: 1 }, files: {} });
}

function saveEntry(dir: string, item: KnowledgeEntry) {
  const file = join(dir, `${item.mex.id}.md`);
  mkdirSync(dir, { recursive: true });
  const raw = serializeEntry(item);
  writeFileSync(file, raw);
  return { file, originalHash: hash(raw) };
}

function notesDir(projectId: string) {
  return join(home, "projects", projectId, "notes");
}

function verdict(projectId: string, path: string, item: KnowledgeEntry, value: string, time = at()) {
  hooks.prepare("INSERT OR REPLACE INTO verdicts VALUES(?,?,?,?,?,?)").run(projectId, path, item.mex.id, value, "fixture", time);
}

function stage(repo: ReturnType<typeof project>, id: string, time: number) {
  const item = entry(id, "rule", `run checks for rule ${id}`);
  const { file, originalHash } = saveEntry(notesDir(repo.id), item);
  const key = `learning.offer.${item.mex.id}`;
  writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(repo.id, key, JSON.stringify({
    state: "review", id: item.mex.id, checkout: repo.path, personal_hash: originalHash, review_at: time,
  }));
  stageReview(writer, repo.id, learningReviewId(repo.id, item), item,
    { producer: "learning", key, checkout: repo.path, level: "personal", path: file, original_hash: originalHash },
    "waiting on a decision", true, time);
  return item;
}

function seedJob(id: string, state: JobState, fields: {
  kind?: string; projectId?: string; reason?: string; progress?: string; request?: "pause" | "cancel";
  results?: number; failures?: number; used?: number; estimate?: number; finished?: string;
} = {}) {
  writer.db.prepare(`INSERT INTO jobs(id,project_id,kind,state,reason,progress,request,results,failures,
    tokens_used,tokens_estimate,created_at,updated_at,owner,finished_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, fields.projectId ?? null, fields.kind ?? "file-index", state, fields.reason ?? (state === "failed" || state === "waiting" ? "fixture reason" : null), fields.progress ?? null,
    fields.request ?? null, fields.results ?? 0, fields.failures ?? 0, fields.used ?? 0, fields.estimate ?? null,
    at(-4000), at(-4000), state === "running" ? `background:${process.pid}:fixture` : null, fields.finished ?? null,
  );
}

function action(id: string, body: unknown, withHeaders?: (headers: Headers) => void) {
  const headers = new Headers({ "content-type": "application/json", "x-mex-csrf": csrfToken, origin: ORIGIN, "sec-fetch-site": "same-origin" });
  withHeaders?.(headers);
  return request(`/jobs/${id}/actions`, { method: "POST", body: JSON.stringify(body), headers });
}

describe("machine Hub Home", () => {
  it("F1 cuts off an expired activity read before opening a store", async () => {
    await expect(readHomeMetrics(location(), "UTC", NOW, new AbortController().signal, 0)).rejects.toThrow("timed out");
  });

  it("F1 counts across indexed pages when thousands of deliveries have the same stamp", async () => {
    const repo = project("busy-repo");
    session("latest", repo, "codex", at(-1000));
    hooks.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4500)
      INSERT INTO deliveries(id,session_id,agent_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout,detail)
      SELECT printf('busy-%d',i),'latest','',0,?,'read','mx_fixture','one-line',0,'given',?,?,''
      FROM n`).run(at(-100), repo.id, repo.path);
    expect((await waitForActivity()).activity.at(-1)?.gave).toBe(4500);
  });

  it("F4 M5 keeps the previous activity while the hook counts cannot be refreshed", async () => {
    const repo = project("repo");
    session("latest", repo, "codex", at(-1000));
    receipt("latest", at(-1000), "given");
    const sample = await waitForActivity();
    hooks.exec("ALTER TABLE deliveries RENAME TO unavailable_deliveries");
    clock += 10_001;
    const next = await getHome();
    expect(next.activityUpdating).toBe(true);
    expect(next.activity).toEqual(sample.activity);
    await setImmediate();
    await setImmediate();
    expect((await getHome()).activity).toEqual(sample.activity);
  });
  it.each([
    ["UTC", [1, 2]],
    ["Asia/Kolkata", [0, 3]],
    ["America/Los_Angeles", [2, 1]],
    ["invalid/zone", [1, 2]],
  ])("folds UTC buckets and session counts into the last seven local days in %s", async (zone, sessionCounts) => {
    const alder = project("alder"), birch = project("birch");
    const first = "2026-11-23T18:31:45.123456789Z", second = "2026-11-24T07:57:00Z", third = "2026-11-24T08:02:00Z";
    session("first", alder, "claude-code", first);
    session("second", birch, "codex", second);
    session("third", alder, "other_agent", third);
    session("unregistered", { id: "removed", path: "/removed" }, "other", at());
    session("earlier", alder, "claude-code", "2026-11-16T20:00:00Z");
    receipt("first", first, "given");
    receipt("second", second, "given");
    receipt("third", third, "given");
    receipt("unregistered", at(), "given");
    receipt("earlier", "2026-11-16T20:00:00Z", "given");

    const data = await waitForActivity(zone);
    expect(data.activity.map((day) => day.day)).toEqual(
      ["2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24"],
    );
    expect(data.activity.map((day) => day.sessions)).toEqual([0, 0, 0, 0, 0, ...sessionCounts]);
    expect(data.activity.map((day) => day.gave)).toEqual(data.activity.map((day) => day.sessions));
    expect(data.activity.reduce((total, day) => total + day.sessions, 0)).toBe(3);
    expect(data.agents).toEqual(["Claude Code", "Codex", "Other Agent"]);
    expect(data.byRepo[alder.id].agents).toEqual(["Claude Code", "Other Agent"]);
    expect(data.byRepo[birch.id].activity.reduce((total, day) => total + day.sessions, 0)).toBe(1);
    expect(data.byRepo[alder.id].setUpAt).toBeTruthy();
  });

  it("splits the bucket when midnight falls at a quarter-hour offset", async () => {
    const repo = project("repo");
    for (const [id, time] of [["before", "2026-11-23T18:14:00Z"], ["after", "2026-11-23T18:16:00Z"]]) {
      session(id, repo, "codex", time);
      receipt(id, time, "given");
    }
    const { activity } = await waitForActivity("Asia/Kathmandu");
    expect(activity.slice(-2)).toEqual([
      { day: "2026-11-23", sessions: 1, gave: 1, heldBack: 0 },
      { day: "2026-11-24", sessions: 1, gave: 1, heldBack: 0 },
    ]);
  });

  it("counts Given and Held back without a replacement series or a session list", async () => {
    const repo = project("repo");
    for (let index = 0; index < 24; index++) session(`history-${index}`, repo, "codex", at(-10_000 - index * 1_000));
    session("latest", repo, "claude-code", at(-1_000));
    session("orphan", { id: "unknown", path: "/unknown" }, "claude-code", at());
    for (const action of ["given", "replaced", "withheld"]) receipt("latest", at(-100), action);
    receipt("latest", at(-100), "given", { moment: "correction" });
    receipt("latest", at(-100), "given", { entry: "mex:internal-marker" });
    receipt("latest", at(-100), "withheld", { entry: "mex:internal-marker" });
    receipt("latest", at(-100), "withheld", { detail: "queue full" });
    receipt("latest", at(-100), "withheld", { moment: "correction" });
    const lever = { moment: "lever-observation", entry: "mex:lever:file-outline" };
    receipt("latest", at(-100), "control", { ...lever, detail: '{"kind":"saving","tokens_removed":9999}' });
    receipt("latest", at(-100), "control", { ...lever, detail: '{"kind":"saving"}', agent: "child" });
    receipt("latest", at(-100), "control", { ...lever, detail: '{"kind":"refetch"}' });
    receipt("latest", at(-100), "control", { ...lever, detail: "invalid JSON" });
    const data = await waitForActivity();
    expect(data).not.toHaveProperty("sessions");
    expect(data.activity.at(-1)).toEqual({ day: "2026-11-24", sessions: 25, gave: 2, heldBack: 1 });
    expect(JSON.stringify(data)).not.toMatch(/replaced|tokens_removed|saving/u);
  });

  it("counts active notes and the most recent on checkout's team entries by kind and cached status", async () => {
    const repo = project("old-checkout");
    const newer = checkout(repo.id, "new-checkout");
    const offline = checkout(repo.id, "off-checkout", "off");
    checkout(repo.id, "deleted-checkout", "on", false);
    session("older", repo, "codex", at(-4000));
    session("newer", { id: repo.id, path: newer }, "codex", at(-3000));
    session("off", { id: repo.id, path: offline }, "codex", at(-1000));
    const rule = entry("personal1", "rule"), decision = entry("personal2", "decision"), recipe = entry("teamdoc1", "recipe");
    const pitfall = entry("teamdoc2", "pitfall"), fact = entry("teamdoc3", "fact"), procedure = entry("teamdoc4", "procedure");
    for (const item of [rule, decision, recipe, pitfall, fact]) recordScopeCheck(item);
    const retired = entry("personal3", "decision");
    for (const id of ["waiting1", "waiting2", "declined"]) {
      const suggestion = entry(id, "rule", "Proposed rule", "proposed");
      suggestion.mex.source.producer = "learn-deeper";
      saveEntry(notesDir(repo.id), suggestion);
    }
    writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(repo.id, "learning.deep.refused.mx_declined", "true");
    for (const item of [rule, decision, retired, entry("pending1", "rule", "Proposed", "proposed"), entry("memory1", "hint")]) {
      saveEntry(notesDir(repo.id), item);
    }
    saveTombstone(writer, repo.id, retired, { by: "fixture", at: at().slice(0, 10), reason: "No longer applies" });
    for (const item of [recipe, pitfall, fact, procedure]) {
      saveEntry(join(newer, ".mex", "learned", item.mex.kind), item);
    }
    saveEntry(join(repo.path, ".mex", "learned"), entry("skipped1", "recipe"));
    saveEntry(join(offline, ".mex", "learned"), entry("skipped2", "rule"));
    writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(repo.id, learnedTrialKey(rule.mex.id), "trial");
    verdict(repo.id, newer, rule, "held");
    verdict(repo.id, newer, decision, "changed");
    verdict(repo.id, newer, recipe, "broken");
    verdict(repo.id, newer, pitfall, "unknown");
    verdict(repo.id, newer, procedure, "held", at(1_000));
    verdict(repo.id, repo.path, rule, "broken");
    verdict(repo.id, repo.path, fact, "held");

    expect(await getHome()).toMatchObject({ pending: true, needs: [], needsCount: {}, knowledge: {} });
    const data = await waitForSnapshot();
    expect(data.pending).toBeUndefined();
    expect(data.knowledge[repo.id]).toMatchObject({
      total: 7, onlyYou: 3, team: 4, proposals: 2, upToDate: 0, limited: 1, codeChanged: 1, outOfDate: 1, notChecked: 2, noCheck: 2, onTrial: 1, checkedAt: at(),
      byKind: {
        rule: { upToDate: 0, limited: 1 }, decision: { codeChanged: 1 }, recipe: { outOfDate: 1 },
        pitfall: { notChecked: 1 }, fact: { notChecked: 1 }, procedure: { noCheck: 1 },
      },
    });
    expect(data.knowledge[repo.id].byKind.hint).toMatchObject({ noCheck: 1 });
  });

  it("does not report a last code check from a checkless note's cached verdict", async () => {
    const repo = project("checkless");
    const note = entry("remember", "fact");
    saveEntry(notesDir(repo.id), note);
    verdict(repo.id, repo.path, note, "held");
    await getHome();
    const summary = (await waitForSnapshot()).knowledge[repo.id];
    expect(summary).toMatchObject({ total: 1, noCheck: 1, upToDate: 0, notChecked: 0, byKind: { fact: { noCheck: 1 } } });
    expect(summary.checkedAt).toBeUndefined();
  });

  it("keeps only checks from the edit second or later in Home counts and the last check time", async () => {
    const repo = project("edited");
    const changed = entry("newclaim", "rule"), current = entry("checked", "fact");
    changed.mex.source.ref = "mex edit " + at(-500);
    current.mex.source.ref = "mex edit " + at(-2_100);
    for (const note of [changed, current]) {
      recordScopeCheck(note);
      saveEntry(notesDir(repo.id), note);
    }
    verdict(repo.id, repo.path, changed, "held", at(-2_000));
    verdict(repo.id, repo.path, current, "held", at(-3_000).replace(".000Z", "Z"));
    await getHome();
    const summary = (await waitForSnapshot()).knowledge[repo.id];
    expect(summary).toMatchObject({
      total: 2, upToDate: 0, limited: 1, notChecked: 1, noCheck: 0, checkedAt: at(-3_000),
      byKind: { rule: { notChecked: 1 }, fact: { upToDate: 0, limited: 1 } },
    });
  });

  it("deduplicates cross-checkout review cards, ranks contradictions first, and counts beyond the preview", async () => {
    const repo = project("repo"), another = project("second");
    const linked = checkout(repo.id, "worktree"), off = checkout(repo.id, "off", "off");
    const missing = checkout(repo.id, "missing", "on", false);
    writer.db.prepare("UPDATE projects SET shared=1").run();
    const earliest = NOW - 60_000;
    const one = stage(repo, "standard01", earliest);
    for (let index = 0; index < 22; index++) stage(repo, `standard${20 + index}`, NOW - 30_000 + index);
    stage(another, "standard99", earliest - 60_000);
    for (const [path, name] of [[linked, "conflict1"], [off, "conflict2"], [missing, "conflict3"]]) {
      stageConflict(writer, repo.id, {
        entry: entry(name, "rule", `Resolve ${name}`),
        checkout: path, evidence: ["fixture"], conflicts: [{ id: one.mex.id, level: "personal", revision: "fixture" }],
      }, new Date(NOW - 100));
    }

    await getHome();
    const data = await waitForSnapshot();
    expect(data.needs).toHaveLength(20);
    expect(data.needs.slice(0, 3).map(({ rule }) => rule)).toEqual(["Resolve conflict1", "run checks for rule standard99", "run checks for rule standard01"]);
    expect(data.needsCount).toEqual({
      [repo.id]: { count: 24, oldest: new Date(earliest).toISOString() },
      [another.id]: { count: 1, oldest: new Date(earliest - 60_000).toISOString() },
    });
  });

  it("keeps last good counts during refresh and after a project read fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const repo = project("repo");
    const good = entry("count123", "rule");
    recordScopeCheck(good);
    saveEntry(notesDir(repo.id), good);
    await getHome();
    const first = await waitForSnapshot();
    expect(first.knowledge[repo.id]).toMatchObject({ total: 1, notChecked: 1 });
    verdict(repo.id, repo.path, good, "held", at(1000));
    clock += 14_999;
    vi.advanceTimersByTime(14_999);
    expect((await getHome()).knowledge[repo.id].updatingSince).toBeUndefined();
    clock += 1;
    vi.advanceTimersByTime(1);
    const updating = await getHome();
    expect(updating.generatedAt).toBe(first.generatedAt);
    expect(updating.knowledge[repo.id]).toMatchObject({ total: 1, notChecked: 1, updatingSince: at(15_000) });
    expect((await waitForSnapshot()).knowledge[repo.id]).toMatchObject({ total: 1, upToDate: 0, limited: 1 });

    writeFileSync(join(notesDir(repo.id), "invalid.md"), "invalid Markdown");
    seedJob("finished", "done", { kind: "graph-verify", finished: at(19_000) });
    clock += 15_000;
    vi.advanceTimersByTime(15_000);
    expect((await getHome()).knowledge[repo.id]).toMatchObject({ total: 1, upToDate: 0, limited: 1, updatingSince: at(30_000) });
    await vi.waitFor(async () => {
      const data = await getHome();
      expect(data.generatedAt).toBe(at(30_000));
      expect(data.knowledge[repo.id]).toMatchObject({ total: 1, upToDate: 0, limited: 1, updatingSince: at(30_000) });
    });
  });

  it("waits two minutes for ordinary refreshes and stops scheduling when a tab goes idle", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const repo = project("repo");
    await getHome();
    const original = await waitForSnapshot();
    expect(original.knowledge[repo.id].total).toBe(0);
    saveEntry(notesDir(repo.id), entry("newnote", "fact"));
    clock += 119_000;
    vi.advanceTimersByTime(119_000);
    expect((await getHome()).knowledge[repo.id].total).toBe(0);
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    expect((await getHome()).knowledge[repo.id]).toMatchObject({ total: 0, updatingSince: at(120_000) });
    expect((await waitForSnapshot()).knowledge[repo.id].total).toBe(1);
    clock += 120_000;
    vi.advanceTimersByTime(120_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves both databases and WALs untouched on GET", async () => {
    const repo = project("repo");
    session("latest", repo, "codex", at(-1000));
    receipt("latest", at(-1000), "given");
    const files = [writer.location.record, writer.location.hooks].flatMap((path) => [path, path + "-wal"]);
    const fileStats = () => files.map((path) => {
      const { size, mtimeNs } = statSync(path, { bigint: true });
      return { size, mtimeNs };
    });
    const before = fileStats();
    const data = await waitForActivity();
    expect(data).not.toHaveProperty("week");
    expect(data.byRepo[repo.id].activity.at(-1)?.gave).toBe(1);
    await waitForSnapshot();
    expect((await request("/jobs")).status).toBe(200);
    const stream = await request("/events");
    await stream.body?.cancel();
    expect(fileStats()).toEqual(before);
  });
});

describe("machine Hub Jobs", () => {
  it("L1–L4 projects real queue, idle, resume and wait reasons from deep analysis", async () => {
    const web = project("web"), api = project("api");
    seedJob("running", "running", { projectId: web.id, kind: "learn-deeper", estimate: 250_000, results: 14 });
    seedJob("queued", "queued", { projectId: api.id, kind: "learn-deeper" });
    for (const [id, repo] of [["running", web], ["queued", api]] as const) {
      writer.db.prepare("UPDATE jobs SET params=? WHERE id=?").run(JSON.stringify({ checkout: repo.path, agent: "claude", origin: { slug: "acme/" + (repo === web ? "web" : "api") } }), id);
    }
    writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id='running'").run('{"recovered":1}');
    writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(web.id, activityKey("running"), '{"stage":1,"reading":{"done":128,"total":212,"unit":"pull requests"}}');
    const jobs = async () => Object.fromEntries(MachineJobsSchema.parse(await (await request("/jobs")).json()).map(job => [job.id, job]));
    const first = await jobs();
    expect(first.running).toMatchObject({ agent: "Claude Code", startedByYou: true, resumed: true, progress: { completed: 128, total: 212 }, progressUnit: "pull requests", result: { count: 14 } });
    expect(first.queued.wait).toMatchObject({ reason: "Waiting for acme/web to finish.", position: 2 });
    seedJob("weekly", "waiting", { kind: "learn-deeper-weekly", projectId: web.id, reason: "Waiting for agent sessions to go idle" });
    for (const [reason, visible] of [
      ["Sign in to the selected agent", /Sign in to the selected agent/u],
      ["Could not be reached", /Offline/u],
      ["Usage limit resets later", /Limit reached/u],
    ] as const) {
      writer.db.prepare("UPDATE jobs SET state='waiting', reason=? WHERE id='running'").run(reason);
      const current = await jobs();
      expect(current.running.wait?.reason).toMatch(visible);
      expect(current.weekly.wait?.reason).toContain("10 minutes");
    }
  });

  it("L2 lists the existing weekly due date and idle preference before a job is queued", async () => {
    const repo = project("repo");
    const origin = { host: "github.com", slug: "example/repo" } as const;
    saveWeeklySchedule(writer, repo.id, { origin, source: origin, checkout: repo.path, visibility: "private", agent: "codex",
      setup: "best-only", preferred: [], head: "a".repeat(40), since: at(-86400_000), due: NOW + 86400_000 });
    const read = async () => MachineJobsSchema.parse(await (await request("/jobs")).json());
    expect(await read()).toMatchObject([{ repoId: repo.id, kind: "learn-deeper-weekly", state: { phase: "queued" },
      schedule: { since: at(-86400_000), due: at(86400_000), waitsForIdle: true, scheduledOnly: true } }]);
    writer.db.prepare("INSERT INTO settings VALUES('global','learning.weekly.waitForIdle','false')").run();
    expect((await read())[0]?.schedule?.waitsForIdle).toBe(false);
  });

  it("G6 persists finished-run opening across server restarts and replays concurrent clicks", async () => {
    const repo = project("repo");
    seedJob("finished", "done", { projectId: repo.id, kind: "learn-deeper", results: 7, finished: at() });
    const read = async () => MachineJobsSchema.parse(await (await request("/jobs")).json()).find(job => job.id === "finished");
    expect((await read())?.completionOpened).toBe(false);
    const unopened = async () => (await request("/repos/" + repo.id + "/deep-analysis?unopened=1")).json();
    expect(await unopened()).toMatchObject({ run: { id: "finished", outcome: { learned: 7 } } });
    expect(writer.setting(repo.id, "learning.deep.home.opened.finished")).toBeUndefined();
    const body = { action: "openCompletion", expectedState: "done" };
    const [first, second] = await Promise.all([
      action("finished", body, headers => headers.set("Idempotency-Key", "open-finished-first-123")),
      action("finished", body, headers => headers.set("Idempotency-Key", "open-finished-other-123")),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await first.json()).toMatchObject({ completionOpened: true });
    app.close();
    app = createMachineHubApp({ ...location(), sessions: new HubSessions(home, now), homeId: ensureHomeId(writer), version: "test", mode: "background", env: { MEX_OFF: "1" }, now });
    expect((await read())?.completionOpened).toBe(true);
    expect(await unopened()).toEqual({ run: null });
  });

  it("settles earlier finished runs when the newest is opened", async () => {
    const repo = project("repo");
    for (const id of ["older", "newer"]) {
      seedJob(id, "done", { projectId: repo.id, kind: "learn-deeper", results: 7, finished: at() });
    }
    expect((await action("newer", { action: "openCompletion", expectedState: "done" })).status).toBe(200);
    expect(await (await request("/repos/" + repo.id + "/deep-analysis?unopened=1")).json()).toEqual({ run: null });
  });

  it("requires the signed cookie on every new endpoint", async () => {
    for (const path of ["/home", "/jobs", "/events", "/jobs/unknown/actions"]) {
      const response = await request(path, path.endsWith("/actions") ? { method: "POST" } : {}, false);
      expect(response.status, path).toBe(401);
    }
  });

  it("maps states and progress without returning token figures or raw errors", async () => {
    const repo = project("repo");
    seedJob("running", "running", { projectId: repo.id, progress: "Reading 412 of 1,180 files", results: 412 });
    seedJob("pausing", "running", { request: "pause", progress: "1.2 of 8 files" });
    seedJob("stopping", "running", { request: "cancel", progress: "2 of 0" });
    seedJob("paused", "paused", { progress: "1234 of 2345", used: 4 });
    seedJob("queued", "queued", { kind: "learn-deeper-weekly", estimate: 100, progress: "Reading batch 1 of 3 and 2 of 5 files" });
    seedJob("waiting", "waiting", { kind: "learn-deeper-weekly", reason: "Waiting: offline", estimate: 100 });
    seedJob("done", "done", { kind: "learn-deeper", results: 8, progress: "Finished work", estimate: 100, used: 75 });
    seedJob("gaps", "done with gaps", { kind: "graph-verify", results: 5 });
    seedJob("cancelled", "cancelled", { kind: "future-kind", results: 2, used: 1 });
    seedJob("failed", "failed", { reason: "Could not read the checkout", failures: 3 });
    const raw = await (await request("/jobs")).text();
    expect(raw).not.toMatch(/cost|tokens|could not read the checkout/i);
    const jobs = MachineJobsSchema.parse(JSON.parse(raw));
    const byId = Object.fromEntries(jobs.map((job) => [job.id, job]));
    expect(byId.running).toMatchObject({
      repoId: repo.id, label: "File index", kind: "file-index", state: { phase: "running" },
      activity: "Reading 412 of 1,180 files", progress: { completed: 412, total: 1180 },
      result: { verb: "Mapped", unit: "file", count: 412 }, started: at(-4000),
    });
    expect(byId.pausing).toMatchObject({ state: { phase: "running", pausing: true } });
    expect(byId.pausing.progress).toBeUndefined();
    expect(byId.stopping).toMatchObject({ state: { phase: "running", stopping: true } });
    expect(byId.stopping.progress).toBeUndefined();
    expect(byId.paused).toMatchObject({ state: { phase: "paused" }, progress: { completed: 1234, total: 2345 } });
    expect(byId.queued).toMatchObject({ state: { phase: "queued" } });
    expect(byId.queued.progress).toBeUndefined();
    expect(byId.waiting).toMatchObject({ state: { phase: "waiting", reason: "Offline. Deep analysis continues when the connection returns." } });
    expect(byId.done).toMatchObject({ state: { phase: "done" }, result: { verb: "Learned", count: 8 } });
    expect(byId.done.activity).toBeUndefined();
    expect(byId.gaps).toMatchObject({ state: { phase: "doneWithGaps" }, result: { verb: "Checked", count: 5 } });
    expect(byId.cancelled.state).toEqual({ phase: "stopped" });
    expect(byId.cancelled.result).toBeUndefined();
    expect(byId.failed.state).toEqual({ phase: "failed", cause: "mex couldn’t finish the last step.", identicalFailures: 3 });
  });

  it("names small background jobs plainly and says why one waits or failed", async () => {
    const repo = project("repo");
    const reasons: [string, string][] = [
      [new ModelWaitError("fallback").message, "mex can’t see how much you use Codex, so it does only a little background work each week. This continues by itself."],
      [new ModelWaitError("cap").message, "mex reached the limit for its own AI use. This continues by itself."],
      [new ModelWaitError("usage-window").message, "Waiting for Codex’s usage limit to reset."],
      [new ModelWaitError("queue").message, "Waiting for other mex work to finish."],
      [new ModelRunError("authentication").message, "Sign in to Codex so mex can continue."],
      [new ModelRunError("usage_limit").message, "Waiting for Codex’s usage limit to reset."],
      [new ModelRunError("launch").message, "mex couldn’t start Codex. It will try again."],
      [new BackgroundAgentsDisabledError("codex").message, "Background AI work is off."],
      ["Waiting: private detail /tmp/secret", "mex will try again when work can continue."],
    ];
    reasons.forEach(([reason], index) => seedJob(`wait${index}`, "waiting", { kind: "filter", reason }));
    seedJob("failed", "failed", { kind: "judge", reason: new ModelRunError("failed").message, failures: 3 });
    seedJob("slow", "failed", { kind: "judge", reason: new ModelRunError("timeout").message, failures: 3 });
    writer.db.prepare("UPDATE jobs SET params=? WHERE id!='slow'").run('{"agent":"codex"}');
    seedJob("busy", "running", { kind: "filter", projectId: repo.id });
    seedJob("next", "queued", { kind: "judge", projectId: repo.id });
    seedJob("recent", "done", { kind: "working-set" });
    const jobs = MachineJobsSchema.parse(await (await request("/jobs")).json());
    const byId = Object.fromEntries(jobs.map(job => [job.id, job]));
    reasons.forEach(([, shown], index) => expect(byId[`wait${index}`].state).toEqual({ phase: "waiting", reason: shown }));
    expect(byId.failed).toMatchObject({ label: "Knowledge check",
      state: { cause: "Codex couldn’t finish the request. Check that you’re signed in to it." } });
    expect(byId.slow.state).toMatchObject({ cause: "Your agent took too long to answer." });
    expect(byId.next.wait?.reason).toBe("Waiting: Learning from your sessions is running in repo");
    expect(byId.recent.label).toBe("Files you’re working on");
  });

  it("rejects cross-origin writes, missing CSRF, bad bodies, and unknown IDs", async () => {
    seedJob("job", "running");
    const pause = { action: "pause", expectedState: "running" };
    expect((await action("job", pause, (headers) => headers.delete("origin"))).status).toBe(403);
    expect((await action("job", pause, (headers) => headers.set("origin", "http://127.0.0.1:8192"))).status).toBe(403);
    expect((await action("job", pause, (headers) => headers.set("sec-fetch-site", "same-site"))).status).toBe(403);
    expect((await action("job", pause, (headers) => headers.delete("x-mex-csrf"))).status).toBe(403);
    expect((await action("job", { action: "pause", expectedState: "stopped" })).status).toBe(400);
    expect((await action("unknown", pause)).status).toBe(404);
    expect(writer.db.prepare("SELECT request FROM jobs WHERE id='job'").get()?.request).toBeNull();
  });

  it("returns the current job on stale actions and keeps double pause harmless", async () => {
    seedJob("job", "running");
    const stale = await action("job", { action: "pause", expectedState: "queued" });
    expect(stale.status).toBe(409);
    expect(stale.headers.get("content-type")).toContain("application/problem+json");
    expect(MachineJobConflictSchema.parse(await stale.json()).job.state).toEqual({ phase: "running" });
    expect(writer.db.prepare("SELECT request FROM jobs WHERE id='job'").get()?.request).toBeNull();

    const body = { action: "pause", expectedState: "running" };
    const accepted = await action("job", body);
    expect(accepted.status).toBe(200);
    expect(MachineJobActionResponseSchema.parse(await accepted.json()).state).toEqual({ phase: "running", pausing: true });
    const sql = writer.db.prepare("SELECT * FROM jobs WHERE id='job'");
    const before = sql.get();
    const repeated = await action("job", body);
    expect(repeated.status).toBe(409);
    expect(MachineJobConflictSchema.parse(await repeated.json()).job.state).toEqual({ phase: "running", pausing: true });
    expect(sql.get()).toEqual(before);
    expect((await action("job", { action: "stop", expectedState: "running" })).status).toBe(409);
    writer.db.prepare("UPDATE jobs SET request=NULL,state='paused' WHERE id='job'").run();
    const stopped = await action("job", { action: "stop", expectedState: "paused" });
    expect(MachineJobActionResponseSchema.parse(await stopped.json()).state.phase).toBe("stopped");
  });

  it("rejects changes to parameters between validation and the request transaction", async () => {
    seedJob("job", "queued");
    const original = recordJobs.requestJob;
    vi.spyOn(recordJobs, "requestJob").mockImplementationOnce((...args) => {
      writer.db.prepare("UPDATE jobs SET params=? WHERE id='job'").run('{"changed":true}');
      return original(...args);
    });
    const response = await action("job", { action: "pause", expectedState: "queued" });
    expect(response.status).toBe(409);
    expect(MachineJobConflictSchema.parse(await response.json()).job.state).toEqual({ phase: "queued" });
  });

  it("resets only failed jobs with three identical failures and wakes the same home's background process", async () => {
    const wake = vi.spyOn(background, "ensureBackground");
    seedJob("weak", "failed", { failures: 2 });
    seedJob("failed", "failed", { failures: 3, results: 9, kind: "learn-deeper" });
    seedJob("paused", "paused");
    expect((await action("weak", { action: "reset", expectedState: "failed" })).status).toBe(409);
    expect((await action("failed", { action: "resume", expectedState: "failed" })).status).toBe(409);
    expect((await action("paused", { action: "reset", expectedState: "paused" })).status).toBe(409);
    expect(wake).not.toHaveBeenCalled();

    const reset = await action("failed", { action: "reset", expectedState: "failed" });
    expect(reset.status).toBe(200);
    expect(MachineJobActionResponseSchema.parse(await reset.json())).toMatchObject({ state: { phase: "queued" }, result: { count: 9 } });
    expect(writer.db.prepare("SELECT failures FROM jobs WHERE id='failed'").get()?.failures).toBe(0);
    expect((await action("paused", { action: "resume", expectedState: "paused" })).status).toBe(200);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(wake).toHaveBeenCalledWith(expect.objectContaining({ force: true, home }));
  });
});

describe("machine Hub events", () => {
  const decode = new TextDecoder();
  const chunk = async (reader: ReadableStreamDefaultReader<Uint8Array>) => decode.decode((await reader.read()).value);
  function change(frame: string) {
    expect(frame).toContain("event: change\n");
    return MachineChangeEventSchema.parse(JSON.parse(frame.split("\n")[1].slice(6)));
  }

  it("broadcasts progress, activity changes, and a browser-visible heartbeat from one poller", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const repo = project("repo");
    session("first", repo, "codex", at(-1000));
    seedJob("job", "running", { progress: "1 of 3" });
    const response = await request("/events");
    const another = await request("/events");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const reader = response.body!.getReader(), second = another.body!.getReader();
    const pulse = "event: heartbeat\ndata: {}\n\n";
    expect(await chunk(reader)).toBe(": connected\n\n" + pulse);
    expect(await chunk(second)).toBe(": connected\n\n" + pulse);
    expect(vi.getTimerCount()).toBe(2);

    writer.db.prepare("UPDATE jobs SET progress='2 of 3' WHERE id='job'").run();
    vi.advanceTimersByTime(2000);
    expect(change(await chunk(reader))).toEqual({ topics: ["jobs"] });
    expect(change(await chunk(second))).toEqual({ topics: ["jobs"] });

    writer.db.prepare("UPDATE jobs SET tokens_used=10 WHERE id='job'").run();
    receipt("first", at(-100), "given");
    vi.advanceTimersByTime(2000);
    expect(change(await chunk(reader))).toEqual({ topics: ["home"] });
    expect(change(await chunk(second))).toEqual({ topics: ["home"] });

    vi.advanceTimersByTime(21_000);
    expect(await chunk(reader)).toBe(": keepalive\n\n" + pulse);
    await reader.cancel();
    expect(vi.getTimerCount()).toBe(2);
    await second.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("skips reading jobs and setup runs while record.db is unchanged, and still reads them every 10 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    seedJob("job", "running", { progress: "1 of 3" });
    const reads = vi.spyOn(setupRuns, "readSetupRuns");
    const reader = (await request("/events")).body!.getReader();
    await chunk(reader);
    const baseline = reads.mock.calls.length;
    vi.advanceTimersByTime(6_000);
    expect(reads.mock.calls.length).toBe(baseline);

    writer.db.prepare("UPDATE jobs SET progress='2 of 3' WHERE id='job'").run();
    vi.advanceTimersByTime(2_000);
    expect(reads.mock.calls.length).toBe(baseline + 1);
    expect(change(await chunk(reader))).toEqual({ topics: ["jobs"] });

    clock += 10_000;
    vi.advanceTimersByTime(2_000);
    expect(reads.mock.calls.length).toBe(baseline + 2);
    await reader.cancel();
  });

  it("caps streams at eight, frees a cancelled slot and closes all clients with the app", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const abort = new AbortController();
    const readers = [];
    for (let index = 0; index < 8; index++) {
      const response = await request("/events", index === 0 ? { signal: abort.signal } : {});
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      await chunk(reader);
      readers.push(reader);
    }
    const overCapacity = await request("/events");
    expect(overCapacity.status).toBe(503);
    expect(overCapacity.headers.get("content-type")).toContain("application/problem+json");
    expect((await request("/events", { method: "HEAD" })).status).toBe(200);
    abort.abort();
    expect((await readers[0].read()).done).toBe(true);
    const replacement = (await request("/events")).body!.getReader();
    await chunk(replacement);
    app.close();
    expect((await replacement.read()).done).toBe(true);
    for (const reader of readers.slice(1)) expect((await reader.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("extends the tab lease on the shared timer at most once a minute", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const stream = (await request("/events")).body!.getReader();
    const until = () => writer.db.prepare("SELECT hub_until FROM background WHERE id=1").get()?.hub_until;
    const before = until();
    clock += 59_999;
    vi.advanceTimersByTime(59_999);
    expect(until()).toBe(before);
    clock += 1;
    vi.advanceTimersByTime(1);
    expect(until()).toBe(at(180_000));
    clock += 2_000;
    vi.advanceTimersByTime(2_000);
    expect(until()).toBe(at(180_000));
    await stream.cancel();
  });

  it("lets the real HTTP listener close promptly with an open stream", async () => {
    const running = await startMachineHub({ ...location(), mode: "terminal", port: 0, now, assetRoot: null });
    try {
      const result = await fetch(`${running.origin}/api/v1/events`, { headers: { cookie }, signal: AbortSignal.timeout(3_000) });
      expect(result.status).toBe(200);
      const reader = result.body!.getReader();
      expect(await chunk(reader)).toBe(": connected\n\nevent: heartbeat\ndata: {}\n\n");
      const started = performance.now();
      await running.close();
      expect(performance.now() - started).toBeLessThan(1_500);
      expect((await reader.read()).done).toBe(true);
    } finally { await running.close(); }
  });
});
