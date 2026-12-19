import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../src/hooks/shim/binary.js", async original => ({ ...await original<typeof import("../src/hooks/shim/binary.js")>(), selfTestBinary: () => ({ ok: true, version: "0.9.0-beta.2.1" }) }));
import { formatStatus, readCodeMap, readStatus, statusProblems } from "../src/status.js";
import { installAgents } from "../src/install/index.js";
import { fixtureApprovals } from "../src/install/__tests__/codex-approval-fixture.js";
import { checkHookGuard } from "../src/install/hook-guard.js";
import { runHookGuardCli } from "../src/install/hook-guard-cli.js";
import { openRecord } from "../src/record/index.js";
import { setCaptureEnabled, setCheckoutEnabled } from "../src/controls/index.js";
import { serializeEntry } from "../src/knowledge/entry.js";

const now = Date.parse("2026-11-17T10:00:00Z");
afterEach(() => vi.restoreAllMocks());
function fixture(network = false) {
  const base = mkdtempSync(join(tmpdir(), "mex-status-")), root = join(base, "repo"), home = join(base, "mex");
  mkdirSync(root); mkdirSync(home);
  const storage = { home, cache: join(base, "cache"), isNetwork: () => network };
  const writer = openRecord({ ...storage, projectPath: root, git: () => { throw new Error("No git"); } });
  const projectId = writer.checkout(root)!.project_id, location = writer.location;
  writer.close();
  const env = { ...process.env, PATH: base, CLAUDE_CONFIG_DIR: join(base, "claude"), CODEX_HOME: join(base, "codex"), MEX_OFF: "0" };
  return { base, home, root, projectId, location, env, options: { ...storage, cwd: root, env, now } };
}

