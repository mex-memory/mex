import { MachineKnowledgeBriefSchema, MachineKnowledgeRulesSchema, MachineRuleUpdateSchema, type MachineKnowledgeCheckout } from "@mex/hub-contracts/machine";
import * as children from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { behaviorHookBinary } from "../../../hooks/__tests__/fixtures/behavior-hook.js";
import * as ruleCache from "../../../knowledge/rule-cache.js";
import { MAX_RULE_FILE_BYTES } from "../../../knowledge/rule-files.js";
import { serializeEntry } from "../../../knowledge/entry.js";
import { entry } from "../../../knowledge/__tests__/fixtures.js";
import { rebuildNative } from "../../../knowledge/native.js";
import { readAnswers } from "../../../repo-start/questions/answers.js";
import { fileHash } from "../../../knowledge/sections.js";
import { openRecord, projectIdentity, type RecordWriter } from "../../../record/index.js";
import { checkoutKey } from "../../../record/project.js";
import { createMachineHubApp } from "../app.js";
import { HubSessions } from "../security.js";

const workerCloses = vi.hoisted(() => [] as Promise<void>[]);
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile), execFileSync: vi.fn(actual.execFileSync),
    execSync: vi.fn(actual.execSync), spawn: vi.fn((...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);
      workerCloses.push(new Promise(resolve => {
        const done = () => resolve();
        if (child.exitCode !== null || child.signalCode !== null) done();
        else child.once("close", done);
      }));
      return child;
    }), spawnSync: vi.fn(actual.spawnSync) };
});

const ORIGIN = "http://127.0.0.1:41923";
const host = new URL(ORIGIN).host;
const now = () => Date.parse("2026-11-25T12:00:00.000Z");
const RULE = "# Testing\n\nRun `npm run test:legacy` before committing.\n";
const MISSING_EVALUATOR = "The native check evaluator is missing. Reinstall mex or set MEX_HOOK_BINARY.";
const realHook = process.env.MEX_TEST_REAL_HOOK_BINARY === "1" && children.spawnSync("go", ["version"], { encoding: "utf8", windowsHide: true }).status === 0;
let hookFolder: string | undefined, builtHook: Promise<string> | undefined;
// The first test to need it pays for the Go build.
const REAL_HOOK_TIMEOUT_MS = 300_000;
const realBinary = () => builtHook ??= behaviorHookBinary(hookFolder = mkdtempSync(join(tmpdir(), "mex-knowledge-hook-")));
afterAll(() => { if (hookFolder) rmSync(hookFolder, { recursive: true, force: true, maxRetries: 5 }); });
let base: string, home: string, binary: string, writer: RecordWriter, cookie: string, csrf: string;
let app: ReturnType<typeof createMachineHubApp>;
let useBinary: (path: string) => void;
let restart: () => void;

const location = () => ({ home, isNetwork: () => false });
const git = (root: string, ...args: string[]) => children.execFileSync("git",
  ["-C", root, "-c", "user.name=MEX Test", "-c", "user.email=mex@example.test", "-c", "commit.gpgsign=false", ...args], { timeout: 5_000, stdio: "pipe", windowsHide: true });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-hub-knowledge-tools-")));
  home = join(base, "home");
  binary = join(base, "mex-hook");
  writer = openRecord(location());
  const sessions = new HubSessions(home, now);
  const signed = sessions.create();
  cookie = `${sessions.cookieName}=${signed.cookie}`;
  csrf = signed.session.csrfToken;
  const env = { MEX_HOOK_BINARY: binary };
  useBinary = path => { env.MEX_HOOK_BINARY = path; };
  restart = () => {
    app?.close();
    app = createMachineHubApp({ ...location(), sessions, now, homeId: "test", version: "test", mode: "terminal", env });
  };
  app = undefined!;
  restart();
});

