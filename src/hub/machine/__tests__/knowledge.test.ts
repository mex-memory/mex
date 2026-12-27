import {
  MachineChangeEventSchema, MachineForgottenPageSchema, MachineKnowledgeConflictSchema, MachineKnowledgeDetailSchema,
  MachineKnowledgePreviewReplySchema, MachineKnowledgeLandingSchema, MachineKnowledgePageSchema, MachineKnowledgeStatusCountsSchema,
} from "@mex/hub-contracts/machine";
import { setImmediate } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hash } from "../../../judge/evidence.js";
import { behaviorHookBinary } from "../../../hooks/__tests__/fixtures/behavior-hook.js";
import { KNOWLEDGE_LIMITS, parseEntry, serializeEntry, type KnowledgeEntry } from "../../../knowledge/entry.js";
import { readHints, refreshHints } from "../../../knowledge/hints.js";
import { saveTombstone } from "../../../knowledge/state.js";
import { finishLearnedReview } from "../../../knowledge/mutations.js";
import { briefCounts } from "../knowledge-brief.js";
import { mergeRecallRankings } from "../knowledge-list.js";
import { openRecord, projectIdentity, type RecordWriter } from "../../../record/index.js";
import { checkoutKey } from "../../../record/project.js";
import { createMachineHubApp } from "../app.js";
import { HubSessions } from "../security.js";
import { usageRange } from "../knowledge-usage.js";
import { agentSession } from "../sessions.js";
import { readHomeMetrics } from "../home-metrics.js";
import { recall } from "../../../knowledge/store.js";
import { knowledgeKey, takeKnowledgeSnapshot, type Audience } from "../knowledge-snapshot.js";
import { KnowledgeData } from "../knowledge.js";

// A test can script the native ranker's scores; every other test uses the real one.
const ranker = vi.hoisted(() => ({ script: undefined as undefined | ((query: string, entries: KnowledgeEntry[]) => Array<{ id: string; score: number; matched: string[]; exact: boolean }>) }));
vi.mock("../../../knowledge/native-rank.js", async (original) => {
  const real = await original<typeof import("../../../knowledge/native-rank.js")>();
  return { ...real, rankNative: (query: string, entries: KnowledgeEntry[], aids?: boolean) => ranker.script ? { hits: ranker.script(query, entries) } : real.rankNative(query, entries, aids) };
});

const NOW = Date.parse("2026-11-24T18:00:00.000Z");
const at = (offset = 0) => new Date(NOW + offset).toISOString();
const DAY = 86_400_000;
const PRIVATE = "The explanation remains available only in the detail.";
let base: string, home: string, env: NodeJS.ProcessEnv;
let writer: RecordWriter;
let hooks: DatabaseSync;
let app: ReturnType<typeof createMachineHubApp>;
let cookie: string, csrf: string, clock: number;
const ORIGIN = "http://127.0.0.1:41917";

const location = () => ({ home, isNetwork: () => false });
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe", timeout: 5_000, windowsHide: true });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-hub-knowledge-")));
  home = join(base, "home");
  env = { MEX_OFF: "1", CLAUDE_CONFIG_DIR: join(base, "claude"), CODEX_HOME: join(base, "codex") };
  writer = openRecord(location());
  hooks = new DatabaseSync(writer.location.hooks);
  const schema = resolve("native/record/schema/hooks");
  for (const file of readdirSync(schema).filter((name) => name.endsWith(".sql")).sort()) {
    hooks.exec(readFileSync(join(schema, file), "utf8"));
    hooks.exec(`PRAGMA user_version=${Number(file.slice(0, 4))}`);
  }
  hooks.exec("PRAGMA journal_mode=WAL");
  clock = NOW;
  const sessions = new HubSessions(home, () => clock);
  const signed = sessions.create();
  cookie = `${sessions.cookieName}=${signed.cookie}`;
  csrf = signed.session.csrfToken;
  app = createMachineHubApp({ ...location(), sessions, homeId: "test-home", version: "test", mode: "terminal", env, now: () => clock });
});

afterEach(async () => {
  ranker.script = undefined;
  app.close();
  await setImmediate();
  hooks.close();
  writer.close();
  rmSync(base, { recursive: true, force: true });
});

function project(name: string, track = false) {
  const path = join(base, name);
  mkdirSync(path);
  if (track) {
    git(path, "init", "-b", "main");
    git(path, "config", "user.name", "Test Author");
    git(path, "config", "user.email", "test-author@example.test");
    git(path, "commit", "--allow-empty", "-m", "Initial commit for " + name);
  }
  const { id } = writer.register(projectIdentity(path));
  // The record keys checkouts by their compared form, lowercased on Windows.
  return { id, path: checkoutKey(path) };
}

function entry(id: string, oneLine: string, metadata: Partial<KnowledgeEntry["mex"]> = {}, text = PRIVATE): KnowledgeEntry {
  return {
    mex: { id, one_line: oneLine, kind: "rule", scope: ["**"], source: { type: "person", ref: "mex note 2026-11-23", quote: text },
      evidence: "person", checks: [], status: "active", created: "2026-11-23", ...metadata },
    text,
  };
}

function save(repo: ReturnType<typeof project>, audience: "onlyYou" | "team", value: KnowledgeEntry, subfolder = "") {
  const root = audience === "team" ? join(repo.path, ".mex", "learned", subfolder) : join(home, "projects", repo.id, "notes");
  const path = join(root, value.mex.id + ".md");
  mkdirSync(root, { recursive: true });
  writeFileSync(path, serializeEntry(value));
  return path;
}

function hint(repo: ReturnType<typeof project>, text = "Build outputs are disposable because source files are canonical.") {
  const path = join(env.CLAUDE_CONFIG_DIR!, "projects", repo.path.replace(/[^a-zA-Z0-9]/gu, "-"), "memory", "build.md");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, NOW / 1_000, NOW / 1_000);
  const options = { ...location(), projectPath: repo.path, env, consumerAgent: "codex" };
  expect(refreshHints(options, new Date(NOW)).imported).toBe(1);
  return readHints(options, new Date(NOW)).entries[0].entry;
}

const recordedChecks = (): KnowledgeEntry["mex"]["checks"] => [
  { kind: "source", role: "complete", target: { file: "README.md" }, saw: { hash: hash("Setup") }, files: {} },
];

function verdict(repo: ReturnType<typeof project>, id: string, value: string, path = repo.path) {
  hooks.prepare("INSERT INTO verdicts VALUES(?,?,?,?,?,?)").run(repo.id, path, id, value, "inputs", at(-DAY));
}

function key(repo: ReturnType<typeof project>, audience: Audience, id: string) {
  return knowledgeKey(repo.id, audience, id);
}

const snapshot = () => takeKnowledgeSnapshot(location(), undefined, () => NOW, new AbortController().signal, env);

describe("Knowledge snapshot", () => {
  it("loads compact metadata from each audience and the representative checkout", async () => {
    const repo = project("repo");
    const worktree = join(base, "worktree");
    mkdirSync(worktree);
    writer.db.prepare("INSERT INTO checkouts(project_id,path,state) VALUES(?,?,'on')").run(repo.id, worktree);
    hooks.prepare("INSERT INTO sessions VALUES(?,?,?,?,?,?,0)").run("latest", "codex", repo.id, worktree, at(), at());

    save(repo, "onlyYou", entry("mx_personal", "ＡＰＩ boundaries", { scope: ["apps/api/**", "tests/**"], checks: recordedChecks() }, "x".repeat(505) + " Hidden search tail"));
    save(repo, "onlyYou", entry("mx_proposed", "Proposed decision", { kind: "decision", status: "proposed" }));
    save(repo, "team", entry("mx_default", "Another checkout"));
    save({ ...repo, path: worktree }, "team", entry("mx_teamrule", "A shared rule", { checks: recordedChecks() }), "rule");
    const observed = hint(repo);
    // Hint sources belong to the selected project; make them discoverable from the other worktree too.
    const claude = env.CLAUDE_CONFIG_DIR!;
    writeFileSync(join(claude, "settings.json"), JSON.stringify({ autoMemoryDirectory: join(claude, "projects", repo.path.replace(/[^a-zA-Z0-9]/gu, "-"), "memory") }));
    verdict(repo, "mx_personal", "held", worktree);
    verdict(repo, "mx_teamrule", "changed", worktree);
    verdict(repo, "mx_proposed", "broken", worktree);
    verdict(repo, observed.mex.id, "unknown", worktree);

    const result = (await snapshot()).projects.get(repo.id)!;
    const { rows } = result;
    expect(result.partial).toBeUndefined();
    expect(rows.size).toBe(4);
    expect(rows.get(key(repo, "onlyYou", "mx_personal"))).toMatchObject({ status: "limited", scope: ["apps/api/**", "tests/**"], revision: /^[\da-f]{64}$/u });
    const personal = rows.get(key(repo, "onlyYou", "mx_personal"))!;
    expect(personal.search).toContain(" hidden search tail api boundaries ");
    expect(personal).not.toHaveProperty("text");
    expect(rows.get(key(repo, "onlyYou", "mx_proposed"))?.status).toBe("noCheck");
    expect(rows.get(key(repo, "team", "mx_teamrule"))).toMatchObject({ checkout: worktree, status: "codeChanged" });
    expect(rows.get(key(repo, "hint", observed.mex.id))?.status).toBe("noCheck");
  });

  it("returns the rows read before the byte limit and labels the repo partial", async () => {
    const repo = project("large");
    for (let i = 0; i < 600; i++) {
      const value = entry("mx_large" + i, "A large note", {}, "y".repeat(KNOWLEDGE_LIMITS.textCharacters));
      save(repo, "onlyYou", value);
    }
    const result = (await snapshot()).projects.get(repo.id)!;
    expect(result.partial).toMatch(/reading limit/u);
    expect(result.rows.size).toBeGreaterThan(0);
    expect(result.rows.size).toBeLessThan(600);
  });
});


