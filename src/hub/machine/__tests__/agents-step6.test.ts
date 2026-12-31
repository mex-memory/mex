// Step 6 server side: the Agents snapshot (sections O and M) and the hook guard routes (T, V).
import {
  MachineAgentsSnapshotSchema, MachineHealthSnapshotSchema, MachineHookGuardSchema, MachineHookProblemsSchema, MachineHookRestoreResultSchema,
} from "@mex/hub-contracts/machine";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installAgents } from "../../../install/index.js";
import { checkHookGuard } from "../../../install/hook-guard.js";
import { fixtureApprovals } from "../../../install/__tests__/codex-approval-fixture.js";
import { EVENTS, parseSettings } from "../../../install/settings.js";
import { openRecord, type RecordWriter } from "../../../record/index.js";
import { createMachineHubApp } from "../app.js";
import { HubSessions } from "../security.js";

const HOST = "127.0.0.1:41919";
const ORIGIN = "http://" + HOST;
let base: string, home: string, entry: string, bin: string, writer: RecordWriter, hooks: DatabaseSync, env: NodeJS.ProcessEnv;
let app: ReturnType<typeof createMachineHubApp>, sessions: HubSessions, cookie: string, csrf: string;
const location = () => ({ home, isNetwork: () => false });
const claude = () => join(env.CLAUDE_CONFIG_DIR!, "settings.json");
const exe = (name: string) => join(bin, process.platform === "win32" ? name + ".exe" : name);

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-step6-")));
  home = join(base, ".mex");
  entry = join(base, "package", "cli.js");
  mkdirSync(dirname(entry));
  writeFileSync(entry, "// test CLI");
  bin = join(base, "bin");
  mkdirSync(bin);
  env = {
    ...process.env, CLAUDE_CONFIG_DIR: join(base, "claude"), CODEX_HOME: join(base, "codex-home"),
    PATH: [bin, dirname(process.execPath)].join(delimiter), MEX_OFF: "0", MEX_OFFLINE: "0", MEX_TELEMETRY: "0",
  };
  vi.stubEnv("MEX_HOME", base);
  writer = openRecord(location());
  hooks = new DatabaseSync(writer.location.hooks);
  const migrations = resolve("native/record/schema/hooks");
  for (const file of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) {
    hooks.exec(readFileSync(join(migrations, file), "utf8"));
    hooks.exec(`PRAGMA user_version=${Number(file.slice(0, 4))}`);
  }
  sessions = new HubSessions(home);
  const signed = sessions.create();
  cookie = `${sessions.cookieName}=${signed.cookie}`;
  csrf = signed.session.csrfToken;
  app = createMachineHubApp({ ...location(), homeId: "step6", sessions, env, agentEntry: entry, agentUserHome: base, version: "0.9.0", mode: "terminal" });
});