async function settleWorkers() {
  const pending = workerCloses.splice(0);
  if (!pending.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(pending),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Rule-file workers did not close")), 12_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

afterEach(async () => {
  const errors: unknown[] = [];
  try {
    app.close();
    await settleWorkers();
  } catch (error) { errors.push(error); }
  try { writer.close(); } catch (error) { errors.push(error); }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  try {
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (existsSync(base)) throw new Error("Fixture directory was not removed: " + base);
  } catch (error) { errors.push(error); }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "knowledge-tools fixture teardown failed");
}, 20_000);

function repo(name = "project"): MachineKnowledgeCheckout {
  const checkout = join(base, name);
  mkdirSync(checkout);
  git(checkout, "init", "-qb", "main");
  git(checkout, "commit", "--allow-empty", "-qm", "Create " + name);
  // The record keys a checkout by its compared form (lowercased on Windows); the dashboard sends that form back.
  return { repoId: writer.register(projectIdentity(checkout)).id, checkout: checkoutKey(checkout) };
}

function put(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function cachePath({ repoId }: MachineKnowledgeCheckout) { return join(home, "projects", repoId, ruleCache.RULE_CACHE); }

function generated(scope: MachineKnowledgeCheckout, sharing: "local" | "shared") {
  const file = sharing === "local" ? ".claude/rules/mex-local.md" : ".claude/rules/mex.md";
  const body = "<!-- mex:generated -->\nKeep the build reproducible.\n";
  const manifest = sharing === "local" ? join(dirname(cachePath(scope)), "native-local.json") : join(scope.checkout, ".mex/native.json");
  put(join(scope.checkout, file), body);
  put(manifest, JSON.stringify({ version: 1, files: { [file]: fileHash(body) } }));
  return { file, manifest };
}

function get(path: string, headers: Record<string, string> = {}) {
  return app.request(ORIGIN + "/api/v1" + path, { headers: { host, cookie, ...headers } });
}

function post(path: string, body: unknown, key: string | null = randomUUID(), headers: Record<string, string> = {}) {
  return app.request(ORIGIN + "/api/v1/knowledge" + path, {
    method: "POST", body: JSON.stringify(body),
    headers: { host, cookie, origin: ORIGIN, "sec-fetch-site": "same-origin", "x-mex-csrf": csrf, "content-type": "application/json",
      ...(key === null ? {} : { "idempotency-key": key }), ...headers },
  });
}

function rulesUrl({ repoId, checkout }: MachineKnowledgeCheckout) {
  return "/knowledge/rules?" + new URLSearchParams({ repo: repoId, checkout });
}

async function rules(scope: MachineKnowledgeCheckout, timeout = 2_500) {
  let pending: { updatingSince?: string } | undefined;
  try {
    return await vi.waitFor(async () => {
      const reply = await get(rulesUrl(scope));
      expect(reply.status).toBe(200);
      const result = MachineKnowledgeRulesSchema.parse(await reply.json());
      pending = result;
      expect(result.updatingSince, "Rule files still updating for checkout " + scope.checkout).toBeUndefined();
      return result;
    }, { interval: timeout > 2_500 ? 110 : 15, timeout });
  } catch (error) {
    throw new Error("Rule files for checkout " + scope.checkout + " did not settle"
      + (pending?.updatingSince ? " (updatingSince " + pending.updatingSince + ")" : ""), { cause: error });
  }
}

const generatedPath = ".claude/rules/mex-local.md";
function note(scope: MachineKnowledgeCheckout, text: string) {
  put(join(dirname(cachePath(scope)), "notes", "mx_manual01.md"), serializeEntry(entry("mx_manual01", {}, text)));
}
async function update(scope: MachineKnowledgeCheckout, action: "refresh" | "preview" | "apply" | "now", revision?: string, key?: string) {
  const response = await post("/rules", { ...scope, action, revision }, key);
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return MachineRuleUpdateSchema.parse(body);
}

describe("Rule files", () => {
  it("reads current lines and generated files without writing a scan or recording activity", async () => {
    const scope = repo("repo with spaces");
    const secret = "ghp_" + "s".repeat(30);
    const source = RULE.trimEnd() + " " + secret + "\n";
    put(join(scope.checkout, "AGENTS.md"), source);
    put(join(scope.checkout, "package.json"), "{}");
    const team = generated(scope, "shared");
    const local = generated(scope, "local");
    const before = readFileSync(writer.location.record);
    const sample = await rules(scope);
    expect(sample).toMatchObject({
      files: [{ path: "AGENTS.md", rules: 1, findings: [{
        line: "[Hidden because it may contain a secret]", reason: expect.stringContaining("npm run test:legacy"),
      }] }],
      generated: [{ path: team.file, sharing: "shared" }, { path: local.file, sharing: "local" }],
    });
    expect(JSON.stringify(sample)).not.toContain(secret);
    expect(existsSync(cachePath(scope))).toBe(false);
    expect(readFileSync(writer.location.record)).toEqual(before);
    expect(readFileSync(join(scope.checkout, "AGENTS.md"), "utf8")).toBe(source);
  });

  it("distinguishes no source files from a rule file that cannot be read", async () => {
    const empty = repo("empty"), unreadable = repo("unreadable");
    expect(await rules(empty)).toEqual({ files: [], generated: [], conflicts: [] });
    put(join(unreadable.checkout, "AGENTS.md"), "x".repeat(MAX_RULE_FILE_BYTES + 1));
    expect((await rules(unreadable)).files).toEqual([{ path: "AGENTS.md", rules: 0, unreadable: true, findings: [] }]);
    expect(existsSync(cachePath(empty))).toBe(false);
    expect(existsSync(cachePath(unreadable))).toBe(false);
  });

  it("only refreshes the local scan when instructions change, even if generated files would change", async () => {
    const scope = repo();
    const path = join(scope.checkout, "CLAUDE.md");
    put(path, RULE);
    note(scope, "Use one request ID per operation.");
    expect((await rules(scope)).refreshKey).toBeTruthy();
    expect(existsSync(cachePath(scope))).toBe(false);
    const refreshed = await update(scope, "refresh");
    expect(refreshed.state).toBe("updated");
    expect(refreshed.revision).toBeUndefined();
    expect((await rules(scope)).refreshKey).toBeUndefined();
    expect(existsSync(join(scope.checkout, generatedPath))).toBe(false);
    const first = readFileSync(cachePath(scope), "utf8");
    put(path, RULE + "Keep receipts local.\n");
    restart();
    expect((await rules(scope)).refreshKey).toBeTruthy();
    await update(scope, "refresh");
    expect(readFileSync(cachePath(scope), "utf8")).not.toBe(first);
    expect(readFileSync(path, "utf8")).toBe(RULE + "Keep receipts local.\n");
    expect(existsSync(join(scope.checkout, generatedPath))).toBe(false);
    expect((await update(scope, "preview")).files).toHaveLength(1);
  });

  it("keeps the last good scan if a file becomes unreadable", async () => {
    const scope = repo();
    const path = join(scope.checkout, "AGENTS.md");
    put(path, RULE);
    await update(scope, "refresh");
    const first = readFileSync(cachePath(scope), "utf8");
    put(path, "x".repeat(MAX_RULE_FILE_BYTES + 1));
    expect((await rules(scope)).refreshKey).toBeUndefined();
    expect((await post("/rules", { ...scope, action: "refresh" })).status).toBe(503);
    expect((await update(scope, "preview")).message).toContain("couldn’t be read");
    expect(readFileSync(cachePath(scope), "utf8")).toBe(first);
  });

  it("saves an empty preview in one step without approving a write or waiting for agents", async () => {
    const scope = repo();
    const path = join(scope.checkout, "AGENTS.md");
    put(path, RULE);
    put(join(home, "heartbeats", "codex", "session"), JSON.stringify({ cwd: scope.checkout, agent: "codex" }));
    const preview = await update(scope, "preview");
    expect(preview).toMatchObject({ state: "updated", files: [], message: "Your instruction files are up to date." });
    expect(preview.revision).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe(RULE);
    const saved = JSON.parse(readFileSync(cachePath(scope), "utf8")) as ruleCache.RuleCache;
    expect(saved.files.map(file => file.path)).toEqual(["AGENTS.md"]);
  });

  it("C2 reads each worktree independently and only applies to the selected one", async () => {
    const scope = repo();
    const checkout = join(base, "second worktree");
    git(scope.checkout, "worktree", "add", "-qb", "second", checkout);
    expect(writer.register(projectIdentity(checkout)).id).toBe(scope.repoId);
    put(join(scope.checkout, "AGENTS.md"), RULE);
    put(join(checkout, "CLAUDE.md"), "# Testing\n\nKeep tests near code.\n");
    note(scope, "Use one request ID per operation.");
    expect((await rules(scope, 12_000)).files.map(file => file.path)).toEqual(["AGENTS.md"]);
    const other = { ...scope, checkout: checkoutKey(checkout) };
    expect((await rules(other, 12_000)).files.map(file => file.path)).toEqual(["CLAUDE.md"]);
    const preview = await update(other, "preview");
    expect(preview.files).toEqual([expect.objectContaining({ path: generatedPath, patch: expect.stringContaining("request ID") })]);
    expect(existsSync(cachePath(other))).toBe(false);
    expect((await post("/rules", { ...scope, action: "apply", revision: preview.revision })).status).toBe(409);
    expect(await update(other, "apply", preview.revision)).toMatchObject({ state: "updated", message: "Rule files updated." });
    expect(existsSync(join(scope.checkout, generatedPath))).toBe(false);
    expect(readFileSync(join(checkout, generatedPath), "utf8")).toContain("request ID");
    expect(readFileSync(join(scope.checkout, "AGENTS.md"), "utf8")).toBe(RULE);
    const secondScan = readFileSync(cachePath(other), "utf8");
    expect((JSON.parse(secondScan) as ruleCache.RuleCache).root).toBe(other.checkout);
    await update(scope, "refresh");
    expect(readFileSync(cachePath(other), "utf8")).toBe(secondScan);
  }, 25_000);

  it("shows a fresh diff when source or generated bytes change before applying", async () => {
    const scope = repo();
    const authored = "# Test\n\nRun local checks.\n";
    const file = join(scope.checkout, "CLAUDE.md");
    put(file, authored);
    note(scope, "Use one request ID per operation.");
    const first = await update(scope, "preview");
    put(file, authored + "Keep receipts local.\n");
    const second = await update(scope, "apply", first.revision);
    expect(second.state).toBe("changed");
    expect(second.revision).not.toBe(first.revision);
    expect(existsSync(join(scope.checkout, generatedPath))).toBe(false);
    const handwritten = "Handwritten rule.\n";
    put(join(scope.checkout, generatedPath), handwritten);
    const third = await update(scope, "apply", second.revision);
    expect(third).toMatchObject({ state: "updated", files: [], message: "The files changed. No updates are needed now." });
    expect(third.revision).toBeUndefined();
    expect(readFileSync(join(scope.checkout, generatedPath), "utf8")).toBe(handwritten);
    expect(readFileSync(file, "utf8")).toBe(authored + "Keep receipts local.\n");
  }, 20_000);

  it("waits when a session starts after preview, then updates once when it ends", async () => {
    const scope = repo();
    put(join(scope.checkout, "CLAUDE.md"), "Your own instructions.\n");
    note(scope, "Use one request ID per operation.");
    const preview = await update(scope, "preview");
    const beat = join(home, "heartbeats", "claude-code", "session");
    const active = { cwd: scope.checkout, agent: "claude-code" };
    put(beat, JSON.stringify(active));
    const queued = await update(scope, "apply", preview.revision);
    expect(queued).toMatchObject({ state: "waiting", files: preview.files, agents: ["claude-code"] });
    expect(existsSync(join(scope.checkout, generatedPath))).toBe(false);
    put(beat, JSON.stringify({ ...active, ended: new Date().toISOString() }));
    // One wait check (2 s) and one worker process (about 2 s on Windows) before the update lands.
    await vi.waitFor(async () => {
      expect((await rules(scope)).update?.state).toBe("updated");
    }, { timeout: 12_000, interval: 110 });
    expect(readFileSync(join(scope.checkout, generatedPath), "utf8")).toContain("request ID");
  }, 20_000);

  it("keeps an update that waits for a session through a MEX restart, then applies it once the session ends", async () => {
    const scope = repo();
    put(join(scope.checkout, "CLAUDE.md"), "Your own instructions.\n");
    note(scope, "Use one request ID per operation.");
    const preview = await update(scope, "preview");
    const beat = join(home, "heartbeats", "claude-code", "session");
    const active = { cwd: scope.checkout, agent: "claude-code" };
    put(beat, JSON.stringify(active));
    expect((await update(scope, "apply", preview.revision)).state).toBe("waiting");
    const saved = () => writer.db.prepare("SELECT count(*) AS n FROM settings WHERE scope=? AND key LIKE 'knowledge.rules.waiting.%'").get(scope.repoId)?.n;
    expect(saved()).toBe(1);
    restart();
    const waiting = (await rules(scope)).update;
    expect(waiting).toMatchObject({ state: "waiting", files: preview.files });
    expect(existsSync(join(scope.checkout, generatedPath))).toBe(false);
    put(beat, JSON.stringify({ ...active, ended: new Date().toISOString() }));
    await vi.waitFor(async () => {
      expect((await rules(scope)).update?.state).toBe("updated");
    }, { timeout: 12_000, interval: 110 });
    expect(readFileSync(join(scope.checkout, generatedPath), "utf8")).toContain("request ID");
    expect(saved()).toBe(0);
  }, 25_000);

  it("finishes a restored update whose files were already written before a crash, without writing again", async () => {
    const scope = repo();
    put(join(scope.checkout, "CLAUDE.md"), "Your own instructions.\n");
    note(scope, "Use one request ID per operation.");
    const preview = await update(scope, "preview");
    put(join(home, "heartbeats", "claude-code", "session"), JSON.stringify({ cwd: scope.checkout, agent: "claude-code" }));
    expect((await update(scope, "apply", preview.revision)).state).toBe("waiting");
    // The crash: the files were written, but the waiting row was never cleared.
    rebuildNative({ ...location(), projectPath: scope.checkout }, { force: true });
    const written = readFileSync(join(scope.checkout, generatedPath), "utf8");
    rmSync(join(home, "heartbeats", "claude-code", "session"));
    restart();
    await vi.waitFor(async () => {
      expect((await rules(scope)).update).toMatchObject({ state: "updated", files: [] });
    }, { timeout: 12_000, interval: 110 });
    expect(readFileSync(join(scope.checkout, generatedPath), "utf8")).toBe(written);
    expect(writer.db.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'knowledge.rules.waiting.%'").get()?.n).toBe(0);
  }, 25_000);

  it("drops a saved wait that is corrupt or names a checkout that is gone", async () => {
    const scope = repo();
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(scope.repoId, "knowledge.rules.waiting.bad", "{not json");
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(scope.repoId, "knowledge.rules.waiting.gone",
      JSON.stringify({ repoId: scope.repoId, checkout: join(base, "gone"), digest: "a".repeat(64), view: { state: "preview", files: [], agents: [] } }));
    restart();
    expect((await rules(scope)).update).toBeUndefined();
    expect(writer.db.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'knowledge.rules.waiting.%'").get()?.n).toBe(0);
  });

  it("can update now and replays a double click without another write", async () => {
    const scope = repo();
    const authored = "Your own instructions.\n";
    put(join(scope.checkout, "CLAUDE.md"), authored);
    note(scope, "Use one request ID per operation.");
    put(join(home, "heartbeats", "claude-code", "session"), JSON.stringify({ cwd: scope.checkout, agent: "claude-code" }));
    const preview = await update(scope, "preview");
    expect((await update(scope, "apply", preview.revision)).state).toBe("waiting");
    const replies = await Promise.all([
      update(scope, "now", preview.revision, "one-apply"),
      update(scope, "now", preview.revision, "one-apply"),
    ]);
    expect(replies[0].state).toBe("updated");
    expect(replies[1]).toEqual(replies[0]);
    expect(writer.db.prepare("SELECT count(*) AS n FROM installs WHERE path=?").get(join(scope.checkout, generatedPath))?.n).toBe(1);
    const browserBytes = readFileSync(join(scope.checkout, generatedPath), "utf8");
    expect(rebuildNative({ ...location(), projectPath: scope.checkout }, { force: true }).unchanged).toContain(generatedPath);
    expect(readFileSync(join(scope.checkout, generatedPath), "utf8")).toBe(browserBytes);
    expect(readFileSync(join(scope.checkout, "CLAUDE.md"), "utf8")).toBe(authored);
  });

  it("reports a busy writer in plain words and can retry with the same request key", async () => {
    const scope = repo();
    put(join(scope.checkout, "CLAUDE.md"), "Your own instructions.\n");
    note(scope, "Use one request ID per operation.");
    const preview = await update(scope, "preview");
    expect(preview.files).toHaveLength(1);
    writer.db.exec("BEGIN IMMEDIATE");
    try {
      const response = await post("/rules", { ...scope, action: "apply", revision: preview.revision }, "retry");
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "MEX_BUSY", detail: "Couldn't save; try again." });
      expect(existsSync(cachePath(scope))).toBe(false);
    } finally { writer.db.exec("ROLLBACK"); }
    expect((await update(scope, "apply", preview.revision, "retry")).state).toBe("updated");
  });

  it.skipIf(!realHook)("changes a saved setup answer through the gate and retires its old decision", async () => {
    useBinary(await realBinary());
    const scope = repo();
    const first = "# Testing\n\nRun `npm run test:ui`.\n";
    const second = "# Testing\n\nRun `npm run test:unit`.\n";
    put(join(scope.checkout, "AGENTS.md"), first);
    put(join(scope.checkout, "CLAUDE.md"), second);
    put(join(scope.checkout, "package.json"), '{"scripts":{"test:ui":"echo ui","test:unit":"echo unit"}}');
    const pick = async (choice: "1" | "2") => {
      const conflict = (await rules(scope)).conflicts[0]!;
      const response = await post("/rules", { ...scope, action: "answer", choice, id: conflict.id, revision: conflict.revision });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ answer: "Answer saved." });
      return readAnswers(writer.location, scope.repoId).answers[conflict.id]!;
    };
    const old = await pick("1");
    const current = await pick("2");
    expect(current.choice).toBe("2");
    expect(current.entries).toHaveLength(1);
    expect(current.entries).not.toEqual(old.entries);
    const oldPath = join(dirname(cachePath(scope)), "notes", old.entries![0] + ".md");
    expect(readFileSync(oldPath, "utf8")).toContain("status: retired");
    expect((await rules(scope)).conflicts[0]).toMatchObject({ chosen: expect.stringContaining("test:ui"), gives: expect.stringContaining("test:unit") });
    expect(readFileSync(join(scope.checkout, "AGENTS.md"), "utf8")).toBe(first);
    expect(readFileSync(join(scope.checkout, "CLAUDE.md"), "utf8")).toBe(second);
  }, REAL_HOOK_TIMEOUT_MS);
});