function get(path: string, signed = true) {
  return app.request(ORIGIN + "/api/v1/knowledge" + path, {
    headers: { host: new URL(ORIGIN).host, ...(signed ? { cookie } : {}) },
  });
}

async function page(query = "", wait = true) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await get(query);
    expect(response.status).toBe(200);
    const data = MachineKnowledgePageSchema.parse(await response.json());
    if (!wait || !data.updatingSince) return data;
    await setImmediate();
  }
  throw new Error("Snapshot did not finish");
}

let delivery = 0;
function receipt(repo: ReturnType<typeof project>, id: string, time: string, action = "given", moment = "read") {
  const session = "session-" + repo.id;
  hooks.prepare("INSERT OR IGNORE INTO sessions VALUES(?,?,?,?,?,?,0)").run(session, "codex", repo.id, repo.path, at(), at());
  hooks.prepare("INSERT OR IGNORE INTO epochs(session_id,agent_id,epoch,started_at) VALUES(?,'codex',0,?)").run(session, at());
  hooks.prepare(`INSERT INTO deliveries(id,session_id,agent_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout)
    VALUES(?,?,'codex',0,?,?,?,'one-line',0,?,?,?)`).run(String(delivery++), session, time, moment, id, action, repo.id, repo.path);
}

describe("Knowledge list", () => {
  it("keeps Deep analysis suggestions separate from saved items and scopes them before paging", async () => {
    const repo = project("router"), other = project("tools");
    const proposed = (id: string, text: string) => entry(id, text, {
      status: "proposed", evidence: "review",
      source: { type: "review", ref: "https://github.com/acme/api/pull/32", producer: "learn-deeper", quote: text },
    });
    save(repo, "onlyYou", proposed("mx_deepone", "Escape wildcards"));
    save(repo, "onlyYou", proposed("mx_deeptwo", "Match route segments"));
    save(other, "onlyYou", proposed("mx_deepother", "Use the fixture"));
    save(repo, "onlyYou", entry("mx_savednote", "Keep this note"));
    verdict(repo, "mx_deepone", "held");

    const saved = await page();
    expect(saved.items.map(item => item.id)).toEqual(["mx_savednote"]);
    expect(saved.counts.status).toMatchObject({ notChecked: 0, noCheck: 1 });
    expect((await page("?status=notChecked")).total).toBe(0);
    expect((await page("?status=noCheck")).total).toBe(1);
    expect((await page("?status=proposed")).total).toBe(3);
    const query = "?repo=" + repo.id + "&status=proposed&limit=1";
    const first = await page(query);
    expect(first.total).toBe(2);
    expect(first.items).toMatchObject([{ id: "mx_deepone", proposal: true }]);
    expect(first.counts.status).toMatchObject({ notChecked: 0, noCheck: 0 });
    const second = await page(query + "&cursor=" + first.nextCursor);
    expect(second.items).toMatchObject([{ id: "mx_deeptwo", proposal: true }]);

    const landing = MachineKnowledgeLandingSchema.parse(await (await get("/landing?repo=" + repo.id)).json());
    expect(landing.proposalCount).toBe(2);
    expect(landing.breakdown).toEqual({ personal: 1, team: 0, trial: 0 });
    expect(landing.groups.byKind).toMatchObject([{ count: 1, statusCounts: { notChecked: 0, noCheck: 1 } }]);
    expect(landing.groups.byArea).toMatchObject([{ count: 1, topItems: [{ id: "mx_savednote" }] }]);
    const onlyProposals = MachineKnowledgeLandingSchema.parse(await (await get("/landing?repo=" + other.id)).json());
    expect(onlyProposals.proposalCount).toBe(1);
    expect(onlyProposals.groups).toEqual({ byArea: [], byKind: [] });
  });

  it("separates notes without code checks from checks awaiting a result across lists, details and groups", async () => {
    const repo = project("checkless");
    save(repo, "onlyYou", entry("mx_personal", "Remember the release contact"));
    save(repo, "team", entry("mx_sharedrule", "Remember the meeting day"));
    save(repo, "onlyYou", entry("mx_firstcheck", "Watch README changes", { checks: recordedChecks() }));
    verdict(repo, "mx_personal", "held");
    verdict(repo, "mx_sharedrule", "broken");

    const saved = await page();
    expect(saved.total).toBe(3);
    expect(saved.counts.status).toEqual({ noCheck: 2, notChecked: 1, upToDate: 0, limited: 0, codeChanged: 0, outOfDate: 0 });
    expect((await page("?status=noCheck")).items.map(item => item.id).sort()).toEqual(["mx_personal", "mx_sharedrule"]);
    expect((await page("?status=no-check&audience=team")).items).toMatchObject([{ id: "mx_sharedrule", status: "noCheck" }]);
    expect((await page("?status=notChecked")).items).toMatchObject([{ id: "mx_firstcheck", status: "notChecked" }]);
    const landing = MachineKnowledgeLandingSchema.parse(await (await get("/landing?repo=" + repo.id)).json());
    expect(landing.groups.byKind[0].statusCounts).toEqual(saved.counts.status);
    expect(landing.groups.byArea[0].statusCounts).toEqual(saved.counts.status);
    for (const item of saved.items) {
      const opened = await detail(repo, item.audience, item.id);
      const status = item.id === "mx_firstcheck" ? "notChecked" : "noCheck";
      expect(item.status).toBe(status);
      expect(opened).toMatchObject({ status, checkSummary: { status, checkedAt: null } });
      expect(opened.checks).toHaveLength(status === "notChecked" ? 1 : 0);
    }
  });

  it("ignores results from before an exact edit without discarding a check from the same second", async () => {
    const repo = project("edits");
    const edited = (id: string, offset: number) => entry(id, "A revised rule", {
      source: { type: "person", ref: "mex edit " + at(-DAY + offset), quote: PRIVATE }, checks: recordedChecks(),
    });
    save(repo, "onlyYou", edited("mx_newclaim", 1_000));
    save(repo, "team", edited("mx_changedfile", 2_500));
    save(repo, "onlyYou", edited("mx_sameinstant", 999));
    verdict(repo, "mx_newclaim", "held");
    verdict(repo, "mx_changedfile", "broken");
    verdict(repo, "mx_sameinstant", "held");

    const pending = await page("?status=notChecked");
    expect(pending.items.map(item => item.id).sort()).toEqual(["mx_changedfile", "mx_newclaim"]);
    expect(pending.counts.status).toEqual({ upToDate: 0, limited: 1, notChecked: 2, noCheck: 0, codeChanged: 0, outOfDate: 0 });
    const groups = MachineKnowledgeLandingSchema.parse(await (await get("/landing")).json()).groups;
    expect(groups.byKind[0].statusCounts).toEqual(pending.counts.status);
    for (const item of pending.items) {
      const opened = await detail(repo, item.audience, item.id);
      expect(opened).toMatchObject({ status: "notChecked", checks: [{ kind: "source" }],
        checkSummary: { status: "notChecked", checkedAt: null } });
    }
    expect(await detail(repo, "onlyYou", "mx_sameinstant")).toMatchObject({
      status: "limited", checkSummary: { status: "limited", checkedAt: at(-DAY) },
    });
  });

  it("combines filters and body search while keeping totals for the selected repo", async () => {
    const repo = project("repo");
    const other = project("other");
    save(repo, "onlyYou", entry("mx_personal", "ＡＰＩ boundaries", { scope: ["apps/api/**", "tests/**"], checks: recordedChecks() }, "Normalize the request first."));
    save(repo, "team", entry("mx_teamrule", "Different rule", { kind: "fact", scope: ["apps/api/exact.ts"] }));
    save(other, "onlyYou", entry("mx_otherrepo", "Another repo"));
    verdict(repo, "mx_personal", "changed");
    const query = `?repo=${repo.id}&q=Api%20Normalize&status=codeChanged&kind=rule&audience=onlyYou&area=tests%2F**`;
    const initial = await page(query, false);
    expect(initial.updatingSince).toBe(at());
    const result = await page(query);
    expect(result.items.map(({ id }) => id)).toEqual(["mx_personal"]);
    expect(result.counts).toEqual({
      status: { upToDate: 0, limited: 0, codeChanged: 1, outOfDate: 0, notChecked: 0, noCheck: 1 },
      kind: { rule: 1, fact: 1 }, audience: { onlyYou: 1, team: 1 },
    });
    expect((await page(`?repo=${repo.id}&audience=team`)).items.map(({ id }) => id)).toEqual(["mx_teamrule"]);
    expect((await page("?kind=fact")).items.map(({ id }) => id)).toEqual(["mx_teamrule"]);
    expect((await page("?status=codeChanged")).total).toBe(1);
    expect((await page("?area=apps%2Fapi%2F**")).total).toBe(1);
    expect((await page("?q=unrelated")).total).toBe(0);
    expect((await page("?q=normal")).total).toBeGreaterThan(0);
    expect((await page("?q=ormalize")).total).toBe(0);
  });

  it("sorts the full list by last use before paging and rejects a stale cursor", async () => {
    const repo = project("repo");
    const other = project("other");
    save(repo, "onlyYou", entry("mx_personal", "Zebra"));
    save(repo, "team", entry("mx_teamrule", "Aardvark"));
    save(other, "onlyYou", entry("mx_otherrepo", "Another repo"));
    receipt(repo, "mx_personal", at(-DAY).replace(".000Z", ".1Z"));
    receipt(repo, "mx_personal", at(-DAY).replace(".000Z", ".101Z"), "replaced");
    receipt(repo, "mx_personal", at(), "shadow");
    receipt(repo, "mx_personal", at(), "given", "correction");
    receipt(repo, "mx_personal", at(-31 * DAY));
    receipt(repo, "mx_personal", at(1));
    receipt(repo, "mx_teamrule", at(-DAY).replace(".000Z", "") + "Z");
    receipt(other, "mx_personal", at(-DAY));
    const first = await page("?limit=1");
    expect(first.nextCursor).toBeTruthy();
    expect(first.items[0]).toMatchObject({ id: "mx_personal", useCount30Days: 2, lastUsedAt: at(-DAY).replace(".000Z", ".101000000Z") });
    const second = "?limit=1&cursor=" + first.nextCursor;
    const result = await page(second);
    expect(result.items[0]).toMatchObject({ id: "mx_teamrule", useCount30Days: 1 });
    expect((await page("?limit=1&cursor=" + result.nextCursor)).items[0]).toMatchObject({ id: "mx_otherrepo", useCount30Days: 0, lastUsedAt: null });
    expect(await (await get(second + "&kind=rule")).json()).toMatchObject({ status: 400 });
    clock += 120_001;
    await page("?limit=1");
    expect(await (await get(second)).json()).toMatchObject({ status: 409, code: "KNOWLEDGE_CHANGED" });
  });

  it("keeps the last good page during a refresh and a pending note directory swap", async () => {
    const repo = project("repo");
    const id = "mx_personal";
    const file = save(repo, "onlyYou", entry(id, "Original claim"));
    await page();
    clock += 120_001;
    const pending = join(dirname(dirname(file)), "notes.pending");
    writeFileSync(pending, "Changing notes");
    const updating = await page("", false);
    expect(updating.items[0].oneLine).toBe("Original claim");
    expect(updating.updatingSince).toBeDefined();
    const preserved = await page();
    expect(preserved.items[0].oneLine).toBe("Original claim");
    expect(preserved.partial).toEqual([{ repoId: repo.id, note: "Some items in this repo couldn’t be read." }]);
    rmSync(pending);
    save(repo, "onlyYou", entry(id, "New claim"));
    clock += 120_001;
    expect((await page()).items[0].oneLine).toBe("New claim");
  });

  it("uses the time index to cap receipt reads before grouping", () => {
    const plan = hooks.prepare(`EXPLAIN QUERY PLAN WITH ${usageRange} SELECT count(*) FROM recent`)
      .all(at(-30 * DAY), at(), 100, 100_000);
    expect(plan.some((row) => String(row.detail).includes("SEARCH deliveries USING INDEX deliveries_ts (ts>? AND ts<?)"))).toBe(true);
    expect(plan.some((row) => String(row.detail).includes("TEMP B-TREE FOR ORDER BY"))).toBe(false);
  });

  it("requires a session and rejects invalid or unregistered repo and limit values", async () => {
    expect((await get("", false)).status).toBe(401);
    expect((await get("?repo=../elsewhere")).status).toBe(400);
    expect((await get("?repo=f-" + "a".repeat(24))).status).toBe(404);
    expect((await get("?limit=101")).status).toBe(400);
  });
});

