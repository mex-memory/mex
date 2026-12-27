import { readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { behaviorHookBinary } from "../../hooks/__tests__/fixtures/behavior-hook.js";
import { evaluate } from "../../judge/native.js";
import { entry } from "../../knowledge/__tests__/fixtures.js";
import { parseEntry, serializeEntry, type EntryCheck } from "../../knowledge/entry.js";
import { resolveAnswers } from "../../judge/replies.js";
import { keepRenewable } from "../../judge/job.js";
import type { Judgement } from "../../judge/result.js";
import type { Candidate as JudgeCandidate } from "../../judge/evidence.js";
import { queueJob } from "../../record/background.js";
import { openRecord } from "../../record/index.js";
import { ownerId, registerJobKind, requeueReadyJobs, runOneBatch } from "../../record/jobs.js";
import { setSetting } from "../../settings/index.js";
import { ForgeClient, SourceError } from "../forge.js";
import { evidenceDigest } from "../harvest/index.js";
import { networkGroups, networkProofKey, networkRowKey, NETWORK_KIND, rememberRenewedUrls, type NetworkGroup } from "../network-proof.js";
import { networkKind, networkObservations } from "../network.js";
import { WEEKLY_OFF } from "../weekly-schedule.js";
import type { Candidate } from "../harvest/types.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/network.json", import.meta.url), "utf8")) as {
  bodies: Record<string, string | null>; denied: unknown;
};
const repo = { host: "github.com", slug: "example/repo" } as const;
const url = "https://github.com/example/repo/pull/1";
// An observation an hour old is current.
const at = Date.now() - 60 * 60 * 1000;
const description = fixture.bodies.PR_fixture!;
const cases: Array<NetworkGroup & { id: string; state?: "same" | "edited" | "deleted" }> = [
  { id: "mx_net001", url, nodes: ["IC_fixture", "PR_fixture"], hash: evidenceDigest([fixture.bodies.IC_fixture!, description]), complete: true, state: "same" },
  { id: "mx_net002", url, nodes: ["PR_fixture"], hash: evidenceDigest([description]), complete: true, state: "same" },
  { id: "mx_net003", url, nodes: ["PRRC_edited"], hash: evidenceDigest(["Use the original request logger."]), complete: true, state: "edited" },
  { id: "mx_net004", url, nodes: ["PRRC_deleted"], hash: evidenceDigest(["Keep stable request IDs."]), complete: true, state: "deleted" },
  { id: "mx_net005", url, nodes: ["PRRC_deleted"], hash: evidenceDigest(["Incomplete evidence."]), complete: false },
];

function check(url: string, hash: string): EntryCheck {
  return { kind: "source", role: "supporting", target: { url }, saw: { hash }, files: {} };
}

// The evaluator is the native binary; build it from this tree, as CI has no installed one.
let built: string, binary: string;
beforeAll(async () => {
  built = realpathSync(mkdtempSync(join(tmpdir(), "mex-net-hook-")));
  binary = await behaviorHookBinary(built);
}, 300_000);
afterAll(() => rmSync(built, { recursive: true, force: true }));

