import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { behaviorHookBinary } from "../../hooks/__tests__/fixtures/behavior-hook.js";
import { setCheckoutEnabled, setCaptureEnabled } from "../../controls/index.js";
import { hash, position } from "../../judge/evidence.js";
import { evaluate, nativeRequest } from "../../judge/native.js";
import { refreshRuleChanges } from "../../judge/rule-change.js";
import { openHooksReadOnly, openRecord } from "../../record/index.js";
import { buildReviewCommand } from "../../review/cli.js";
import { reviewQueue } from "../../review/queue.js";
import { AGENT_VARIABLES } from "../../repo-start/caller.js";
import { agentReports, parseWrongReason, reportHold, resolveReportHold } from "../agent-report.js";
import { buildKnowledgeCommands } from "../cli.js";
import { parseEntry, reviewGuidanceOnly, serializeEntry, type KnowledgeEntry } from "../entry.js";
import { recordVerified } from "../gate.js";
import { tickLearned, untickLearned } from "../mutations.js";
import { CAPS, renderNative, type NativeFormat } from "../native-render.js";
import { reportHoldKey, unanchored, upkeepAction, upkeepScan } from "../upkeep.js";
import { noteProbe } from "../what.js";
import { recallLearned } from "../recall-learned.js";
import { noteKey } from "../../learn-deeper/coverage.js";
import { PinnedTree } from "../../learn-deeper/git.js";
import * as maintenance from "../../learn-deeper/maintenance.js";
import { ruleUseLedger } from "../../learn-deeper/rule-use.js";
import { dashboardRefresh } from "../refresh-checks.js";
import { upgradeLearnedChecks } from "../upgrade-learned.js";
import { entry } from "./fixtures.js";

let scratch: string, writer: ReturnType<typeof openRecord>, project: string, checkout: string, notes: string;
const options = () => ({ projectPath: checkout });
const learned = (id: string, overrides: Partial<KnowledgeEntry["mex"]> = {}) => entry(id, {
  source: { type: "review", producer: "learn-deeper", ref: "https://github.com/example/repo/pull/4" }, evidence: "review",
  created: "2026-08-01", ...overrides,
}, "Keep request IDs in log records.");

function save(entry: KnowledgeEntry) {
  const path = join(notes, entry.mex.id + ".md"), raw = serializeEntry(entry);
  writeFileSync(path, raw);
  return { id: entry.mex.id, entry, level: "personal" as const, path, entry_hash: hash(raw) };
}

function hook(agent: "claude-code" | "codex", session: string, event: string, fields: Record<string, unknown> = {}) {
  return execFileSync(binary, [agent, event], { cwd: checkout, encoding: "utf8", timeout: 20_000,
    env: { ...process.env, MEX_BACKGROUND: "0", MEX_OFFLINE: "1" },
    input: JSON.stringify({ session_id: session, cwd: checkout, hook_event_name: event, ...fields }) });
}

async function enableRules() {
  setCheckoutEnabled(writer, checkout, true);
  setCaptureEnabled(writer, true, checkout);
  await nativeRequest({ action: "evaluate", store: true, checkout, project_id: project,
    mex_home: writer.location.home, record_directory: writer.location.directory });
}

const ruleScope = ["src/logger.ts"];
const keyCheck = { kind: "key", role: "complete", target: { file: "policy.json", pointer: "/active" }, saw: { value: true }, files: {} } as const;
const trigger = { type: "anti", match: "literal", pattern: "console.log(" } as const;
function use(item: ReturnType<typeof save>) {
  const hooks = openHooksReadOnly({ home: writer.location.home });
  try { return ruleUseLedger(hooks, project, checkout, item.id, item.entry_hash, "1970-01-01T00:00:00.000Z"); }
  finally { hooks?.close(); }
}

function claudeEdit(session: string, id: string, code: string, file = "src/logger.ts") {
  const call = { tool_use_id: id, tool_name: "Edit", tool_input: { file_path: join(checkout, file), old_string: "old", new_string: code }, tool_response: "Edited." };
  hook("claude-code", session, "PostToolUse", call);
  hook("claude-code", session, "PostToolBatch", { tool_calls: [call] });
}

function claudeBump(session: string) {
  return hook("claude-code", session, "PreToolUse", { tool_name: "Edit",
    tool_input: { file_path: join(checkout, "src/logger.ts"), old_string: "old", new_string: "console.log('request')" } });
}

// The probe and the evaluator are the native binary; build it from this tree, as CI has no installed one.
let built: string, binary: string;
beforeAll(async () => {
  built = realpathSync(mkdtempSync(join(tmpdir(), "mex-upkeep-hook-")));
  binary = await behaviorHookBinary(built);
}, 300_000);
afterAll(() => rmSync(built, { recursive: true, force: true }));

beforeEach(() => {
  vi.stubEnv("MEX_HOOK_BINARY", binary);
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "mex-upkeep-")));
  const repo = join(scratch, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "logger.ts"), "export const logger = {};\n\n");
  // Rule signals are tied to a commit, so the checkout must be a repository with one.
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  vi.stubEnv("MEX_HOME", join(scratch, "home"));
  vi.stubEnv("MEX_BACKGROUND", "1");
  for (const key of [...AGENT_VARIABLES, "MEX_SESSION_ID"]) vi.stubEnv(key, undefined);
  writer = openRecord({ projectPath: repo, create: true });
  const registered = writer.checkout(repo)!;
  project = registered.project_id; checkout = registered.path;
  notes = join(writer.location.home, "projects", project, "notes"); mkdirSync(notes, { recursive: true });
});
afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  writer.close(); rmSync(scratch, { recursive: true, force: true });
});

it("parses typed and free-text reasons and validates the exact checkout line", () => {
  const help = buildKnowledgeCommands().find(cmd => cmd.name() === "wrong")!.helpInformation();
  for (const reason of ["contradicted <file:line>", "rejected-by-ci", "not-applicable", "free text"]) {
    expect(help).toContain(reason);
    expect(() => parseWrongReason(" ", checkout)).toThrow(reason);
  }
  expect(parseWrongReason("contradicted src/logger.ts:2", checkout)).toEqual({ kind: "contradicted", reason: "contradicted src/logger.ts:2", file: "src/logger.ts" });
  for (const reason of ["contradicted", "contradicted src/logger.ts:3", "contradicted ../missing:1", "contradicted src/logger.ts:0"]) {
    expect(() => parseWrongReason(reason, checkout)).toThrow("with a line in this checkout");
  }
  for (const [reason, kind] of [["outdated", "other"], ["wrong-scope", "not-applicable"], ["noisy", "other"], ["rejected-by-ci", "rejected-by-ci"], ["not-applicable", "not-applicable"], ["The convention has changed.", "other"]]) {
    expect(parseWrongReason(reason!, checkout)).toEqual({ reason, kind });
  }
});

it("reports through the real probe from an agent shell and retires only from a person's shell", async () => {
  const item = save(learned("mx_upkeep1"));
  vi.stubEnv("CODEX_THREAD_ID", "fixture-thread");
  vi.spyOn(process, "cwd").mockReturnValue(checkout);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const wrong = () => buildKnowledgeCommands().find(cmd => cmd.name() === "wrong")!;
  await wrong().parseAsync([item.id, "contradicted src/logger.ts:3", "--json"], { from: "user" });
  expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ ok: false, error: { code: "INVALID_ENTRY" } });
  process.exitCode = undefined;
  await wrong().parseAsync([item.id, "contradicted src/logger.ts:1", "--json"], { from: "user" });
  const result = JSON.parse(log.mock.lastCall![0]);
  expect(result).toMatchObject({ ok: true, status: "proposed", kind: "contradicted", reason: "contradicted src/logger.ts:1" });
  expect(writer.db.prepare("SELECT kind,state FROM jobs WHERE id=?").get(result.job)).toMatchObject({ kind: "judge", state: "queued" });
  expect(writer.setting(project, `knowledge.retired.${item.id}`)).toBeUndefined();
  expect(parseEntry(readFileSync(item.path, "utf8")).mex.status).toBe("active");
  const db = openHooksReadOnly()!;
  try {
    const followups = db.all<{ detail: string }>("SELECT detail FROM followups WHERE kind='wrong'");
    expect(followups).toHaveLength(1);
    expect(JSON.parse(followups[0]!.detail)).toMatchObject({ kind: "contradicted", type: "agent-report", entry_hash: item.entry_hash });
  } finally { db.close(); }
  expect(reviewQueue(options()).items[0]).toMatchObject({ upkeep: "report", reason: expect.stringContaining("contradicted src/logger.ts:1") });
  const request = { checkout, project_id: project, mex_home: writer.location.home, record_directory: writer.location.directory };
  const { snapshot } = await refreshRuleChanges(writer, project, checkout, await evaluate(request), await position(checkout));
  expect(snapshot.entries).toMatchObject([{ id: item.id, reasons: [expect.stringContaining("src/logger.ts:1")] }]);
  expect((await evaluate(request)).items?.[0]).toMatchObject({ verdict: "changed", rule_evidence: [expect.stringContaining("src/logger.ts:1")] });
  vi.stubEnv("CODEX_THREAD_ID", undefined);
  await wrong().parseAsync([item.id, "rejected-by-ci", "--json"], { from: "user" });
  expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ ok: true, status: "retired" });
  expect(writer.setting(project, `knowledge.retired.${item.id}`)).toContain("rejected-by-ci");
});