it("reads installed agents, cached verdicts and last hook call without writing", async () => {
  const f = fixture(), binary = join(f.base, "native"), entry = join(f.base, "cli.js"), fallback = join(f.base, "fallback.cjs");
  writeFileSync(binary, "fixture"); writeFileSync(entry, ""); writeFileSync(fallback, "");
  await installAgents({ home: f.home, userHome: f.base, cwd: f.root, env: f.env, available: () => true, nativeBinary: binary, entry, fallbackFile: fallback, selfTest: () => ({ ok: true, version: "0.9.0-beta.2.1" }) });
  const writer = openRecord({ home: f.home, isNetwork: () => false });
  writer.db.prepare("INSERT INTO jobs(id,kind,state,created_at,updated_at,finished_at) VALUES('fixture','memory-filter','done',?,?,?)").run("2026-11-17T08:00:00Z", "2026-11-17T08:00:00Z", "2026-11-17T08:00:00Z");
  writer.close();
  const notes = join(f.home, "projects", f.projectId, "notes"); mkdirSync(notes, { recursive: true });
  writeFileSync(join(notes, "mx_fixture1.md"), serializeEntry({ mex: { id: "mx_fixture1", kind: "rule", scope: ["**"], one_line: "Run tests", source: { type: "person", ref: "fixture", quote: "Run tests" }, evidence: "person", status: "active", created: "2026-11-17", checks: [] }, text: "Run tests" }));
  const db = new DatabaseSync(f.location.hooks);
  db.exec("CREATE TABLE sessions(agent TEXT,last_seen_at TEXT); CREATE TABLE verdicts(entry_id TEXT,verdict TEXT,checkout TEXT,project_id TEXT)");
  db.prepare("INSERT INTO sessions VALUES('claude-code',?)").run("2026-11-17T09:57:00Z");
  // Go keys checkouts by their real path, folded to lower case only on Windows.
  const key = realpathSync(f.root);
  db.prepare("INSERT INTO verdicts VALUES('mx_fixture1','broken',?,?)").run(process.platform === "win32" ? key.toLowerCase() : key, f.projectId);
  db.close();
  const before = readFileSync(f.location.record);
  const view = readStatus(f.options);
  expect(view.agents).toEqual([{ agent: "claude-code", installed: true, events: 12, lastCall: "2026-11-17T09:57:00Z" }, { agent: "codex", installed: true, events: 9 }]);
  expect(view.knowledge).toMatchObject({ personal: 1, team: 0, hints: 0, checks: { broken: 1, held: 0 } });
  expect(view.background).toMatchObject({ waiting: 0, running: 0, lastRun: { name: "memory-filter" } });
  expect(view.binary).toEqual({ state: "native", version: "0.9.0-beta.2.1" });
  expect(readFileSync(f.location.record)).toEqual(before);
  expect(formatStatus(view, { now })).toContain("last call 3 min ago");
  expect(formatStatus(view, { now: now - 2 * 60_000 - 1000 })).toContain("last call just now");
  expect(formatStatus(view, { now })).toContain("Approve MEX hooks in this Codex profile with /hooks");
  expect(statusProblems(view)).toEqual([]);
  expect(JSON.parse(JSON.stringify(view))).toEqual(view);
  const settingsPath = join(f.env.CLAUDE_CONFIG_DIR, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  settings.hooks.SessionStart = [{ hooks: [{ type: "command", command: "echo fixture" }] }];
  writeFileSync(settingsPath, JSON.stringify(settings));
  const changed = readStatus(f.options);
  expect(changed.agents[0]).toMatchObject({ installed: false, events: 11 });
  expect(changed.agents[1]).toMatchObject({ installed: true, events: 9 });
});

it("install and doctor stop asking for approval as soon as this Codex profile trusts its current hooks", async () => {
  const f = fixture();
  const nativeBinary = join(f.base, "native"), entry = join(f.base, "cli.js"), fallbackFile = join(f.base, "fallback.cjs");
  for (const path of [nativeBinary, entry, fallbackFile]) writeFileSync(path, "fixture");
  const install = () => installAgents({ home: f.home, userHome: f.base, cwd: f.root, env: f.env,
    available: agent => agent === "codex", nativeBinary, entry, fallbackFile, selfTest: () => ({ ok: true }) });
  expect((await install()).notices.join(" ")).toContain("/hooks");
  await checkHookGuard({ home: f.home, userHome: f.base, env: f.env, entry, trigger: "command" });
  const config = join(f.env.CODEX_HOME, "config.toml");
  const trusted = fixtureApprovals(realpathSync(join(f.env.CODEX_HOME, "hooks.json"))).join("\n");
  writeFileSync(config, trusted);
  const status = formatStatus(readStatus(f.options));
  expect(status).toContain("Codex hooks approved for this profile.");
  expect(status).not.toContain("/hooks");
  const output: string[] = [];
  await runHookGuardCli({ home: f.home, env: f.env, entry, write: line => output.push(line) });
  expect(output.join(" ")).not.toContain("/hooks");
  expect((await install()).notices.join(" ")).not.toContain("/hooks");
  expect(readFileSync(config, "utf8")).toBe(trusted);
  writeFileSync(config, trusted + "enabled = false\n");
  expect(formatStatus(readStatus(f.options))).toContain("Hooks are turned off in this Codex profile.");
  expect((await install()).notices.join(" ")).not.toContain("/hooks");
});

it("shows missing installations with fixes", () => {
  const f = fixture(), view = readStatus(f.options);
  expect(view.agents.every(agent => agent.installed === false)).toBe(true);
  expect(statusProblems(view)).toContain("Hook binary missing: run mex install");
  expect(statusProblems(view)).toContain("Codex hooks missing or incomplete: run mex install");
});

it("reports a missing database only once MEX has been used", () => {
  const missing = { readable: false as const, code: "RECORD_DB_MISSING" as const, message: "The MEX database is missing.", copies: [] };
  const unused = { ...readStatus(fixture().options), database: missing };
  expect(statusProblems(unused).join("\n")).not.toContain("RECORD_DB_MISSING");
  expect(statusProblems({ ...unused, database: { ...missing, copies: [{ date: "2026-11-16" }] as never } }).join("\n")).toContain("RECORD_DB_MISSING");
  const installed = { ...unused, agents: unused.agents.map(agent => ({ ...agent, installed: true })) };
  expect(statusProblems(installed).join("\n")).toContain("RECORD_DB_MISSING");
});

it("reads hook errors from the location pointer even when hooks.db is absent", () => {
  const f = fixture(true);
  const first = "2026-11-17T09:57:00Z", counts = { delivery: 1 };
  const recent = [{ at: first, agent: "claude-code", event: "Stop", kind: "delivery", detail: "could not save result" }];
  expect(f.location.directory).not.toBe(f.location.home);
  writeFileSync(join(f.location.directory, "hook-errors.json"), JSON.stringify({ version: 1, counts, first, recent }));
  expect(readStatus(f.options).hookErrors).toEqual({ total: 1, announced: 1, counts, first, recent });
  expect(existsSync(f.location.hooks)).toBe(false);
});

const firstHookError = new Date(2026, 10, 24, 12).toISOString();
const busyError = { at: firstHookError, agent: "claude-code", event: "Stop", kind: "busy", detail: "database is locked" };
const busyErrors = { version: 1, counts: { busy: 1 }, first: firstHookError, recent: [busyError] };

it.each([
  ["missing", null],
  ["version 2", JSON.stringify({ ...busyErrors, version: 2 })],
  ["oversized", JSON.stringify(busyErrors).padEnd((64 << 10) + 1)],
])("omits the hook error section for a %s file", (_name, text) => {
  const f = fixture();
  if (text !== null) writeFileSync(join(f.location.directory, "hook-errors.json"), text);
  const view = readStatus(f.options);
  expect(view.hookErrors).toBeNull();
  expect(formatStatus(view)).not.toContain("Hook errors:");
});

it("names hook error codes in doctor and in the JSON view", () => {
  const f = fixture();
  const counts = { busy: 6, delivery: 1 };
  const codes = { deadline: 6, "stop-check": 1 };
  const codeSince = { deadline: firstHookError, "stop-check": new Date(2026, 10, 25, 10, 41).toISOString() };
  const recent = [
    { ...busyError, code: "deadline" },
    { at: codeSince["stop-check"], agent: "codex", event: "Stop", kind: "delivery", code: "stop-check", detail: "could not read the turn" },
  ];
  writeFileSync(join(f.location.directory, "hook-errors.json"), JSON.stringify({
    version: 1, counts, codes, code_since: codeSince, first: firstHookError, recent,
  }));
  const view = readStatus(f.options);
  expect(view.hookErrors).toMatchObject({ codes, codeSince, total: 7, announced: 1 });
  const doctor = formatStatus(view, { now: new Date(2026, 10, 25, 12).getTime() });
  expect(doctor).toContain("Hook errors: 7 since 24 Nov · your agents kept working");
  expect(doctor).toContain("  stop-check: 1 since 25 Nov · The stop checks could not run. Your agent kept working. If it repeats, report the details");
  expect(doctor).toContain("  deadline: 6 since 24 Nov · A hook ran out of time, so MEX skipped it. If this keeps happening, run mex doctor");
  expect(doctor).toContain("25 Nov 10:41  codex Stop  stop-check  could not read the turn");
  expect(doctor).not.toContain("expected under load");
  expect(statusProblems(view, new Date(2026, 10, 25, 12).getTime()).join("\n")).toContain("1 hook error in the last 7 days");
});

it("lists busy errors in doctor without adding a problem", () => {
  const f = fixture(), before = readStatus(f.options);
  writeFileSync(join(f.location.directory, "hook-errors.json"), JSON.stringify(busyErrors));
  const view = readStatus(f.options);
  const doctor = formatStatus(view);
  expect(doctor).toContain("Hook errors: 1 since 24 Nov (1 busy (a locked database; expected under load)) · your agents kept working");
  expect(doctor).toContain("24 Nov 12:00  claude-code Stop  busy  database is locked");
  expect(statusProblems(view)).toEqual(statusProblems(before));
});

it("lists the five newest hook errors and adds one problem for the non-busy count", () => {
  const f = fixture(), before = readStatus(f.options);
  const counts = { busy: 2, delivery: 2, panic: 1, parse: 1 };
  const recent = [busyError, ...[
    { minute: 38, agent: "claude-code", kind: "busy", detail: "database deadline exceeded" },
    { minute: 39, agent: "claude-code", kind: "delivery", detail: "could not save result" },
    { minute: 40, agent: "codex", kind: "parse", detail: "invalid input" },
    { minute: 41, agent: "claude-code", kind: "delivery", detail: "could not send event" },
    { minute: 42, agent: "codex", kind: "panic", detail: "\x1b[31munexpected result\x1b[0m" },
  ].map(({ minute, ...error }) => ({ at: new Date(2026, 10, 25, 10, minute).toISOString(), event: "Stop", ...error }))];
  writeFileSync(join(f.location.directory, "hook-errors.json"), JSON.stringify({ version: 1, counts, first: firstHookError, recent }));
  const view = readStatus(f.options), now = new Date(2026, 10, 25, 12).getTime();
  const doctor = formatStatus(view, { now });
  expect(doctor.split("\n\n").find(section => section.startsWith("Hook errors:"))).toBe([
    "Hook errors: 6 since 24 Nov (2 busy (a locked database; expected under load), 2 delivery, 1 panic, 1 parse) · your agents kept working",
    "  25 Nov 10:42  codex Stop  panic  unexpected result",
    "  25 Nov 10:41  claude-code Stop  delivery  could not send event",
    "  25 Nov 10:40  codex Stop  parse  invalid input",
    "  25 Nov 10:39  claude-code Stop  delivery  could not save result",
    "  25 Nov 10:38  claude-code Stop  busy  database deadline exceeded",
  ].join("\n"));
  const problem = "4 hook errors in the last 7 days, since 25 Nov: see the list above; if they repeat, run mex install and report the details";
  expect(statusProblems(view, now)).toEqual([...statusProblems(before, now), problem]);
  expect(doctor).toContain(`  ✗ ${problem}`);
  // A week later the errors are still listed, but no longer a problem.
  const later = now + 8 * 86_400_000;
  expect(statusProblems(view, later)).toEqual(statusProblems(before, later));
  expect(formatStatus(view, { now: later })).toContain("Hook errors: 6 since 24 Nov");
});

it("names a damaged hook database the hooks replaced, and drops its fixed errors from the problems", () => {
  const f = fixture(), before = readStatus(f.options), now = new Date(2026, 11, 4, 12).getTime();
  expect(before.hooksSetAside).toBeUndefined();
  const damaged = { at: "2026-12-04T07:12:00.000Z", agent: "codex", event: "SessionStart", kind: "delivery", detail: "record-open: file is not a database (26)" };
  writeFileSync(join(f.location.directory, "hook-errors.json"), JSON.stringify({ version: 1, counts: { delivery: 1 }, first: damaged.at, recent: [damaged] }));
  expect(statusProblems(readStatus(f.options), now)).toHaveLength(statusProblems(before, now).length + 1);
  writeFileSync(join(f.location.directory, "hooks.db.corrupt-20261204-071201"), "junk");
  writeFileSync(join(f.location.directory, "hooks.db.corrupt-20261204-071201-wal"), "");
  const view = readStatus(f.options), kept = join(f.location.directory, "hooks.db.corrupt-20261204-071201");
  expect(view.hooksSetAside).toEqual([{ path: kept, at: "2026-12-04T07:12:01Z" }]);
  const doctor = formatStatus(view, { now });
  expect(doctor).toContain(`MEX's hook database was damaged, so on 4 Dec MEX moved it to ${kept} and started a fresh one. Your notes were not affected; delete the old file when you no longer need it.`);
  expect(statusProblems(view, now)).toEqual(statusProblems(before, now));
});

it("reads repo and capture switches, including a timed off that has ended", () => {
  const f = fixture(), writer = openRecord({ home: f.home, isNetwork: () => false });
  setCheckoutEnabled(writer, f.root, false); setCaptureEnabled(writer, false, f.root); writer.close();
  expect(readStatus(f.options).repository).toEqual({ state: "off", capture: "off" });
  const again = openRecord({ home: f.home, isNetwork: () => false });
  setCheckoutEnabled(again, f.root, false, "2026-11-16T10:00:00Z"); again.close();
  expect(readStatus(f.options).repository?.state).toBe("on");
});

it("handles no record and outside a repo without creating state", () => {
  const f = fixture(), absent = join(f.base, "absent");
  const view = readStatus({ ...f.options, home: absent, cwd: f.base });
  expect(view.repository).toBeNull();
  expect(view.background).toEqual({ waiting: 0, running: 0 });
  const text = formatStatus(view);
  expect(text).not.toContain("Knowledge here");
  expect(text).toContain("share of your usage unknown");
  expect(text).toMatch(/Next: run mex in a repo to turn MEX on there$/u);
});

it("keeps independent sections when one part is unreadable", () => {
  const f = fixture(), writer = openRecord({ home: f.home, isNetwork: () => false });
  writer.db.exec("DROP TABLE model_calls"); writer.close();
  const view = readStatus(f.options);
  expect(view.modelUse).toBeNull();
  expect(view.background?.waiting).toBe(0);
  expect(view.repository?.state).toBe("on");
  expect(formatStatus(view)).toContain("Model use: unknown");
});

it("never throws for a damaged record", () => {
  const base = mkdtempSync(join(tmpdir(), "mex-status-"));
  writeFileSync(join(base, "record.db"), "unreadable"); mkdirSync(join(base, ".git"));
  const view = readStatus({ home: base, cwd: base, isNetwork: () => false });
  expect(view.repository).toEqual({ state: "unknown", capture: "unknown" });
  expect(view.background).toBeNull();
  expect(view.agents.every(agent => agent.installed === null)).toBe(true);
});

it("uses the existing reference-price budget for an estimated usage share", () => {
  const f = fixture(), writer = openRecord({ home: f.home, isNetwork: () => false });
  writer.db.prepare("INSERT INTO own_usage VALUES('2026-11-17','claude',100000,0,0,0,0)").run();
  writer.db.prepare("INSERT INTO settings VALUES('own-usage','status.claude',?)").run(JSON.stringify({ agent: "claude", status: "readable", files: 1, bytes: 100, pending: false }));
  writer.db.prepare("INSERT INTO model_calls(ts,purpose,agent,model,input,cache_write,cache_read,output,estimated,kind) VALUES('2026-11-17T09:00:00Z','fixture','claude','haiku',10000,0,0,0,0,'headless')").run();
  writer.close();
  const view = readStatus(f.options);
  expect(view.modelUse).toMatchObject({ runs: 1, capPercent: 3, estimated: true });
  expect(view.modelUse!.percent).toBeCloseTo(100 * 1_000_000 / 360_000_000);
  expect(formatStatus(view)).toContain("about 0.3% of your usage");
});

it("doctor shows the code map line, and only a live map job reads as building", async () => {
  const f = fixture(), writer = openRecord({ home: f.home, isNetwork: () => false });
  writer.db.prepare("INSERT INTO jobs(id,project_id,kind,state,created_at,updated_at) VALUES('map',?,'graph-build','queued',?,?)").run(f.projectId, "2026-11-17T09:00:00Z", "2026-11-17T09:00:00Z");
  writer.close();
  const codeMap = await readCodeMap(f.options);
  expect(codeMap).toEqual({ state: "queued", detail: "waiting to build (mex jobs)" });
  const update = openRecord({ home: f.home, isNetwork: () => false });
  update.db.prepare("UPDATE jobs SET state='running', owner=? WHERE id='map'").run("background:2147483647:fixture");
  expect(await readCodeMap(f.options)).toEqual(codeMap);
  update.db.prepare("UPDATE jobs SET owner=? WHERE id='map'").run(`foreground:${process.pid}:fixture`);
  update.close();
  expect(await readCodeMap(f.options)).toEqual({ state: "building", detail: "building (mex jobs)" });
  const view = readStatus(f.options);
  expect(formatStatus(view, { now, codeMap })).toContain("\n\n! Code map: waiting to build (mex jobs)\n");
  expect(formatStatus(view, { now, codeMap: { state: "fresh", detail: "built and fresh" } })).toContain("✓ Code map: built and fresh");
  expect(formatStatus(view, { now })).not.toContain("Code map");
});

it("uses the singular for one waiting job", () => {
  const view = readStatus(fixture().options);
  const one = { ...view, background: { running: 0, waiting: 1 } };
  expect(formatStatus(one, { now })).toContain("1 job waiting");
  expect(formatStatus(one, { now })).not.toContain("1 jobs waiting");
  expect(formatStatus({ ...view, background: { running: 0, waiting: 2 } }, { now })).toContain("2 jobs waiting");
});

it("reports deep analysis for this repo, and nothing when it was never offered or the record cannot be read", () => {
  const fresh = fixture();
  expect(formatStatus(readStatus(fresh.options), { now })).not.toContain("Deep analysis");

  const skipped = fixture(), skipWriter = openRecord({ home: skipped.home, isNetwork: () => false });
  skipWriter.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(skipped.projectId, "learning.deep.skipped", "2026-11-17T09:00:00Z");
  skipWriter.close();
  const skippedView = readStatus(skipped.options);
  expect(skippedView.deepAnalysis).toBe("Deep analysis: skipped · mex learn starts it any time");
  expect(formatStatus(skippedView, { now })).toContain("Deep analysis: skipped · mex learn starts it any time");

  const states: Array<[string, string | null, string, string]> = [
    ["running", null, "2026-11-17T09:55:00Z", "Deep analysis: running · 5 min ago"],
    ["waiting", "the source asked us to wait", "2026-11-17T08:00:00Z", "Deep analysis: waiting · 2 h ago"],
    ["done", null, "2026-11-17T09:59:30Z", "Deep analysis: done · just now"],
    ["failed", "the run stopped", "2026-11-17T07:00:00Z", "Deep analysis: failed · 3 h ago"],
    ["cancelled", null, "2026-11-17T09:40:00Z", "Deep analysis: cancelled · 20 min ago"],
  ];
  for (const [state, reason, at, line] of states) {
    const f = fixture(), writer = openRecord({ home: f.home, isNetwork: () => false });
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(f.projectId, "learning.deep.skipped", "2026-11-17T09:00:00Z");
    const finished = state === "running" || state === "waiting" ? null : at;
    writer.db.prepare("INSERT INTO jobs(id,project_id,kind,state,reason,created_at,updated_at,finished_at) VALUES('learn',?,'learn-deeper',?,?,?,?,?)")
      .run(f.projectId, state, reason, "2026-11-17T06:00:00Z", at, finished);
    writer.close();
    const view = readStatus(f.options);
    expect(view.deepAnalysis).toBe(line);
    expect(formatStatus(view, { now })).toContain(line);
    expect(formatStatus(view, { now })).not.toContain("Deep analysis: skipped");
  }

  const broken = fixture(), brokenWriter = openRecord({ home: broken.home, isNetwork: () => false });
  brokenWriter.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(broken.projectId, "learning.deep.skipped", "2026-11-17T09:00:00Z");
  brokenWriter.db.exec("ALTER TABLE jobs RENAME TO jobs_hidden");
  brokenWriter.close();
  expect(readStatus(broken.options).deepAnalysis).toBeUndefined();
  expect(formatStatus(readStatus(broken.options), { now })).not.toContain("Deep analysis");
});

it("D6: mex doctor names open hook questions and the command that answers them", () => {
  const f = fixture();
  const view = readStatus(f.options);
  const base = statusProblems(view);
  expect(statusProblems({ ...view, hookQuestions: 1 })).toEqual([...base, "1 hook problem needs you: run mex doctor hooks"]);
  expect(statusProblems({ ...view, hookQuestions: 2 })).toContain("2 hook problems need you: run mex doctor hooks");
});