it("C7 groups by kind and all scopes without mixing project areas", async () => {
  const repo = project("repo");
  const other = project("other");
  save(repo, "team", entry("mx_teamrule", "Code detail", { scope: ["apps/api/**", "tests/**", "tests/**"], checks: recordedChecks() }));
  save(repo, "onlyYou", entry("mx_personal", "Broken note", { checks: recordedChecks() }));
  save(repo, "onlyYou", entry("mx_otherrule", "Aardvark"));
  save(repo, "onlyYou", entry("mx_evenmore", "Zebra"));
  save(other, "onlyYou", entry("mx_another", "Rule from another repo", { scope: ["tests/**"] }));
  verdict(repo, "mx_teamrule", "changed");
  verdict(repo, "mx_personal", "broken");
  receipt(repo, "mx_teamrule", at(-1_000));
  receipt(repo, "mx_evenmore", at(-2_000));
  await page();
  const data = MachineKnowledgeLandingSchema.parse(await (await get("/landing")).json());
  expect(data.breakdown).toEqual({ personal: 4, team: 1, trial: 0 });
  expect(data).not.toHaveProperty("needsLook");
  expect(data.groups.byKind[0].topItems.map(({ id }) => id)).toEqual(["mx_teamrule", "mx_evenmore", "mx_otherrule"]);
  expect(data.groups.byArea.map(({ pattern, repoId, count }) => [pattern, repoId, count])).toEqual([
    ["**", undefined, 3], ["apps/api/**", repo.id, 1], ...[repo.id, other.id].sort().map((id) => ["tests/**", id, 1]),
  ]);
  const scoped = MachineKnowledgeLandingSchema.parse(await (await get("/landing?repo=" + other.id)).json());
  expect(scoped.groups.byKind[0].count).toBe(1);
  expect(scoped.breakdown).toEqual({ personal: 1, team: 0, trial: 0 });
});

const itemPath = (repo: ReturnType<typeof project>, audience: Audience, id: string) =>
  "/items/" + encodeURIComponent(key(repo, audience, id));

async function detail(repo: ReturnType<typeof project>, audience: Audience, id: string) {
  const response = await get(itemPath(repo, audience, id));
  expect(response.status).toBe(200);
  return MachineKnowledgeDetailSchema.parse(await response.json());
}