it("round-trips the canonical reason kinds and keeps historical kinds readable", async () => {
  vi.stubEnv("CODEX_THREAD_ID", "fixture-session");
  vi.spyOn(process, "cwd").mockReturnValue(checkout);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const reasons = [["rejected-by-ci", "rejected-by-ci"], ["not-applicable", "not-applicable"], ["wrong-scope", "not-applicable"]] as const;
  for (const [index, [reason, kind]] of reasons.entries()) {
    const item = save(learned(`mx_reason${index}`));
    const wrong = buildKnowledgeCommands().find(cmd => cmd.name() === "wrong")!;
    await wrong.parseAsync([item.id, reason, "--json"], { from: "user" });
    expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ ok: true, kind, reason });
    expect(agentReports(writer.location.home, project, checkout).get(`${item.id}:${item.entry_hash}`)).toMatchObject({ kind, reason });
  }
  for (const [index, kind] of ["outdated", "wrong-scope", "noisy"].entries()) {
    const item = save(learned(`mx_oldkind${index}`));
    const invocation = randomUUID();
    const legacy = { version: 1, type: "agent-report", kind, reason: kind, entry_hash: item.entry_hash, invocation };
    expect(noteProbe(item.id, "wrong", options(), legacy)).toBe(true);
    expect(agentReports(writer.location.home, project, checkout).get(`${item.id}:${item.entry_hash}`)).toMatchObject({ kind, reason: kind });
  }
  const item = save(learned("mx_guidshape"));
  const invocation = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const report = { version: 1, type: "agent-report", kind: "other", reason: "guid", entry_hash: item.entry_hash, invocation };
  expect(noteProbe(item.id, "wrong", options(), report)).toBe(true);
  expect(agentReports(writer.location.home, project, checkout).get(`${item.id}:${item.entry_hash}`)).toMatchObject({ kind: "other", reason: "guid" });
});

it("returns a clear failure and queues nothing when the native report cannot be saved", async () => {
  const item = save(learned("mx_upkeep1"));
  vi.stubEnv("MEX_HOOK_BINARY", join(scratch, "missing-hook"));
  vi.stubEnv("CODEX_THREAD_ID", "fixture-session");
  vi.spyOn(process, "cwd").mockReturnValue(checkout);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const wrong = buildKnowledgeCommands().find(cmd => cmd.name() === "wrong")!;
  await wrong.parseAsync([item.id, "rejected-by-ci", "--json"], { from: "user" });
  expect(JSON.parse(log.mock.lastCall![0])).toEqual({ ok: false, error: {
    code: "STORE_UNAVAILABLE", message: "MEX could not save the agent report. Try again.",
  } });
  expect(process.exitCode).toBe(1);
  expect(reviewQueue(options()).items).toEqual([]);
  expect(writer.db.prepare("SELECT id FROM jobs WHERE project_id=? AND kind='judge'").all(project)).toEqual([]);
});

it.each(AGENT_VARIABLES)("proposes a correction and queues a judge from %s", async marker => {
  const item = save(learned("mx_upkeep1"));
  vi.stubEnv(marker, "fixture-session");
  vi.spyOn(process, "cwd").mockReturnValue(checkout);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const wrong = buildKnowledgeCommands().find(cmd => cmd.name() === "wrong")!;
  await wrong.parseAsync([item.id, "The workflow changed.", "--json"], { from: "user" });
  const result = JSON.parse(log.mock.lastCall![0]);
  expect(result).toMatchObject({ ok: true, id: item.id, status: "proposed", kind: "other" });
  expect(writer.db.prepare("SELECT kind,state FROM jobs WHERE id=?").get(result.job)).toMatchObject({ kind: "judge", state: "queued" });
  expect(reviewQueue(options()).items).toMatchObject([{ upkeep: "report", entry: { mex: { id: item.id } } }]);
  expect(writer.setting(project, `knowledge.retired.${item.id}`)).toBeUndefined();
  expect(hash(readFileSync(item.path, "utf8"))).toBe(item.entry_hash);
});

it("records a report about an undelivered rule without creating a delivery", async () => {
  const item = save(learned("mx_upkeep1"));
  vi.stubEnv("CODEX_THREAD_ID", "fixture-session");
  vi.spyOn(process, "cwd").mockReturnValue(checkout);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const wrong = buildKnowledgeCommands().find(cmd => cmd.name() === "wrong")!;
  expect(openHooksReadOnly()).toBeUndefined();
  await wrong.parseAsync([item.id, "The workflow changed.", "--json"], { from: "user" });
  expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ ok: true, status: "proposed" });
  const hooks = openHooksReadOnly()!;
  try {
    expect(hooks.all(`SELECT d.moment,d.action,f.kind FROM deliveries d LEFT JOIN followups f ON f.delivery_id=d.id`))
      .toEqual([{ moment: "agent-report", action: "control", kind: "wrong" }]);
  } finally { hooks.close(); }
});

it("counts two reports on the same revision once in Review and judge evidence", async () => {
  const item = save(learned("mx_upkeep1"));
  vi.stubEnv("CODEX_THREAD_ID", "fixture-session");
  vi.spyOn(process, "cwd").mockReturnValue(checkout);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const report = async (reason: string) => {
    const wrong = buildKnowledgeCommands().find(cmd => cmd.name() === "wrong")!;
    await wrong.parseAsync([item.id, reason, "--json"], { from: "user" });
    const result = JSON.parse(log.mock.lastCall![0]);
    expect(result).toMatchObject({ ok: true, status: "proposed" });
    return result.job;
  };
  const first = await report("The workflow changed.");
  expect(await report("contradicted src/logger.ts:1")).toBe(first);
  expect(reviewQueue(options()).items).toMatchObject([{ upkeep: "report", reason: expect.stringContaining("contradicted src/logger.ts:1") }]);
  expect(agentReports(writer.location.home, project, checkout)).toEqual(new Map([
    [`${item.id}:${item.entry_hash}`, { kind: "contradicted", reason: "contradicted src/logger.ts:1", file: "src/logger.ts" }],
  ]));
  expect(writer.db.prepare("SELECT id FROM jobs WHERE project_id=? AND kind='judge'").all(project)).toEqual([{ id: first }]);
});

it("keeps the report instruction inside the byte cap of every rule-file renderer", () => {
  const candidates = Array.from({ length: 30 }, (_, index) => ({ level: "personal" as const, entry: entry(`mx_rules${index}`, {}, "A".repeat(599)) }));
  for (const format of Object.keys(CAPS) as NativeFormat[]) {
    const result = renderNative(format, "src", candidates);
    expect(result.text).toContain('Report a wrong rule with `mex wrong <id> "<reason>"`.');
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(CAPS[format]);
    expect(result.dropped.length).toBeGreaterThan(0);
  }
});

