import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { behaviorHookBinary } from "../../hooks/__tests__/fixtures/behavior-hook.js";
import { setCheckoutEnabled, setPolicy } from "../../controls/index.js";
import { buildIndex } from "../../file-index/build.js";
import { defaultsScope, DEFAULTS_REPORT, DEFAULTS_SETTING } from "../../knowledge/agent-defaults.js";
import { runCheck } from "../../knowledge/check.js";
import { parseEntry, serializeEntry } from "../../knowledge/entry.js";
import { propose } from "../../knowledge/gate.js";
import { LEARNED_ALWAYS_ON_SETTING } from "../../knowledge/learned-scope.js";
import { forget, tickLearned } from "../../knowledge/mutations.js";
import { snapshotNotes } from "../../knowledge/personal-store.js";
import type { runModel } from "../../model-runner/index.js";
import { queueJob } from "../../record/background.js";
import { openRecord } from "../../record/index.js";
import { readDeepAnalysis } from "../../hub/machine/deep-analysis.js";
import { changeHubJob } from "../../hub/machine/jobs.js";
import { ownerId, registerJobKind, runOneBatch, type JobRow } from "../../record/jobs.js";
import { runJobsList } from "../../record/jobs-command.js";
import { ZERO } from "../../record/usage.js";
import { runRepoStart } from "../../repo-start/command.js";
import { reviewLearned } from "../../repo-start/review-list.js";
import { draftSupport } from "../draft-evidence.js";
import { ForgeClient } from "../forge.js";
import { PinnedTree } from "../git.js";
import { harvestBatch, planHarvest, previewHarvest } from "../harvest/index.js";
import type { Candidate } from "../harvest/types.js";
import { createLearnKind } from "../job.js";
import { learningProof, makeNoteProof, noteKey } from "../coverage.js";
import { gateReply, isGatePrompt, isNormPrompt } from "./fixtures/gate.js";
import { promptObservations } from "./fixtures/observations.js";
import { readObservations } from "../observations.js";
import { learnedTrialKey, reviewRows, trialReceiptKey } from "../pipeline.js";
import { LEARN_KIND, Plan } from "../plan.js";
import { proveEntry } from "../prove.js";
import { evidencePairs, parsePatterns } from "../write.js";
import { SCHEDULE, WEEKLY_KIND } from "../weekly-schedule.js";
import { LEARNED_TRIAL_LABEL } from "../trial-outcomes.js";
import { wouldFire } from "../would-fire.js";

const reply = (value: unknown) => ({ text: JSON.stringify(value), selectedModel: "fixture", usage: { ...ZERO, model: "fixture-2026-11", estimated: false } });
const adapter = "src/changed.ts";
const proofClaim = "Use the stable adapter for changedEntry instead of calling fallback.";
const peerClaim = "Use the checked encoder instead of calling rawEncode.";
const peerPath = "encoder/encode.ts";
const guidance = "Use `queueTransport` for retry dispatch in `src/changed.ts`.";
const repeatGuidance = "Leave this on `queueTransport` because retry dispatch must stay serialized.";
const policyClaim = "Route retry dispatch through `queueTransport` in `src/changed.ts`.";
const docScope = "src/**/verification.{txt,md}";
const submissionQuote = "Please read our [AI policy](AI_POLICY.md) if you use AI on a pull request.";
const submissionClaim = "Read `AI_POLICY.md` if you use AI on a pull request.";
const duplicate = "Use `renderFrame` for all adapter frames.";
const weeklyHint = "Keep `MAX_ATTEMPTS` at three in the retry package.";
const weeklyRepeat = "Leave `MAX_ATTEMPTS` at three, since a fourth attempt repeats an external write.";
const weeklyClaim = "Keep the retry limit at three in `MAX_ATTEMPTS`.";
const missingQuote = "Keep `dispatchReceipt` calls outside the adapter transaction.";
const missingClaim = "Call `dispatchReceipt` outside adapter transactions.";

let binary: string, built: string | undefined;
beforeAll(async () => {
  built = mkdtempSync(join(tmpdir(), "mex-learn-e2e-hook-"));
  binary = await behaviorHookBinary(built);
}, 300_000);
afterEach(() => {
  vi.unstubAllEnvs();
  registerJobKind(createLearnKind());
  registerJobKind(createLearnKind({}, true));
});
afterAll(() => { if (built) rmSync(built, { recursive: true, force: true }); });

const recorded = readFileSync(new URL("./fixtures/harvest/changes.json", import.meta.url), "utf8");
const reviewed: string[] = JSON.parse(recorded).originalLines;
const source = { host: "github.com" as const, slug: "acme/app" };
function discussion(id: number, body: string, createdAt: string, maintainer = true) {
  return { id: "IC_fixture" + id, fullDatabaseId: id, body, createdAt, isMinimized: false,
    authorAssociation: maintainer ? "OWNER" : "CONTRIBUTOR",
    author: { __typename: "User", login: maintainer ? "cedar-owner" : "iris-dev", name: maintainer ? "Cedar Example" : "Iris Example" } };
}
function pull(number: number, at: string, texts: ReturnType<typeof discussion>[], commits: { before: string; after: string }, thread = false) {
  const pr = JSON.parse(recorded.replaceAll("OID_ORIGINAL", commits.before).replaceAll("OID_MERGE", commits.after)).merged;
  pr.number = number;
  pr.mergedAt = pr.closedAt = at;
  pr.changedFiles = 1;
  pr.files = { nodes: [{ path: adapter }] };
  pr.body = "";
  pr.comments = { nodes: texts, totalCount: texts.length };
  pr.reviews = { nodes: [{
    ...discussion(900 + number, "", at), submittedAt: at, authorCanPushToRepository: true,
  }], totalCount: 1 };
  pr.reviewThreads.nodes = thread ? pr.reviewThreads.nodes.slice(0, 1) : [];
  pr.reviewThreads.totalCount = pr.reviewThreads.nodes.length;
  if (thread) {
    const original = pr.reviewThreads.nodes[0].comments.nodes[0];
    original.body = proofClaim;
    pr.reviewThreads.nodes[0].comments.nodes = [original];
    pr.reviewThreads.nodes[0].comments.totalCount = 1;
  }
  return pr;
}

const anti = (pattern: string) => ({ type: "anti", match: "literal", pattern });
const good = anti("fallback(");
const bad = anti("return ");
const patternCases: Array<{ name: string; initial?: typeof good[]; repair?: typeof good[]; failure?: string; repaired?: boolean; pitfall?: boolean; script?: boolean }> = [
  { name: "withdraws a removed package script even while the quoted instructions survive", initial: [good], script: true },
  { name: "delivers checked trial rules, withholds removed evidence, and learns a repeated policy weekly", initial: [good] },
  { name: "saves prose when all triggers fail twice", initial: [bad], repair: [bad], failure: "matches its own \"ok\" example" },
  { name: "saves prose when some triggers fail twice", initial: [good, bad], repair: [good, bad], failure: "matches its own \"ok\" example" },
  { name: "saves prose when a repair omits a partially proven pattern row", initial: [good, bad], failure: "matches its own \"ok\" example" },
  { name: "saves prose after a malformed pattern row", initial: [{ ...good, match: "regex" }], repair: [bad], failure: "malformed" },
  { name: "saves prose after an omitted pattern row", repair: [bad], failure: "omitted" },
  { name: "saves the proven pattern from a successful repair", initial: [bad], repair: [good],
    failure: "matches its own \"ok\" example", repaired: true },
  { name: "repairs and enforces a pitfall in a scope larger than the staging limit", pitfall: true,
    initial: [good, bad], repair: [good], failure: "matches its own \"ok\" example", repaired: true },
  { name: "delivers a pitfall as prose when both pattern attempts fail", pitfall: true,
    initial: [bad], repair: [bad], failure: "matches its own \"ok\" example" },
];

function fixtureClient(current: () => { head: string; pulls: ReturnType<typeof pull>[] }, reviewedPulls?: number[]) {
  const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === "/repos/acme/app") return Response.json({ full_name: "acme/app", default_branch: "main", private: false });
    if (path === "/repos/acme/app/branches/main") return Response.json({ commit: { sha: current().head } });
    if (path === "/repos/acme/app/collaborators/cedar-owner/permission") return Response.json({ permission: "write" });
    if (path !== "/graphql") throw Error("Unexpected fixture path " + path);
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string> };
    if (query.includes("HarvestSearch(")) {
      return Response.json({ data: Object.fromEntries(Object.entries(variables).flatMap(([key, term]) => {
        const match = /^q(\d+)$/u.exec(key);
        if (!match) return [];
        const dates = /merged:([^ ]+)\.\.([^ ]+)$/u.exec(term);
        const nodes = dates ? current().pulls.filter(pr => Date.parse(pr.mergedAt) >= Date.parse(dates[1]!) && Date.parse(pr.mergedAt) <= Date.parse(dates[2]!)) : [];
        return [["s" + match[1], { issueCount: nodes.length, nodes, pageInfo: { hasNextPage: false } }]];
      })) });
    }
    const repository = Object.fromEntries([...query.matchAll(/(p\d+):pullRequest\(number:(\d+)\)/gu)]
      .map(([, alias, number]) => {
        if (query.includes("HarvestChanges(")) reviewedPulls?.push(Number(number));
        return [alias, current().pulls.find(pr => pr.number === Number(number)) ?? null];
      }));
    return Response.json({ data: { repository } });
  });
  return new ForgeClient(source, "fixture-login", fetch);
}