describe("Knowledge detail", () => {
  it("reads the open file, shows definitions with one saved status, and projects personal history", async () => {
    const repo = project("repo");
    const id = "mx_personal";
    const checks: KnowledgeEntry["mex"]["checks"] = [
      { kind: "section", role: "complete", target: { file: "README.md", heading: "Install" }, saw: { hash: hash("Install") }, files: {} },
      { kind: "source", role: "supporting", target: { file: "docs/setup.md" }, saw: { hash: hash("Setup") }, files: {} },
    ];
    const value = entry(id, "A scoped note", {
      scope: ["apps/api/**", "tests/check.ts"], checks,
      source: { type: "person", ref: "mex edit 2026-11-24", quote: PRIVATE },
    });
    const file = save(repo, "onlyYou", value);
    // Exact revisions preserve CRLF and a BOM, even though the parser ignores both.
    writeFileSync(file, "\ufeff" + readFileSync(file, "utf8").replace(/\n/gu, "\r\n"));
    verdict(repo, id, "held");
    receipt(repo, id, at(-5_000));
    writer.db.prepare("INSERT INTO judgements VALUES(?,?,?,?,?)").run(repo.id, id, "inputs", "still-true", at(-2_000));
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(repo.id, "learning.note." + id, JSON.stringify({ at: at(-DAY), sessions: ["private-session-id"] }));

    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(repo.id, "learning.deep.note." + id, JSON.stringify({
      hash: hash(readFileSync(file, "utf8")), evidenceDay: "2026-11-20", sources: [{ link: "private-proof-link" }],
    }));
    const result = await detail(repo, "onlyYou", id);
    expect(result).toMatchObject({
      oneLine: "A scoped note", text: PRIVATE, evidence: PRIVATE, checkSummary: { status: "limited", checkedAt: at(-DAY) },
      checks: [{ kind: "section", target: "Install in README.md", result: null }, { kind: "source", target: "docs/setup.md", result: null }],
      source: { type: "note", edited: true }, useCount30Days: 1,
      history: [{ type: "added" }, { type: "edited" }, { type: "learned" }, { type: "evidence", at: "2026-11-20T00:00:00.000Z" }, { type: "model-check", outcome: "still true" }],
      revision: hash(readFileSync(file, "utf8")).slice(7),
    });
    expect(JSON.stringify(result)).not.toMatch(/private-session-id|private-proof-link/u);
  });

  it("reads older counts and preserves saved summaries even when individual results were omitted", async () => {
    const counts = { upToDate: 1, notChecked: 0, codeChanged: 0, outOfDate: 0 };
    expect(MachineKnowledgeStatusCountsSchema.parse(counts)).toEqual({ ...counts, limited: 0, noCheck: 0 });
    const repo = project("legacy");
    save(repo, "onlyYou", entry("mx_legacy", "Track README", { checks: recordedChecks() }));
    verdict(repo, "mx_legacy", "held");
    const oldDetail = { ...await detail(repo, "onlyYou", "mx_legacy"), checks: [] };
    expect(MachineKnowledgeDetailSchema.parse(oldDetail)).toMatchObject({
      status: "limited", checks: [], checkSummary: { status: "limited", checkedAt: at(-DAY) },
    });
  });

  it("uses real git history through a rename, and still shows a team note when git fails", async () => {
    const repo = project("repo", true);
    const id = "mx_teamrule";
    const original = save(repo, "team", entry(id, "A shared rule"));
    git(repo.path, "add", "--", original);
    git(repo.path, "commit", "-m", "Add a shared rule");
    mkdirSync(join(dirname(original), "rule"));
    const moved = join(dirname(original), "rule", id + ".md");
    git(repo.path, "mv", "--", original, moved);
    git(repo.path, "commit", "-m", "Move the shared rule");
    const result = await detail(repo, "team", id);
    expect(result).toMatchObject({
      checkout: repo.path, source: { type: "team", checkout: repo.path, path: ".mex/learned/rule/mx_teamrule.md" },
      history: [{ type: "git", actor: "Test Author", action: "edited" }, { type: "git", actor: "Test Author", action: "added" }],
    });
    expect(JSON.stringify(result)).not.toContain("test-author@example.test");
    rmSync(join(repo.path, ".git"), { recursive: true });
    expect((await detail(repo, "team", id)).history).toEqual([{ type: "added", at: "2026-11-23T00:00:00.000Z" }]);
  });

  it("reads an observed hint from its verified source and rejects unknown and malformed IDs", async () => {
    const repo = project("repo");
    const observed = hint(repo);
    const result = await detail(repo, "hint", observed.mex.id);
    expect(result).toMatchObject({ text: observed.text, source: { type: "agent-memory", agent: "claude-code", observations: 1 } });
    expect((await get(itemPath(repo, "hint", "mx_missing"))).status).toBe(404);
    expect((await get(itemPath(repo, "onlyYou", "../mx_missing"))).status).toBe(400);
  });

  it("serves GETs without changing either database, WAL, or the entry files", async () => {
    const repo = project("repo");
    const file = save(repo, "onlyYou", entry("mx_personal", "A note"));
    const team = save(repo, "team", entry("mx_teamrule", "A team note"));
    const observed = hint(repo);
    const hintFile = join(home, "projects", repo.id, "hints", observed.mex.id + ".md");
    receipt(repo, "mx_personal", at());
    const paths = [file, team, hintFile, writer.location.record, writer.location.record + "-wal", writer.location.hooks, writer.location.hooks + "-wal"];
    const before = paths.map((path) => readFileSync(path));
    await page();
    await get("/landing");
    await get("/forgotten");
    await detail(repo, "onlyYou", "mx_personal");
    await detail(repo, "team", "mx_teamrule");
    await detail(repo, "hint", observed.mex.id);
    expect(paths.map((path) => readFileSync(path))).toEqual(before);
  });
});

it("pages across dated retirement markers and retired team files, with each item's line", async () => {
  const repo = project("repo");
  const other = project("other");
  const retirement = { reason: "Private reason", by: "mex forget", at: "2026-11-22" };
  const forgottenMetadata = { reason: retirement.reason, disposition: "forgotten" };
  const observed = hint(repo);
  saveTombstone(writer, repo.id, observed, retirement);
  save(repo, "team", entry("mx_zzzzteam", "A retired team claim", { status: "retired", retired: retirement }));
  saveTombstone(writer, repo.id, entry("mx_zzzzteam", "A personal copy of the team claim"), retirement);
  for (let i = 0; i < 51; i++) {
    saveTombstone(writer, repo.id, entry("mx_retired" + String(i).padStart(2, "0"), "A retired personal claim"), retirement);
  }
  saveTombstone(writer, other.id, entry("mx_otherrepo", "Forgotten elsewhere"), retirement);
  expect((await page()).items).toEqual([]);
  const firstQuery = "/forgotten?repo=" + repo.id;
  const first = MachineForgottenPageSchema.parse(await (await get(firstQuery)).json());
  expect(first.items).toHaveLength(50);
  expect(first.nextCursor).toBeTruthy();
  expect(first.items.find(({ id }) => id === observed.mex.id)).toEqual({
    id: observed.mex.id, repoId: repo.id, audience: "hint", at: "2026-11-22T00:00:00.000Z", ...forgottenMetadata,
    oneLine: observed.mex.one_line, kind: observed.mex.kind,
  });
  const response = await get(firstQuery + "&cursor=" + first.nextCursor);
  const second = MachineForgottenPageSchema.parse(await response.json());
  expect(second.items).toHaveLength(4);
  expect(second.items.slice(-2)).toEqual([
    { id: "mx_zzzzteam", repoId: repo.id, audience: "onlyYou", at: "2026-11-22T00:00:00.000Z", ...forgottenMetadata,
      oneLine: "A personal copy of the team claim", kind: "rule" },
    { id: "mx_zzzzteam", repoId: repo.id, audience: "team", at: "2026-11-22T00:00:00.000Z", ...forgottenMetadata,
      oneLine: "A retired team claim", kind: "rule" },
  ]);
  expect(second.nextCursor).toBeNull();
  // What the item said is shown; its body, hash and revision never are.
  expect(JSON.stringify([first, second])).not.toMatch(/claim_hash|revision|explanation remains/u);
});

function post(path: string, body: unknown, idempotency: string = crypto.randomUUID(), overrides: Record<string, string> = {}) {
  return app.request(ORIGIN + "/api/v1/knowledge" + path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { host: new URL(ORIGIN).host, origin: ORIGIN, cookie, "x-mex-csrf": csrf, "content-type": "application/json",
      ...(idempotency ? { "Idempotency-Key": idempotency } : {}), ...overrides },
  });
}