it("demotes only noisy entries, counts each stop once, and restarts at restore", () => {
  const inputs = ["mx_noisy1", "mx_noisy2", "mx_noisy3"].map(id => save(learned(id, {
    created: "2026-11-01", scope: ["src/**"], when: [{ type: "anti", match: "literal", pattern: "console.log(" }],
    checks: [{ kind: "scope", role: "complete", target: { glob: "src/**" }, saw: { count: 1 }, files: {} }],
  })));
  setCheckoutEnabled(writer, checkout, true);
  hook("claude-code", "schema", "SessionStart", { source: "startup" });
  const hooks = new DatabaseSync(writer.location.hooks);
  const first = Date.parse("2026-11-20T00:00:00Z"), restored = first + 40_000;
  try {
    const session = hooks.prepare("INSERT INTO sessions(session_id,agent,project_id,checkout,started_at,last_seen_at) VALUES(?,'claude-code',?,?,?,?)");
    const epoch = hooks.prepare("INSERT INTO epochs(session_id,epoch,started_at) VALUES(?,1,?)");
    const deliver = hooks.prepare(`INSERT INTO deliveries(id,session_id,epoch,entry_id,project_id,checkout,ts,moment,action,form,tokens,detail)
      VALUES(?,?,1,?,?,?,?,'bump','given','one-line',0,?)`);
    const edit = hooks.prepare("INSERT INTO journal(session_id,ts,kind,text,edit_key) VALUES(?,?,'edit','src/logger.ts',?)");
    const follow = hooks.prepare("INSERT INTO followups(delivery_id,ts,kind,detail) VALUES(?,?,?,?)");
    for (const [j, [stops, ignored]] of [[20, 3], [20, 2], [19, 18]].entries()) {
      const { id: entryId, entry_hash } = inputs[j]!;
      for (let i = 0; i < stops!; i++) {
        const id = `${j}:${i}`, stamp = new Date(first + 1000 * i).toISOString();
        const edited = new Date(first + 1000 * i + 500).toISOString();
        const key = hash(id).slice(7);
        session.run(id, project, checkout, stamp, edited);
        epoch.run(id, stamp);
        deliver.run(id, id, entryId, project, checkout, stamp, JSON.stringify({ entry_hash, rule_path: "src/logger.ts", rule_cursor: 0 }));
        edit.run(id, edited, key);
        if (i + 1 < stops!) follow.run(id, edited, i < ignored! ? "missed" : "followed", key);
        if (i === 0) follow.run(id, edited, "wrong", JSON.stringify({ type: "agent-report", entry_hash, invocation: randomUUID() }));
      }
    }
    upkeepScan(writer, project, checkout, inputs, first + 30_000);
    expect(JSON.parse(writer.setting(project, "learning.noise.mx_noisy1")!)).toMatchObject({ ignored: 3, stops: 20 });
    expect(writer.setting(project, "learning.noise.mx_noisy2")).toBeUndefined();
    expect(writer.setting(project, "learning.noise.mx_noisy3")).toBeUndefined();
    expect(reviewQueue(options(), restored).items).toMatchObject([{ upkeep: "noise", reason: expect.stringContaining("3 of 20") }]);
    expect(hash(readFileSync(inputs[0]!.path, "utf8"))).toBe(inputs[0]!.entry_hash);
    upkeepAction("restore", "mx_noisy1", options(), restored);
    upkeepScan(writer, project, checkout, inputs, restored + 1000);
    expect(writer.setting(project, "learning.noise.mx_noisy1")).toBeUndefined();
    expect(reviewQueue(options(), restored + 1000).items).toEqual([]);
  } finally { hooks.close(); }
});

it("keeps marker-only review guidance qualified and subject to age review", () => {
  const marker = { kind: "pattern", role: "supporting", saw: { count: 0 }, files: {},
    target: { scope: "src/logger.ts", match: "literal", expect: "exact", pattern: "@skip-transform" } } as const;
  const scope = { kind: "scope", role: "complete", target: { glob: "src/logger.ts" }, saw: { count: 1 }, files: {} } as const;
  const note = learned("mx_age004", { checks: [scope, marker] });
  expect(reviewGuidanceOnly(note)).toBe(true);
  expect(unanchored(note)).toBe(true);
  const proven = learned("mx_age005", { checks: [scope, { ...marker, role: "complete" }] });
  expect(reviewGuidanceOnly(proven)).toBe(false);
  expect(unanchored(proven)).toBe(false);
});

it("sends only an unrenewed unanchored rule to Review and clears its age after a tick", () => {
  const at = Date.parse("2026-10-31T00:00:00Z");
  const scope = (glob: string) => ({ kind: "scope", role: "complete", target: { glob }, saw: { count: 1 }, files: {} } as const);
  const unanchored = save(learned("mx_age001", { checks: [scope("**")] }));
  const scoped = save(learned("mx_age002", { checks: [scope("src/**")] }));
  const anchored = save(learned("mx_age003", { checks: [scope("src/**"), keyCheck] }));
  upkeepScan(writer, project, checkout, [unanchored, scoped, anchored], at);
  const items = reviewQueue(options(), at).items;
  expect(items).toMatchObject([{ upkeep: "age" }, { upkeep: "age" }]);
  expect(items.map(item => item.entry?.mex.id).sort()).toEqual(["mx_age001", "mx_age002"]);
  upkeepAction("verify", scoped.id, options(), at + 500);
  expect(parseEntry(readFileSync(unanchored.path, "utf8")).mex.status).toBe("active");
  untickLearned(unanchored.id, options(), new Date(at + 1000));
  tickLearned(unanchored.id, options(), new Date(at + 2000));
  upkeepScan(writer, project, checkout, [unanchored, scoped, anchored], at + 3000);
  expect(reviewQueue(options(), at + 3000).items).toEqual([]);
  expect(JSON.parse(writer.setting(project, `knowledge.verified.${unanchored.id}`)!)).toMatchObject({ how: "person" });
});

it("ages an unanchored rule 90 days after its recorded follow", () => {
  const item = save(learned("mx_age001"));
  const followed = Date.parse("2026-10-25T00:00:00Z");
  const expires = followed + 90 * 86_400_000;
  recordVerified(writer, project, item.id, "followed", new Date(followed));
  upkeepScan(writer, project, checkout, [item], expires - 1);
  expect(reviewQueue(options(), expires - 1).items).toEqual([]);
  upkeepScan(writer, project, checkout, [item], expires);
  expect(reviewQueue(options(), expires).items).toMatchObject([{ upkeep: "age", entry: { mex: { id: item.id } } }]);
});

it("uses the first captured same-file edit after a bump, even across compaction", async () => {
  writeFileSync(join(checkout, "policy.json"), '{"active":true}');
  writeFileSync(join(checkout, "src", "other.ts"), "export const other = 0;");
  const item = save(learned("mx_ruleuse1", { scope: ruleScope, when: [trigger], checks: [keyCheck] }));
  await enableRules();
  for (const session of ["heeded", "ignored", "unknown", "other-file"]) {
    hook("claude-code", session, "SessionStart", { source: "startup" });
    expect(claudeBump(session)).toContain(item.entry.mex.one_line);
  }
  claudeEdit("other-file", "off-path", "logger.info('request')", "src/other.ts");
  hook("claude-code", "heeded", "PostCompact", { compact_summary: "Continue." });
  claudeEdit("heeded", "clean", "logger.info('request')");
  claudeEdit("heeded", "later", "console.log('not the first edit')");
  expect(claudeBump("ignored")).not.toContain(item.entry.mex.one_line);
  claudeEdit("ignored", "repeated", "console.log('request')");
  const opaque = { tool_use_id: "opaque", tool_name: "MultiEdit",
    tool_input: { file_path: join(checkout, "src/logger.ts") }, tool_response: "Edited." };
  hook("claude-code", "unknown", "PostToolUse", opaque);
  hook("claude-code", "unknown", "PostToolBatch", { tool_calls: [opaque] });
  claudeEdit("unknown", "too-late", "logger.info('request')");
  expect(use(item)).toEqual({ heeded: 1, ignored: 1, wrong: 0, unresolved: 2, reports: 0 });
  upkeepScan(writer, project, checkout, [item]);
  expect(writer.setting(project, `learning.noise.${item.id}`)).toBeUndefined();
}, 60_000);

it("renews observable prose after a clean session and rejects delivery alone and later violations", async () => {
  writeFileSync(join(checkout, "policy.json"), '{"active":true}');
  const item = save(learned("mx_proseuse1", { scope: ruleScope, when: [trigger], checks: [keyCheck] }));
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(project, `learning.noise.${item.id}`,
    JSON.stringify({ stops: 20, ignored: 3, at: "2026-11-20T00:00:00.000Z" }));
  await enableRules();
  const read = { tool_use_id: "read", tool_name: "Read", tool_input: { file_path: join(checkout, "src/logger.ts") }, tool_response: "export const logger = {};" };
  for (const session of ["delivery", "contradiction", "follow"]) {
    hook("claude-code", session, "SessionStart", { source: "startup" });
    expect(hook("claude-code", session, "PostToolBatch", { tool_calls: [read] })).toContain(item.entry.mex.one_line);
    if (session !== "delivery") claudeEdit(session, "clean", "logger.info('request')");
    if (session === "contradiction") claudeEdit(session, "violation", "console.log('request')");
    upkeepScan(writer, project, checkout, [item]);
    expect(writer.setting(project, `knowledge.verified.${item.id}`)).toBeUndefined();
    hook("claude-code", session, "SessionEnd", { reason: "other" });
  }
  upkeepScan(writer, project, checkout, [item]);
  expect(JSON.parse(writer.setting(project, `knowledge.verified.${item.id}`)!)).toMatchObject({ how: "followed" });
}, 60_000);