it.each([["claude-code", true, false], ["codex", true, false], ["codex", false, false], ["codex", true, true]] as const)(
  "publishes the first triage rule with %s, matching later support %s, stop early %s", async (agent, related, stopEarly) => {
  const next = related ? repeatGuidance : "Use `queueTransport` only in the worker when the server is offline.";
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "mex-learn-early-")));
  const home = join(fixture, ".mex"), root = join(fixture, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs/developer"), { recursive: true });
  for (const [key, value] of Object.entries({ MEX_HOME: fixture, MEX_HOOK_BINARY: binary, MEX_BACKGROUND: "0", MEX_OFF: "", MEX_OFFLINE: "1", NO_COLOR: "1",
    CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex"), GH_TOKEN: "forge-fixture-token" })) vi.stubEnv(key, value);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
  const commit = (subject: string, date: string) => {
    vi.stubEnv("GIT_COMMITTER_DATE", date);
    git("add", adapter, "DEVELOPMENT.md", "docs/developer/api-keys.mdx");
    git("-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", subject, "--date", date);
    return git("rev-parse", "HEAD");
  };
  git("init", "-qb", "main");
  git("remote", "add", "origin", "https://github.com/acme/app.git");
  writeFileSync(join(root, "DEVELOPMENT.md"), "# Development\n\n" + guidance + "\n");
  writeFileSync(join(root, "docs/developer/api-keys.mdx"), "## API keys\n\nCreate a key in the dashboard.\n");
  writeFileSync(join(root, adapter), reviewed.join("\n") + "\n");
  const before = commit("Prepare the adapter", "2026-11-11T10:00:00Z");
  writeFileSync(join(root, adapter), reviewed.join("\n").replace("fallback(label)", "stable(label)") + "\n");
  const head = commit("Update the adapter", "2026-11-13T10:00:00Z");
  // Both PRs occupy one time band, so one is still unread at the first triage window.
  const first = pull(31, "2026-11-19T10:00:00Z", [discussion(101, guidance, "2026-11-19T08:00:00Z")], { before, after: head });
  const later = pull(30, "2026-11-18T10:00:00Z", [discussion(201, next, "2026-11-18T08:00:00Z")], { before, after: head });
  const client = fixtureClient(() => ({ head, pulls: [first, later] }));
  const triaged: string[][] = [];
  const fixedGates: string[] = [];
  const docRetryRule = "Send every retry through `queueTransport` in `src/changed.ts`.";
  let earlyId: string | undefined;
  const model = vi.fn<typeof runModel>(async ({ prompt, role, fixed, disablePromptCaching }) => {
    expect(disablePromptCaching).toBe(agent === "claude-code" && !isGatePrompt(prompt) ? true : undefined);
    if (role === "cheap") {
      const items = [...prompt.matchAll(/^\[(i\d+)\] (?:maintainer(?: \(PR author\))?)(?: \([^\n]+\))?: ([^\n]+)/gmu)]
        .filter(([, , quote]) => quote === guidance || quote === next);
      triaged.push(items.map(([, , quote]) => quote!));
      return reply({ o: items.map(([, item, quote]) => ({
        i: item, q: quote, n: policyClaim, k: "placement", s: [adapter], f: "stated", g: quote === guidance, r: "unknown",
      })) });
    }
    if (isNormPrompt(prompt)) {
      const items = promptObservations(prompt);
      const selected = items.filter(item => item.quote === (earlyId ? next : guidance));
      expect(selected).toHaveLength(1);
      if (earlyId) expect(prompt).toContain(JSON.stringify({ id: earlyId, claim: policyClaim, refused: false }));
      return reply({ policies: [], norms: [{
        text: earlyId ? "Send retry dispatch through `queueTransport` in `src/changed.ts`." : policyClaim,
        kind: "placement", scope: [adapter], patternable: false, support: selected.map(item => item.id),
        ...(earlyId ? { extends: earlyId } : {}),
      }] });
    }
    if (prompt.startsWith("You read the contributor documentation")) {
      expect(prompt).toContain(guidance);
      expect(prompt).not.toContain("Create a key in the dashboard.");
      return reply({ rules: [{ text: docRetryRule, kind: "placement", scope: [adapter],
        source: "DEVELOPMENT.md", quote: guidance }] });
    }
    expect(isGatePrompt(prompt)).toBe(true);
    expect(fixed).toBeDefined();
    fixedGates.push(fixed!);
    expect(prompt.slice(fixed!.length)).toContain('"support":' + JSON.stringify([guidance]));
    if (!earlyId) return reply(gateReply(prompt, () => ({ verdict: "keep" })));
    expect(prompt.slice(fixed!.length)).toContain(JSON.stringify({ id: earlyId, claim: policyClaim }));
    return reply(gateReply(prompt, rule => {
      expect(rule.text).toBe(docRetryRule);
      return { verdict: "drop-duplicate", duplicateOf: earlyId };
    }));
  });
  const writer = openRecord({ projectPath: root, home });
  try {
    const { path: checkout, project_id: project } = writer.checkout(root)!;
    setCheckoutEnabled(writer, checkout, true);
    const set = writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)");
    set.run(defaultsScope(checkout), DEFAULTS_REPORT, JSON.stringify({ enabled: true, available: 15, omitted: [], unavailable: [] }));
    await buildIndex({ root: checkout, projectId: project, recordDirectory: writer.location.directory, workers: 0 });
    const window = { since: "2026-11-01T00:00:00.000Z", until: "2026-11-20T10:00:00.000Z" };
    const tree = (await PinnedTree.open(checkout, head))!;
    const harvest = await previewHarvest(await planHarvest({ checkout, head, source, agent, ...window }, { client, tree }), { client, tree });
    expect(harvest.inventory.local.doc.map(point => point.id)).toEqual(["DEVELOPMENT.md"]);
    expect(harvest.census?.candidates.doc).toBe(1);
    const plan = Plan.parse({ checkout, head, origin: source, source, agent, setup: "mixed", visibility: "public", ...window,
      preferred: [], pulls: [], docs: [], gaps: [], refresh: true, estimate: harvest.estimate, ceiling: harvest.ceiling, harvest });
    registerJobKind(createLearnKind({ client: async () => client, model, now: () => Date.parse(window.until), firstRules: 1 }));
    const { job } = queueJob(writer, { kind: LEARN_KIND, projectId: project, params: plan });
    const get = () => writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(job.id) as unknown as JobRow;
    const run = () => runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) });
    const hook = (session: string, event: string, fields: object) => execFileSync(binary, ["codex", event], {
      cwd: root, encoding: "utf8", timeout: 20_000,
      input: JSON.stringify({ session_id: session, hook_event_name: event, cwd: root, ...fields }),
    });
    const readAdapter = (session: string) => hook(session, "PostToolUse", { tool_name: "exec_command",
      tool_use_id: session + "-read", tool_input: { command: "cat " + adapter },
      // The live Codex host can return the file without an exit header.
      tool_response: (stopEarly ? "" : "Exit code: 0\nOutput:\n") + readFileSync(join(root, adapter), "utf8") });
    if (stopEarly) expect(hook("before", "SessionStart", { source: "startup" })).not.toContain(policyClaim);
    await run();
    expect(JSON.parse(get().checkpoint!).v2).toMatchObject({ phase: "triage", triaged: 0, harvestDone: false });
    expect(snapshotNotes(writer, project).files.size).toBe(0);

    await run();
    expect(JSON.parse(get().checkpoint!).v2).toMatchObject({ phase: "harvest", triaged: 1, harvestDone: false });
    expect(triaged).toEqual([[guidance]]);
    const rows = reviewRows(writer, project, job.id);
    expect(rows).toMatchObject([{ claim: policyClaim, status: "active", support: 1 }]);
    earlyId = rows[0]!.entryId;
    expect(fixedGates[0]).toContain('"d1":');
    set.run(project, DEFAULTS_SETTING, "off");
    const firstNotes = snapshotNotes(writer, project).files;
    const raw = firstNotes.get(earlyId)!;
    expect([...firstNotes.keys()]).toEqual([earlyId]);
    expect(parseEntry(raw).mex).toMatchObject({ id: earlyId, one_line: policyClaim, status: "active" });
    const proof = () => learningProof(plan, raw, writer.setting(project, noteKey(earlyId!)));
    const runView = () => readDeepAnalysis({ home }, project, job.id).run;
    expect(runView()?.rules).toContainEqual(expect.objectContaining({ entryId: earlyId, status: "trial", text: policyClaim }));
    if (stopEarly) {
      expect(readAdapter("before")).toContain(policyClaim);
      const stopped = changeHubJob({ home }, use => use(writer), process.env, job.id, { action: "stop", expectedState: "queued" });
      expect(stopped.status).toBe(200);
      expect(runView()).toMatchObject({ state: "cancelled", rules: [], questions: [] });
      expect(snapshotNotes(writer, project).files.has(earlyId)).toBe(false);
      expect(writer.setting(project, learnedTrialKey(earlyId))).toBeUndefined();
      hook("after", "SessionStart", { source: "startup" });
      expect(readAdapter("after")).not.toContain(policyClaim);
      return;
    }
    const earlyProof = proof();
    expect(earlyProof).toMatchObject({ support: { pulls: [31] },
      sources: [{ link: expect.stringContaining("/pull/31") }] });
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runJobsList({});
      expect(output.mock.calls.flat().join(" ")).toMatch(/Deep analysis\s+queued.*1 result so far/u);
    } finally { output.mockRestore(); }

    for (let i = 0; i < 20 && get().state === "queued"; i++) await run();
    expect(get().state, String(get().reason)).toMatch(/^done/u);
    expect(triaged).toEqual([[guidance], [next]]);
    expect([...snapshotNotes(writer, project).files]).toEqual([[earlyId, raw]]);
    if (related) {
      expect(proof()).toMatchObject({ support: { pulls: [31, 30] }, sources: [
        earlyProof!.sources[0], { link: expect.stringContaining("/pull/30") },
      ] });
    } else expect(proof()).toEqual(earlyProof);
    expect(readObservations(writer.db, project, window.since).filter(item => item.normId === earlyId).map(item => item.pull).sort())
      .toEqual(related ? [30, 31] : [31]);
    expect(fixedGates).toEqual([fixedGates[0], fixedGates[0]]);
    expect(JSON.parse(writer.setting(project, trialReceiptKey(job.id))!).counts).toMatchObject({
      "gate.keep": 1, "gate.drop-duplicate": 1, [related ? "support-updates" : "support-unrelated"]: 1,
    });
  } finally {
    writer.close();
    rmSync(fixture, { recursive: true, force: true });
  }
}, 120_000);