describe("Deep analysis suggestions in Knowledge", () => {
  const id = "mx_deep" + "a".repeat(32);
  const text = "Keep route names unique.";
  const suggestion = () => entry(id, text, {
    status: "proposed", evidence: "review", scope: ["src/**"],
    source: { producer: "learn-deeper", type: "review", ref: "https://github.com/example/repo/pull/42", quote: "Use distinct names." },
    checks: [{ kind: "scope", target: { glob: "src/**" }, role: "complete", saw: { count: 1 }, files: {} }],
  }, text);

  it("links a single captured comment on the original pull request and otherwise keeps the safe PR link", async () => {
    const repo = project("repo");
    const entry = suggestion();
    const base = entry.mex.source.ref;
    async function link(...urls: string[]) {
      entry.mex.checks = urls.map(url => ({ kind: "source", role: "supporting", target: { url }, files: {}, saw: { hash: hash("review") } }));
      save(repo, "onlyYou", entry);
      return (await detail(repo, "onlyYou", id)).sourceUrl;
    }
    for (const fragment of ["#issuecomment-5448384117", "#discussion_r123", "#pullrequestreview-42"]) {
      expect(await link(base + fragment)).toBe(base + fragment);
    }
    expect(await link(base + "#issuecomment-1", base + "#issuecomment-2")).toBe(base);
    expect(await link(base + "#discussion_r2?other=1")).toBe(base);
    expect(await link(base + "9#issuecomment-1")).toBe(base);
    expect(await link("https://other.example/pull/42#discussion_r1")).toBe(base);
    entry.mex.source.ref = base + "?other=1";
    expect(await link(base + "#issuecomment-1")).toBeUndefined();
  });

  it("offers a decision, never a previous check, and saves a real local check on approval", async () => {
    const repo = project("repo", true);
    mkdirSync(join(repo.path, "src"));
    writeFileSync(join(repo.path, "src/routes.ts"), "export const routes = [];");
    const file = save(repo, "onlyYou", suggestion());
    verdict(repo, id, "broken");
    const path = itemPath(repo, "onlyYou", id);
    const opened = await detail(repo, "onlyYou", id);
    expect(opened).toMatchObject({ proposal: true, checks: [], status: "notChecked", checkSummary: { checkedAt: null } });
    expect(opened.editBlocked).toBeUndefined();
    expect((await snapshot()).projects.get(repo.id)?.rows.get(opened.key)).toMatchObject({ proposal: true, status: "notChecked" });
    const request = { expectedRevision: opened.revision };
    const check = await post(path + "/check", request);
    expect(check.status).toBe(400);
    expect(await check.text()).toContain("Accept this suggestion first");
    expect(parseEntry(readFileSync(file, "utf8")).mex.status).toBe("proposed");

    vi.stubEnv("MEX_HOOK_BINARY", await behaviorHookBinary(base));
    try {
      const result = await post(path + "/permanent", request);
      expect(result.status).toBe(200);
      const accepted = MachineKnowledgeDetailSchema.parse(await result.json());
      expect(accepted).toMatchObject({ id, trial: false, sourceUrl: suggestion().mex.source.ref, checks: [{ kind: "scope" }] });
      expect(accepted.proposal).toBeUndefined();
      expect(accepted.checkSummary?.checkedAt).toEqual(expect.any(String));
      expect(accepted.checkSummary?.checkedAt).not.toBe(at(-DAY));
      expect(parseEntry(readFileSync(file, "utf8")).mex.status).toBe("active");
      expect(writer.setting(repo.id, "learning.deep.trial." + id)).toBe("permanent");
    } finally { vi.unstubAllEnvs(); }
  }, 300_000);

  it("accepts an explicit edit atomically, with the person's words and no old evidence", async () => {
    const repo = project("repo");
    const file = save(repo, "onlyYou", suggestion());
    const path = itemPath(repo, "onlyYou", id);
    verdict(repo, id, "held");
    const { revision } = await detail(repo, "onlyYou", id);
    const request = { expectedRevision: revision, text: "Choose unique names for router parameters." };
    expect((await post(path + "/edit", request)).status).toBe(404);
    expect(parseEntry(readFileSync(file, "utf8")).mex.status).toBe("proposed");
    const result = await post(path + "/edit", { ...request, approveProposal: true });
    expect(result.status).toBe(200);
    const saved = MachineKnowledgeDetailSchema.parse(await result.json());
    expect(saved).toMatchObject({ id, text: request.text, source: { type: "note", edited: true },
      checks: [], status: "noCheck", checkSummary: { status: "noCheck", checkedAt: null } });
    expect(saved.proposal).toBeUndefined();
    expect(saved.sourceUrl).toBeUndefined();
    expect(parseEntry(readFileSync(file, "utf8")).mex).toMatchObject({ status: "active", source: { type: "person", quote: request.text } });
    expect(writer.setting(repo.id, "learning.deep.trial." + id)).toBe("permanent");
  });

  it("rejects stale approvals, edits and dismissals after a different tab accepts the proposal", async () => {
    const repo = project("repo");
    const file = save(repo, "onlyYou", suggestion());
    const path = itemPath(repo, "onlyYou", id);
    const request = { expectedRevision: (await detail(repo, "onlyYou", id)).revision };
    expect((await post(path + "/permanent", request)).status).toBe(200);
    const accepted = readFileSync(file, "utf8");
    expect((await post(path + "/permanent", request)).status).toBe(409);
    expect((await post(path + "/edit", { ...request, text: "A stale edit.", approveProposal: true })).status).toBe(409);
    expect((await post(path + "/forget", request)).status).toBe(409);
    expect(readFileSync(file, "utf8")).toBe(accepted);
  });

  it("rejects malformed revisions and never treats an active item or previous refusal as a new approval", async () => {
    const repo = project("repo");
    const file = save(repo, "onlyYou", suggestion());
    const path = itemPath(repo, "onlyYou", id);
    const opened = await detail(repo, "onlyYou", id);
    const edit = { text: "A different statement.", approveProposal: true };
    expect((await post(path + "/permanent", { expectedRevision: "invalid" })).status).toBe(400);
    expect((await post(path + "/edit", edit)).status).toBe(400);
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(repo.id, "learning.deep.refused." + id, "true");
    expect((await post(path + "/permanent", { expectedRevision: opened.revision })).status).toBe(404);
    expect((await post(path + "/edit", { ...edit, expectedRevision: opened.revision })).status).toBe(409);
    expect(readFileSync(file, "utf8")).toBe(serializeEntry(suggestion()));
    const active = suggestion();
    active.mex.status = "active";
    const other = project("other");
    const activeFile = save(other, "onlyYou", active);
    const activePath = itemPath(other, "onlyYou", id);
    const expectedRevision = (await detail(other, "onlyYou", id)).revision;
    expect((await post(activePath + "/permanent", { expectedRevision })).status).toBe(400);
    expect((await post(activePath + "/edit", { ...edit, expectedRevision })).status).toBe(409);
    expect(readFileSync(activeFile, "utf8")).toBe(serializeEntry(active));
  });

  it("dismisses a suggestion and hides earlier refusals without opening another question", async () => {
    const repo = project("repo");
    const file = save(repo, "onlyYou", suggestion());
    const path = itemPath(repo, "onlyYou", id);
    const { revision } = await detail(repo, "onlyYou", id);
    expect((await post(path + "/forget", { expectedRevision: revision })).status).toBe(200);
    expect(parseEntry(readFileSync(file, "utf8")).mex.status).toBe("retired");
    expect(writer.setting(repo.id, "learning.deep.refused." + id)).toBeTruthy();
    expect((await get(path)).status).toBe(404);
    const another = project("another");
    save(another, "onlyYou", suggestion());
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(another.id, "learning.deep.refused." + id, "true");
    expect((await snapshot()).projects.get(another.id)?.rows.size).toBe(0);
    expect((await get(itemPath(another, "onlyYou", id))).status).toBe(404);
  });
});

describe("Knowledge writes", () => {
  it("creates a note in the selected home and replays identical concurrent requests once", async () => {
    const repo = project("repo");
    const payload = { repoId: repo.id, text: "Keep fixtures in the package that uses them.", kind: "rule", scope: ["tests/**"] };
    const [first, replay] = await Promise.all([post("/notes", payload, "create"), post("/notes", payload, "create")]);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    const saved = MachineKnowledgeDetailSchema.parse(await first.json());
    expect(await replay.json()).toEqual(saved);
    expect(saved).toMatchObject({ ...payload, revision: /^[a-f0-9]{64}$/u, audience: "onlyYou" });
    expect(readdirSync(join(home, "projects", repo.id, "notes"))).toEqual([saved.id + ".md"]);
    expect((await page()).items.map(({ id }) => id)).toEqual([saved.id]);
    expect(writer.db.prepare("SELECT project_id FROM jobs WHERE kind='native-files'").all()).toContainEqual({ project_id: repo.id });
    expect((await post("/notes", { ...payload, text: "Different." }, "create")).status).toBe(409);
  });

  it("G4 edits a personal note and returns the current bytes when the file changes between open and save", async () => {
    const repo = project("repo");
    const id = "mx_editme";
    const file = save(repo, "onlyYou", entry(id, "First version"));
    const opened = await detail(repo, "onlyYou", id);
    save(repo, "onlyYou", entry(id, "Newer version", {}, "This change was saved by the terminal."));
    const path = itemPath(repo, "onlyYou", id) + "/edit";
    const request = { expectedRevision: opened.revision, text: "My browser edit.", oneLine: "Keep the new rule" };
    const response = await post(path, request, "conflict");
    expect(response.status).toBe(409);
    const conflict = MachineKnowledgeConflictSchema.parse(await response.json());
    expect(conflict).toMatchObject({ code: "REVISION_CONFLICT", current: { oneLine: "Newer version" }, attempted: request });
    expect(readFileSync(file, "utf8")).toContain("This change was saved by the terminal.");
    const success = await post(path, { ...request, expectedRevision: conflict.current.revision }, "resolve");
    expect(success.status).toBe(200);
    expect(MachineKnowledgeDetailSchema.parse(await success.json())).toMatchObject({ text: request.text, oneLine: request.oneLine, source: { edited: true } });
  });

  it("previews exact team bytes, then applies only the approved revision in a registered checkout", async () => {
    const repo = project("repo", true);
    const other = project("another", true);
    const id = "mx_editteam";
    const file = save(repo, "team", entry(id, "Current rule"), "rule");
    writeFileSync(file, "\ufeff" + readFileSync(file, "utf8"));
    const before = readFileSync(file);
    const opened = await detail(repo, "team", id);
    const path = itemPath(repo, "team", id) + "/edit";
    const body = { expectedRevision: opened.revision, text: "The reviewed rule and its explanation.", checkout: repo.path };
    const unregistered = await post(path, { ...body, checkout: other.path });
    expect(unregistered.status).toBe(404);
    const preview = MachineKnowledgePreviewReplySchema.parse(await (await post(path, body, "preview")).json()).preview;
    expect(preview).toMatchObject({ path: ".mex/learned/rule/mx_editteam.md", checkout: repo.path });
    expect(preview.diff).toContain("+  one_line: The reviewed rule and its explanation.");
    expect(readFileSync(file)).toEqual(before);

    const apply = { ...body, apply: true, previewRevision: preview.revision };
    clock += DAY; // A reviewed edit keeps the time bound to its preview.
    const success = await post(path, apply, "apply");
    expect(success.status).toBe(200);
    expect(MachineKnowledgeDetailSchema.parse(await success.json()).text).toBe(body.text);
    const updated = await detail(repo, "team", id);
    const next = { ...body, expectedRevision: updated.revision, text: "A second reviewed change." };
    const nextPreview = MachineKnowledgePreviewReplySchema.parse(await (await post(path, next)).json()).preview;
    save(repo, "team", entry(id, "Terminal update"), "rule");
    const stale = await post(path, { ...next, apply: true, previewRevision: nextPreview.revision });
    expect(stale.status).toBe(409);
    expect(MachineKnowledgeConflictSchema.parse(await stale.json())).toMatchObject({ code: "STALE_PREVIEW", current: { oneLine: "Terminal update" } });
  });

  it("confirms hints as personal notes through the hint service", async () => {
    const repo = project("repo");
    const id = hint(repo).mex.id;
    const opened = await detail(repo, "hint", id);
    const response = await post(itemPath(repo, "hint", id) + "/edit", { expectedRevision: opened.revision, text: "Keep build outputs disposable." });
    expect(response.status).toBe(200);
    expect(MachineKnowledgeDetailSchema.parse(await response.json())).toMatchObject({ id, audience: "onlyYou", kind: "rule" });
    expect((await get(itemPath(repo, "hint", id))).status).toBe(404);
  });

  it("forgets personal notes and hints and reviews a team retirement before applying", async () => {
    const repo = project("repo");
    const personalId = "mx_personal", teamId = "mx_teamrule";
    const file = save(repo, "onlyYou", entry(personalId, "A personal note"));
    const raw = readFileSync(file);
    const hintId = hint(repo).mex.id;
    const teamFile = save(repo, "team", entry(teamId, "A team note"));
    for (const [audience, id] of [["onlyYou", personalId], ["hint", hintId], ["team", teamId]] as const) {
      const opened = await detail(repo, audience, id);
      const path = itemPath(repo, audience, id) + "/forget";
      const body = { reason: "Private retirement reason.", expectedRevision: opened.revision };
      let response = await post(path, body);
      if (audience === "team") {
        const { preview } = MachineKnowledgePreviewReplySchema.parse(await response.json());
        expect(preview.diff).toContain("+  status: retired");
        expect(readFileSync(teamFile, "utf8")).toContain("status: active");
        response = await post(path, { ...body, apply: true, previewRevision: preview.revision });
      }
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id, repoId: repo.id, audience, at: "2026-11-24T00:00:00.000Z", disposition: "forgotten" });
      expect((await get(itemPath(repo, audience, id))).status).toBe(404);
    }
    expect(readFileSync(file)).toEqual(raw);
    expect(readFileSync(teamFile, "utf8")).toContain("status: retired");
    expect((await page()).total).toBe(0);
    const forgotten = MachineForgottenPageSchema.parse(await (await get("/forgotten")).json());
    expect(forgotten.items.map(({ audience }) => audience).sort()).toEqual(["hint", "onlyYou", "team"]);
    expect(forgotten.items.every(item => item.reason === "Private retirement reason.")).toBe(true);
  });

  it("maps a real busy writer to a retryable 503 and lets the same key try again", async () => {
    const repo = project("repo");
    const id = "mx_personal";
    save(repo, "onlyYou", entry(id, "A personal note"));
    const opened = await detail(repo, "onlyYou", id);
    const path = itemPath(repo, "onlyYou", id) + "/edit";
    const body = { expectedRevision: opened.revision, text: "Keep the scoped note." };
    writer.db.exec("BEGIN IMMEDIATE");
    try {
      const response = await post(path, body, "retry");
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "MEX_BUSY", detail: "mex is busy. Try again in a moment." });
    } finally { writer.db.exec("ROLLBACK"); }
    expect((await post(path, body, "retry")).status).toBe(200);
  });

  it("requires cookie, same-origin CSRF, valid IDs and bounded JSON on writes", async () => {
    const repo = project("repo");
    const body = { repoId: repo.id, kind: "fact", text: "A test note" };
    expect((await post("/notes", body, undefined, { cookie: "" })).status).toBe(401);
    expect((await post("/notes", body, "")).status).toBe(400);
    expect((await post("/notes", body, undefined, { origin: "https://example.test" })).status).toBe(403);
    expect((await post("/notes", body, undefined, { "x-mex-csrf": "" })).status).toBe(403);
    expect((await post("/notes", { ...body, repoId: "f-" + "a".repeat(24) })).status).toBe(404);
    expect((await post("/notes", { ...body, repoId: "../elsewhere" })).status).toBe(400);
    expect((await post("/notes", { ...body, text: "A".repeat(70_000) })).status).toBe(400);
    expect((await post(itemPath(repo, "onlyYou", "../outside") + "/forget", {})).status).toBe(400);
  });
});