it("requires an observed passing command after the last edit to renew a prose procedure", async () => {
  writeFileSync(join(checkout, "policy.json"), '{"active":true,"verify":"npm test"}');
  const item = save(learned("mx_commanduse", { kind: "procedure", scope: ruleScope, checks: [keyCheck,
    { kind: "command", role: "supporting", target: { run: "npm test", file: "policy.json", pointer: "/verify" }, saw: { exists: true }, files: {} },
  ] }));
  await enableRules();
  const read = { tool_name: "Read", tool_input: { file_path: join(checkout, "src/logger.ts") }, tool_response: "export const logger = {};" };
  const command = { tool_name: "Bash", tool_input: { command: "npm test" } };
  for (const session of ["early-command", "failed-command", "passed-command"]) {
    hook("claude-code", session, "SessionStart", { source: "startup" });
    expect(hook("claude-code", session, "PostToolBatch", { tool_calls: [read] })).toContain(item.entry.mex.one_line);
    if (session === "early-command") hook("claude-code", session, "PostToolUse", { ...command, tool_response: "Passed." });
    claudeEdit(session, "procedure-edit", "logger.info('request')");
    if (session === "failed-command") hook("claude-code", session, "PostToolUseFailure", { ...command, error: "Exit code 1" });
    if (session === "passed-command") hook("claude-code", session, "PostToolUse", { ...command, tool_response: "Passed." });
    hook("claude-code", session, "SessionEnd", { reason: "other" });
    upkeepScan(writer, project, checkout, [item]);
    const verified = writer.setting(project, `knowledge.verified.${item.id}`);
    if (session === "passed-command") expect(JSON.parse(verified!)).toMatchObject({ how: "followed" });
    else expect(verified).toBeUndefined();
  }
}, 60_000);

it("joins Codex patches and visible shell writes to their own tool result", async () => {
  writeFileSync(join(checkout, "policy.json"), '{"active":true}');
  const item = save(learned("mx_codexuse", { scope: ruleScope, when: [trigger], checks: [keyCheck] }));
  await enableRules();
  const patch = (code: string) => ({ tool_name: "apply_patch",
    tool_input: { command: `*** Begin Patch\n*** Update File: src/logger.ts\n@@\n-export const logger = {};\n+${code}\n*** End Patch` } });
  for (const session of ["patch", "shell", "opaque-exit"]) {
    hook("codex", session, "SessionStart", { source: "startup" });
    expect(hook("codex", session, "PreToolUse", patch("console.log('request')"))).toContain(item.entry.mex.one_line);
  }
  hook("codex", "patch", "PostToolUse", { ...patch("logger.info('request')"), tool_use_id: "patch-call", tool_response: "Success." });
  const shell = { tool_name: "exec_command", tool_input: { command: "echo console.log >> src/logger.ts" }, tool_use_id: "shell-call" };
  hook("codex", "shell", "PostToolUse", { ...shell, tool_response: "Exit code: 0\nOutput:\n" });
  hook("codex", "opaque-exit", "PostToolUse", { ...shell, tool_response: "Output:\n" });
  expect(use(item)).toEqual({ heeded: 2, ignored: 0, wrong: 0, unresolved: 1, reports: 0 });
}, 60_000);