it("writes captured-hash rows from recorded nodes and the native evaluator holds, changes, or reports Gone", async () => {
  vi.stubEnv("MEX_HOOK_BINARY", binary);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mex-net-")));
  const checkout = join(root, "repo"), home = join(root, "home");
  mkdirSync(checkout);
  const writer = openRecord({ projectPath: checkout, home, create: true });
  const registered = writer.checkout(checkout)!;
  const project = registered.project_id;
  const requests: string[][] = [];
  let pauseOnFetch = true;
  const client = new ForgeClient(repo, "fixture", async (_input, options) => {
    if (options?.method !== "POST") return Response.json({ full_name: repo.slug });
    const request = JSON.parse(String(options.body));
    expect(request.query).toContain("nodes(ids: $ids)");
    const ids: string[] = request.variables.ids;
    requests.push(ids);
    if (pauseOnFetch) {
      pauseOnFetch = false;
      setSetting("learning.weekly", "off", { home, projectPath: checkout });
    }
    return Response.json({ data: { nodes: ids.map(id => fixture.bodies[id] === null ? null : { id, body: fixture.bodies[id] }) } });
  });
  try {
    const notes = join(writer.location.home, "projects", project, "notes");
    mkdirSync(notes, { recursive: true });
    for (const { id, state: _state, ...group } of cases) {
      const saved = entry(id, { source: { type: "review", ref: url, producer: "learn-deeper" }, evidence: "review", checks: [check(group.url, group.hash)] });
      writeFileSync(join(notes, id + ".md"), serializeEntry(saved));
      writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(project, networkProofKey(id), JSON.stringify([group]));
    }
    registerJobKind(networkKind(() => at, async () => client));
    const job = queueJob(writer, { kind: NETWORK_KIND, projectId: project, params: {
      checkout: registered.path, origin: repo, source: repo, visibility: "public", agent: "codex", setup: "best-only", preferred: [],
      head: "a".repeat(40), since: new Date(at).toISOString(), due: at,
    } }).job;
    const owner = ownerId("background");
    expect(await runOneBatch(writer, owner)).toBe("ran");
    expect(writer.db.prepare("SELECT state,reason FROM jobs WHERE id=?").get(job.id)).toMatchObject({ state: "waiting", reason: WEEKLY_OFF });
    expect(requeueReadyJobs(writer)).toBe(0);
    for (const { url, hash } of cases) expect(writer.setting(project, networkRowKey(url, hash))).toBeUndefined();
    expect(requests).toHaveLength(1);
    requests.length = 0;

    setSetting("learning.weekly", "on", { home, projectPath: checkout });
    expect(requeueReadyJobs(writer)).toBe(1);
    expect(await runOneBatch(writer, owner)).toBe("ran");
    expect(await runOneBatch(writer, owner)).toBe("ran");
    expect(writer.db.prepare("SELECT state FROM jobs WHERE id=?").get(job.id)?.state).toBe("done");
    expect(requests).toEqual([["IC_fixture", "PR_fixture", "PRRC_edited", "PRRC_deleted"]]);
    const digest = evidenceDigest([fixture.bodies.PRRC_edited!]);
    for (const { url, hash, state } of cases) expect(writer.setting(project, networkRowKey(url, hash)))
      .toBe(state ? JSON.stringify({ state, at: new Date(at).toISOString(), ...(state === "edited" ? { hash: digest } : {}) }) : undefined);
    const inspect = () => evaluate({ checkout: registered.path, project_id: project, mex_home: writer.location.home, record_directory: writer.location.directory });
    const report = await inspect();
    expect(report.results?.map(item => [item.entry_id, item.verdict, item.checks[0]?.status])).toEqual([
      ["mx_net001", "held", "pass"], ["mx_net002", "held", "pass"], ["mx_net003", "changed", "fail"],
      ["mx_net004", "changed", "gone"], ["mx_net005", "unknown", "floor"],
    ]);
    const id = "mx_net003", path = join(notes, id + ".md"), content = readFileSync(path, "utf8");
    const observed = report.results!.find(result => result.entry_id === id)!;
    expect(observed.checks[0]?.now).toBe(digest);
    const candidate: JudgeCandidate = { item: report.items!.find(item => item.id === id)!, entry: parseEntry(content),
      content, files: [], checks: observed.checks, inputs: observed.inputs, spare: false, distance: 0 };
    const context = { checkout, batch: [candidate], snapshot: { checkout, position: { branch: null, head: null }, files: [], entries: [] },
      record: vi.fn(), repair: vi.fn() };
    const abstained = await resolveAnswers([{ id, result: "cannot-tell" }], context);
    expect(abstained.results[0]?.rewrite).toBeUndefined();
    expect(writer.setting(project, networkRowKey(url, digest))).toBeUndefined();
    const confirmed = await resolveAnswers([{ id, result: "still-true" }], context);
    const renewed = confirmed.results[0]!.rewrite!;
    expect(renewed.mex.checks).toEqual([check(url, digest)]);
    const kept = [{ id, result: "still-true", rewrite: renewed } as unknown as Judgement];
    writer.db.exec("BEGIN IMMEDIATE");
    try { keepRenewable(writer, project, kept, [candidate]); } finally { writer.db.exec("ROLLBACK"); }
    expect(kept[0]).toMatchObject({ result: "still-true", rewrite: renewed });
    expect(rememberRenewedUrls(writer, project, candidate.entry, renewed)).toBe(true);
    writeFileSync(path, serializeEntry(renewed));
    expect((await inspect()).results?.find(result => result.entry_id === id)?.verdict).toBe("held");
    const editedAgain = evidenceDigest(["Edited again."]);
    writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?")
      .run(JSON.stringify({ state: "edited", at: new Date(at).toISOString(), hash: editedAgain }), project, networkRowKey(url, cases[2]!.hash));
    expect((await inspect()).results?.find(result => result.entry_id === id)).toMatchObject({
      verdict: "changed", checks: [{ status: "fail", now: editedAgain }],
    });
    expect(rememberRenewedUrls(writer, project, candidate.entry, renewed)).toBe(false);
    // The source moved on after the judge read it: the paid answer is kept as
    // "cannot tell" and nothing is renewed.
    const late = [{ id, result: "still-true", rewrite: renewed } as unknown as Judgement];
    keepRenewable(writer, project, late, [candidate]);
    expect(late[0]).toEqual({ id, result: "cannot-tell" });
  } finally {
    registerJobKind(networkKind());
    writer.close();
    rmSync(root, { force: true, recursive: true });
  }
});