it("publishes knowledge after a snapshot and a write to every open tab", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const repo = project("repo");
  const open = () => app.request(ORIGIN + "/api/v1/events", { headers: { host: new URL(ORIGIN).host, cookie } });
  const a = (await open()).body!.getReader();
  const b = (await open()).body!.getReader();
  const read = async (reader: ReadableStreamDefaultReader<Uint8Array>) => new TextDecoder().decode((await reader.read()).value);
  const nextChange = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    const message = (await read(reader)).split("\n").find((line) => line.startsWith("data: "));
    return MachineChangeEventSchema.parse(JSON.parse(message!.slice(6))).topics;
  };
  try {
    for (const tab of [a, b]) expect(await read(tab)).toContain(": connected");
    await page();
    await vi.advanceTimersByTimeAsync(2_000);
    for (const tab of [a, b]) expect(await nextChange(tab)).toContain("knowledge");
    expect((await post("/notes", { repoId: repo.id, text: "Keep fixture inputs small.", kind: "rule" }, "stream-write")).status).toBe(201);
    for (const tab of [a, b]) expect(await nextChange(tab)).toEqual(["review", "home", "knowledge"]);
    expect((await page()).total).toBe(1);
  } finally {
    await Promise.all([a.cancel(), b.cancel()]);
    vi.useRealTimers();
  }
});

it("F1 and F4 page and search 10,050 items and 100,050 deliveries while the first snapshot builds", async () => {
  const repo = project("large");
  const count = 10_050;
  const dir = join(home, "projects", repo.id, "notes");
  mkdirSync(dir, { recursive: true });
  const sample = serializeEntry(entry("mx_0000000", "Search all matching entries", {}, "Measure the long list."));
  for (let index = 0; index < count; index++) {
    const id = "mx_" + String(index).padStart(7, "0");
    writeFileSync(join(dir, id + ".md"), sample.replace("mx_0000000", id));
  }
  receipt(repo, "mx_0000000", at(-1000));
  hooks.exec(`WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM n WHERE i<100050)
    INSERT INTO deliveries(id,session_id,agent_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout)
    SELECT 'scale-' || i, d.session_id,d.agent_id,d.epoch,d.ts,d.moment,d.entry_id,d.form,d.tokens,d.action,d.project_id,d.checkout
    FROM n CROSS JOIN (SELECT * FROM deliveries LIMIT 1) d`);
  const start = performance.now();
  expect((await page("?limit=50", false)).updatingSince).toBeDefined();
  const firstResponse = performance.now() - start;
  let first!: ReturnType<typeof MachineKnowledgePageSchema.parse>;
  await expect.poll(async () => {
    first = await page("?limit=50&q=matching%20entries", false);
    return first.updatingSince;
  }, { timeout: process.platform === "win32" ? 60_000 : 15_000 }).toBeUndefined();
  const ready = performance.now() - start;
  expect(first.total).toBe(count);
  expect(first.items).toHaveLength(50);
  expect(first.partial?.some(({ note }) => note.includes("earlier uses"))).toBe(true);
  const second = await page("?limit=50&q=matching%20entries&cursor=" + first.nextCursor);
  expect(second.items).toHaveLength(50);
  expect(second.items.some(item => first.items.some(other => other.key === item.key))).toBe(false);
  expect(firstResponse).toBeLessThan(1_000);
  console.log(`Knowledge scale: initial response ${Math.round(firstResponse)} ms; populated search ${Math.round(ready)} ms; next page ${Math.round(performance.now() - start - ready)} ms`);
}, process.platform === "win32" ? 120_000 : 20_000); // seeding 10,050 note files is slow on Windows

it("matches Recall’s exact words in the body, kind and scope for inspection", async () => {
  const repo = project("recall");
  save(repo, "onlyYou", entry("mx_personal", "API boundaries", { scope: ["apps/api/**"] }, "a".repeat(550) + " Approve CAFÉ fixture revisions."));
  save(repo, "onlyYou", entry("mx_mislead1", "Cafeteria fixtures"));
  const q = "café, fixture apps rule";
  const cli = recall(q, { ...location(), projectPath: repo.path, env });
  expect(cli.entries.map(item => item.id)).toEqual(["mx_personal"]);
  const items = await page("?q=" + encodeURIComponent(q));
  expect(items.items.map(item => item.id)).toEqual(cli.entries.map(item => item.id));
});

it("J6 lists dropped items with their line, masks secrets, and offers restore only for a kept trial", async () => {
  const repo = project("trials");
  const value = entry("mx_oldtrial", "A previously dropped trial");
  saveTombstone(writer, repo.id, value, { at: "2026-11-22", by: "mex learn", reason: "ghp_123456789012345678901234567890" });
  const secret = entry("mx_secretline", "token ghp_123456789012345678901234567890 here");
  saveTombstone(writer, repo.id, secret, { at: "2026-11-22", by: "mex forget", reason: "Leaked" });
  await page();
  const result = MachineForgottenPageSchema.parse(await (await get("/forgotten?repo=" + repo.id)).json());
  expect(result.items).toEqual([{ id: value.mex.id, repoId: repo.id, audience: "onlyYou", at: "2026-11-22T00:00:00.000Z",
    disposition: "dropped", reason: "Reason hidden because it may contain a secret.", oneLine: "A previously dropped trial", kind: "rule" },
  { id: secret.mex.id, repoId: repo.id, audience: "onlyYou", at: "2026-11-22T00:00:00.000Z",
    disposition: "forgotten", reason: "Leaked", oneLine: "Hidden because it may contain a secret.", kind: "rule" }]);
  expect(JSON.stringify(result)).not.toMatch(/ghp_|checks|restorable/u);
});