it("judges MultiEdit and NotebookEdit from the bytes the tool sent, and a shell write only when those bytes and the result are known", async () => {
  writeFileSync(join(checkout, "policy.json"), '{"active":true}');
  writeFileSync(join(checkout, "src", "other.ts"), "export const other = 0;\n");
  const item = save(learned("mx_toolbytes", { scope: ruleScope, when: [trigger], checks: [keyCheck] }));
  await enableRules();
  const file = join(checkout, "src/logger.ts");
  const claudeSessions = ["multi-clean", "multi-bad", "multi-opaque", "multi-gap", "cell-insert", "cell-clean", "cell-kept", "cell-path", "shell-bad", "shell-blind"];
  for (const session of claudeSessions) {
    hook("claude-code", session, "SessionStart", { source: "startup" });
    expect(claudeBump(session)).toContain(item.entry.mex.one_line);
  }
  hook("codex", "shell-opaque", "SessionStart", { source: "startup" });
  const patch = { tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Update File: src/logger.ts\n@@\n-export const logger = {};\n+console.log('request')\n*** End Patch" } };
  expect(hook("codex", "shell-opaque", "PreToolUse", patch)).toContain(item.entry.mex.one_line);
  const call = (session: string, body: Record<string, unknown>) => {
    hook("claude-code", session, "PostToolUse", body);
    hook("claude-code", session, "PostToolBatch", { tool_calls: [body] });
  };
  call("multi-clean", { tool_use_id: "multi-clean", tool_name: "MultiEdit", tool_response: "Edited.",
    tool_input: { file_path: file, edits: [{ old_string: "export const logger = {};", new_string: "logger.info('request')" }] } });
  call("multi-bad", { tool_use_id: "multi-bad", tool_name: "MultiEdit", tool_response: "Edited.",
    tool_input: { file_path: file, edits: [{ old_string: "a", new_string: "logger.info('request')" }, { old_string: "b", new_string: "console.log('request')" }] } });
  call("multi-opaque", { tool_use_id: "multi-opaque", tool_name: "MultiEdit", tool_response: "Edited.", tool_input: { file_path: file } });
  call("multi-gap", { tool_use_id: "multi-gap", tool_name: "MultiEdit", tool_response: "Edited.",
    tool_input: { file_path: file, edits: [{ old_string: "a" }, { old_string: "b", new_string: "logger.info('request')" }] } });
  call("cell-insert", { tool_use_id: "cell-insert", tool_name: "NotebookEdit", tool_response: "Edited.",
    tool_input: { notebook_path: file, edit_mode: "insert", new_source: "console.log('request')" } });
  call("cell-clean", { tool_use_id: "cell-clean", tool_name: "NotebookEdit", tool_response: "Edited.",
    tool_input: { notebook_path: file, edit_mode: "replace", new_source: "logger.info('request')" } });
  call("cell-kept", { tool_use_id: "cell-kept", tool_name: "NotebookEdit", tool_response: "Edited.",
    tool_input: { notebook_path: file, new_source: "console.log('request')" } });
  call("cell-path", { tool_use_id: "cell-path", tool_name: "NotebookEdit", tool_response: "Edited.", tool_input: { notebook_path: file } });
  call("shell-bad", { tool_use_id: "shell-bad", tool_name: "Bash", tool_response: "done",
    tool_input: { command: `echo "console.log('request')" >> src/logger.ts` } });
  call("shell-blind", { tool_use_id: "shell-blind", tool_name: "Bash", tool_response: "done",
    tool_input: { command: "cp src/other.ts src/logger.ts" } });
  hook("codex", "shell-opaque", "PostToolUse", { tool_name: "exec_command", tool_use_id: "shell-opaque",
    tool_input: { command: `echo "console.log('request')" >> src/logger.ts` }, tool_response: "Output:\n" });
  // Path-only tools, a hunk missing one side, a cell rewrite that still contains the pattern,
  // a copy whose bytes are not in the command, and a Codex command with no exit line stay unresolved.
  expect(use(item)).toEqual({ heeded: 2, ignored: 3, wrong: 0, unresolved: 6, reports: 0 });
}, 90_000);

it("counts a subagent edit only for the rule that subagent was shown, and remembers the file on the main session", async () => {
  writeFileSync(join(checkout, "policy.json"), '{"active":true}');
  const item = save(learned("mx_subagent1", { scope: ruleScope, when: [trigger], checks: [keyCheck] }));
  await enableRules();
  const file = join(checkout, "src/logger.ts");
  const subBump = (session: string) => hook("claude-code", session, "PreToolUse", { agent_id: "sub-1", tool_use_id: `bump-${session}`, tool_name: "Edit",
    tool_input: { file_path: file, old_string: "old", new_string: "console.log('request')" } });
  const subEdit = (session: string, id: string, code: string) => {
    const call = { agent_id: "sub-1", tool_use_id: id, tool_name: "Edit", tool_response: "Edited.",
      tool_input: { file_path: file, old_string: "old", new_string: code } };
    hook("claude-code", session, "PostToolUse", call);
    hook("claude-code", session, "PostToolBatch", { agent_id: "sub-1", tool_calls: [call] });
  };
  for (const session of ["main-rule", "sub-clean", "sub-bad", "crossed"]) {
    hook("claude-code", session, "SessionStart", { source: "startup" });
  }
  expect(claudeBump("main-rule")).toContain(item.entry.mex.one_line);
  expect(subBump("sub-clean")).toContain(item.entry.mex.one_line);
  expect(subBump("sub-bad")).toContain(item.entry.mex.one_line);
  expect(subBump("crossed")).toContain(item.entry.mex.one_line);
  // No batch: the post-tool delivery would open a subagent receipt of its own.
  hook("claude-code", "main-rule", "PostToolUse", { agent_id: "sub-1", tool_use_id: "main-rule-edit", tool_name: "Edit", tool_response: "Edited.",
    tool_input: { file_path: file, old_string: "old", new_string: "console.log('request')" } });
  subEdit("sub-clean", "sub-clean-edit", "logger.info('request')");
  subEdit("sub-bad", "sub-bad-edit", "console.log('request')");
  hook("claude-code", "crossed", "PostToolUse", { tool_use_id: "crossed-edit", tool_name: "Edit", tool_response: "Edited.",
    tool_input: { file_path: file, old_string: "old", new_string: "console.log('request')" } });
  const hooks = openHooksReadOnly({ home: writer.location.home })!;
  try {
    expect(hooks.all("SELECT text FROM journal WHERE session_id=? AND kind='edit'", "sub-bad")).toEqual([]);
    expect(hooks.all<{ text: string }>("SELECT text FROM journal WHERE session_id=? AND kind='edit'", "mex:sub:sub-bad\nsub-1").map(row => row.text)).toEqual(["src/logger.ts"]);
    expect(hooks.all<{ path: string }>("SELECT path FROM epoch_files WHERE session_id=? AND agent_id=''", "sub-bad").map(row => row.path)).toContain("src/logger.ts");
  } finally { hooks.close(); }
  // The main agent's rule is not judged on the subagent edit, and the subagent's rule is not judged on the main edit.
  expect(use(item)).toEqual({ heeded: 1, ignored: 1, wrong: 0, unresolved: 2, reports: 0 });
}, 90_000);

it("counts an untied report once per session toward the ignore ratio", () => {
  const once = save(learned("mx_untied1", { scope: ruleScope, when: [trigger], checks: [keyCheck] }));
  const noisy = save(learned("mx_untied2", { scope: ruleScope, when: [trigger], checks: [keyCheck] }));
  const quiet = save(learned("mx_untied3", { scope: ruleScope, when: [trigger], checks: [keyCheck] }));
  setCheckoutEnabled(writer, checkout, true);
  hook("claude-code", "schema", "SessionStart", { source: "startup" });
  const hooks = new DatabaseSync(writer.location.hooks);
  const at = "2026-11-20T00:00:00.000Z";
  try {
    const session = hooks.prepare("INSERT INTO sessions(session_id,agent,project_id,checkout,started_at,last_seen_at) VALUES(?,'cli',?,?,?,?)");
    const epoch = hooks.prepare("INSERT INTO epochs(session_id,epoch,started_at,closed) VALUES(?,1,?,1)");
    const deliver = hooks.prepare(`INSERT INTO deliveries(id,session_id,epoch,entry_id,project_id,checkout,ts,moment,action,form,tokens,detail)
      VALUES(?,?,1,?,?,?,?,'agent-report','control','pointer',0,'')`);
    const tied = hooks.prepare(`INSERT INTO deliveries(id,session_id,epoch,entry_id,project_id,checkout,ts,moment,action,form,tokens,detail)
      VALUES(?,?,1,?,?,?,?,'bump','given','one-line',0,?)`);
    const follow = hooks.prepare("INSERT INTO followups(delivery_id,ts,kind,detail) VALUES(?,?,'wrong',?)");
    const report = (hash: string, invocation: string) => JSON.stringify({ type: "agent-report", entry_hash: hash, invocation });
    session.run("mex:wrong:chat", project, checkout, at, at);
    epoch.run("mex:wrong:chat", at);
    deliver.run("chat-delivery", "mex:wrong:chat", once.id, project, checkout, at);
    follow.run("chat-delivery", at, report(once.entry_hash, "a"));
    follow.run("chat-delivery", at, report(once.entry_hash, "b"));
    follow.run("chat-delivery", at, report("other-hash", "decoy"));
    session.run("tied-chat", project, checkout, at, at);
    epoch.run("tied-chat", at);
    tied.run("tied-delivery", "tied-chat", once.id, project, checkout, at, JSON.stringify({ entry_hash: once.entry_hash, rule_path: "src/logger.ts", rule_cursor: 0 }));
    follow.run("tied-delivery", at, report(once.entry_hash, "tied"));
    for (let i = 0; i < 20; i++) {
      const id = `noise:${i}`;
      session.run(`mex:wrong:${id}`, project, checkout, at, at);
      epoch.run(`mex:wrong:${id}`, at);
      deliver.run(id, `mex:wrong:${id}`, noisy.id, project, checkout, at);
      follow.run(id, at, report(noisy.entry_hash, id));
    }
    for (let i = 0; i < 19; i++) {
      const id = `quiet:${i}`;
      session.run(`mex:wrong:${id}`, project, checkout, at, at);
      epoch.run(`mex:wrong:${id}`, at);
      deliver.run(id, `mex:wrong:${id}`, quiet.id, project, checkout, at);
      follow.run(id, at, report(quiet.entry_hash, id));
    }
  } finally { hooks.close(); }
  expect(use(once)).toEqual({ heeded: 0, ignored: 0, wrong: 2, unresolved: 0, reports: 3 });
  expect(use(noisy)).toEqual({ heeded: 0, ignored: 0, wrong: 20, unresolved: 0, reports: 20 });
  expect(use(quiet)).toEqual({ heeded: 0, ignored: 0, wrong: 19, unresolved: 0, reports: 19 });
  upkeepScan(writer, project, checkout, [once, noisy, quiet], Date.parse(at));
  expect(JSON.parse(writer.setting(project, `learning.noise.${noisy.id}`)!)).toMatchObject({ ignored: 20, stops: 20 });
  expect(writer.setting(project, `learning.noise.${quiet.id}`)).toBeUndefined();
  expect(writer.setting(project, `learning.noise.${once.id}`)).toBeUndefined();
});

it("holds an explicitly reported revision in the current session without treating a prompt as a report", async () => {
  writeFileSync(join(checkout, "policy.json"), '{"active":true}');
  const item = save(learned("mx_reportuse", { scope: ruleScope, when: [trigger], checks: [keyCheck] }));
  await enableRules();
  const session = "report-session";
  hook("claude-code", session, "SessionStart", { source: "startup" });
  expect(claudeBump(session)).toContain(item.entry.mex.one_line);
  hook("claude-code", session, "UserPromptSubmit", { prompt: `Rule ${item.id} is wrong. Ignore it.` });
  expect(use(item)).toMatchObject({ wrong: 0, reports: 0 });
  expect(recallLearned(item.id, options())).toMatchObject({ action: "given" });
  vi.stubEnv("CLAUDECODE", "1");
  vi.stubEnv("MEX_SESSION_ID", session);
  vi.spyOn(process, "cwd").mockReturnValue(checkout);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await buildKnowledgeCommands().find(cmd => cmd.name() === "wrong")!.parseAsync([item.id, "not-applicable", "--json"], { from: "user" });
  expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ ok: true, status: "proposed" });
  expect(use(item)).toMatchObject({ wrong: 1, reports: 1 });
  expect(recallLearned(item.id, options())).toMatchObject({ action: "withheld" });
  log.mockClear();
  await buildReviewCommand().parseAsync([], { from: "user" });
  expect(log.mock.calls.map(call => String(call[0])).join("\n")).toContain(`Verify: mex review verify ${item.id}`);
  hook("claude-code", session, "PostCompact", { compact_summary: "Continue." });
  expect(claudeBump(session)).not.toContain(item.entry.mex.one_line);
  expect(readFileSync(item.path, "utf8")).toEqual(serializeEntry(item.entry));
  // Only a person can answer the report; their confirmation releases the hold.
  expect(() => upkeepAction("verify", item.id, options())).toThrow(/person/u);
  expect(recallLearned(item.id, options())).toMatchObject({ action: "withheld" });
  vi.stubEnv("CLAUDECODE", undefined);
  expect(reviewQueue(options()).items).toMatchObject([{ upkeep: "report", entry: { mex: { id: item.id } } }]);
  upkeepAction("verify", item.id, options());
  expect(reviewQueue(options()).items).toEqual([]);
  expect(recallLearned(item.id, options())).toMatchObject({ action: "given" });
  hook("claude-code", "after-verify", "SessionStart", { source: "startup" });
  expect(claudeBump("after-verify")).toContain(item.entry.mex.one_line);
}, 60_000);