const nativeReply = {
  ok: true, text: "[mex start-preview]\nKeep the build reproducible.", token_bound: 57,
  items: [{ id: "mx_buildnote", line: "[personal] Keep the build reproducible.", level: "personal", verdict: "held", tokens: 12 }],
  lane: [{ id: "mx_trialnote", line: "An unaccepted note.", level: "personal", verdict: "held", tokens: 8 }],
  corrections: [{ id: "mx_oldrule", line: "Correction: set the old note aside.", level: "team", verdict: "broken", tokens: 8 }],
  coverage: { files: [{ path: "AGENTS.md", agents: ["codex"], scope: ["**"], ids: ["mx_ruleone"], hash: fileHash(RULE) }] },
};

function stubBrief(gate?: string, overflow = false) {
  const input = join(base, "brief-input.json");
  writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
fs.writeFileSync(${JSON.stringify(input)}, JSON.stringify({ ...input, command: process.argv[2], background: process.env.MEX_BACKGROUND }));
const reply = () => process.stdout.write(${JSON.stringify(JSON.stringify(nativeReply))}${overflow ? ' + " ".repeat(512 * 1024)' : ""});
${gate ? `const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(gate)})) { clearInterval(wait); reply(); } }, 10);` : "reply();"}
`, { mode: 0o700 });
  return input;
}

describe("Brief preview", () => {
  it.skipIf(process.platform === "win32")("passes normalized scope to the native binary and records no delivery", async () => {
    const scope = repo();
    const input = stubBrief();
    mkdirSync(join(scope.checkout, "src"));
    const before = readFileSync(writer.location.record);
    vi.mocked(children.execFile).mockClear();
    const response = await post("/brief", { ...scope, agent: "codex", path: join(scope.checkout, "apps") + "/../src/" });
    expect(response.status).toBe(200);
    expect(MachineKnowledgeBriefSchema.parse(await response.json())).toEqual({
      text: nativeReply.text, included: 2,
    });
    expect(JSON.parse(readFileSync(input, "utf8"))).toEqual({
      agent: "codex", path: "src", checkout: scope.checkout, mex_home: home, record_directory: writer.location.directory,
      project_id: scope.repoId, command: "--brief-run", background: "1",
    });
    expect(children.execFile).toHaveBeenCalledWith(binary, ["--brief-run"], expect.objectContaining({ timeout: 5_000, maxBuffer: 512 * 1024 }), expect.any(Function));
    expect(readFileSync(writer.location.record)).toEqual(before);
    expect(existsSync(writer.location.hooks)).toBe(false);
  });

  it("rejects paths escaping the checkout or exceeding the native path bound", async () => {
    const scope = repo();
    const outside = join(base, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(scope.checkout, "external"), process.platform === "win32" ? "junction" : "dir");
    for (const path of ["../outside", outside, "external/missing", "apps\\..\\..\\outside", "a\0b", "ü".repeat(1_025)]) {
      const invalid = await post("/brief", { ...scope, agent: "codex", path });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ detail: "The brief's path must be inside this checkout." });
    }
  });

  it("browses only directories inside the registered checkout", async () => {
    const scope = repo();
    const outside = join(base, "outside");
    mkdirSync(outside);
    mkdirSync(join(scope.checkout, "src"));
    symlinkSync(outside, join(scope.checkout, "external"), process.platform === "win32" ? "junction" : "dir");
    const first = await post("/brief/folders", { ...scope, path: null });
    expect(first.status).toBe(200);
    const result = await first.json();
    // Crumbs show folder names as they are on disk; the dashboard compares them by checkout key.
    expect(result.crumbs.map(({ path }: { path: string }) => checkoutKey(path))).toEqual([scope.checkout]);
    expect(result.folders.map(({ name }: { name: string }) => name)).toEqual(["src"]);
    for (const path of [outside, join(scope.checkout, "external"), join(scope.checkout, ".git")]) {
      const response = await post("/brief/folders", { ...scope, path });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ folders: [], crumbs: [],
        problem: { message: "Choose a folder inside this checkout." } });
    }
  });

  it.skipIf(!realHook)("a real preview leaves out a broken note and writes no delivery or check", async () => {
    useBinary(await realBinary());
    const scope = repo();
    put(join(scope.checkout, "package.json"), '{ "scripts": { "test": "new" } }');
    const notes = join(dirname(cachePath(scope)), "notes");
    const claim = "Run the old test command with the old flags.";
    put(join(notes, "mx_broken01.md"), serializeEntry(entry("mx_broken01", {
      kind: "recipe", checks: [{ kind: "key", role: "complete", target: { file: "package.json", pointer: "/scripts/test" }, saw: { value: "old" }, files: {} }],
    }, claim)));
    put(join(notes, "mx_malformed.md"), "Broken Markdown without entry fields.");
    put(join(notes, "mx_manual01.md"), serializeEntry(entry("mx_manual01", {}, "Keep commits easy to review.")));
    const wal = writer.location.record + "-wal";
    const snapshot = () => [readFileSync(writer.location.record), existsSync(wal) ? readFileSync(wal) : undefined];
    const before = snapshot();
    const response = await post("/brief", { ...scope, agent: "claude-code" });
    expect(response.status).toBe(200);
    const brief = MachineKnowledgeBriefSchema.parse(await response.json());
    expect(brief.included).toBe(1);
    expect(brief.text).toContain("Keep commits easy to review.");
    expect(brief.text).not.toContain(claim);
    expect(brief.text).not.toContain("Broken Markdown");
    expect(snapshot()).toEqual(before);
    expect(existsSync(writer.location.hooks)).toBe(false);
    expect(existsSync(cachePath(scope))).toBe(false);
  }, REAL_HOOK_TIMEOUT_MS);

  it("returns the evaluator's unavailable message", async () => {
    const response = await post("/brief", { ...repo(), agent: "claude-code" });
    expect(response.status).toBe(424);
    expect(await response.json()).toMatchObject({ code: "CHECKS_UNAVAILABLE", detail: MISSING_EVALUATOR });
  });

  it.skipIf(process.platform === "win32")("rejects evaluator output beyond 512 KiB", async () => {
    const scope = repo();
    stubBrief(undefined, true);
    const result = await post("/brief", { ...scope, agent: "codex" });
    expect(result.status).toBe(502);
    expect(await result.json()).toMatchObject({ code: "BRIEF_UNAVAILABLE" });
  });

  it.skipIf(process.platform === "win32")("serves reads and rejects a second preview while the native runner waits", async () => {
    const scope = repo();
    const gate = join(base, "release-brief");
    const input = stubBrief(gate);
    const payload = { ...scope, agent: "codex" };
    let completed = false;
    const first = Promise.resolve(post("/brief", payload, "first")).finally(() => { completed = true; });
    try {
      await vi.waitFor(() => expect(existsSync(input)).toBe(true), { timeout: 2_500 });
      expect((await get("/projects")).status).toBe(200);
      expect((await get(rulesUrl(scope))).status).toBe(200);
      const busy = await post("/brief", payload, "second");
      expect(busy.status).toBe(503);
      expect(await busy.json()).toMatchObject({ code: "MEX_BUSY", detail: "A brief preview is already running for this checkout." });
      expect(completed).toBe(false);
    } finally {
      writeFileSync(gate, "");
      expect((await first).status).toBe(200);
    }
  });
});

it("rejects unauthenticated, malformed, and mismatched rules reads", async () => {
  const scope = repo();
  expect((await get(rulesUrl(scope), { cookie: "" })).status).toBe(401);
  expect((await get("/knowledge/rules")).status).toBe(400);
  expect((await get(rulesUrl(scope) + "&repo=" + scope.repoId)).status).toBe(400);
  expect((await get(rulesUrl({ ...scope, checkout: repo("other").checkout }))).status).toBe(404);
});

it("does not offer the old knowledge sharing endpoints to an authenticated dashboard", async () => {
  const scope = repo();
  note(scope, "Prefer local fixtures.");
  const endpoint = "/knowledge/share?" + new URLSearchParams({ repoId: scope.repoId, checkout: scope.checkout });
  const read = await get(endpoint);
  expect(read.status).toBe(404);
  expect(await read.text()).not.toContain("Prefer local fixtures.");
  for (const action of [
    { action: "check", selected: ["mx_manual01"] },
    { action: "create", revision: randomUUID(), confirmed: true },
    { action: "finish", revision: "1".repeat(64), confirmed: true },
    { action: "open", revision: randomUUID() },
    { action: "discard", revision: "1".repeat(64), confirmed: true },
    { action: "edit", id: "mx_manual01", revision: "1".repeat(64), text: "Changed note." },
  ]) {
    const write = await post("/share", { ...scope, ...action });
    expect(write.status).toBe(404);
    expect(await write.json()).toMatchObject({ code: "INVALID_REQUEST" });
  }
  expect(readFileSync(join(dirname(cachePath(scope)), "notes", "mx_manual01.md"), "utf8")).toContain("Prefer local fixtures.");
  expect(git(scope.checkout, "branch", "--list", "mex/share-*")).toHaveLength(0);
});

it.each(["/rules", "/brief", "/brief/folders"])("guards %s with the shared write checks and registered scope", async (path) => {
  const scope = repo();
  const other = repo("other");
  const body = path === "/brief" ? { ...scope, agent: "codex" } : path === "/rules" ? { ...scope, action: "preview" } : { ...scope, path: null };
  expect((await post(path, body, "auth", { cookie: "" })).status).toBe(401);
  expect((await post(path, body, "origin", { origin: "https://example.test" })).status).toBe(403);
  expect((await post(path, body, "site", { "sec-fetch-site": "same-site" })).status).toBe(403);
  expect((await post(path, body, "csrf", { "x-mex-csrf": "" })).status).toBe(403);
  expect((await post(path, body, null)).status).toBe(400);
  expect((await post(path, body, "invalid key")).status).toBe(400);
  expect((await post(path, { ...body, junk: "x".repeat(64 << 10) })).status).toBe(400);
  expect((await post(path, { ...body, repoId: "../other" })).status).toBe(400);
  expect((await post(path, { ...body, checkout: other.checkout })).status).toBe(404);
  expect((await post(path, { ...body, checkout: join(base, "missing") })).status).toBe(404);
  expect(existsSync(cachePath(scope))).toBe(false);
});