it("counts the same given deliveries in Items, Home and Sessions", async () => {
  const repo = project("shared-count");
  const id = "mx_givenitem";
  save(repo, "onlyYou", entry(id, "A given item"));
  for (const action of ["given", "replaced", "withheld", "shadow"]) receipt(repo, id, at(-DAY), action);
  receipt(repo, id, at(-DAY), "given", "correction");
  receipt(repo, "mex:helper", at(-DAY));
  const items = await page("?repo=" + repo.id);
  const summary = await readHomeMetrics(location(), "UTC", NOW, new AbortController().signal);
  const { detail } = agentSession(location(), "session-" + repo.id, NOW);
  expect(items.items[0].givenIn7Days).toBe(2);
  expect(items.items[0].givenIn7Days).toBe(summary.activity.reduce((sum, day) => sum + day.gave, 0));
  expect(items.items[0].givenIn7Days).toBe(detail.session.gave);
});

it("C7 keeps a separately registered nested Git project out of its parent’s Items", async () => {
  const outer = project("monorepo", true);
  const innerPath = join(outer.path, "packages", "independent");
  mkdirSync(innerPath, { recursive: true });
  git(innerPath, "init", "-b", "main");
  git(innerPath, "-c", "user.name=MEX Test", "-c", "user.email=mex@example.test", "commit", "--allow-empty", "-m", "Start the nested repo");
  const inner = { id: writer.register(projectIdentity(innerPath)).id, path: innerPath };
  expect(inner.id).not.toBe(outer.id);
  save(outer, "onlyYou", entry("mx_outer01", "Outer scope", { scope: ["packages/core/**"] }));
  save(inner, "onlyYou", entry("mx_inner01", "Inner scope", { scope: ["src/**"] }));
  const parent = await page("?repo=" + outer.id);
  expect(parent.items.map(item => item.id)).toEqual(["mx_outer01"]);
  const nested = await page("?repo=" + inner.id);
  expect(nested.items.map(item => item.id)).toEqual(["mx_inner01"]);
});

it("G6 replays a simultaneous wrong report with one retirement", async () => {
  const repo = project("repo");
  const id = "mx_wrongitem";
  save(repo, "onlyYou", entry(id, "An old claim"));
  const current = await detail(repo, "onlyYou", id);
  const path = itemPath(repo, "onlyYou", id) + "/wrong";
  const body = { expectedRevision: current.revision, reason: "The code changed.", allAlong: false };
  const [first, second] = await Promise.all([post(path, body, "wrong-once"), post(path, body, "wrong-once")]);
  expect([first.status, second.status]).toEqual([200, 200]);
  expect(await first.json()).toEqual(await second.json());
  expect(writer.setting(repo.id, "knowledge.retired." + id)).toContain('"by":"mex wrong"');
});

it("opens no file watchers after close, even when a refresh finishes later or a request arrives", async () => {
  const repo = project("watched");
  save(repo, "team", entry("mx_watched", "Keep fixtures small."));
  const open = new KnowledgeData(location(), () => NOW, env);
  await open.refreshProject(repo.id);
  expect(open.watching).toBeGreaterThan(0);
  open.close();
  expect(open.watching).toBe(0);
  open.touch();
  open.get();
  expect(open.watching).toBe(0);

  const closing = new KnowledgeData(location(), () => NOW, env);
  const refresh = closing.refreshProject(repo.id);
  closing.close();
  await refresh;
  closing.touch();
  closing.get();
  expect(closing.watching).toBe(0);
});

function trial(repo: ReturnType<typeof project>, id: string, text: string) {
  const value = entry(id, text, { evidence: "review", source: { type: "review", ref: "https://github.com/acme/api/pull/32", producer: "learn-deeper",
    label: "Learned, trial. From code review", quote: text } }, text);
  save(repo, "onlyYou", value);
  return { value, raw: serializeEntry(value) };
}

it("J6 shows what a forgotten or dropped item said and restores a dropped trial once, as it was", async () => {
  const repo = project("restore", true);
  const plain = entry("mx_plainnote", "Read the cart from the session store");
  save(repo, "onlyYou", plain);
  saveTombstone(writer, repo.id, plain, { at: "2026-11-22", by: "mex forget", reason: "Moved to the API" });
  const { value, raw } = trial(repo, "mx_trialone", "Prefer the stable request fixture in decoder tests");
  const options = { ...location(), projectPath: repo.path };
  finishLearnedReview("run-1", repo.id, [{ id: value.mex.id, raw, decision: "drop", support: 1 }], options, new Date(NOW));
  await page();
  const listed = MachineForgottenPageSchema.parse(await (await get("/forgotten?repo=" + repo.id)).json());
  expect(listed.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "mx_plainnote", oneLine: "Read the cart from the session store", kind: "rule", disposition: "forgotten" }),
    expect.objectContaining({ id: "mx_trialone", oneLine: "Prefer the stable request fixture in decoder tests", disposition: "dropped", restorable: true }),
  ]));
  expect(listed.items.find(item => item.id === "mx_plainnote")).not.toHaveProperty("restorable");
  const restoreKey = encodeURIComponent(key(repo, "onlyYou", "mx_plainnote"));
  expect((await post(`/items/${restoreKey}/restore`, {})).status).toBe(409);

  const trialKey = encodeURIComponent(key(repo, "onlyYou", value.mex.id));
  const [one, two] = await Promise.all([post(`/items/${trialKey}/restore`, {}, "restore-1"), post(`/items/${trialKey}/restore`, {}, "restore-1")]);
  expect(one.status).toBe(200);
  expect(await two.json()).toEqual(await one.clone().json());
  expect(MachineKnowledgeDetailSchema.parse(await one.json())).toMatchObject({ id: value.mex.id, trial: true, oneLine: value.mex.one_line });
  expect(readFileSync(join(home, "projects", repo.id, "notes", value.mex.id + ".md"), "utf8")).toBe(raw);
  const after = MachineForgottenPageSchema.parse(await (await get("/forgotten?repo=" + repo.id)).json());
  expect(after.items.map(item => item.id)).toEqual(["mx_plainnote"]);
  const again = await post(`/items/${trialKey}/restore`, {});
  expect(again.status).toBe(409);
  expect(await again.json()).toMatchObject({ detail: "It was restored already, or mex no longer has its kept copy. Refresh the list." });
});

it("J6 shows the line of an item forgotten before MEX kept copies, from its file", async () => {
  const repo = project("legacy");
  const old = entry("mx_legacyone", "An item forgotten by an older MEX");
  save(repo, "onlyYou", old);
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(repo.id, "knowledge.retired." + old.mex.id,
    JSON.stringify({ id: old.mex.id, retired: { at: "2026-11-20", by: "mex forget", reason: "Old" }, claim_hash: "sha256:" + "a".repeat(64) }));
  await page();
  const listed = MachineForgottenPageSchema.parse(await (await get("/forgotten?repo=" + repo.id)).json());
  expect(listed.items).toEqual([expect.objectContaining({ id: old.mex.id, oneLine: "An item forgotten by an older MEX", kind: "rule" })]);
});

it("orders a repo's search the way mex recall does, and leaves out held-back matches with a count", async () => {
  const repo = project("ranked", true);
  save(repo, "team", entry("mx_teamnewer", "Decoder fixtures live in the team folder", { created: "2026-11-23" }, "Decoder fixtures live in test/fixtures."));
  save(repo, "onlyYou", entry("mx_minolder", "Decoder fixtures are regenerated weekly", { created: "2026-10-01" }, "Decoder fixtures are regenerated weekly."));
  save(repo, "onlyYou", entry("mx_minnewer", "Decoder fixtures need a seed", { created: "2026-11-20" }, "Decoder fixtures need a seed."));
  save(repo, "onlyYou", entry("mx_heldback", "Decoder fixtures used the old format", { created: "2026-11-21", checks: recordedChecks() }, "Decoder fixtures used the old format."));
  verdict(repo, "mx_heldback", "broken");
  // The list's own order (last use) would put the team note first.
  receipt(repo, "mx_teamnewer", at(-1000));
  const cli = recall("decoder fixtures", { ...location(), projectPath: repo.path, env });
  expect(cli.entries.map(item => item.id)).not.toContain("mx_heldback");
  const result = await page(`?repo=${repo.id}&q=decoder%20fixtures`);
  expect(result.items.map(item => item.id)).toEqual(cli.entries.map(item => item.id));
  expect(result.heldBack).toBe(1);
  expect(result.total).toBe(3);
  const held = await page(`?repo=${repo.id}&q=decoder%20fixtures&status=outOfDate`);
  expect(held.items.map(item => item.id)).toEqual(["mx_heldback"]);
  const paged = await page(`?repo=${repo.id}&q=decoder%20fixtures&limit=2`);
  const next = await page(`?repo=${repo.id}&q=decoder%20fixtures&limit=2&cursor=${paged.nextCursor}`);
  expect([...paged.items, ...next.items].map(item => item.id)).toEqual(cli.entries.map(item => item.id));
  expect((await page(`?repo=${repo.id}&source=notes&trial=true`)).total).toBe(0);
});