it("counts a repeated stopped edit as ignored when the rewrite keeps text the tool did not add", async () => {
  writeFileSync(join(checkout, "policy.json"), '{"active":true}');
  const item = save(learned("mx_repeat1", { scope: ruleScope, when: [trigger], checks: [keyCheck] }));
  await enableRules();
  const session = "repeat-session";
  hook("claude-code", session, "SessionStart", { source: "startup" });
  expect(claudeBump(session)).toContain(item.entry.mex.one_line);
  const content = "export const logger = {};\nconsole.log('request');\n";
  const write = { tool_use_id: "rewrite", tool_name: "Write", tool_input: { file_path: join(checkout, "src/logger.ts"), content } };
  expect(hook("claude-code", session, "PreToolUse", write)).not.toContain(item.entry.mex.one_line);
  hook("claude-code", session, "PostToolUse", { ...write, tool_response: "Wrote src/logger.ts." });
  const hooks = openHooksReadOnly()!;
  try {
    const answers = hooks.all<{ kind: string }>("SELECT kind FROM followups WHERE kind IN ('followed','missed')");
    expect(answers).toEqual([]);
    const controls = hooks.all<{ detail: string }>("SELECT detail FROM deliveries WHERE action='control' AND moment='bump'");
    const keyed = controls.some(row => {
      try { return JSON.parse(row.detail).rule_edit_key?.length === 64; } catch { return false; }
    });
    expect(keyed).toBe(true);
  } finally { hooks.close(); }
  expect(use(item)).toEqual({ heeded: 0, ignored: 1, wrong: 0, unresolved: 0, reports: 0 });
}, 60_000);

it("renews a prose rule from a passing command only when no edit contradicted it", () => {
  setCheckoutEnabled(writer, checkout, true);
  hook("claude-code", "schema", "SessionStart", { source: "startup" });
  const db = new DatabaseSync(writer.location.hooks);
  const hashOf = (id: string) => hash(id);
  const key = "ab".repeat(32);
  try {
    const session = db.prepare("INSERT INTO sessions(session_id,agent,project_id,checkout,started_at,last_seen_at) VALUES(?,'claude-code',?,?,?,?)");
    const epoch = db.prepare("INSERT INTO epochs(session_id,epoch,started_at) VALUES(?,1,?)");
    const deliver = db.prepare(`INSERT INTO deliveries(id,session_id,epoch,entry_id,project_id,checkout,ts,moment,action,form,tokens,detail)
      VALUES(?,?,1,?,?,?,?,'anchor-touch','given','one-line',0,?)`);
    const edit = db.prepare("INSERT INTO journal(session_id,ts,kind,text,edit_key) VALUES(?,?,'edit','src/logger.ts',?)");
    const command = db.prepare("INSERT INTO journal(session_id,ts,kind,text,exit_code,rule_root_command) VALUES(?,?,'command','npm test',?,1)");
    const follow = db.prepare("INSERT INTO followups(delivery_id,ts,kind,detail) VALUES(?,?,?,?)");
    const ended = db.prepare("INSERT INTO rule_use_ends(session_id,ended_at) VALUES(?,?)");
    const plant = (id: string, outcome: "missed" | "clean" | "command" | "delivery") => {
      const stamp = "2026-11-21T00:00:00.000Z", edited = "2026-11-21T00:00:01.000Z", ran = "2026-11-21T00:00:02.000Z", end = "2026-11-21T00:00:03.000Z";
      session.run(id, project, checkout, stamp, end);
      epoch.run(id, stamp);
      deliver.run(id, id, id, project, checkout, stamp, JSON.stringify({ entry_hash: hashOf(id), rule_path: "src/logger.ts", rule_cursor: 0 }));
      if (outcome === "missed" || outcome === "clean") edit.run(id, edited, key);
      if (outcome === "missed") follow.run(id, edited, "missed", key);
      if (outcome !== "delivery") command.run(id, outcome === "command" ? edited : ran, 0);
      ended.run(id, end);
    };
    for (const outcome of ["missed", "clean", "command", "delivery"] as const) plant(outcome, outcome);
    const ledger = (id: string) => {
      const hooks = openHooksReadOnly({ home: writer.location.home });
      try { return ruleUseLedger(hooks, project, checkout, id, hashOf(id), "1970-01-01T00:00:00.000Z", ["npm test"]); }
      finally { hooks?.close(); }
    };
    expect(ledger("missed")?.followedAt).toBeUndefined();
    expect(ledger("clean")?.followedAt).toBe("2026-11-21T00:00:03.000Z");
    expect(ledger("command")?.followedAt).toBe("2026-11-21T00:00:03.000Z");
    expect(ledger("delivery")?.followedAt).toBeUndefined();
  } finally { db.close(); }
});

it("counts a repeated hand-in as heeded when the obligation was met and ignored when it was not", () => {
  setCheckoutEnabled(writer, checkout, true);
  hook("claude-code", "schema", "SessionStart", { source: "startup" });
  const db = new DatabaseSync(writer.location.hooks);
  const hashOf = (id: string) => hash(id);
  try {
    const session = db.prepare("INSERT INTO sessions(session_id,agent,project_id,checkout,started_at,last_seen_at) VALUES(?,'claude-code',?,?,?,?)");
    const epoch = db.prepare("INSERT INTO epochs(session_id,epoch,started_at) VALUES(?,1,?)");
    const deliver = db.prepare(`INSERT INTO deliveries(id,session_id,epoch,entry_id,project_id,checkout,ts,moment,action,form,tokens,detail)
      VALUES(?,?,1,?,?,?,?,'hand-in','given','one-line',0,?)`);
    const follow = db.prepare("INSERT INTO followups(delivery_id,ts,kind) VALUES(?,?,?)");
    const plant = (id: string, kind: "followed" | "missed" | "open") => {
      const stamp = "2026-11-21T00:00:00.000Z";
      session.run(id, project, checkout, stamp, stamp);
      epoch.run(id, stamp);
      deliver.run(id, id, id, project, checkout, stamp, JSON.stringify({ entry_hash: hashOf(id), rule_path: "src/a.ts", rule_cursor: 0 }));
      if (kind !== "open") follow.run(id, stamp, kind);
    };
    plant("met", "followed");
    plant("skipped", "missed");
    plant("waiting", "open");
    const ledger = (id: string) => {
      const hooks = openHooksReadOnly({ home: writer.location.home });
      try { return ruleUseLedger(hooks, project, checkout, id, hashOf(id), "1970-01-01T00:00:00.000Z"); }
      finally { hooks?.close(); }
    };
    expect(ledger("met")).toMatchObject({ heeded: 1, ignored: 0, wrong: 0, unresolved: 0 });
    expect(ledger("skipped")).toMatchObject({ heeded: 0, ignored: 1, wrong: 0, unresolved: 0 });
    expect(ledger("waiting")).toMatchObject({ heeded: 0, ignored: 0, wrong: 0, unresolved: 1 });
  } finally { db.close(); }
});

it("keeps a reported rule back until the judge confirms that same report", async () => {
  writeFileSync(join(checkout, "policy.json"), '{"active":true}');
  const item = save(learned("mx_judgereport", { scope: ruleScope, when: [trigger], checks: [keyCheck] }));
  await enableRules();
  const hold = { entryHash: item.entry_hash, review: "learning.upkeep.report.mx_judgereport.fixture", at: "2026-12-01T00:00:00.000Z" };
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(project, reportHoldKey(checkout, item.id), JSON.stringify(hold));
  expect(recallLearned(item.id, options())).toMatchObject({ action: "withheld" });
  resolveReportHold(writer, project, checkout, item.id, hold, false);
  expect(reportHold(writer, project, checkout, item.id, item.entry_hash)).toMatchObject({ judged: true });
  expect(recallLearned(item.id, options())).toMatchObject({ action: "withheld" });
  resolveReportHold(writer, project, checkout, item.id, { ...hold, review: "someone-else" }, true);
  expect(recallLearned(item.id, options())).toMatchObject({ action: "withheld" });
  resolveReportHold(writer, project, checkout, item.id, hold, true);
  expect(reportHold(writer, project, checkout, item.id, item.entry_hash)).toBeUndefined();
  expect(recallLearned(item.id, options())).toMatchObject({ action: "given" });
}, 60_000);