it("leaves mismatched and inaccessible groups unchecked, and batches up to 100 nodes", async () => {
  const denied = new ForgeClient(repo, "fixture", async () => Response.json(fixture.denied));
  expect(await networkObservations(denied, [cases[3]!])).toEqual([]);
  const ids = Array.from({ length: 101 }, (_, i) => `IC_${i}`);
  const groups = [ids.slice(0, 64), ids.slice(64)].map(nodes => ({ url, nodes, complete: true, hash: evidenceDigest(nodes) }));
  const graphql = vi.fn(async (_query, { ids }: { ids: string[] }) => ({ nodes: ids.map(id => ({ id, body: id })) }));
  expect((await networkObservations({ graphql: graphql as ForgeClient["graphql"] }, groups)).map(item => item.state)).toEqual(["same", "same"]);
  expect(graphql.mock.calls.map(([, { ids }]) => ids.length)).toEqual([100, 1]);
});

it("records unavailable only for a source never read, keeps a known state offline, and floors one unread for 60 days", async () => {
  vi.stubEnv("MEX_HOOK_BINARY", binary);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mex-net-")));
  const checkout = join(root, "repo"), home = join(root, "home");
  mkdirSync(checkout);
  const writer = openRecord({ projectPath: checkout, home, create: true });
  const registered = writer.checkout(checkout)!;
  const project = registered.project_id;
  const denied = new ForgeClient(repo, "fixture", async () => { throw new SourceError("unavailable"); });
  try {
    const notes = join(writer.location.home, "projects", project, "notes");
    mkdirSync(notes, { recursive: true });
    const { id, state: _state, ...group } = cases[0]!;
    const saved = entry(id, { source: { type: "review", ref: url, producer: "learn-deeper" }, evidence: "review", checks: [check(group.url, group.hash)] });
    writeFileSync(join(notes, id + ".md"), serializeEntry(saved));
    writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(project, networkProofKey(id), JSON.stringify([group]));
    registerJobKind(networkKind(() => at, async () => denied));
    queueJob(writer, { kind: NETWORK_KIND, projectId: project, params: {
      checkout: registered.path, origin: repo, source: repo, visibility: "public", agent: "codex", setup: "best-only", preferred: [],
      head: "a".repeat(40), since: new Date(at).toISOString(), due: at,
    } });
    const owner = ownerId("background");
    expect(await runOneBatch(writer, owner)).toBe("ran");
    expect(JSON.parse(writer.setting(project, networkRowKey(group.url, group.hash))!).state).toBe("unavailable");
    // Fifteen days without a successful check: the source still backs its rule.
    const fifteen = JSON.stringify({ state: "same", at: new Date(Date.now() - 15 * 86_400_000).toISOString() });
    writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?").run(fifteen, project, networkRowKey(group.url, group.hash));
    const offline = await evaluate({ checkout: registered.path, project_id: project, mex_home: writer.location.home, record_directory: writer.location.directory });
    expect(offline.results?.[0]?.checks[0]).toMatchObject({ status: "pass" });
    // A pass that can't read the source keeps what was last seen, with its time.
    queueJob(writer, { kind: NETWORK_KIND, projectId: project, params: {
      checkout: registered.path, origin: repo, source: repo, visibility: "public", agent: "codex", setup: "best-only", preferred: [],
      head: "a".repeat(40), since: new Date(at).toISOString(), due: at + 1,
    } });
    expect(await runOneBatch(writer, owner)).toBe("ran");
    expect(writer.setting(project, networkRowKey(group.url, group.hash))).toBe(fifteen);
    writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?").run(JSON.stringify({ state: "same", at: new Date(Date.now() - 61 * 86_400_000).toISOString() }), project, networkRowKey(group.url, group.hash));
    const stale = await evaluate({ checkout: registered.path, project_id: project, mex_home: writer.location.home, record_directory: writer.location.directory });
    expect(stale.results?.[0]?.checks[0]).toMatchObject({ status: "floor", reason: "no weekly check of the linked source has succeeded for 60 days" });
    writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?").run(JSON.stringify({ state: "unavailable", at: new Date(at).toISOString() }), project, networkRowKey(group.url, group.hash));
    const unread = await evaluate({ checkout: registered.path, project_id: project, mex_home: writer.location.home, record_directory: writer.location.directory });
    expect(unread.results?.[0]?.checks[0]).toMatchObject({ status: "floor", reason: "the linked source could not be read" });
  } finally {
    registerJobKind(networkKind());
    writer.close();
    rmSync(root, { force: true, recursive: true });
  }
});