it("merges each repo's recall order by score, and keeps every repo's own order", () => {
  const plain = (repoId: string, id: string) => ({ level: "personal" as const, created: id.endsWith("new") ? "2026-11-23" : "2026-10-01", id: repoId + id });
  const ranked = new Map([
    ["g-aaaaaaaaaaaaaaaaaaaaaaaa", [{ id: "mx_a1", score: 9 }, { id: "mx_a2", score: 3 }, { id: "mx_a3", score: 8 }]],
    ["g-bbbbbbbbbbbbbbbbbbbbbbbb", [{ id: "mx_b1", score: 7 }, { id: "mx_b2", score: 4 }]],
    // Recall's plain order (no ranker hits) follows every scored result, newest first between repos.
    ["g-cccccccccccccccccccccccc", [{ id: "mx_c1old" }, { id: "mx_c2new" }]],
    ["g-dddddddddddddddddddddddd", [{ id: "mx_d1new" }]],
  ]);
  expect(mergeRecallRankings(ranked, plain).map(key => key.split(":")[1])).toEqual([
    // a3 outscores b1 but waits behind a2: a repo's own recall order never changes.
    "mx_a1", "mx_b1", "mx_b2", "mx_a2", "mx_a3", "mx_d1new", "mx_c1old", "mx_c2new",
  ]);
  expect(mergeRecallRankings(undefined, plain)).toEqual([]);
});

it("orders an all-repos search by each repo's mex recall order, merged by score", async () => {
  const first = project("search-first", true), second = project("search-second", true);
  // Recall's plain order would put both personal notes first, the newer one on top.
  save(first, "onlyYou", entry("mx_firstbest", "Deploy notes", { created: "2026-10-01" }, "Deploy deploy deploy from the release branch."));
  save(first, "onlyYou", entry("mx_firstlow", "Deploy docs on Fridays", { created: "2026-11-20" }, "Deploy docs on Fridays."));
  save(first, "onlyYou", entry("mx_firstnone", "Lint runs before every commit", { created: "2026-11-21" }, "Lint runs before every commit."));
  save(second, "team", entry("mx_secondteam", "Deploy production after approval", { created: "2026-11-22" }, "Deploy production after the deploy approval."));
  save(second, "onlyYou", entry("mx_secondnone", "Cache warms at boot", { created: "2026-09-01" }, "Cache warms at boot."));
  ranker.script = (query, entries) => entries
    .map(item => ({ id: item.mex.id, score: (item.text.match(new RegExp(query, "giu")) ?? []).length, matched: [query], exact: false }))
    .filter(hit => hit.score > 0).sort((a, b) => b.score - a.score);
  const q = "deploy";
  const ranked = new Map([first, second].map(repo => [repo.id, recall(q, { ...location(), projectPath: repo.path, env }).entries.map(({ id, score }) => ({ id, score }))]));
  const rows = new Map((await snapshot()).projects.get(first.id)!.rows);
  for (const [key, row] of (await snapshot()).projects.get(second.id)!.rows) rows.set(key, row);
  const plain = (repoId: string, id: string) => {
    const row = [...rows.values()].find(item => item.repoId === repoId && item.id === id);
    return row && { level: ({ onlyYou: "personal", team: "team", hint: "hint" } as const)[row.audience], created: row.created, id: row.id };
  };
  const expected = mergeRecallRankings(ranked, plain).map(key => key.split(":")[1]);
  expect(expected).toEqual(["mx_firstbest", "mx_secondteam", "mx_firstlow"]);
  const all = await page("?q=" + encodeURIComponent(q));
  expect(all.items.map(item => item.id)).toEqual(expected);
  for (const repo of [first, second]) {
    const own = ranked.get(repo.id)!.map(hit => hit.id);
    expect(all.items.filter(item => item.repoId === repo.id).map(item => item.id)).toEqual(own);
  }
  const paged = await page("?q=" + encodeURIComponent(q) + "&limit=2");
  const next = await page("?q=" + encodeURIComponent(q) + "&limit=2&cursor=" + paged.nextCursor);
  expect([...paged.items, ...next.items].map(item => item.id)).toEqual(expected);
});

it("counts what a brief leaves for later and holds back in items, never tokens", async () => {
  const repo = project("brief");
  save(repo, "onlyYou", entry("mx_inbrief1", "In the brief"));
  save(repo, "onlyYou", entry("mx_givenlater", "Given at its file"));
  save(repo, "team", entry("mx_teamlater", "Team rule at its file"));
  save(repo, "onlyYou", entry("mx_outofdate", "No longer true", { checks: recordedChecks() }));
  verdict(repo, "mx_outofdate", "broken");
  const taken = await snapshot();
  const item = (id: string) => ({ id, line: id, level: "personal", verdict: "held", tokens: 9 });
  expect(briefCounts({ items: [item("mx_inbrief1")], lane: [] }, taken, repo.id)).toEqual({ included: 1, later: 2, heldBack: 1 });
  expect(briefCounts({ items: [item("mx_inbrief1")] }, undefined, repo.id)).toEqual({ included: 1 });
});

it("Check now distinguishes a matching reference from a checked value without scheduling a judge", async () => {
  const repo = project("verify", true);
  const file = "config.json", absolute = join(repo.path, file);
  const raw = '{"port":3000}';
  writeFileSync(absolute, raw);
  const scope = { kind: "scope", role: "complete", target: { glob: file }, saw: { count: 1 }, files: {} } as const;
  const key = { kind: "key", role: "complete", target: { file, pointer: "/port" }, saw: { value: 3000 }, files: { [file]: hash(raw) } } as const;
  save(repo, "onlyYou", entry("mx_checked", "Use port 3000.", { kind: "fact", checks: [key] }));
  save(repo, "onlyYou", entry("mx_limited", "Use the config file.", { checks: [
    { kind: "source", role: "supporting", target: { file }, saw: { hash: hash(raw) }, files: { [file]: hash(raw) } },
  ] }));
  const learned = "mx_deepabcdef0123456789abcdef0123456789";
  save(repo, "onlyYou", entry(learned, "Use the config file for ports.", {
    source: { type: "review", producer: "learn-deeper", ref: "https://github.com/acme/api/pull/32", quote: "Use the config file for ports." },
    checks: [scope],
  }));
  save(repo, "onlyYou", entry("mx_onlyscope", "Prefer explicit configuration.", { checks: [scope] }));
  save(repo, "onlyYou", entry("mx_marker", "Avoid the experimental flag.", { checks: [scope,
    { kind: "pattern", role: "supporting", target: { scope: file, pattern: "--experimental", match: "literal", expect: "exact" },
      saw: { count: 0 }, files: { [file]: hash(raw) } },
  ] }));
  env.MEX_HOOK_BINARY = await behaviorHookBinary(base);
  try {
    const run = async (id: string) => {
      const current = await detail(repo, "onlyYou", id);
      const reply = await post(itemPath(repo, "onlyYou", id) + "/check", { expectedRevision: current.revision });
      const data = await reply.json();
      expect(reply.status, JSON.stringify(data)).toBe(200);
      return MachineKnowledgeDetailSchema.parse(data);
    };
    writeFileSync(join(repo.path, "AGENTS.md"), "Revoked rule: Use the config file for ports.\n");
    expect(await run(learned)).toMatchObject({ status: "codeChanged", checkConflict: expect.stringContaining("AGENTS.md") });
    writeFileSync(join(repo.path, "AGENTS.md"), "");
    expect((await run(learned)).checkConflict).toBeUndefined();
    expect(await run("mx_checked")).toMatchObject({ status: "upToDate", checks: [{ exact: true, result: "held" }] });
    expect(await run("mx_limited")).toMatchObject({ status: "limited", checks: [{ exact: false, result: "held" }] });
    // A file on disk cannot establish indexed scope membership on its own.
    expect(await run("mx_marker")).toMatchObject({ status: "notChecked" });
    git(repo.path, "add", file);
    git(repo.path, "commit", "-m", "Track the test config");
    const { buildIndex } = await import("../../../file-index/build.js");
    const { indexDirectory } = await import("../../../file-index/store.js");
    const recordDirectory = writer.location.directory;
    mkdirSync(indexDirectory(recordDirectory, repo.id), { recursive: true });
    await buildIndex({ root: repo.path, projectId: repo.id, recordDirectory, workers: 0 });
    expect(await run("mx_marker")).toMatchObject({ status: "limited" });
    writeFileSync(absolute, '{"port":3001}');
    expect(await run("mx_checked")).toMatchObject({ status: "outOfDate", checks: [{ result: "broken" }] });
    expect(await run("mx_limited")).toMatchObject({ status: "codeChanged", checks: [{ result: "changed" }] });
    expect(await run("mx_marker")).toMatchObject({ status: "limited" });
    writeFileSync(absolute, '{"port":3001,"flag":"--experimental"}');
    expect(await run("mx_marker")).toMatchObject({ status: "codeChanged" });
    writeFileSync(absolute, raw);
    expect(await run("mx_marker")).toMatchObject({ status: "limited" });
    expect(writer.db.prepare("SELECT 1 FROM jobs WHERE kind='judge' LIMIT 1").get()).toBeUndefined();
    expect((await detail(repo, "onlyYou", "mx_onlyscope")).status).not.toBe("upToDate");
  } finally { delete env.MEX_HOOK_BINARY; }
}, 120_000);