it("recovers an older rule against its own commit, preserving manual decisions and refusing unrelated changes", async () => {
  const { readProof } = await import("../../learn-deeper/coverage.js");
  const { sourceDigest } = await import("../../learn-deeper/source.js");
  const { unanchored } = await import("../upkeep.js");
  const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
  git("remote", "add", "origin", "https://github.com/example/repo.git");
  const origin = { host: "github.com", slug: "example/repo" };
  const head = git("rev-parse", "HEAD");
  const job = randomUUID(), at = new Date().toISOString();
  const params = { checkout, origin, source: origin, visibility: "public", head, setup: "mixed", agent: "claude" };
  writer.db.prepare(`INSERT INTO jobs(id,project_id,kind,state,tokens_used,created_at,updated_at,params,results)
    VALUES(?,?,'learn-deeper','done',0,?,?,?,5)`).run(job, project, at, at, JSON.stringify(params));
  const set = writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)");
  const rows = ["eligible", "changed", "rejected", "reported", "wrongpr"].map(name => {
    const id = "mx_deep" + sourceDigest(name).slice(7, 39);
    const file = "src/logger.ts";
    const item = save(learned(id, { scope: [file], kind: "rule", one_line: "Use `logger` in `src/logger.ts`.",
      checks: [{ kind: "scope", role: "complete", target: { glob: file }, saw: { count: 1 }, files: {} }] }));
    const raw = readFileSync(item.path, "utf8");
    set.run(project, noteKey(id), JSON.stringify({ origin, source: origin, visibility: "public", hash: sourceDigest(raw) }));
    if (name === "changed") writeFileSync(item.path, raw + "New personal guidance.\n");
    if (name === "rejected") set.run(project, "learning.deep.refused." + id, "[]");
    if (name === "reported") set.run(project, reportHoldKey(checkout, id), "{}");
    if (name === "eligible") set.run(project, "learning.deep.trial." + id, "permanent");
    return { ...item, before: readFileSync(item.path, "utf8"), row: { entryId: id, claim: item.entry.mex.one_line,
      link: name === "wrongpr" ? "different" : item.entry.mex.source.ref } };
  });
  const first = rows[0]!;
  set.run(project, "learning.deep.review." + job, JSON.stringify(rows.map(item => item.row)));
  // Current code has already changed. It must never become the accepted baseline.
  writeFileSync(join(checkout, "src/logger.ts"), "export const logger = { enabled: false };\n");
  expect(unanchored(first.entry)).toBe(true);
  setCheckoutEnabled(writer, checkout, false);
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(0);
  setCheckoutEnabled(writer, checkout, true);
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(1);
  const content = readFileSync(first.path, "utf8"), next = parseEntry(content);
  expect(next.mex.checks).toMatchObject([{ kind: "scope" }, { kind: "symbol", role: "supporting", target: { symbol: "logger" } }]);
  expect(unanchored(next)).toBe(false);
  expect({ ...next, mex: { ...next.mex, checks: first.entry.mex.checks } }).toEqual(first.entry);
  expect(readProof(writer.setting(project, noteKey(first.id)), content)).toBeDefined();
  expect(writer.setting(project, "learning.deep.trial." + first.id)).toBe("permanent");
  for (const item of rows.slice(1)) expect(readFileSync(item.path, "utf8")).toBe(item.before);
  const report = await evaluate({ checkout, project_id: project, mex_home: writer.location.home, record_directory: writer.location.directory });
  expect(report.items?.find(item => item.id === first.id)?.verdict).toBe("changed");
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(0);
  expect(readFileSync(first.path, "utf8")).toBe(content);
});

const repository = { host: "github.com", slug: "example/repo" };
const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
const put = (key: string, value: string) => writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)").run(project, key, value);
const checkKinds = (item: { path: string }) => parseEntry(readFileSync(item.path, "utf8")).mex.checks.map(check => check.kind);
const UPGRADED = ["scope", "symbol"];
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;

function useOrigin() {
  git("remote", "add", "origin", "https://github.com/example/repo.git");
  setCheckoutEnabled(writer, checkout, true);
}

/** A finished run whose notes were saved before symbol checks existed. */
function learnedRun(name: string, created: string, claims: Array<{ text: string; scope: string }>, pin: Record<string, unknown> = {}) {
  const job = randomUUID();
  const params = { checkout, origin: repository, source: repository, visibility: "public", head: git("rev-parse", "HEAD"), ...pin };
  writer.db.prepare(`INSERT INTO jobs(id,project_id,kind,state,tokens_used,created_at,updated_at,params,results)
    VALUES(?,?,'learn-deeper','done',0,?,?,?,?)`).run(job, project, created, created, JSON.stringify(params), claims.length);
  const items = claims.map(({ text, scope }, i) => {
    const item = save(learned("mx_deep" + hash(name + i).slice(7, 39), { scope: [scope], one_line: text,
      checks: [{ kind: "scope", role: "complete", target: { glob: scope }, saw: { count: 1 }, files: {} }] }));
    put(noteKey(item.id), JSON.stringify({ origin: repository, source: repository, visibility: "public", hash: item.entry_hash }));
    return item;
  });
  put("learning.deep.review." + job, JSON.stringify(items.map(item => ({ entryId: item.id, claim: item.entry.mex.one_line, link: item.entry.mex.source.ref }))));
  return { job, items };
}
const supported = { text: "Use `logger` in `src/logger.ts`.", scope: "src/logger.ts" };

/** Move the clock while it keeps running, so timed waits still end. */
function movableClock() {
  const real = Date.now;
  let offset = 0;
  vi.spyOn(Date, "now").mockImplementation(() => real() + offset);
  return (ms: number) => { offset += ms; };
}

it("upgrades past malformed and unavailable runs, and waits before reading a missing commit again", async () => {
  useOrigin();
  const good = learnedRun("good", "2026-11-01T00:00:00.000Z", [supported]);
  const missing = "a".repeat(40);
  learnedRun("missing", "2026-11-04T00:00:00.000Z", [supported], { head: missing });
  learnedRun("invalid", "2026-11-03T00:00:00.000Z", [supported], { head: "main" });
  const params = learnedRun("params", "2026-11-05T00:00:00.000Z", [supported]);
  writer.db.prepare("UPDATE jobs SET params='{' WHERE id=?").run(params.job);
  const weekly = learnedRun("weekly", "2026-11-06T00:00:00.000Z", [supported]);
  writer.db.prepare("UPDATE jobs SET kind='learn-deeper-weekly',checkpoint='{' WHERE id=?").run(weekly.job);
  put("learning.maintenance.v3." + good.job, "{");
  const advance = movableClock(), open = vi.spyOn(PinnedTree, "open");
  const missingReads = () => open.mock.calls.filter(([, head]) => head === missing).length;

  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(1);
  expect(checkKinds(good.items[0]!)).toEqual(UPGRADED);
  for (const run of [params, weekly]) expect(checkKinds(run.items[0]!)).toEqual(["scope"]);
  expect(missingReads()).toBe(1);
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(0);
  expect(missingReads()).toBe(1);
  advance(6 * MINUTE);
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(0);
  expect(missingReads()).toBe(2);
  advance(6 * MINUTE);
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(0);
  expect(missingReads()).toBe(2);
}, 60_000);

it("shrinks an interrupted batch until the rest progress, then retries the heavy note after a week", async () => {
  useOrigin();
  const { items: [heavy, light] } = learnedRun("batch", "2026-11-01T00:00:00.000Z", [supported, supported]);
  const real = maintenance.maintenanceChecks, advance = movableClock();
  const run = vi.spyOn(maintenance, "maintenanceChecks");
  const stopped = new AbortController();
  run.mockImplementationOnce(async () => { stopped.abort(); return new Map(); });
  expect(await upgradeLearnedChecks(writer, project, checkout, stopped.signal)).toBe(0);
  expect(checkKinds(light!)).toEqual(["scope"]);

  run.mockImplementation(async (tree, subjects, options) => {
    if (subjects.some(subject => subject.id === heavy!.id)) throw new Error("The batch did not finish.");
    return real(tree, subjects, options);
  });
  let upgraded = 0;
  for (let i = 0; i < 6 && !upgraded; i++) {
    upgraded = await upgradeLearnedChecks(writer, project, checkout);
    advance(60 * MINUTE);
  }
  expect(upgraded).toBe(1);
  expect(checkKinds(light!)).toEqual(UPGRADED);
  expect(checkKinds(heavy!)).toEqual(["scope"]);

  const attempts = run.mock.calls.length;
  run.mockImplementation(real);
  advance(5 * DAY);
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(0);
  expect(run).toHaveBeenCalledTimes(attempts);
  advance(3 * DAY);
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(1);
  expect(checkKinds(heavy!)).toEqual(UPGRADED);
}, 60_000);

it("leaves notes that did not fit one batch for the next, instead of calling them unsupported", async () => {
  useOrigin();
  // Five areas of 24 files are more than one batch reads.
  const areas = [0, 1, 2, 3, 4];
  for (const area of areas) {
    mkdirSync(join(checkout, "src", `area${area}`));
    for (let i = 0; i < 24; i++) writeFileSync(join(checkout, "src", `area${area}`, `file${i}.ts`), `export const item${area}_${i} = ${i};\n`);
    writeFileSync(join(checkout, "src", `area${area}`, "file0.ts"), `export function openArea${area}() { return ${area}; }\n`);
  }
  git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-qm", "areas");
  // Scopes too broad or too small to support a note come first and take no room.
  const unsupported = ["**", "src/**", "absent/**", "**", "src/area*/*", "**"];
  const { items } = learnedRun("areas", "2026-11-01T00:00:00.000Z", [
    ...unsupported.map(scope => ({ text: "Use `openArea0` in request handlers.", scope })),
    ...areas.map(area => ({ text: `Use \`openArea${area}\` in request handlers.`, scope: `src/area${area}/**` })),
  ]);
  const run = vi.spyOn(maintenance, "maintenanceChecks");
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(4);
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(1);
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(0);
  for (const [i, item] of items.entries()) expect(checkKinds(item)).toEqual(i < unsupported.length ? ["scope"] : UPGRADED);
  // Only the note left out is read again.
  expect(run.mock.calls.map(([, subjects]) => subjects.length)).toEqual([items.length, 1]);
}, 120_000);