function fixtureCheckout() {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "mex-learn-e2e-")));
  const home = join(fixture, ".mex"), root = join(fixture, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  function commit(message: string, date: string) {
    vi.stubEnv("GIT_COMMITTER_DATE", date);
    git("add", ".");
    git("-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message, "--date", date);
    return git("rev-parse", "HEAD");
  }
  for (const [name, value] of Object.entries({ MEX_HOME: fixture, MEX_HOOK_BINARY: binary, MEX_BACKGROUND: "0", MEX_OFF: "", MEX_OFFLINE: "1",
    CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex"), GH_TOKEN: "forge-fixture-token" })) vi.stubEnv(name, value);
  git("init", "-qb", "main");
  git("remote", "add", "origin", "https://github.com/acme/app.git");
  return { fixture, home, root, commit };
}

it.each([true, false])("learns from a linked local fix only with contrast proof (%s)", async proven => {
  const { fixture, home, root, commit } = fixtureCheckout();
  const repo = join(root, adapter);
  const broken = "export const attempts = uncheckedRetry();";
  const fixed = "export const attempts = conditionalRetry();";
  const claim = "Use conditionalRetry to avoid duplicate delivery.";
  try {
    writeFileSync(repo, "export const attempts = once();\n");
    commit("Set up retries", "2026-11-10T10:00:00Z");
    writeFileSync(repo, broken + "\n");
    const cause = commit("Add unchecked retry", "2026-11-11T10:00:00Z");
    writeFileSync(repo, fixed + "\n");
    const head = commit("Fix duplicate delivery\n\n" + claim + "\n\nRegression from commit " + cause.slice(0, 12) + ".",
      "2026-11-12T10:00:00Z");
    const window = { since: "2026-11-10T00:00:00Z", until: "2026-11-13T00:00:00Z" };
    const tree = (await PinnedTree.open(root, head))!;
    const read = (since = window.since) => planHarvest({
      checkout: root, head, source, agent: "codex", ...window, since, requestBudget: 0,
    }, { tree });
    const harvest = await read();
    const batch = await harvestBatch(harvest, undefined, { tree });
    expect(batch.candidates).toMatchObject([{ kind: "cause-commit", related: { cause }, code: {
      before: { text: broken }, after: { text: fixed },
    } }]);
    const outside = await harvestBatch(await read("2026-11-12T00:00:00Z"), undefined, { tree });
    expect(outside.candidates[0]?.related?.cause).toBeUndefined();

    await runRepoStart({ cwd: root, write: () => {}, caller: "script", install: false, wait: false });
    const writer = openRecord({ projectPath: root, home });
    try {
      const { path: checkout, project_id: project } = writer.checkout(root)!;
      setCheckoutEnabled(writer, checkout, true);
      await buildIndex({ root: checkout, projectId: project, recordDirectory: writer.location.directory, workers: 0 });
      const model = vi.fn<typeof runModel>(async ({ prompt, role }) => {
        if (role === "cheap") {
          expect(prompt).toContain(claim);
          return reply({ o: [{ i: "i1", q: claim, n: claim, k: "pitfall", s: [adapter], f: "stated", g: false, r: "unknown" }] });
        }
        if (isNormPrompt(prompt)) {
          expect(prompt).toContain("can support a single pitfall");
          const [item] = promptObservations(prompt);
          expect(item).toMatchObject({ pr: null, quote: claim, stated_as_rule: false });
          return reply({ norms: [{ text: claim, kind: "pitfall", scope: [adapter], support: [item!.id], patternable: true }] });
        }
        if (prompt.startsWith("Find a code pattern")) {
          const [item] = JSON.parse(prompt.split("\n").at(-1)!);
          return reply({ patterns: [{ id: item.id, when: [anti(proven ? "uncheckedRetry(" : "attempts")],
            fix: { pair: 0, start: 1, end: 1 }, examples: { flag: broken, ok: fixed } }] });
        }
        expect(proven && isGatePrompt(prompt)).toBe(true);
        return reply(gateReply(prompt, () => ({ verdict: "keep" })));
      });
      const client = fixtureClient(() => ({ head, pulls: [] }));
      registerJobKind(createLearnKind({ client: async () => client, model, now: () => Date.parse(window.until) }));
      const plan = Plan.parse({ checkout, head, origin: source, source, agent: "codex", setup: "mixed", visibility: "public", ...window,
        preferred: [], pulls: [], docs: [], gaps: [], estimate: 100_000, ceiling: 200_000, harvest: { ...harvest, checkout } });
      const { job } = queueJob(writer, { kind: LEARN_KIND, projectId: project, params: plan });
      const get = () => writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(job.id) as unknown as JobRow;
      for (let i = 0; i < 12 && get().state === "queued"; i++) await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) });
      expect(get(), String(get().reason)).toMatchObject({ state: expect.stringMatching(/^done/u), results: Number(proven) });
      const rows = reviewRows(writer, project, job.id);
      if (proven) expect(rows).toMatchObject([{ claim, proven: true, support: 1, status: "active" }]);
      else expect(rows).toEqual([]);
      expect(model.mock.calls.filter(([call]) => call.prompt.startsWith("Find a code pattern"))).toHaveLength(proven ? 1 : 2);
    } finally { writer.close(); }
  } finally { rmSync(fixture, { recursive: true, force: true }); }
}, 120_000);

it("checks all of a pinned scope and rejects common patterns even with repeated support", async () => {
  const { fixture, root, commit } = fixtureCheckout();
  try {
    const before = "return fallback(label);", after = "return stable(label);";
    writeFileSync(join(root, adapter), after);
    for (let i = 0; i < 24; i++) writeFileSync(join(root, "src", `fixture-${i}.txt`), "Fixture\n");
    const rare = commit("Land the reviewed fix", "2026-11-13T10:00:00Z");
    for (const name of ["zz-one.ts", "zz-two.ts"]) writeFileSync(join(root, "src", name), before + "\r\n" + before);
    writeFileSync(join(root, "src", "zz-binary"), Buffer.from(before + "\0"));
    const common = commit("Keep older call sites", "2026-11-14T10:00:00Z");
    const review = (pull: number): Candidate => {
      const hash = "sha256:" + "a".repeat(64);
      const region = (text: string) => ({ path: adapter, commit: rare, text, hash, start: 1, end: 1 });
      return { id: `thread:${pull}`, kind: "review-thread", path: adapter, text: proofClaim, hash, pull,
        at: "2026-11-12T10:00:00Z", link: `https://github.com/acme/app/pull/${pull}`, nodeIds: [], reviewers: [],
        code: { before: region(before), after: region(after), anchor: before },
        weights: { actedOn: true, familiar: false, guidelineLink: false, generalising: true, smallPr: true, hotUnknown: false },
        signal: "strong" };
    };
    const prove = async (head: string, reviews: Candidate[]) => {
      const support = draftSupport(reviews, [], "review", "wide");
      return proveEntry({ cluster: support.key, kind: "rule", route: "code-rule", claim: proofClaim, why: "",
        scope: ["**"], aliases: [], clauses: [{ text: proofClaim, quotes: reviews.map(({ id }) => ({ id, quote: proofClaim })) }],
        when: [{ type: "anti", match: "literal", pattern: "fallback(" }], fix: { pair: 0, start: 1, end: 1 },
        examples: { flag: before, ok: after },
      }, support, { tree: (await PinnedTree.open(root, head))!, check: { projectPath: root },
        pinnedPatterns: { structuralFiles: 4 }, history: async () => "" });
    };
    expect((await prove(rare, [review(31)])).when).toMatchObject([{ indexCounts: [0], newUsesOnly: false }]);
    const single = await prove(common, [review(31)]);
    expect(single.when).toEqual([]);
    expect(single.failures).toEqual([expect.stringContaining("common at HEAD (4 occurrences in 2 of 27 scoped files)")]);
    expect((await prove(common, [review(31), review(32)])).when).toEqual([]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 60_000);

it("proves the recorded TypeScript directive and replays only actual directive additions", async () => {
  const { fixture, root, commit } = fixtureCheckout();
  try {
    const { claim, scope, pair, reply: saved } = JSON.parse(
      readFileSync(new URL("./fixtures/typescript-directive.json", import.meta.url), "utf8"));
    const region = (numbered: string) => {
      const lines = numbered.split("\n");
      return { path: pair.path, commit: "", text: lines.map(line => line.replace(/^\d+\| /u, "")).join("\n"),
        hash: "sha256:" + "a".repeat(64), start: Number.parseInt(lines[0]!, 10), end: Number.parseInt(lines.at(-1)!, 10) };
    };
    const before = region(pair.before), after = region(pair.after);
    const folder = join(root, "tsc/testdata/tests/cases/compiler");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(root, pair.path), after.text);
    writeFileSync(join(folder, "existing.ts"), "// @ts-expect-error existing directive\nIterator.zip(0);\n");
    writeFileSync(join(folder, "prose.ts"), "// we used to need @ts-expect-error here\n");
    after.commit = commit("Land the reviewed fix", "2026-11-13T10:00:00Z");
    const review: Candidate = { id: "thread:31", kind: "review-thread", path: pair.path, text: claim,
      hash: before.hash, pull: 31, at: "2026-11-12T10:00:00Z", link: "https://github.com/acme/app/pull/31",
      nodeIds: [], reviewers: [], code: { before, after, anchor: pair.commented },
      weights: { actedOn: true, familiar: false, guidelineLink: false, generalising: true, smallPr: true, hotUnknown: false },
      signal: "strong" };
    const support = draftSupport([review], [], "review", "typescript-directive");
    const parsed = parsePatterns(JSON.stringify(saved), [{ id: support.key, claim, scope, stop: "anti",
      pairs: evidencePairs(support.members, scope) }]);
    expect(parsed.failures.size).toBe(0);
    const history = ["// @ts-expect-error added", "// we used to need @ts-expect-error here", 'const text = "// @ts-expect-error";']
      .map((line, i) => `\u0000commit ${i}\ndiff --git a/file.ts b/file.ts\n+++ b/file.ts\n@@ -0,0 +1 @@\n+${line}\n`).join("");
    const proof = await proveEntry({ cluster: support.key, kind: "rule", route: "code-rule", claim, why: "",
      scope, aliases: [], clauses: [{ text: claim, quotes: [{ id: review.id, quote: claim }] }],
      ...parsed.fields.get(support.key)!,
    }, support, { tree: (await PinnedTree.open(root, after.commit))!, check: { projectPath: root },
      pinnedPatterns: { structuralFiles: 4 }, history: async () => history });
    expect(proof.failures).toEqual([]);
    expect(proof.when).toEqual([{ type: "anti", match: "literal", pattern: "@ts-expect-error",
      pairs: [0], newUsesOnly: true, indexCounts: [2] }]);
    expect(proof.historyAdds).toBe(1);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 60_000);

it.each(patternCases)("$name", async ({ initial: triggers, repair, failure, repaired, pitfall, script }) => {
  const { fixture, home, root, commit } = fixtureCheckout();
  const docQuote = script ? "Run `npm run render-report` to generate the verification report for renderer changes."
    : "Keep the verification report in `src/verification.txt` when changing the renderer.";
  const docClaim = script ? "Run `npm run render-report` to refresh the renderer verification report."
    : "Keep the renderer verification report in `src/verification.txt`.";
  if (script) writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { "render-report": "exit 1" } }));
  writeFileSync(join(root, "AGENTS.md"), duplicate + "\n");
  writeFileSync(join(root, "src", "verification.txt"), "Fixture\n");
  writeFileSync(join(root, "CONTRIBUTING.md"), "# Development\n\n" + docQuote + "\n\n" + submissionQuote + "\n");
  writeFileSync(join(root, "AI_POLICY.md"), "# AI Usage Policy\n\nDisclose assistance in the pull request.\n");
  const proofScope = pitfall && repaired ? ["src/**"] : [adapter];
  const peer = pitfall && repaired;
  if (peer) {
    mkdirSync(join(root, "encoder"));
    for (const folder of ["src", "encoder"]) {
      for (let i = 0; i < 30; i++) writeFileSync(join(root, folder, `witness-${i}.txt`), "Fixture\n");
    }
    // The index counts the raw literal, while the native matcher checks token boundaries.
    writeFileSync(join(root, "src", "zz-index-only.txt"), "return safe_fallback(label);\n");
    writeFileSync(join(root, peerPath), reviewed.join("\n").replace("fallback(label)", "rawEncode(label)") + "\n");
  }
  writeFileSync(join(root, adapter), reviewed.join("\n") + "\n");
  // The native evaluator reads the wall clock (a linked source checked over 14 days ago is stale), so the
  // story is moved forward in whole weeks to end at most a week before today.
  const week = 7 * 86_400_000, shift = Math.max(0, Math.floor((Date.now() - Date.parse("2026-11-20T10:00:00Z")) / week)) * week;
  const at = (iso: string) => new Date(Date.parse(iso) + shift).toISOString();
  const before = commit("Prepare the adapter change", at("2026-11-11T10:00:00Z"));
  writeFileSync(join(root, adapter), reviewed.join("\n").replace("fallback(label)", "stable(label)") + "\n");
  if (peer) writeFileSync(join(root, peerPath), reviewed.join("\n").replace("fallback(label)", "checkedEncode(label)") + "\n");
  const after = commit("Wire the stable adapter (#31)", at("2026-11-13T10:00:00Z"));
  const first = pull(31, at("2026-11-13T10:00:00Z"), [
    discussion(101, guidance, at("2026-11-12T12:00:00Z")), discussion(102, weeklyHint, at("2026-11-12T13:00:00Z")),
    discussion(103, duplicate, at("2026-11-12T14:00:00Z")), discussion(104, missingQuote, at("2026-11-12T15:00:00Z")),
    discussion(105, "Please delete the verification report.", at("2026-11-12T16:00:00Z"), false),
  ], { before, after }, true);
  if (peer) {
    const thread = JSON.parse(JSON.stringify(first.reviewThreads.nodes[0])
      .replaceAll(adapter, peerPath).replaceAll("fixture1", "fixturePeer").replaceAll("2001", "2002").replaceAll("fallback(", "rawEncode("));
    thread.comments.nodes[0].body = peerClaim;
    first.reviewThreads.nodes.push(thread);
    first.reviewThreads.totalCount++;
    first.files.nodes.push({ path: peerPath });
    first.changedFiles++;
  }
  const second = pull(40, at("2026-11-19T10:00:00Z"), [discussion(201, repeatGuidance, at("2026-11-18T10:00:00Z"))], { before, after });
  const later = pull(53, at("2026-11-24T10:00:00Z"), [discussion(301, weeklyRepeat, at("2026-11-23T10:00:00Z"))], { before, after });
  let head = after, pulls = [first, second], now = Date.parse(at("2026-11-20T10:00:00Z"));
  const reviewedPulls: number[] = [];
  const client = fixtureClient(() => ({ head, pulls }), reviewedPulls);
  const patternCalls: Array<{ id: string; claim: string; previous?: { fields?: { when: unknown[] }; failures: string[] } }> = [];
  const oldRules: string[] = [], newerRules: string[] = [];
  const model = vi.fn<typeof runModel>(async request => {
    const { prompt } = request;
    expect(prompt).not.toMatch(/Iris Example|Cedar Example|Fern Example/u);
    if (prompt.startsWith("Read this repository's recent pull requests")) return reply({ findings: [] });
    if (request.role === "cheap") {
      const observations = [...prompt.matchAll(/^\[(i\d+)\] (?:maintainer(?: \(PR author\))?)(?: \([^\n]+\))?: ([^\n]+)/gmu)].flatMap(([, item, quote]) => {
        if (quote === guidance || quote === repeatGuidance) return [{ i: item, q: quote, n: policyClaim, k: "placement", s: [adapter],
          f: quote === guidance ? "stated" : "decision", ...(quote === guidance ? {} : { w: "Retry dispatch must stay serialized." }),
          g: false, r: "unknown" }];
        if (quote === weeklyHint || quote === weeklyRepeat) return [{ i: item, q: quote, n: weeklyClaim, k: "api-design", s: [adapter],
          f: "decision", w: "A fourth attempt repeats an external write.", g: false, r: "unknown" }];
        if (quote === proofClaim || quote === peerClaim || quote === missingQuote || quote === duplicate) return [{ i: item, q: quote, n: quote === missingQuote ? missingClaim : quote,
          k: "api-design", s: [quote === peerClaim ? peerPath : adapter], f: "stated", g: true, r: "changed" }];
        return [];
      });
      return reply({ o: observations });
    }
    if (isNormPrompt(prompt)) {
      const items = promptObservations(prompt);
      if (oldRules.length && items.some(item => item.norm === weeklyClaim)) {
        const listed = (JSON.parse(prompt.split("Existing rules and refusals:\n")[1]!.split("\n", 1)[0]!) as Array<{ id: string }>)
          .map(row => row.id);
        const unrelated = listed.filter(id => newerRules.includes(id));
        // The old matches lead the list, ahead of every newer rule that shares nothing.
        expect(unrelated.length).toBeGreaterThan(0);
        for (const oldRule of oldRules) {
          expect(listed).toContain(oldRule);
          expect(listed.indexOf(oldRule)).toBeLessThan(listed.indexOf(unrelated[0]!));
        }
        expect(listed.length).toBeLessThanOrEqual(200);
      }
      const groups = new Map<string, Array<{ id: string; norm: string; kind: string; stated_as_rule: boolean }>>();
      for (const item of items) {
        const group = groups.get(item.norm) ?? [];
        group.push(item);
        groups.set(item.norm, group);
      }
      return reply({ policies: [], norms: [...groups].flatMap(([text, items]) => items.length > 1 || items[0].stated_as_rule ? [{
        text, kind: pitfall && text === proofClaim ? "pitfall" : items[0].kind,
        scope: text === peerClaim ? ["encoder/**"] : text === proofClaim ? proofScope : [adapter],
        support: items.map(item => item.id), patternable: text === proofClaim || text === peerClaim,
      }] : []) });
    }
    if (prompt.startsWith("You read the contributor documentation")) {
      if (!prompt.includes(docQuote)) return reply({ rules: [] });
      expect(prompt).toContain("=== FILE AI_POLICY.md");
      return reply({ rules: [{ text: docClaim, kind: "docs-comments", scope: [docScope], source: "CONTRIBUTING.md", quote: docQuote }] });
    }
    if (prompt.startsWith("Find a code pattern")) {
      const items = JSON.parse(prompt.split("\n").at(-1)!);
      const item = items.find((row: { claim: string }) => row.claim === proofClaim);
      expect(items).toHaveLength(peer && !item.previous ? 2 : 1);
      patternCalls.push(item);
      const when = item.previous ? repair : triggers;
      return reply({ patterns: [
        ...(when === undefined ? [] : [{ id: item.id, when, fix: { pair: 0, start: 3, end: 3 },
          examples: { flag: "return fallback(label);", ok: "return stable(label);" } }]),
        ...items.filter((row: { claim: string }) => row.claim === peerClaim).map(({ id }: { id: string }) => ({
          id, when: [anti("rawEncode(")], fix: { pair: 0, start: 3, end: 3 },
          examples: { flag: "return rawEncode(label);", ok: "return checkedEncode(label);" },
        })),
      ] });
    }
    expect(isGatePrompt(prompt)).toBe(true);
    return reply(gateReply(prompt, rule => {
      if (rule.text === submissionClaim) {
        // Link the exact excerpt to this target, even when another rule
        // cites a different passage of the same file.
        const rows = prompt.slice(prompt.lastIndexOf("\n\nTarget rules:\n")).trim().split("\n").slice(1);
        const target = rows.map(line => JSON.parse(line)).find(item => item.id === rule.id);
        expect(target?.documentPaths).toEqual(["CONTRIBUTING.md"]);
        expect(target?.support).toEqual([submissionQuote]);
      }
      if (rule.text.startsWith(missingClaim)) return undefined;
      return rule.text.startsWith(duplicate) ? { verdict: "drop-duplicate", duplicateOf: "AGENTS.md:1" } : { verdict: "keep" };
    }));
  });
  await runRepoStart({ cwd: root, write: () => {}, caller: "script", install: false, wait: false });
  const writer = openRecord({ projectPath: root, home });
  try {
    const { path: checkout, project_id: project } = writer.checkout(root)!;
    setCheckoutEnabled(writer, checkout, true);
    const index = () => buildIndex({ root: checkout, projectId: project, recordDirectory: writer.location.directory, workers: 0 });
    await index();
    registerJobKind(createLearnKind({ client: async () => client, model, now: () => now, stagedFiles: 16 }));
    registerJobKind(createLearnKind({ client: async () => client, model, now: () => now }, true));
    const window = { since: at("2026-11-01T00:00:00.000Z"), until: new Date(now).toISOString() };
    const tree = (await PinnedTree.open(checkout, head))!;
    const harvest = await previewHarvest(await planHarvest({ checkout, head, source, agent: "codex", ...window }, { client, tree }), { client, tree });
    const plan = Plan.parse({ checkout, head, origin: source, source, agent: "codex", setup: "mixed", visibility: "public", ...window,
      preferred: [], pulls: [], docs: [], gaps: [], refresh: true, estimate: harvest.estimate, ceiling: harvest.ceiling, harvest });
    async function run(kind: string, params: unknown) {
      const { job } = queueJob(writer, { kind, projectId: project, params });
      const get = () => writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(job.id) as unknown as JobRow;
      for (let i = 0; i < 55 && get().state === "queued"; i++) await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) });
      const row = get();
      expect(row.state, String(row.reason)).toMatch(/^done/u);
      return { job, rows: reviewRows(writer, project, job.id), receipt: JSON.parse(writer.setting(project, trialReceiptKey(job.id))!) };
    }
    const initial = await run(LEARN_KIND, plan);
    expect(initial.rows.map(row => row.claim).sort()).toEqual([policyClaim, proofClaim, docClaim, missingClaim, submissionClaim,
      ...(peer ? [peerClaim] : [])].sort());
    const rule = initial.rows.find(row => row.claim === proofClaim)!;
    const doc = initial.rows.find(row => row.claim === docClaim)!;
    const policy = initial.rows.find(row => row.claim === policyClaim)!;
    expect(policy).toMatchObject({ support: 2, status: "active" });
    const proven = !failure || repaired === true;
    expect(rule).toMatchObject({ support: 1, status: "active", proven });
    if (pitfall) {
      expect(rule).toMatchObject({ route: proven ? "code-rule" : "pitfall", label: expect.stringContaining(LEARNED_TRIAL_LABEL) });
      expect(initial.receipt.counts.proven ?? 0).toBe(Number(proven) + Number(!!peer));
      expect(initial.receipt.counts["pitfall-as-rule"] ?? 0).toBe(Number(proven));
      expect(initial.receipt.counts["code-norms"]).toBe(2 + Number(proven) + Number(!!peer));
      if (peer) expect(initial.rows.find(row => row.claim === peerClaim)).toMatchObject({ route: "code-rule", proven: true });
    }
    expect(doc).toMatchObject({ status: "active" });
    const submission = initial.rows.find(row => row.claim === submissionClaim)!;
    const savedSubmission = parseEntry(snapshotNotes(writer, project).files.get(submission.entryId)!);
    expect(savedSubmission.mex).toMatchObject({ status: "active", kind: "rule", scope: ["**"],
      source: { type: "docs", ref: "CONTRIBUTING.md" } });
    expect(initial.rows.find(row => row.claim === missingClaim)?.status).toBe("proposed");
    expect(initial.receipt.counts).toMatchObject({ "gate.drop-duplicate": 1, "gate.missing": 1, "calls.gate": 2, "calls.pattern": 1 });
    expect(initial.receipt.counts["proven-code-norms"] ?? 0).toBe(Number(proven) + Number(!!peer));
    expect(initial.receipt.counts["calls.pattern-repair"] ?? 0).toBe(failure ? 1 : 0);
    expect(patternCalls).toHaveLength(failure ? 2 : 1);
    expect(model).toHaveBeenCalledTimes(failure ? 7 : 6);
    expect(patternCalls[0]?.previous).toBeUndefined();
    if (failure) {
      const [first, second] = patternCalls;
      expect(second?.claim).toBe(first?.claim);
      if (!peer) expect(second?.id).toBe(first?.id);
      expect(second?.previous?.failures.join(" ")).toContain(failure);
      if (triggers?.includes(bad)) expect(second?.previous?.fields?.when).toEqual(triggers);
    }
    expect(writer.db.prepare("SELECT count(*) n FROM settings WHERE key LIKE ?").get("learning.deep.v2." + initial.job.id + ".%")?.n).toBe(0);
    expect(readObservations(writer.db, project, window.since, true).some(item => item.norm === weeklyClaim)).toBe(true);
    expect(writer.setting(project, learnedTrialKey(policy.entryId))).toBe("trial");
    await index();
    function hook(session: string, event: string, payload: Record<string, unknown> = {}) {
      return execFileSync(binary, ["claude-code", event], { cwd: root, encoding: "utf8", timeout: 20_000,
        input: JSON.stringify({ session_id: session, cwd: root, hook_event_name: event, ...payload }) });
    }
    function read(session: string, path: string) {
      hook(session, "SessionStart", { source: "startup" });
      return hook(session, "PostToolBatch", { tool_calls: [{ tool_name: "Read", tool_input: { file_path: join(checkout, path) },
        tool_use_id: path, tool_response: readFileSync(join(checkout, path), "utf8") }] });
    }
    expect(runCheck({ home, projectPath: checkout }).entries.find(item => item.id === policy.entryId)?.verdict).toBe("held");
    const delivered = read("policy", adapter);
    expect(delivered).toContain(policyClaim);
    expect(delivered).toContain("[learned, trial]");
    const edit = (current: string) => ({ tool_name: "Edit", tool_input: { file_path: join(checkout, adapter),
      old_string: "  return " + current + "(label);", new_string: "  return fallback(label);" } });
    expect(hook("bump", "SessionStart", { source: "startup" })).not.toContain(proofClaim);
    const deny = hook("bump", "PreToolUse", edit("stable"));
    if (failure) {
      const raw = snapshotNotes(writer, project).files.get(rule.entryId)!;
      const saved = parseEntry(raw);
      if (pitfall) expect(saved.mex.kind).toBe(proven ? "rule" : "pitfall");
      if (repaired) {
        expect(saved.mex.when).toEqual([good]);
        expect(deny).toContain("deny");
        expect(deny).toContain("return stable(label);");
        if (pitfall) {
          expect(saved.mex.checks).toContainEqual(expect.objectContaining({
            kind: "pattern", role: "supporting", target: { scope: "src/**", match: "literal", pattern: "fallback(", expect: "at-most" },
            saw: { count: 1 },
          }));
          expect(wouldFire([raw], [{ commit: before, path: adapter, removed: "return stable(label);", added: "return fallback(label);",
            addedLines: [{ line: 3, text: "return fallback(label);" }] }])).toMatchObject([{ entryId: rule.entryId, kind: "stop", line: 3 }]);
        }
      } else {
        expect(saved.mex.when).toBeUndefined();
        expect(saved.mex.fix).toBeUndefined();
        expect(deny).not.toContain("deny");
        expect(saved.mex.checks).toContainEqual(expect.objectContaining({
          kind: "symbol", role: "supporting", target: { file: adapter, symbol: "changedEntry" },
        }));
        expect(read("prose", adapter)).toContain(proofClaim);
        // The source and path still exist. A body change must invalidate
        // the advice even though the pattern writer produced no trigger.
        writeFileSync(join(checkout, adapter), readFileSync(join(checkout, adapter), "utf8").replace("stable(label)", "fallback(label)"));
        await index();
        const result = runCheck({ home, projectPath: checkout }).entries.find(item => item.id === rule.entryId);
        expect(result?.verdict).toBe("changed");
        expect(read("changed-prose", adapter)).not.toContain(proofClaim);
      }
      return;
    }
    expect(deny).toContain("deny");
    expect(deny).toContain("return stable(label);");
    expect(deny).toContain("learned, trial");
    expect(runCheck({ home, projectPath: checkout }).entries.find(item => item.id === doc.entryId)?.verdict).toBe("held");
    expect(parseEntry(snapshotNotes(writer, project).files.get(doc.entryId)!).mex.scope).toEqual([docScope]);
    expect(read("doc-outside", adapter)).not.toContain(docClaim);
    expect(read("doc-in-scope", "src/verification.txt")).toContain(docClaim);
    if (script) {
      const checks = parseEntry(snapshotNotes(writer, project).files.get(doc.entryId)!).mex.checks;
      expect(checks).toContainEqual(expect.objectContaining({ kind: "command",
        target: { run: "npm run render-report", file: "package.json", pointer: "/scripts/render-report" } }));
      expect(savedSubmission.mex.checks).toContainEqual(expect.objectContaining({ kind: "scope", target: { glob: "AI_POLICY.md" } }));
      renameSync(join(checkout, "AI_POLICY.md"), join(checkout, "NEW_POLICY.md"));
      writeFileSync(join(checkout, "package.json"), JSON.stringify({ scripts: { "render-report-next": "echo ok" } }));
      head = commit("Rename the report script", at("2026-11-23T10:00:00Z"));
      await index();
      hook("removed", "SessionStart", { source: "startup" });
      expect(read("removed", "src/verification.txt")).not.toContain(docClaim);
      const results = runCheck({ home, projectPath: checkout }).entries;
      for (const id of [doc.entryId, submission.entryId]) {
        expect(results.find(item => item.id === id)?.verdict).toBe("broken");
      }
      return;
    }
    const keys = ["enter"];
    const reviewLines: string[] = [];
    const reviewed = await reviewLearned({ root: checkout, projectId: project, write: line => reviewLines.push(line), home, env: process.env,
      interactive: true, mode: { width: 80, plain: true, ascii: true, color: false }, keys: async () => keys.shift() ?? "quit" });
    expect(reviewed).toEqual({ kept: 0, trials: 4, waiting: 1, dropped: 0 });
    expect(reviewLines.join(" ")).toContain(policyClaim);
    expect(reviewLines).toContain("Repo-wide trials");
    expect(writer.setting(project, learnedTrialKey(policy.entryId))).toBe("trial");
    expect(parseEntry(snapshotNotes(writer, project).files.get(policy.entryId)!).mex).toMatchObject({
      status: "active", source: { label: expect.stringContaining(LEARNED_TRIAL_LABEL) },
    });
    tickLearned(initial.rows.find(row => row.claim === missingClaim)!.entryId, { home, projectPath: checkout });
    writeFileSync(join(checkout, adapter), readFileSync(join(checkout, adapter), "utf8").replace("stable(label)", "transport(label)"));
    writeFileSync(join(checkout, "CONTRIBUTING.md"), "# Development\n\nRenderer rules moved.\n");
    head = commit("Remove the old adapter and renderer guidance", at("2026-11-23T10:00:00Z"));
    await index();
    hook("after", "SessionStart", { source: "startup" });
    expect(hook("after", "PreToolUse", edit("transport"))).not.toContain("deny");
    expect(read("doc-after", "src/verification.txt")).not.toContain(docClaim);
    expect(runCheck({ home, projectPath: checkout }).entries.find(item => item.id === doc.entryId)?.verdict).toBe("broken");
    forget(policy.entryId, "The rule was withdrawn.", { home, projectPath: checkout });
    expect(readObservations(writer.db, project, window.since).filter(item => item.normId === policy.entryId).map(item => item.forgotten)).toEqual([true, true]);
    // A fresh comment repeats a withdrawn instruction with a usable code pair.
    forget(rule.entryId, "The adapter rule was withdrawn.", { home, projectPath: checkout });
    const repeat = structuredClone(first.reviewThreads.nodes[0]);
    repeat.id = "PRRT_weekly";
    Object.assign(repeat.comments.nodes[0], { id: "PRRC_weekly", fullDatabaseId: "4002", createdAt: at("2026-11-23T09:00:00Z") });
    later.reviewThreads.nodes.push(repeat);
    later.reviewThreads.totalCount++;

    // Matches on file, symbol and source predate all 129 unrelated rules.
    const baseEntry = parseEntry(snapshotNotes(writer, project).files.get(policy.entryId)!);
    const insert = writer.db.prepare("INSERT INTO settings VALUES(?,?,?)");
    for (let i = 0; i < 132; i++) {
      const id = "mx_deep" + i.toString(16).padStart(32, "0");
      const claim = `Follow fixture policy ${i}.`;
      const matches = i === 0 || i === 130 || i === 131;
      const raw = serializeEntry({ text: claim, mex: { ...baseEntry.mex, id, status: "proposed", retired: undefined,
        created: matches ? "2020-01-01" : "2026-11-25",
        checks: i === 130 ? [{ kind: "value", role: "supporting", target: { file: "other.ts", symbol: "MAX_ATTEMPTS" }, saw: { value: 3 }, files: {} }] : [],
        scope: [i === 0 ? adapter : `fixtures/area${i}.ts`], one_line: claim,
        source: i === 131 ? { type: "review", ref: "https://github.com/acme/app/pull/53", producer: "learn-deeper" }
          : { type: "docs", ref: "fixtures/guide.md", producer: "learn-deeper" } } });
      writeFileSync(join(home, "projects", project, "notes", id + ".md"), raw);
      insert.run(project, noteKey(id), makeNoteProof(plan, raw, []));
      (matches ? oldRules : newerRules).push(id);
    }

    // The hook stamps sessions with the wall clock, so "a week later" must also be past the real session
    // idle window, or the weekly run waits for agents that are only this test's own hook calls.
    now = Math.max(Date.parse(at("2026-11-27T10:00:00Z")), Date.now() + 11 * 60_000);
    pulls = [first, second, later];
    reviewedPulls.length = 0;
    const weekly = await run(WEEKLY_KIND, JSON.parse(writer.setting(project, SCHEDULE)!));
    expect(reviewedPulls).toEqual([53]);
    expect(weekly.rows).toMatchObject([{ claim: weeklyClaim, support: 2, status: "active" }]);
    expect(weekly.receipt.counts).toMatchObject({ "observations.conversation": 1, "gate.keep": 1 });
    expect(weekly.receipt.counts).toMatchObject({ "observations.review-thread": 1, "producer-dropped.forgotten": 1,
      "pattern-skipped.refused": 1 });
    expect(patternCalls).toHaveLength(1);

    const aging = await propose([{
      producer: "learn-deeper", key: "old-trial", kind: "rule", text: "Run the sparrow migration before refreshing the manifest.",
      source: { type: "review", ref: "https://github.com/acme/app/pull/57" },
      evidenceClass: "review", model: "none", label: LEARNED_TRIAL_LABEL + "Fixture",
      anchors: { scope: ["**"] }, checks: [{ kind: "scope", role: "complete", target: { glob: "**" } }],
    }, {
      producer: "learn-deeper", key: "old-broad-trial", kind: "rule", text: "Keep dispatch receipts in their own TypeScript module.",
      source: { type: "review", ref: "https://github.com/acme/app/pull/58" },
      evidenceClass: "review", model: "none", label: LEARNED_TRIAL_LABEL + "Fixture",
      anchors: { scope: ["**/*.ts"] }, checks: [{ kind: "scope", role: "complete", target: { glob: "**" } }],
    }, {
      producer: "learn-deeper", key: "old-file-trial", kind: "rule", text: "Keep retry counters private in this adapter.",
      source: { type: "mined", ref: "fixture" }, evidenceClass: "mined", model: "none", label: LEARNED_TRIAL_LABEL + "Fixture",
      anchors: { scope: [adapter] }, checks: [{ kind: "scope", role: "complete", target: { glob: adapter } }],
    }, {
      producer: "learn-deeper", key: "old-anchored-trial", kind: "rule", text: "Restrict dispatch receipts to the sparrow queue.",
      source: { type: "mined", ref: "fixture" }, evidenceClass: "mined", model: "none", label: LEARNED_TRIAL_LABEL + "Fixture",
      anchors: { scope: [adapter] }, checks: [
        { kind: "scope", role: "complete", target: { glob: adapter } },
        { kind: "symbol", role: "supporting", target: { file: adapter, symbol: "changedEntry" } },
      ],
    }], { home, projectPath: checkout, now: new Date(now - 90 * 86_400_000) });
    const [old, broad, scoped, anchored] = aging;
    if (old?.status !== "accepted" || broad?.status !== "accepted" || scoped?.status !== "accepted" || anchored?.status !== "accepted") throw new Error(JSON.stringify(aging));
    const ageReview = (id: string) => writer.db.prepare("SELECT reason, state FROM review WHERE project_id=? AND id GLOB ?").get(project, `learning.upkeep.age.${id}.*`);
    const calls = model.mock.calls.length;
    expect(writer.setting(project, LEARNED_ALWAYS_ON_SETTING)).toBeUndefined();
    // The setting no longer changes anything: broad rules, file-type ones
    // too, come at the first touch, so an old trial nobody got ages out.
    setPolicy(writer, project, LEARNED_ALWAYS_ON_SETTING, false);
    now += 7 * 86_400_000;
    await run(WEEKLY_KIND, JSON.parse(writer.setting(project, SCHEDULE)!));
    const aged = { reason: "This rule has gone 90 days without verification.", state: "pending" };
    expect(ageReview(old.entryId)).toMatchObject(aged);
    expect(ageReview(broad.entryId)).toMatchObject(aged);
    expect(parseEntry(snapshotNotes(writer, project).files.get(old.entryId)!).mex.status).toBe("active");
    expect(parseEntry(snapshotNotes(writer, project).files.get(broad.entryId)!).mex.status).toBe("active");

    writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(project, LEARNED_ALWAYS_ON_SETTING);
    now += 7 * 86_400_000;
    await run(WEEKLY_KIND, JSON.parse(writer.setting(project, SCHEDULE)!));
    const notes = snapshotNotes(writer, project).files;
    expect(ageReview(old.entryId)).toMatchObject({ reason: "This rule has gone 90 days without verification.", state: "pending" });
    expect(parseEntry(notes.get(old.entryId)!).mex.status).toBe("active");
    expect(writer.setting(project, `knowledge.retired.${old.entryId}`)).toBeUndefined();
    expect(ageReview(broad.entryId)).toMatchObject(aged);
    expect(parseEntry(notes.get(broad.entryId)!).mex.status).toBe("active");
    expect(writer.setting(project, `knowledge.retired.${broad.entryId}`)).toBeUndefined();
    // An exact path alone cannot exempt a rule from the age check.
    expect(ageReview(scoped.entryId)).toMatchObject(aged);
    expect(parseEntry(notes.get(scoped.entryId)!).mex.status).toBe("active");
    expect(ageReview(anchored.entryId)).toBeUndefined();
    expect(parseEntry(notes.get(anchored.entryId)!).mex.status).toBe("active");
    const laterCalls = model.mock.calls.slice(calls);
    expect(laterCalls).toHaveLength(2);
    expect(laterCalls.every(([request]) => request.prompt.startsWith("Read this repository's recent pull requests"))).toBe(true);
  } finally {
    writer.close();
    rmSync(fixture, { recursive: true, force: true });
  }
}, 180_000);