afterEach(() => {
  app.close();
  hooks.close();
  writer.close();
  rmSync(base, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function request(path: string, init: RequestInit = {}, sign = true) {
  const headers = new Headers(init.headers);
  headers.set("host", HOST);
  if (sign) headers.set("cookie", cookie);
  return app.request(ORIGIN + "/api/v1" + path, { ...init, headers });
}

function post(path: string, body: unknown, override: Record<string, string> = {}, sign = true) {
  return request(path, {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin", "x-mex-csrf": csrf, "idempotency-key": randomUUID(), ...override },
  }, sign);
}

async function agentsNow() {
  const response = await request("/agents?refresh=1");
  expect(response.status).toBe(200);
  return MachineAgentsSnapshotSchema.parse(await response.json());
}

async function install() {
  const shim = join(base, "shim");
  writeFileSync(join(base, "fallback.cjs"), "// fallback fixture");
  writeFileSync(shim, '#!/bin/sh\nprintf \'{"ok":true}\'', { mode: 0o755 });
  mkdirSync(dirname(claude()), { recursive: true });
  writeFileSync(claude(), '{\n  // mine\n  "env": {"KEEP_ME": "1"}\n}\n');
  await installAgents({ ...location(), entry, fallbackFile: join(base, "fallback.cjs"), nativeBinary: shim, env, userHome: base,
    selfTest: () => ({ ok: true }), available: () => true, cwd: base } as never);
}

const rewrite = () => writeFileSync(claude(), '{"env": {"KEEP_ME": "1"}, "theme": "dark"}\n');
const guard = (now = Date.now()) => checkHookGuard({ home, env, userHome: base, entry, trigger: "command", now });

describe("Agents page data (O, M)", () => {
  it("O1/O5/M7: Claude Code and Codex get full cards; the 7 others are placeholders with found or not found", async () => {
    writeFileSync(exe("cursor-agent"), "fixture", { mode: 0o755 });
    const snapshot = await agentsNow();
    expect(snapshot.agents!.map(agent => agent.id)).toEqual(["claude-code", "codex"]);
    expect(snapshot.otherAgents!.map(agent => agent.name)).toEqual(["Cursor", "Gemini CLI", "GitHub Copilot", "Devin", "Antigravity", "Kiro", "OpenCode"]);
    expect(snapshot.otherAgents!.find(agent => agent.id === "cursor")?.found).toBe(true);
    expect(snapshot.otherAgents!.find(agent => agent.id === "gemini")?.found).toBe(false);
    expect((await request("/agents/copilot")).status).toBe(404);
    expect((await post("/agents/opencode/repair/preview", {})).status).toBe(404);
  });

  it("O6: Check again re-detects right then: an agent installed after the page opened becomes a normal card", async () => {
    const before = await agentsNow();
    expect(before.agents!.find(agent => agent.id === "codex")).toMatchObject({ state: "notFound", detected: false });
    const folder = join(bin, "node_modules", "@openai", "codex");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.92.0" }));
    writeFileSync(exe("codex"), "fixture", { mode: 0o755 });
    const after = await agentsNow();
    expect(after.agents!.find(agent => agent.id === "codex")).toMatchObject({ detected: true, state: "notSetUp", version: "0.92.0" });
    expect(after.updatingSince).toBeUndefined();
  });

  it("M4/O4: installed hooks show where the settings live, the exact lines MEX added, and Codex waits for approval", async () => {
    await install();
    const { agents } = await agentsNow();
    const claudeAgent = agents!.find(agent => agent.id === "claude-code")!;
    expect(claudeAgent).toMatchObject({ state: "working", settingsPath: claude(), problemsThisWeek: 0 });
    const lines = claudeAgent.mexLines!.join("\n");
    for (const event of EVENTS["claude-code"]) expect(lines).toContain(`"${event}"`);
    expect(lines).not.toContain("KEEP_ME");
    expect(agents!.find(agent => agent.id === "codex")).toMatchObject({ state: "needsApproval", trust: "needsApproval" });
  });

  it("M4: rechecks this profile’s approval independently of activity and a stale guard on Agents and Health", async () => {
    await install();
    await guard();
    const codex = async () => (await agentsNow()).agents!.find(agent => agent.id === "codex")!;
    const health = async () => MachineHealthSnapshotSchema.parse(await (await post("/settings/health/check", {})).json()).health!;
    expect((await agentsNow()).hookGuard!.needsYou).toContainEqual(expect.objectContaining({ code: "codex-approval-required" }));
    expect((await health()).checks).toContainEqual(expect.objectContaining({ id: "codex", state: "warn" }));

    const path = join(env.CODEX_HOME!, "hooks.json");
    const config = join(env.CODEX_HOME!, "config.toml");
    const approvals = fixtureApprovals(path);
    writeFileSync(config, approvals.join("\n"));
    const checked = await agentsNow();
    expect(checked.agents!.find(agent => agent.id === "codex")).toMatchObject({ trust: "approved", state: "installed", lastFiredAt: null });
    expect(checked.hookGuard!.needsYou.filter(need => need.agent === "codex")).toEqual([]);
    const currentGuard = MachineHookGuardSchema.parse(await (await request("/hook-guard")).json());
    expect(currentGuard.needsYou.filter(need => need.agent === "codex")).toEqual([]);
    const healthy = await health();
    expect(healthy.checks).toContainEqual(expect.objectContaining({ id: "codex", state: "ok" }));
    expect(healthy.problems.some(problem => problem.code === "codex-approval-required")).toBe(false);
    expect(readFileSync(config, "utf8")).toBe(approvals.join("\n"));

    const fired = new Date(Date.now() + 1_000).toISOString();
    hooks.prepare("INSERT INTO sessions(session_id,agent,project_id,checkout,started_at,last_seen_at) VALUES(?,?,?,?,?,?)")
      .run("codex-session", "codex", "demo", base, fired, fired);
    expect(await codex()).toMatchObject({ trust: "approved", state: "working" });
    writeFileSync(config, approvals.slice(1).join("\n"));
    expect(await codex()).toMatchObject({ trust: "needsApproval", state: "needsApproval" });
    writeFileSync(config, approvals.join("\n") + "enabled = false\n");
    expect(await codex()).toMatchObject({ trust: "unknown", state: "blocked", problem: { code: "codex-hook-disabled" } });
    expect((await health()).checks).toContainEqual(expect.objectContaining({ id: "codex", state: "warn", text: expect.stringContaining("off") }));
    writeFileSync(config, "[features]\nhooks = false\n");
    expect(await codex()).toMatchObject({ trust: "unknown", state: "blocked", problem: { code: "agent-hooks-disabled" } });
    writeFileSync(config, "[hooks]\nstate = 1\n");
    expect(await codex()).toMatchObject({ trust: "unknown", state: "blocked", problem: { code: "codex-approval-unknown" } });
    writeFileSync(config, approvals.join("\n"));
    unlinkSync(entry);
    expect(await codex()).toMatchObject({ trust: "unknown", state: "needsRepair", problem: { code: "command-unavailable" } });
  });

  it("M4: verifies intact Codex hooks without an install journal but cannot attribute an earlier session", async () => {
    await install();
    writer.db.prepare("DELETE FROM installs WHERE agent='codex' AND key='file-v1:settings'").run();
    const codex = async () => (await agentsNow()).agents!.find(agent => agent.id === "codex")!;
    const path = join(env.CODEX_HOME!, "hooks.json");
    const config = join(env.CODEX_HOME!, "config.toml");
    const fired = new Date().toISOString();
    hooks.prepare("INSERT INTO sessions(session_id,agent,project_id,checkout,started_at,last_seen_at) VALUES(?,?,?,?,?,?)")
      .run("earlier", "codex", "demo", base, fired, fired);
    expect(await codex()).toMatchObject({ trust: "needsApproval", state: "needsApproval" });
    writeFileSync(config, fixtureApprovals(path).join("\n"));
    expect(await codex()).toMatchObject({ trust: "approved", state: "installed", lastFiredAt: fired });
    writeFileSync(config, "[features]\nhooks = false\n");
    expect(await codex()).toMatchObject({ trust: "unknown", state: "blocked", problem: { code: "agent-hooks-disabled" } });
    writeFileSync(path, "{}");
    expect(await codex()).toMatchObject({ trust: "unknown", state: "notSetUp" });
  });

  it("O2: each settings folder MEX installed into is listed with its own state", async () => {
    await install();
    const work = join(base, "claude-work");
    await installAgents({ ...location(), entry, fallbackFile: join(base, "fallback.cjs"), nativeBinary: join(base, "shim"),
      env: { ...env, CLAUDE_CONFIG_DIR: work }, userHome: base, selfTest: () => ({ ok: true }), available: () => true, cwd: base } as never);
    const claudeAgent = (await agentsNow()).agents!.find(agent => agent.id === "claude-code")!;
    expect(claudeAgent.homes).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: claude(), current: true }),
      expect.objectContaining({ path: join(work, "settings.json"), current: false }),
    ]));
  });

  it("T3/M8: a broken settings file shows on the card with its line, blocked, and no Repair", async () => {
    await install();
    writeFileSync(claude(), '{\n  "env": {},\n  "hooks": NOPE\n}\n');
    const claudeAgent = (await agentsNow()).agents!.find(agent => agent.id === "claude-code")!;
    expect(claudeAgent).toMatchObject({ state: "blocked", repair: "unavailable", problem: { code: "settings-syntax", line: 3, fixable: false } });
  });
});