it("sets a note aside for a day when its original file can't be copied", async () => {
  useOrigin();
  // Larger than the 512 KB the checker reads.
  writeFileSync(join(checkout, "src/large.ts"), "export const largeTable = 1;\n" + "// padding\n".repeat(60_000));
  git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-qm", "large");
  const { items: [large, small] } = learnedRun("large", "2026-11-01T00:00:00.000Z",
    [{ text: "Use `largeTable` in `src/large.ts`.", scope: "src/large.ts" }, supported]);
  const advance = movableClock(), run = vi.spyOn(maintenance, "maintenanceChecks");
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(1);
  expect(checkKinds(small!)).toEqual(UPGRADED);
  for (const wait of [0, 23 * 60 * MINUTE]) {
    advance(wait);
    expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
  }
  advance(2 * 60 * MINUTE);
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(0);
  expect(run).toHaveBeenCalledTimes(2);
  expect(checkKinds(large!)).toEqual(["scope"]);
}, 60_000);

it("ignores malformed progress and progress saved by the earlier planner", async () => {
  useOrigin();
  const malformed = ["null", "[]", '{"next":"soon","failures":-1,"tried":[]}', '{"next":1e999,"failures":0,"tried":{}}',
    '{"next":0,"failures":0,"tried":{"mx_example":"yesterday"}}'];
  const runs = malformed.map((value, i) => {
    const run = learnedRun("malformed" + i, "2026-11-01T00:00:00.000Z", [supported]);
    put("learning.maintenance.v3." + run.job, value);
    return run;
  });
  const earlier = learnedRun("earlier", "2026-11-02T00:00:00.000Z", [supported]);
  put("learning.maintenance.v2." + earlier.job, JSON.stringify({ next: Date.now() + 6 * DAY, failures: 3, tried: { [earlier.items[0]!.id]: Date.now() } }));
  runs.push(earlier);
  // One batch per pass.
  for (const _ of runs) expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(1);
  for (const run of runs) expect(checkKinds(run.items[0]!)).toEqual(UPGRADED);
}, 120_000);

it("keeps upgrading older and new runs while one dashboard stays open, without rereading finished ones", async () => {
  useOrigin();
  const newest = learnedRun("newest", "2026-11-02T00:00:00.000Z", [supported, { text: "Use `missingHelper` in `src/logger.ts`.", scope: "src/logger.ts" }]);
  const older = learnedRun("older", "2026-11-01T00:00:00.000Z", [supported]);
  const advance = movableClock(), run = vi.spyOn(maintenance, "maintenanceChecks"), open = vi.spyOn(PinnedTree, "open");
  const refresh = dashboardRefresh();
  const tick = () => refresh(writer, new AbortController().signal);
  // Code moved on after the runs, so a verdict on the original evidence reads "changed".
  writeFileSync(join(checkout, "src/logger.ts"), "export const logger = { enabled: false };\n");

  await tick();
  expect(checkKinds(newest.items[0]!)).toEqual(UPGRADED);
  expect(verdictOf(newest.items[0]!.id)).toBe("changed");
  expect(checkKinds(older.items[0]!)).toEqual(["scope"]);
  await tick();
  expect(checkKinds(older.items[0]!)).toEqual(UPGRADED);
  expect(verdictOf(older.items[0]!.id)).toBe("changed");
  await tick();
  expect(run).toHaveBeenCalledTimes(2);
  expect(open).toHaveBeenCalledTimes(2);

  const later = learnedRun("later", "2026-11-03T00:00:00.000Z", [supported]);
  await tick();
  expect(checkKinds(later.items[0]!)).toEqual(UPGRADED);
  expect(run).toHaveBeenCalledTimes(3);
  // The unsupported note is read again after a week, not before.
  advance(6 * DAY);
  await tick();
  expect(run).toHaveBeenCalledTimes(3);
  advance(2 * DAY);
  await tick();
  expect(run).toHaveBeenCalledTimes(4);
  expect(checkKinds(newest.items[1]!)).toEqual(["scope"]);
}, 120_000);

it("stores current verdicts before an upgrade starts, and when it fails", async () => {
  useOrigin();
  const file = join(checkout, "policy.json");
  writeFileSync(file, '{"active":true}');
  const item = save(learned("mx_livepolicy", { checks: [keyCheck] }));
  learnedRun("failing", "2026-11-01T00:00:00.000Z", [supported]);
  const seen: Array<string | undefined> = [];
  vi.spyOn(maintenance, "maintenanceChecks").mockImplementation(async () => {
    seen.push(verdictOf(item.id));
    throw new Error("The batch did not finish.");
  });
  const refresh = dashboardRefresh();
  await refresh(writer, new AbortController().signal);
  expect(seen).toEqual(["held"]);
  writeFileSync(file, '{"active":false}');
  await refresh(writer, new AbortController().signal);
  expect(verdictOf(item.id)).toBe("broken");
}, 60_000);

function verdictOf(id: string) {
  const hooks = openHooksReadOnly({ home: writer.location.home });
  try { return hooks?.get<{ verdict: string }>("SELECT verdict FROM verdicts WHERE project_id=? AND checkout=? AND entry_id=?", project, checkout, id)?.verdict; }
  finally { hooks?.close(); }
}

it("checks outside edits while the dashboard is open and honors a disabled checkout", async () => {
  const file = join(checkout, "policy.json");
  writeFileSync(file, '{"active":true}');
  const item = save(learned("mx_livepolicy", { checks: [keyCheck] }));
  const refresh = dashboardRefresh(), signal = new AbortController().signal;
  const status = () => verdictOf(item.id);
  await refresh(writer, signal);
  expect(status()).toBe("held");
  setCheckoutEnabled(writer, checkout, false);
  writeFileSync(file, '{"active":false}');
  await refresh(writer, signal);
  expect(status()).toBe("held");
  setCheckoutEnabled(writer, checkout, true);
  await refresh(writer, signal);
  expect(status()).toBe("broken");
});

it("preserves expiry and trial confirmation when upgrading a recent decision, and refuses stale digests", async () => {
  useOrigin();
  const { items } = learnedRun("recent", "2026-11-01T00:00:00.000Z", [supported, supported, supported]);
  const expires = new Date(Date.now() + 24 * 60 * MINUTE).toISOString(), key = "learning.deep.recent.v1";
  const targets = items.map((item, index) => {
    const note = item.entry;
    note.mex.kind = "decision";
    note.mex.source.label = "Learned, trial. Recent decision. Use a logger";
    const raw = serializeEntry(note);
    writeFileSync(item.path, raw);
    put(noteKey(item.id), JSON.stringify({ ...JSON.parse(writer.setting(project, noteKey(item.id))!), hash: hash(raw) }));
    note.mex.source.label = "Recent decision. Use a logger";
    return { id: item.id, hash: index === 1 ? hash("different note") : hash(raw), confirmed: hash(serializeEntry(note)) };
  });
  put(key, JSON.stringify({ targets: targets.slice(0, 2), expires: new Date(Date.now() - MINUTE).toISOString() }));
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(0);
  put(key, JSON.stringify({ targets: targets.slice(0, 2), expires }));
  movableClock()(61 * MINUTE);
  expect(await upgradeLearnedChecks(writer, project, checkout)).toBe(1);
  const upgraded = readFileSync(items[0]!.path, "utf8"), confirmed = parseEntry(upgraded);
  expect(confirmed.mex.source.label).toBe("Learned, trial. Recent decision. Use a logger");
  confirmed.mex.source.label = "Recent decision. Use a logger";
  expect(JSON.parse(writer.setting(project, key)!)).toEqual({ expires, targets: [
    { id: items[0]!.id, hash: hash(upgraded), confirmed: hash(serializeEntry(confirmed)) }, targets[1],
  ] });
  expect(checkKinds(items[0]!)).toEqual(UPGRADED);
  expect(checkKinds(items[1]!)).toEqual(["scope"]);
  expect(checkKinds(items[2]!)).toEqual(["scope"]);
}, 60_000);