// This rule names a file but no code, so only the reviewed lines say which function it depends on.
const unnamedClaim = "Use the stable adapter in `src/changed.ts` instead of the fallback one.";
const watchCases: Array<{ name: string; claim: string; other?: "changed" | "personal" | "team"; watched: boolean }> = [
  { name: "watches the function a review changed when the rule names no code", claim: unnamedClaim, watched: true },
  { name: "watches it beside a note whose own code has already changed", claim: unnamedClaim, other: "changed", watched: true },
  { name: "saves a rule that names its function without a watch a personal note contradicts", claim: proofClaim, other: "personal", watched: false },
  { name: "saves a rule that names no code without a watch a team note contradicts", claim: unnamedClaim, other: "team", watched: false },
];
it.each(watchCases)("$name", async ({ claim, other, watched }) => {
  const { fixture, home, root, commit } = fixtureCheckout();
  // The evaluator reads the wall clock, so the whole story is recent.
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const file = join(root, adapter);
  const fixed = reviewed.join("\n").replace("fallback(label)", "stable(label)") + "\n";
  const local = fixed.replace("stable(label)", "transport(label)");
  try {
    writeFileSync(file, reviewed.join("\n") + "\n");
    const before = commit("Prepare the adapter change", daysAgo(10));
    writeFileSync(file, fixed);
    const head = commit("Wire the stable adapter (#31)", daysAgo(8));
    const merged = pull(31, daysAgo(8), [], { before, after: head }, true);
    Object.assign(merged.reviewThreads.nodes[0].comments.nodes[0], { body: claim, createdAt: daysAgo(9) });
    const client = fixtureClient(() => ({ head, pulls: [merged] }));
    const model = vi.fn<typeof runModel>(async ({ prompt, role }) => {
      if (prompt.startsWith("Read this repository's recent pull requests")) return reply({ findings: [] });
      if (role === "cheap") {
        const items = [...prompt.matchAll(/^\[(i\d+)\] (?:maintainer(?: \(PR author\))?)(?: \([^\n]+\))?: ([^\n]+)/gmu)];
        return reply({ o: items.filter(([, , quote]) => quote === claim).map(([, item, quote]) => ({
          i: item, q: quote, n: claim, k: "api-design", s: [adapter], f: "stated", g: true, r: "changed" })) });
      }
      if (isNormPrompt(prompt)) return reply({ policies: [], norms: [{ text: claim, kind: "api-design", scope: [adapter],
        patternable: false, support: promptObservations(prompt).map(item => item.id) }] });
      expect(isGatePrompt(prompt)).toBe(true);
      return reply(gateReply(prompt));
    });

    await runRepoStart({ cwd: root, write: () => {}, caller: "script", install: false, wait: false });
    const writer = openRecord({ projectPath: root, home });
    try {
      const { path: checkout, project_id: project } = writer.checkout(root)!;
      setCheckoutEnabled(writer, checkout, true);
      const write = async (code: string) => {
        writeFileSync(file, code);
        await buildIndex({ root: checkout, projectId: project, recordDirectory: writer.location.directory, workers: 0 });
      };
      if (other) {
        // Uncommitted work: this note saw a different body from the one the run is pinned to.
        await write(local);
        const [saved] = await propose([{
          producer: "learn-deeper", key: "earlier-watch", kind: "rule", text: "Restrict dispatch receipts to the sparrow queue.",
          source: { type: "mined", ref: "fixture" }, evidenceClass: "mined", model: "none", label: "Fixture", anchors: { scope: [adapter] },
          checks: [{ kind: "scope", role: "complete", target: { glob: adapter } },
            { kind: "symbol", role: "supporting", target: { file: adapter, symbol: "changedEntry" } }],
        }], { home, projectPath: checkout });
        if (saved?.status !== "accepted") throw new Error(JSON.stringify(saved));
        if (other === "team") {
          const name = saved.entryId + ".md";
          mkdirSync(join(root, ".mex", "learned"), { recursive: true });
          renameSync(join(home, "projects", project, "notes", name), join(root, ".mex", "learned", name));
        }
      }
      await write(other === "personal" || other === "team" ? local : fixed);

      const now = Date.now() - 86_400_000;
      registerJobKind(createLearnKind({ client: async () => client, model, now: () => now }));
      const window = { since: daysAgo(20), until: new Date(now).toISOString() };
      const tree = (await PinnedTree.open(checkout, head))!;
      const harvest = await previewHarvest(await planHarvest({ checkout, head, source, agent: "codex", ...window }, { client, tree }), { client, tree });
      const plan = Plan.parse({ checkout, head, origin: source, source, agent: "codex", setup: "mixed", visibility: "public", ...window,
        preferred: [], pulls: [], docs: [], gaps: [], refresh: true, estimate: harvest.estimate, ceiling: harvest.ceiling, harvest });
      const { job } = queueJob(writer, { kind: LEARN_KIND, projectId: project, params: plan });
      const get = () => writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(job.id) as unknown as JobRow;
      for (let i = 0; i < 55 && get().state === "queued"; i++) await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) });
      expect(get().state, String(get().reason)).toMatch(/^done/u);

      const rows = reviewRows(writer, project, job.id);
      expect(rows).toMatchObject([{ claim, status: "active", proven: false }]);
      expect(writer.db.prepare("SELECT count(*) n FROM review WHERE project_id=? AND reason='contradiction'").get(project)?.n).toBe(0);
      const id = rows[0]!.entryId;
      const { checks } = parseEntry(snapshotNotes(writer, project).files.get(id)!).mex;
      expect(checks).toContainEqual(expect.objectContaining({ kind: "scope", target: { glob: adapter } }));
      expect(checks.filter(check => check.kind === "symbol")).toMatchObject(watched
        ? [{ role: "supporting", target: { file: adapter, symbol: "changedEntry" } }] : []);
      if (!watched) return;

      const verdict = () => runCheck({ home, projectPath: checkout }).entries.find(item => item.id === id)?.verdict;
      await write(fixed + "\nexport const unrelated = 1;\n");
      expect(verdict()).toBe("held");
      await write(local);
      expect(verdict()).toBe("changed");
    } finally { writer.close(); }
  } finally { rmSync(fixture, { recursive: true, force: true }); }
}, 120_000);