describe("hook guard routes (T, V)", () => {
  it("V1/V2/T12: the question shows once, Put back answers it with Origin and CSRF checks, and the card clears", async () => {
    await install();
    const now = Date.now();
    rewrite();
    await guard(now);
    rewrite();
    await guard(now + 30_000);
    const read = MachineHookGuardSchema.parse(await (await request("/hook-guard")).json());
    expect(read.activity).toHaveLength(1);
    const claudeNeeds = <T extends { agent: string }>(guard: { needsYou: T[] }) => guard.needsYou.filter(need => need.agent === "claude-code");
    expect(claudeNeeds(read)).toMatchObject([{ agent: "claude-code", code: "removed-again", actions: ["put-back", "leave-off"] }]);
    // Codex is still waiting for its one-time approval; that is a separate card.
    expect(read.needsYou.filter(need => need.agent === "codex")).toMatchObject([{ code: "codex-approval-required" }]);
    const snapshot = await agentsNow();
    expect(claudeNeeds(snapshot.hookGuard!)).toHaveLength(1);
    const body = { questionId: claudeNeeds(read)[0]!.id, action: "put-back" };
    const path = "/hook-guard/claude-code/answer";
    expect((await post(path, body, {}, false)).status).toBe(401);
    expect((await post(path, body, { origin: "https://example.invalid" })).status).toBe(403);
    expect((await post(path, body, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post(path, body, { "x-mex-csrf": "" })).status).toBe(403);
    expect((await post(path, body, { "idempotency-key": "" })).status).toBe(400);
    expect((await post(path, { ...body, action: "delete" })).status).toBe(400);
    expect((await post("/hook-guard/cursor/answer", body)).status).toBe(404);
    expect(parseSettings(readFileSync(claude())).hooks).toBeUndefined();
    const stale = MachineHookRestoreResultSchema.parse(await (await post(path, { ...body, questionId: "old" })).json());
    expect(stale.resolved).toBe(false);
    const answer = MachineHookRestoreResultSchema.parse(await (await post(path, body)).json());
    expect(answer.resolved).toBe(true);
    expect(claudeNeeds(answer.hookGuard)).toEqual([]);
    expect(Object.keys(parseSettings(readFileSync(claude())).hooks as object)).toEqual(EVENTS["claude-code"]);
  });

  it("T12: Leave them off keeps the file as the person left it", async () => {
    await install();
    const now = Date.now();
    rewrite();
    await guard(now);
    rewrite();
    await guard(now + 30_000);
    const question = MachineHookGuardSchema.parse(await (await request("/hook-guard")).json()).needsYou.find(need => need.agent === "claude-code");
    const result = MachineHookRestoreResultSchema.parse(await (await post("/hook-guard/claude-code/answer", { questionId: question!.id, action: "leave-off" })).json());
    expect(result.resolved).toBe(true);
    expect(result.hookGuard.needsYou.filter(need => need.agent === "claude-code")).toEqual([]);
    await guard(now + 60_000);
    expect(readFileSync(claude(), "utf8")).toBe('{"env": {"KEEP_ME": "1"}, "theme": "dark"}\n');
  });

  it("T14: hook problems this week come one row per code, with meaning, fix, count and last time, and never write", async () => {
    await install();
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    writeFileSync(join(home, "hook-errors.json"), JSON.stringify({ version: 1, counts: { busy: 2, delivery: 1 }, first: at(100), recent: [
      { at: at(5), agent: "claude-code", event: "PreToolUse", kind: "busy", code: "locked", detail: "x" },
      { at: at(6), agent: "claude-code", event: "PreToolUse", kind: "busy", code: "locked", detail: "x" },
      { at: at(7), agent: "codex", event: "Stop", kind: "delivery", code: "deadline", detail: "x" },
    ] }));
    const problems = MachineHookProblemsSchema.parse(await (await request("/hook-problems")).json());
    expect(problems.problems).toEqual([
      expect.objectContaining({ agent: "claude-code", code: "locked", count: 2, escalated: false, fix: expect.stringContaining("clears") }),
      expect.objectContaining({ agent: "codex", code: "deadline", count: 1, escalated: false }),
    ]);
    const { agents } = await agentsNow();
    expect(agents!.map(agent => agent.problemsThisWeek)).toEqual([1, 1]);
    expect((await request("/hook-problems?x=1")).status).toBe(400);
  });
});

describe("dashboard open checks the hooks (step 6 follow-up)", () => {
  it("a dashboard opened from the terminal with no background checks the hooks, at most once per period", async () => {
    await install();
    rewrite();
    expect((await request("/session")).status).toBe(200);
    await app.hookCheckSettled();
    const read = MachineHookGuardSchema.parse(await (await request("/hook-guard")).json());
    expect(read.activity.filter(item => item.agent === "claude-code")).toHaveLength(1);
    expect(Object.keys(parseSettings(readFileSync(claude())).hooks as object)).toEqual(EVENTS["claude-code"]);
    rewrite();
    expect((await request("/session")).status).toBe(200);
    await app.hookCheckSettled();
    expect(parseSettings(readFileSync(claude())).hooks).toBeUndefined();
  });

  it("a dashboard the background serves leaves hook checks to the background", async () => {
    await install();
    rewrite();
    app.close();
    app = createMachineHubApp({ ...location(), homeId: "step6", sessions, env, agentEntry: entry, agentUserHome: base, version: "0.9.0", mode: "background" });
    expect((await request("/session")).status).toBe(200);
    await app.hookCheckSettled();
    expect(parseSettings(readFileSync(claude())).hooks).toBeUndefined();
  });
});