it("imports portable node ids and notices one changed comment", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mex-net-share-")));
  const checkout = join(root, "repo"), home = join(root, "home");
  mkdirSync(join(checkout, ".mex"), { recursive: true });
  const hash = evidenceDigest(["kept"]);
  writeFileSync(join(checkout, ".mex", "sources.json"), JSON.stringify({ version: 1, rule_files: [], learn_deeper_network: [
    { id: "mx_net009", url, hash, nodes: ["IC_fixture"], commentHashes: { IC_fixture: evidenceDigest(["kept"]) } },
  ] }));
  const writer = openRecord({ projectPath: checkout, home, create: true });
  const registered = writer.checkout(checkout)!;
  const graphql = vi.fn(async (_query: string, input: { ids: string[] }) => ({ nodes: input.ids.map(id => ({ id, body: "kept" })) }));
  const client = new ForgeClient(repo, "fixture", async (_input, options) => {
    if (options?.method !== "POST") return Response.json({ full_name: repo.slug });
    const request = JSON.parse(String(options.body));
    return Response.json({ data: await graphql(request.query, request.variables) });
  });
  try {
    registerJobKind(networkKind(() => at, async () => client));
    queueJob(writer, { kind: NETWORK_KIND, projectId: registered.project_id, params: {
      checkout: registered.path, origin: repo, source: repo, visibility: "public", agent: "codex", setup: "best-only", preferred: [],
      head: "a".repeat(40), since: new Date(at).toISOString(), due: at,
    } });
    expect(await runOneBatch(writer, ownerId("background"))).toBe("ran");
    expect(JSON.parse(writer.setting(registered.project_id, networkProofKey("mx_net009"))!)[0].nodes).toEqual(["IC_fixture"]);
    const changed = await networkObservations({ graphql: async (_query, input: { ids: string[] }) => ({ nodes: input.ids.map(id => ({ id, body: "edited" })) }) },
      [{ url, hash, nodes: ["IC_fixture"], complete: true, commentHashes: { IC_fixture: evidenceDigest(["kept"]) } }]);
    expect(changed.map(item => item.state)).toEqual(["edited"]);
  } finally {
    registerJobKind(networkKind());
    writer.close();
    rmSync(root, { force: true, recursive: true });
  }
});

it("stores only the groups behind the saved URL checks and marks oversized groups incomplete", () => {
  const saved = entry("mx_net001", { checks: cases.slice(0, 3).map(({ url, hash }) => check(url, hash)) });
  const candidates = cases.slice(0, 2).map(group => ({ link: group.url, hash: group.hash, nodeIds: group.nodes }) as Candidate);
  candidates[0]!.nodeIds = Array.from({ length: 65 }, (_, i) => `IC_${i}`);
  const proof = networkGroups(saved, candidates);
  expect(proof.map(group => [group.complete, group.nodes.length])).toEqual([[false, 64], [true, 1], [false, 0]]);
});