it("proves a reverted change against its re-land as well as its revert", async () => {
  const { fixture, home, root, commit } = fixtureCheckout();
  try {
    const land = (code: string, subject: string, body?: string) => {
      writeFileSync(join(root, adapter), code + "\n");
      return commit(body ? subject + "\n\n" + body : subject, `2026-11-1${day++}T10:00:00Z`);
    };
    let day = 0;
    const initial = "export const attempts = initialRetry();";
    const original = "export const attempts = uncheckedRetry(sharedRetry());";
    const relanded = "export const attempts = conditionalRetry(sharedRetry());";
    land(initial, "Set up retries");
    const before = land(original, "Tune retries (#14)");
    land(original + " legacyRetry();", "Keep the old retry observer");
    const reason = "Use conditionalRetry because the extra retry can repeat delivery.";
    const reverted = land(initial, 'Revert "Tune retries (#14)" (#15)', `This reverts commit ${before}.\n\n${reason}`);
    const after = land(relanded, "Re-land: Tune retries (#16)");

    const tree = (await PinnedTree.open(root, after))!;
    const plan = await planHarvest({ checkout: root, head: after, source, agent: "codex", requestBudget: 0,
      since: "2026-11-10T00:00:00Z", until: "2026-11-15T00:00:00Z" }, { tree });
    const batch = await harvestBatch(plan, undefined, { tree });
    const candidate = batch.candidates.find(item => item.id === `git:revert:${reverted}`)!;
    expect(candidate).toMatchObject({
      text: reason,
      related: { pulls: [15, 14, 16], reland: {
        before: { commit: before, path: adapter, text: original },
        after: { commit: after, path: adapter, text: relanded },
      } },
    });

    await runRepoStart({ cwd: root, write: () => {}, caller: "script", install: false, wait: false });
    const writer = openRecord({ projectPath: root, home });
    try {
      const { path: checkout, project_id: project } = writer.checkout(root)!;
      const checkIndex = { projectId: project, recordDirectory: writer.location.directory };
      await buildIndex({ root: checkout, ...checkIndex, workers: 0 });
      const support = draftSupport([candidate], [], "history", "retry-reland");
      const prove = (pattern: string) => proveEntry({
        cluster: support.key, route: "ruled-out", kind: "decision", claim: reason, why: "", aliases: [], scope: [adapter],
        clauses: [{ text: reason, quotes: [{ id: candidate.id, quote: reason }] }],
        when: [{ type: "rejected", match: "literal", pattern }], fix: { pair: 1, start: 1, end: 1 },
        examples: { flag: `return ${pattern}count);`, ok: initial },
      }, support, { tree, check: { projectPath: checkout, checkTree: checkout, checkIndex } });

      const accepted = await prove("uncheckedRetry(");
      expect(accepted.when).toMatchObject([{ pattern: "uncheckedRetry(", pairs: [1, 0] }]);
      expect(accepted.fix).toMatchObject({ commit: after, snippet: relanded });
      for (const [pattern, failure] of [["sharedRetry(", "matches the fixed code of pair 1"], ["legacyRetry(", "failed contrast on pair 1"]] as const) {
        const rejected = await prove(pattern);
        expect(rejected.dropped).toBeUndefined();
        expect(rejected.when).toEqual([]);
        expect(rejected.failures).toEqual([expect.stringContaining(failure)]);
      }
    } finally {
      writer.close();
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 180_000);
