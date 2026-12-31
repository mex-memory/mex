import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PatternCandidate, PatternVerdict } from "../../knowledge/pattern-check.js";
import { realPath } from "../../record/project.js";
import { draftSupport, type DraftSupport as Cluster } from "../draft-evidence.js";
import type { PinnedTree } from "../git.js";
import type { Candidate, Region } from "../harvest/types.js";
import { parseDocs, parseNorms } from "../norm-writer.js";
import { candidate, fixtureNorm, fixturePath, observation } from "./fixtures/observations.js";
import { PIPELINE_LIMITS } from "../pipeline.js";
import { addedOccurrences, gitHistory, historyPathspecs, proveEntry, processConfirmed, type ProofContext } from "../prove.js";
import { keptQuote, routeEntry } from "../route.js";
import { evidencePairs, parsePatterns, patternPrompt, type WriterEntry } from "../write.js";

const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const region = (path: string, start: number, text: string, commit = "b".repeat(40)): Region =>
  ({ path, commit, start, end: start + text.split("\n").length - 1, text, hash: sha(text) });

/** Mirrors the native self-check's literal rules closely enough to test the proof's decisions. */
function fakePatterns(common = new Set<string>()) {
  return (candidates: readonly PatternCandidate[]): PatternVerdict[] => candidates.map(c => {
    const has = (code: string) => code.includes(c.pattern);
    const no = (reason: string): PatternVerdict => ({ keep: false, reason, common: false, files: 0, matched: 0, occurrences: 0 });
    if (c.type === "required") {
      if (!has(c.fixed)) return no("it doesn't match the fixed code");
      if (has(c.objected)) return no("the objected code already had it");
      return { ...no("matches the fix only"), keep: true };
    }
    if (!has(c.objected)) return no("it doesn't match the code the reviewer objected to");
    if (c.fixed && has(c.fixed)) return no("it still matches the fixed code");
    if (common.has(c.pattern)) return { ...no("widespread at HEAD (6 occurrences in 6 of 10 scoped files)"), common: true, files: 10, matched: 6, occurrences: 6 };
    return { ...no("matches the objected code only, and is rare in the area"), keep: true, files: 10 };
  });
}

function tree(files: Record<string, string>): PinnedTree {
  return { root: ".", head: "c".repeat(40), paths: () => Object.keys(files), has: (p: string) => p in files,
    read: async (p: string) => files[p] } as unknown as PinnedTree;
}

const loggingClaim = "Use apiLogger instead of console.log in the API.";
const loggingReason = "The console logger skips our structured logs.";
const HEAD = {
  "packages/api/src/users.ts": "import { apiLogger } from \"../log\";\nexport function list() { apiLogger.info(\"list\"); }\n",
  "packages/api/src/orders.ts": "import { apiLogger } from \"../log\";\nexport function make() { apiLogger.info(\"list\"); }\n",
  "packages/api/src/log.ts": "export const apiLogger = { info() {} };\n",
  "CONTRIBUTING.md": "# Contributing\n\n## Commits\n\nCommit messages start with a conventional prefix like fix: or feat:.\n",
};

function thread(pull: number, file: string, over: Partial<Candidate> = {}): Candidate {
  const before = region(file, 10, "export function list() {\n  console.log(\"list\");\n}");
  const after = region(file, 10, "export function list() {\n  apiLogger.info(\"list\");\n}");
  return {
    id: `gh:thread:${pull}`, kind: "review-thread", link: `https://github.com/acme/app/pull/${pull}#discussion_r${pull}`,
    hash: sha(`thread ${pull}`), nodeIds: [`N${pull}`], at: `2026-0${pull % 9 + 1}-02T00:00:00Z`, pull, path: file,
    text: loggingClaim + " " + loggingReason,
    code: { before, after, anchor: "  console.log(\"list\");" }, reviewers: ["r1"],
    weights: { actedOn: true, familiar: true, guidelineLink: false, generalising: true, smallPr: true, hotUnknown: false },
    signal: "strong", ...over,
  };
}

function clusterOf(candidates: Candidate[], _lesson?: string): Cluster {
  const source = candidates[0]!.kind === "doc" ? "docs" : candidates[0]!.kind === "cause-commit" ? "history" : "review";
  return draftSupport(candidates, [], source, "fixture");
}

function contributorDoc(text: string): Candidate {
  return { id: "doc:CONTRIBUTING.md#commits", kind: "doc", link: "CONTRIBUTING.md", hash: sha(text), nodeIds: [], at: "2026-05-01T00:00:00Z",
    path: "CONTRIBUTING.md", text, document: { headings: ["Contributing", "Commits"], consumerUsage: false }, reviewers: [],
    weights: { actedOn: false, familiar: false, guidelineLink: false, generalising: false, smallPr: false, hotUnknown: false }, signal: "weak" };
}

function draft(cluster: Cluster, over: Partial<WriterEntry> = {}): WriterEntry {
  const id = cluster.members[0]!.candidate.id;
  const everyone = cluster.members.filter(member => member.candidate.text.includes(loggingClaim)).slice(0, 4)
    .map(member => ({ id: member.candidate.id, quote: loggingClaim }));
  return {
    cluster: cluster.key, route: "code-rule", kind: "rule", claim: loggingClaim,
      why: loggingReason,
    clauses: [
      { text: loggingClaim, quotes: everyone.length ? everyone : [{ id, quote: loggingClaim }] },
      { text: loggingReason, quotes: [{ id, quote: loggingReason }] },
    ],
    scope: ["packages/api/**"], when: [{ type: "anti", match: "literal", pattern: "console.log(" }],
    fix: { pair: 0, start: 11, end: 11 }, examples: { flag: "console.log(user)", ok: "apiLogger.info(user)" }, aliases: [], ...over,
  };
}

const context = (over: Partial<ProofContext> = {}): ProofContext => ({
  tree: tree(HEAD), check: { projectPath: "." }, patterns: fakePatterns(), history: async () => "", ...over,
});

it("uses only the acted-on pairs inside scope in both pattern input and proof", async () => {
  const rules = ".cursor/rules/logging.mdc";
  const docs = "docs/api-reference/logging.mdx";
  const instruction = thread(1, rules), other = thread(2, "docs/other.mdx"), inside = thread(3, docs);
  const unchanged = thread(4, docs, { weights: { ...inside.weights, actedOn: false } });
  const cluster = clusterOf([instruction, other, inside, unchanged]);
  const scope = ["docs/api-reference/**"];
  expect(evidencePairs(cluster.members, scope).map(pair => pair.member)).toEqual([inside.id]);
  expect(evidencePairs(cluster.members, ["**"]).map(pair => pair.member)).toEqual([other.id, inside.id]);
  expect(evidencePairs(cluster.members, [".cursor/rules/**"])).toEqual([]);
  expect(evidencePairs(cluster.members, [rules]).map(pair => pair.member)).toEqual([instruction.id]);

  const proof = await proveEntry(draft(cluster, { scope }), cluster, context({
    tree: tree({ ...HEAD, [docs]: 'apiLogger.info("list");', [rules]: 'apiLogger.info("list");' }),
  }));
  expect(proof.pairs.map(pair => pair.member)).toEqual([inside.id]);
  expect(proof.when).toEqual([expect.objectContaining({ pairs: [0] })]);

  const broad = clusterOf([instruction]);
  const barred = await proveEntry(draft(broad, { scope: ["**"] }), broad, context({
    tree: tree({ ...HEAD, [rules]: 'apiLogger.info("list");' }),
  }));
  expect(barred.when).toEqual([]);
});

it("reports unread history as unknown while keeping independently proven contrast", async () => {
  const cluster = clusterOf([thread(3, "packages/api/src/users.ts")]);
  const gaps = new Set<string>();
  const proof = await proveEntry(draft(cluster), cluster, context({ history: async () => undefined, gaps }));
  expect(proof.historyAdds).toBeUndefined();
  expect(proof.when).toHaveLength(1);
  expect(gaps).toContain("Some later code changes could not be checked.");
});

function proveDoc(source: string, claim: string, quote: string) {
  const doc = contributorDoc(source);
  const cluster = clusterOf([doc]);
  return proveEntry(draft(cluster, { route: "process-rule", when: [], fix: undefined, scope: ["**"], claim, why: "",
    clauses: [{ text: claim, quotes: [{ id: doc.id, quote }] }] }), cluster, context());
}

it("keeps a quote that runs over a line break, as the gate will look for it", () => {
  const proof = (text: string, quote: string) => ({ cluster: { members: [{ candidate: { id: "doc:CONTRIBUTING.md#style", text } }] },
    quotes: [{ id: "doc:CONTRIBUTING.md#style", quote }] }) as unknown as Parameters<typeof keptQuote>[0];
  for (const quote of ["Handlers use the api\nlogger, never console.", "Handlers use the api logger,  never console."]) {
    const kept = keptQuote(proof("# Style\n\nHandlers use the api\n  logger, never console.\n", quote))!;
    expect(kept.quote).toBe("Handlers use the api logger, never console.");
    expect(kept.text).toContain(kept.quote);
  }
  expect(keptQuote(proof("Handlers use the api logger.", "Handlers use console."))).toBeUndefined();
});

it("keeps a complete source quote or leaves the lesson proposed when the exception cannot fit", async () => {
  const claim = "Run the repository integration checks on every change to the API before sending the pull request to the team for their review and final approval";
  expect(claim.split(" ")).toHaveLength(25);
  const long = claim + " unless the change is documentation.";
  const plan = { host: "github.com", slug: "acme/app" };
  const model = { id: "best", version: "test" };
  const proof = await proveDoc(long, long, long);
  const current = routeEntry(proof, plan, model);
  expect(current).toMatchObject({ status: "proposed", proposal: { status: "proposed" } });
  if ("dropped" in current) throw new Error(current.dropped);
  expect(current.proposal.source.quote).toBeUndefined();
  expect(current.proposal.checks).toContainEqual(expect.objectContaining({
    kind: "quote", target: expect.objectContaining({ exact: long }),
  }));
  expect(routeEntry(proof, plan, model, { completeQuotes: false })).toMatchObject({
    status: "active", proposal: { source: { quote: claim } },
  });
  const fits = await proveDoc(claim, claim, claim);
  expect(routeEntry(fits, plan, model)).toMatchObject({ status: "active", proposal: { source: { quote: claim } } });
});

it("attributes a shorter verified alternative to the pull request that supplied it", async () => {
  const long = "Use the shared API logger for all messages emitted from inside service request handlers in this project to keep our diagnostic information consistent across all services.";
  const earlier = Array.from({ length: 6 }, (_, i) => thread(i + 3, "packages/api/src/users.ts", { text: long }));
  const cited = thread(40, "packages/api/src/orders.ts");
  const cluster = clusterOf([...earlier, cited]);
  const entry = draft(cluster);
  entry.clauses[0]!.quotes = [...earlier.map(item => ({ id: item.id, quote: long })), { id: cited.id, quote: loggingClaim }];
  const proof = await proveEntry(entry, cluster, context());
  expect(proof.quotes.map(item => item.quote)).toEqual([...earlier.map(() => long), loggingClaim]);
  const routed = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
  expect(routed).toMatchObject({ status: "active", proposal: {
    source: { ref: "https://github.com/acme/app/pull/40", quote: loggingClaim, text: cited.text },
  } });
  if ("dropped" in routed) throw new Error(routed.dropped);
  const checks = routed.proposal.checks!.filter(check => check.kind === "source");
  expect(checks).toHaveLength(6);
  expect(checks).toContainEqual(expect.objectContaining({ target: { url: cited.link }, saw: { hash: cited.hash } }));
  expect(proof.cluster.members.map(member => member.candidate.id)).toEqual([...earlier, cited].map(item => item.id));
});

async function review(claim: string, quotes: string[], checkPreferences = true, checkQualifiers = false) {
  const items = quotes.map((quote, i) => observation(i + 1, { quote, norm: claim }));
  const { drafts } = parseNorms(JSON.stringify({ norms: [{
    text: claim, kind: "api-design", scope: [fixturePath], support: items.map(x => x.id), patternable: false,
  }] }), items, [], new Map(), [fixturePath]);
  const { entry, support } = drafts[0]!;
  const proof = await proveEntry(entry, support, context({ tree: tree({ [fixturePath]: "queueTransport" }) }));
  return routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" },
    { gateKept: true, checkPreferences, reviewSources: checkQualifiers ? new Map() : undefined });
}

it("holds only an unqualified ban from the same verified description and file", async () => {
  const quote = "This patch replaces the implicit retry queue.";
  const prior = "The old worker duplicated delivery attempts.";
  const choice = "The delivery policy is now conditional. When the queue is busy, retry asynchronously. Otherwise, wait.";
  const claim = "Never retry delivery attempts.";
  const check = async (line: string, next: string, changed: Partial<Candidate> = {}, old = false) => {
    const text = [prior, quote, next].join(" ");
    const source = candidate(1, text, { kind: "pr-text", prState: "merged", prText: text, reviewers: [] });
    const item = observation(1, { sourceKind: "pr-text", quote, norm: line,
      source: { id: source.id, link: source.link, hash: source.hash, node: source.nodeIds[0] } });
    const { drafts } = parseNorms(JSON.stringify({ norms: [{
      text: line, kind: "pitfall", scope: [fixturePath], support: [item.id], patternable: false,
    }] }), [item], [], new Map([[source.id, source]]), [fixturePath, "src/other.ts"]);
    const { entry, support } = drafts[0]!;
    const proof = await proveEntry(entry, support, context({ tree: tree({ [fixturePath]: "scheduleRetry();" }) }));
    return routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" },
      { checkPreferences: true, descriptions: old ? undefined : new Map([[source.id, { ...source, ...changed }]]) });
  };
  expect(await check(claim, choice)).toMatchObject({ status: "proposed", proposal: { oneLine: claim, source: { quote } } });
  expect(await check(claim, "For each delivery:\n- If offline, delay it.\n- Else, retry.")).toMatchObject({ status: "proposed" });
  expect(await check(claim, choice, {}, true)).toMatchObject({ status: "active" });
  expect(await check(claim, choice, { hash: sha("edited") })).toMatchObject({ status: "active" });
  expect(await check(claim, choice, { changedPaths: ["other.ts"] })).toMatchObject({ status: "active" });
  expect(await check(claim, "For logging, if verbose emit details, otherwise omit them.")).toMatchObject({ status: "active" });
  expect(await check("Never retry delivery when the queue is idle.", choice)).toMatchObject({ status: "active" });
  expect(await check("Never retry delivery asynchronously.", choice)).toMatchObject({ status: "active" });
});

it("holds an imperative backed only by a general preference for review, even after a keep", async () => {
  const preferred = "We prefer `queueTransport` for new retry paths in `src/queue.ts`.";
  expect(await review(fixtureNorm, [preferred])).toMatchObject({ status: "proposed", proposal: { status: "proposed" } });
  expect(await review(fixtureNorm, [preferred], false)).toMatchObject({ status: "active" });
  expect(await review("Prefer `queueTransport` for new retry paths in `src/queue.ts`.", [preferred])).toMatchObject({ status: "active" });
  expect(await review(fixtureNorm, [preferred, fixtureNorm])).toMatchObject({ status: "active" });
  expect(await review(fixtureNorm, ["Use `queueTransport` instead of `prefer` for retries."])).toMatchObject({ status: "active" });
});

it("holds a new absolute claim drawn only from tentative instructions, including file-scoped ones", async () => {
  const suggestion = "It would be better to use queueTransport for retries.";
  for (const quote of [suggestion, "The client usually retries via queueTransport.", "Ideally retries use queueTransport."]) {
    expect(await review(fixtureNorm, [quote], true, true)).toMatchObject({ status: "proposed" });
    expect(await review(fixtureNorm, [quote])).toMatchObject({ status: "active" });
    expect(await review("Prefer queueTransport for new retries.", [quote], true, true)).toMatchObject({ status: "active" });
  }
  for (const quote of [fixtureNorm, "Use queueTransport because retries are usually expensive.",
    "Use queueTransport, it's usually faster.", "Use the `usually` option in queueTransport."]) {
    expect(await review(fixtureNorm, [suggestion, quote], true, true)).toMatchObject({ status: "active" });
  }
});

it("keeps a universal instruction as a proposal when its only general evidence excludes cases", async () => {
  const blanket = "Use `queueTransport` on every retry path.";
  const other = "Every other retry path already uses `queueTransport`.";
  const except = "Use `queueTransport` on all retry paths except the offline worker.";
  const unless = "Always use `queueTransport` unless the worker is offline.";
  for (const sources of [[other], [except], [unless], [except, other]]) {
    expect(await review(blanket, sources)).toMatchObject({
      status: "proposed", proposal: { status: "proposed", oneLine: blanket, source: { quote: sources[0] } },
    });
  }
  expect(await review(blanket, [other], false)).toMatchObject({ status: "active" });
  expect(await review(blanket, [other, blanket])).toMatchObject({ status: "active" });
  expect(await review(except, [except])).toMatchObject({ status: "active" });
  expect(await review(unless, [unless])).toMatchObject({ status: "active" });
  expect(await review("Use `queueTransport` on every other retry path.", [other])).toMatchObject({ status: "active" });
  expect(await review("Use `queueTransport` in `all` mode.", [except])).toMatchObject({ status: "active" });
  expect(await review(blanket, ["Use `queueTransport` to recover from `except` on all retry paths."])).toMatchObject({ status: "active" });
});

it("proves a submission policy reference with the normal pinned document checks", async () => {
  const quote = "If you use an LLM for your contribution, read the [AI policy](AI_POLICY.md) before opening a PR.";
  const doc = contributorDoc(quote);
  const pinned = tree({ "AI_POLICY.md": "# AI policy\n", "CONTRIBUTING.md": quote });
  const { drafts } = parseDocs('{"rules":[]}', [doc], [...pinned.paths()]);
  expect(drafts).toHaveLength(1);
  const { entry, support } = drafts[0]!;
  const proof = await proveEntry(entry, support, context({ tree: pinned }));
  const routed = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
  expect(routed).toMatchObject({
    route: "process-rule", proposal: {
      text: "If you use an LLM for your contribution, read `AI_POLICY.md` before opening a PR.",
      anchors: { scope: ["**"] },
      checks: expect.arrayContaining([{ kind: "quote", role: "complete", target: expect.objectContaining({ file: "CONTRIBUTING.md", exact: quote }) }]),
    },
  });
});

describe("proving a learned rule", () => {
  it("keeps a pattern that matches the reviewed code and not the fix, with fixture and fix target, complete", async () => {
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts"), thread(40, "packages/api/src/orders.ts")]);
    const proof = await proveEntry(draft(cluster), cluster, context());
    expect(proof.dropped).toBeUndefined();
    expect(proof.when.map(item => item.pattern)).toEqual(["console.log("]);
    expect(proof.fix).toMatchObject({ snippet: "  apiLogger.info(\"list\");", commit: "b".repeat(40), lines: "11-11" });
    expect(proof.fixLiteral).toBe('apiLogger.info("list");');
    const routed = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    if ("dropped" in routed) throw new Error(routed.dropped);
    const kinds = routed.proposal.checks!.map(check => `${check.kind}:${check.role}`);
    expect(kinds).toEqual(expect.arrayContaining(["fixture:complete", "pattern:complete", "pattern:supporting", "scope:complete", "source:supporting"]));
    expect(routed.status).toBe("active");
    expect(routed.proposal.fix?.snippet).toContain("apiLogger.info");
    expect(routed.proposal.label).toBe("Learned, trial. Learned from 2 PRs, 1 maintainer");
    expect(routed.proposal.source.quote!.split(/\s+/u).length).toBeLessThanOrEqual(25);
  });

  it("stores a stop across root-level scopes, with exact baselines and a fix in its own file", async () => {
    const path = "users.ts";
    const cluster = clusterOf([thread(3, path)]);
    const proof = await proveEntry(draft(cluster, { scope: [path, "orders.ts"] }), cluster, context({
      tree: tree({ [path]: 'apiLogger.info("list");', "orders.ts": 'apiLogger.info("orders");' }),
    }));
    const routed = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    if ("dropped" in routed) throw new Error(routed.dropped);
    expect(routed.proven).toBe(true);
    expect(routed.status).toBe("active");
    expect(routed.proposal.checks!.filter(check => check.kind === "pattern").map(check => check.target)).toEqual([
      { scope: path, pattern: 'apiLogger.info("list");', match: "literal", expect: "present" },
      { scope: path, pattern: "console.log(", match: "literal", expect: "at-most" },
      { scope: "orders.ts", pattern: "console.log(", match: "literal", expect: "at-most" },
    ]);
  });

  it.each([
    ["pitfall", "pitfall", "rejected"],
    ["decision", "decision", "anti"],
    ["rule", "code-rule", "rejected"],
    ["rule", "code-rule", "required"],
  ] as const)("keeps %s/%s with only a %s as prose", async (kind, route, type) => {
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts")]);
    const proof = await proveEntry(draft(cluster, {
      kind, route, when: [{ type, match: "literal", pattern: "console.log(" }],
    }), cluster, context());
    const routed = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    if ("dropped" in routed) throw new Error(routed.dropped);
    expect(routed.proven).toBe(false);
    expect(routed.proposal.anchors?.when).toBeUndefined();
  });

  it("stores a rejected decision trigger when its code passes contrast", async () => {
    const path = "packages/api/src/users.ts";
    const cluster = clusterOf([thread(3, path)]);
    const proof = await proveEntry(draft(cluster, {
      kind: "decision", route: "decision", scope: [path],
      when: [{ type: "rejected", match: "literal", pattern: "console.log(" }],
    }), cluster, context());
    const routed = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    if ("dropped" in routed) throw new Error(routed.dropped);
    expect(routed.proven).toBe(true);
    expect(routed.proposal.anchors?.when).toEqual([{ type: "rejected", match: "literal", pattern: "console.log(" }]);
    expect(routed.proposal.checks).toContainEqual(expect.objectContaining({ kind: "pattern", role: "supporting",
      target: { scope: path, pattern: "console.log(", match: "literal", expect: "at-most" },
    }));
  });

  it("drops a pattern that also matches a fixed version, and says why for the repair turn", async () => {
    const leaky = thread(7, "packages/api/src/orders.ts", { code: {
      before: region("packages/api/src/orders.ts", 4, "export function make() { console.log(\"a\"); }"),
      after: region("packages/api/src/orders.ts", 4, "export function make() { console.log(\"kept on purpose\"); apiLogger.info(\"a\"); }"),
      anchor: "export function make() { console.log(\"a\"); }" } });
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts"), leaky]);
    const proof = await proveEntry(draft(cluster), cluster, context());
    expect(proof.when).toEqual([]);
    expect(proof.failures.join(" ")).toMatch(/matches the fixed code of pair/u);
  });

  it("catches a counter-example the contrast check skips: a pair whose reviewed code lacks the pattern but whose fix has it", async () => {
    const other = thread(9, "packages/api/src/orders.ts", { code: {
      before: region("packages/api/src/orders.ts", 4, "make()"),
      after: region("packages/api/src/orders.ts", 4, "make(); console.log(\"debug\")"), anchor: "make()" } });
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts"), other]);
    const proof = await proveEntry(draft(cluster), cluster, context());
    expect(proof.when).toEqual([]);
  });


  it("drops an anti that misses a backed pair rather than omitting its fixture", async () => {
    const path = "packages/api/src/orders.ts";
    const other = thread(9, path, { code: {
      before: region(path, 4, "make()"),
      after: region(path, 4, "apiLogger.info(result)"),
    } });
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts"), other]);
    const proof = await proveEntry(draft(cluster), cluster, context());
    expect(proof.when).toEqual([]);
    expect(proof.failures.join(" ")).toContain("failed contrast on pair");
    const routed = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    if ("dropped" in routed) throw new Error(routed.dropped);
    expect(routed.proposal.checks!.some(check => check.kind === "fixture")).toBe(false);
  });

  it("keeps the pattern of a fix that only removes code, and drops it when the code a fix introduced is gone today", async () => {
    const path = "packages/api/src/users.ts";
    const removal = thread(5, path, { code: {
      before: region(path, 10, "export function list() {\n  console.log(\"list\");\n  return rows;\n}"),
      after: region(path, 10, "export function list() {\n  return rows;\n}"),
      anchor: "  console.log(\"list\");",
    } });
    const cleanup = clusterOf([removal]);
    const kept = await proveEntry(draft(cleanup, { fix: { pair: 0, start: 11, end: 11 }, examples: { flag: "console.log(user)", ok: "return rows" } }),
      cleanup, context({ tree: tree({ ...HEAD, [path]: "export function list() { return rows; }" }) }));
    expect(kept.when.map(item => item.pattern)).toEqual(["console.log("]);
    expect(kept.fixLiteral).toBe("return rows;");
    // The fix called apiLogger.info, and nothing in scope calls it today: the team moved on.
    const moved = clusterOf([thread(3, path)]);
    const gone = await proveEntry(draft(moved), moved, context({ tree: tree({ ...HEAD,
      [path]: "export function list() { logger.write(\"list\"); }\n", "packages/api/src/orders.ts": "export function make() {}\n" }) }));
    expect(gone.when).toEqual([]);
    expect(gone.failures.join(" ")).toMatch(/the fix needs a target in its reviewed file today/u);
  });

  it("pins only code the fix introduced, so a reverted fix leaves no target", async () => {
    // OSS-92: Hono's c.json() fast path (PR #4707) was reverted in #4757. The fix put an existing
    // expression on its own line, and that line survived the revert as a false fix target.
    const path = "packages/api/src/users.ts";
    const rewrap = thread(6, path, { code: {
      before: region(path, 10, "export function list() {\n  const body = JSON.stringify(rows)\n  return send(body, {\n    type: 'json' })\n}"),
      after: region(path, 10, "export function list() {\n  return fast\n    ? Response.json(rows)\n    : send(\n        JSON.stringify(rows),\n        'json')\n}"),
      anchor: "  return send(body, {",
    } });
    const cluster = clusterOf([rewrap]);
    const entry = draft(cluster, { when: [{ type: "anti", match: "literal", pattern: "send(body, {" }],
      fix: { pair: 0, start: 12, end: 14 }, examples: { flag: "send(body, { type })", ok: "Response.json(rows)" } });
    const kept = await proveEntry(entry, cluster, context({ tree: tree({ ...HEAD,
      [path]: "export function list() {\n  return fast\n    ? Response.json(rows)\n    : send(\n        JSON.stringify(rows),\n        'json')\n}\n" }) }));
    expect(kept.fixLiteral).toBe("? Response.json(rows)");
    const reverted = await proveEntry(entry, cluster, context({ tree: tree({ ...HEAD,
      [path]: "export function list() {\n  return send(\n    JSON.stringify(rows),\n    'json')\n}\n" }) }));
    expect(reverted.fixLiteral).toBeUndefined();
    expect(reverted.when).toEqual([]);
    expect(reverted.failures.join(" ")).toMatch(/the fix needs a target in its reviewed file today/u);
  });

  it("sends back a claim that states no action or is a pasted review comment", async () => {
    const said = (text: string) => clusterOf([thread(7, "packages/api/src/users.ts", { text })]);
    const prose = (cluster: Cluster, claim: string) => draft(cluster, { claim, why: "", when: [], fix: undefined, examples: undefined, route: "pitfall", kind: "pitfall",
      clauses: [{ text: claim, quotes: [{ id: cluster.members[0]!.candidate.id, quote: claim }] }] });
    const description = "The console logger skips our structured logs and loses the request id.";
    const trap = said(description);
    const described = await proveEntry(prose(trap, description), trap, context());
    expect(described.dropped).toBe("the claim states no action");
    expect(described.failures.join(" ")).toMatch(/say what an agent should do or avoid/u);
    const comment = "Hmm, this should go through apiLogger so the request id survives.";
    const pasted = said(comment);
    const copied = await proveEntry(prose(pasted, comment), pasted, context());
    expect(copied.dropped).toBe("the claim is a pasted review comment");
    const stated = "Use apiLogger so the request id survives.";
    const rule = said("Please " + stated.toLowerCase() + " " + stated);
    expect((await proveEntry(prose(rule, stated), rule, context())).dropped).toBeUndefined();
  });

  it("requires the flag example to demonstrate the pattern", async () => {
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts")]);
    const proof = await proveEntry(draft(cluster, { examples: { flag: "doWork()", ok: "apiLogger.info(user)" } }), cluster, context());
    expect(proof.when).toEqual([]);
    expect(proof.failures.join(" ")).toContain("does not separate its flag and ok examples");
  });

  it("drops a corroborated review claim when there is no supported scope", async () => {
    const first = thread(3, "packages/api/src/users.ts", { path: undefined, code: undefined });
    const second = thread(40, "packages/api/src/orders.ts", { path: undefined, code: undefined });
    const cluster = clusterOf([first, second]);
    const result = await proveEntry(draft(cluster, { scope: ["removed.ts"], when: [], fix: undefined }), cluster, context());
    expect(result.dropped).toBe("some scope globs match no file today");
  });

  it("routes the proven glob and exact path unchanged, and requires both to hold", async () => {
    const path = "packages/api/src/users.ts";
    const cluster = clusterOf([thread(3, path)]);
    const scope = ["packages/api/**/order?.{ts,js}", path];
    const entry = draft(cluster, { scope, when: [], fix: undefined });
    const proved = await proveEntry(entry, cluster, context());
    const routed = routeEntry(proved, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    expect(routed).toMatchObject({ proposal: { anchors: { scope } } });
    if ("dropped" in routed) throw new Error(routed.dropped);
    expect(routed.proposal.checks?.filter(check => check.kind === "scope").map(check => check.target)).toEqual(
      scope.map(glob => ({ glob })),
    );
    const missing = await proveEntry(entry, cluster, context({ tree: tree({ [path]: HEAD[path] }) }));
    expect(missing.dropped).toBe("some scope globs match no file today");
    const unsafe = await proveEntry({ ...entry, scope: ["packages/{api,.git}/**", path] }, cluster, context());
    expect(unsafe.dropped).toBe("some scope globs match no file today");
  });

  it("replays the pinned files matched by a brace glob", async () => {
    const file = "packages/api/src/users.ts";
    const cluster = clusterOf([thread(3, file)]);
    const history = vi.fn(async () => "");
    const proof = await proveEntry(draft(cluster, { scope: ["packages/api/**/{users,orders}.ts"] }), cluster, context({ history }));
    expect(proof.when).toHaveLength(1);
    const magic = process.platform === "win32" ? ":(glob,icase)" : ":(glob)";
    expect(history).toHaveBeenCalledWith([
      magic + "packages/api/**/users.ts", magic + "packages/api/**/orders.ts",
    ], expect.any(String));
  });

  it("leaves history unknown when the scoped path list exceeds the process argument limit", async () => {
    const paths = new Array<string>(12_000).fill(":(literal)src/" + "x".repeat(250));
    await expect(gitHistory(tree(HEAD))(paths, "2026-01-01")).resolves.toBeUndefined();
  });

  it("names a wide scope to Git as globs, so its history replay runs instead of listing every file", () => {
    const none = () => { throw new Error("a glob scope must not list files"); };
    expect(historyPathspecs(["apps/api/**"], none, "linux")).toEqual([":(glob)apps/api/**"]);
    expect(historyPathspecs(["apps/api/"], none, "linux")).toEqual([":(glob)apps/api/**"]);
    expect(historyPathspecs(["src/*.{ts,tsx}", "lib/**/x.ts"], none, "linux"))
      .toEqual([":(glob)src/*.ts", ":(glob)src/*.tsx", ":(glob)lib/**/x.ts"]);
    expect(historyPathspecs(["apps/api/**"], none, "win32")).toEqual([":(glob,icase)apps/api/**"]);
    expect(historyPathspecs(["**", "src/**"], none, "linux")).toEqual(["."]);
    // Git would read brackets as a class; MEX reads them literally, so those scopes still list their files.
    expect(historyPathspecs(["src/[id].ts"], () => ["src/[id].ts", "src/i.ts"], "linux")).toEqual([":(literal)src/[id].ts"]);
  });

  it("replays a wide scope's real history with glob pathspecs", async () => {
    const root = realPath(mkdtempSync(join(tmpdir(), "mex-prove-history-")));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t",
      "-c", "commit.gpgsign=false", "-c", "maintenance.auto=false", ...args], { encoding: "utf8" }).trim();
    try {
      git("init", "-q");
      mkdirSync(join(root, "apps", "api", "deep"), { recursive: true });
      mkdirSync(join(root, "docs"), { recursive: true });
      for (let i = 0; i < 40; i++) writeFileSync(join(root, "apps", "api", `f${i}.ts`), `export const v${i} = ${i};\n`);
      writeFileSync(join(root, "docs", "a.md"), "# a\n");
      git("add", "."); git("commit", "-qm", "init", "--date=2026-01-02T00:00:00Z");
      writeFileSync(join(root, "apps", "api", "deep", "late.ts"), "useTenantId();\n");
      writeFileSync(join(root, "docs", "a.md"), "useTenantId();\n");
      git("add", "."); git("commit", "-qm", "later", "--date=2026-01-03T00:00:00Z");
      const pinned = { root, head: git("rev-parse", "HEAD") } as PinnedTree;
      const inScope = await gitHistory(pinned)(historyPathspecs(["apps/api/**"], () => []), "2026-01-01");
      expect(inScope).toBeDefined();
      expect(addedOccurrences(inScope!, "useTenantId(")).toBe(1);
      const outside = await gitHistory(pinned)(historyPathspecs(["apps/web/**"], () => []), "2026-01-01");
      expect(addedOccurrences(outside ?? "", "useTenantId(")).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("rejects a pattern that matches its own ok example", async () => {
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts")]);
    const proof = await proveEntry(draft(cluster, { examples: { flag: "console.log(x)", ok: "console.log(x) // allowed in tests" } }), cluster, context());
    expect(proof.when).toEqual([]);
    expect(proof.failures.join(" ")).toMatch(/ok" example/u);
  });

  it("drops a pattern common at HEAD even with support from two PRs", async () => {
    const one = clusterOf([thread(3, "packages/api/src/users.ts")]);
    const single = await proveEntry(draft(one), one, context({ patterns: fakePatterns(new Set(["console.log("])) }));
    expect(single.when).toEqual([]);
    expect(single.failures.join(" ")).toContain("6 occurrences in 6 of 10 scoped files). Use a more specific pattern");
    const resumed = await proveEntry(draft(one), one, context({ patterns: fakePatterns(new Set(["console.log("])), legacyRepair: true }));
    expect(resumed.failures.join(" ")).toContain("6 occurrences in 6 of 10 scoped files). Narrow the scope or remove this pattern.");
    const two = clusterOf([thread(3, "packages/api/src/users.ts"), thread(40, "packages/api/src/orders.ts")]);
    const double = await proveEntry(draft(two), two, context({ patterns: fakePatterns(new Set(["console.log("])) }));
    expect(double.when).toEqual([]);
    expect(double.failures.join(" ")).toContain("6 occurrences in 6 of 10 scoped files). Use a more specific pattern");
  });

  it("keeps four existing uses in 4,640 files as new uses only from one PR", async () => {
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts")]);
    const proof = await proveEntry(draft(cluster), cluster, context({
      patterns: candidates => fakePatterns()(candidates).map((verdict, i) => candidates[i]?.type === "required" ? verdict
        : { ...verdict, files: 4640, matched: 3, occurrences: 4 }),
      history: async () => ["a", "b", "c"].map(commit => "\u0000commit " + commit + "\n+console.log(value)").join("\n"),
    }));
    expect(proof.failures).toEqual([]);
    expect(proof.when).toMatchObject([{ pattern: "console.log(", newUsesOnly: true }]);
    expect(proof.historyAdds).toBe(3);
    expect(proof.notAlwaysFollowed).toBe(false);
    const routed = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    if ("dropped" in routed) throw new Error(routed.dropped);
    expect(routed.proposal.label).toMatch(/new uses only$/u);
    expect(routed.proposal.text).toContain("Leave existing uses alone.");
  });

  it("cannot establish rarity from a partially staged scope", async () => {
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts")]);
    const proof = await proveEntry(draft(cluster), cluster, context({
      check: { projectPath: ".", checkTree: ".", checkIndex: { projectId: "fixture", recordDirectory: "." } },
      patterns: candidates => fakePatterns()(candidates).map(verdict => ({ ...verdict, files: 2 })),
    }));
    expect(proof.when).toEqual([]);
    expect(proof.failures).toEqual([expect.stringContaining("could not be checked in all 3 scoped files at HEAD. Return when: []")]);
  });

  it("reports the files missing after the 2,000-file staging cap without checking the sample", async () => {
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts")]);
    const readable = new Set([
      "packages/api/src/users.ts",
      ...Array.from({ length: PIPELINE_LIMITS.stagedFiles - 1 }, (_, i) => `packages/api/src/file-${i}.ts`),
    ]);
    const missing = "packages/api/src/unstaged.ts";
    const pinned = tree(HEAD);
    pinned.paths = () => [...readable, missing];
    const patterns = vi.fn(fakePatterns());
    const proof = await proveEntry(draft(cluster), cluster, context({
      tree: pinned, patterns,
      check: { projectPath: ".", checkTree: ".", checkIndex: { projectId: "fixture", recordDirectory: "." } },
      patternStage: { readable, binary: new Set() },
    }));
    expect(readable.size).toBe(2000);
    expect(patterns).not.toHaveBeenCalled();
    expect(proof.when).toEqual([]);
    expect(proof.failures).toEqual([expect.stringContaining(`Could not read 1 scoped file ("${missing}"). Return when: []`)]);
  });

  it("removes an unsupported clause and drops an entry whose claim is invented", async () => {
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts")]);
    const invented = draft(cluster, { clauses: [
      { text: loggingClaim, quotes: [{ id: cluster.members[0]!.candidate.id, quote: loggingClaim }] },
      { text: "Logs are shipped to the billing team nightly.", quotes: [{ id: cluster.members[0]!.candidate.id, quote: "shipped to billing nightly" }] },
      { text: loggingReason + " That breaks customer billing.", quotes: [{ id: cluster.members[0]!.candidate.id, quote: loggingReason }] },
    ] });
    const proof = await proveEntry(invented, cluster, context());
    expect(proof.dropped).toBeUndefined();
    expect(proof.reasons).toEqual([]);
    const noClaim = draft(cluster, { clauses: [{ text: "Log through apiLogger.", quotes: [{ id: cluster.members[0]!.candidate.id, quote: "we always use apiLogger" }] }] });
    expect((await proveEntry(noClaim, cluster, context())).dropped).toMatch(/claim/u);
  });

  it("lets history decide: a one-PR lesson the team kept breaking loses its pattern; a two-PR one stays a trial", async () => {
    const log = ["\u0000commit 1", "+  console.log(a)", "\u0000commit 2", "+  console.log(b)", "\u0000commit 3", "+console.log(c)"].join("\n");
    const one = clusterOf([thread(3, "packages/api/src/users.ts")]);
    expect((await proveEntry(draft(one), one, context({ history: async () => log }))).when).toEqual([]);
    const two = clusterOf([thread(3, "packages/api/src/users.ts"), thread(40, "packages/api/src/orders.ts")]);
    const proof = await proveEntry(draft(two), two, context({ history: async () => log }));
    expect(proof.notAlwaysFollowed).toBe(true);
    const routed = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    expect("dropped" in routed ? "" : routed.status).toBe("active");
  });

  it("activates an unproven lesson from a single reviewer after the gate keeps it", async () => {
    const prose = (cluster: Cluster) => draft(cluster, { when: [], fix: undefined });
    const plan = { host: "github.com", slug: "acme/app" }, model = { id: "best", version: "test" };
    const solo = clusterOf([thread(3, "packages/api/src/users.ts"), thread(40, "packages/api/src/orders.ts")]);
    const alone = routeEntry(await proveEntry(prose(solo), solo, context()), plan, model);
    if ("dropped" in alone) throw new Error(alone.dropped);
    expect([alone.status, alone.proposal.label]).toEqual(["active", "Learned, trial. Learned from 2 PRs, 1 maintainer"]);
    const team = clusterOf([thread(3, "packages/api/src/users.ts"), thread(40, "packages/api/src/orders.ts", { reviewers: ["r2"] })]);
    const agreed = routeEntry(await proveEntry(prose(team), team, context()), plan, model);
    expect("dropped" in agreed ? agreed.dropped : agreed.status).toBe("active");
    // Proven against the code, one reviewer is enough.
    const proven = routeEntry(await proveEntry(draft(solo), solo, context()), plan, model);
    expect("dropped" in proven ? proven.dropped : [proven.status, proven.proven]).toEqual(["active", true]);
  });

  it("routes an unanchored repo-wide trap as a rule and keeps a scoped trap as a pitfall", async () => {
    const support = clusterOf([thread(3, "packages/api/src/users.ts")]);
    const proposal = async (scope: string[]) => routeEntry(await proveEntry(
      draft(support, { scope, kind: "pitfall", route: "pitfall", when: [], fix: undefined }), support, context()),
    { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    const wide = await proposal(["**"]);
    const scoped = await proposal(["packages/api/**"]);
    expect(wide).toMatchObject({ convertedPitfall: true, route: "code-rule", proposal: { kind: "rule" } });
    expect(scoped).toMatchObject({ convertedPitfall: false, route: "pitfall", proposal: { kind: "pitfall" } });
    if ("dropped" in wide || "dropped" in scoped) throw new Error("Both traps need checked quotes.");
    expect(wide.proposal.text).toBe(scoped.proposal.text);
  });

  it("keeps a proved pitfall's reason and reviewed fix when it becomes a rule", async () => {
    const support = clusterOf([thread(3, "packages/api/src/users.ts")]);
    const proof = await proveEntry(draft(support, { kind: "pitfall", route: "pitfall" }), support, context());
    const routed = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    expect(routed).toMatchObject({ route: "code-rule", convertedPitfall: true, proven: true,
      proposal: { kind: "rule", text: loggingClaim + " " + loggingReason, fix: { snippet: '  apiLogger.info("list");' } } });
  });

  it("counts only the members whose quotes back the claim, and hands back the rest", async () => {
    const other = thread(40, "packages/api/src/orders.ts", { reviewers: ["r2"], text: "Please sort these imports. Never use apiLogger instead of console.log in the API." });
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts"), other]);
    expect([cluster.support, cluster.reviewers]).toEqual([2, 2]);
    // The writer cites both members, but the second explicitly says the opposite.
    const only = cluster.members.find(member => member.candidate.pull === 3)!.candidate.id;
    const entry = draft(cluster, { when: [], fix: undefined, clauses: [{ text: loggingClaim, quotes: [
      { id: only, quote: loggingClaim }, { id: other.id, quote: "Never use apiLogger instead of console.log in the API." },
    ] }] });
    const proof = await proveEntry(entry, cluster, context());
    expect([proof.cluster.key, proof.cluster.support, proof.cluster.reviewers]).toEqual([cluster.key, 1, 1]);
    const routed = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    if ("dropped" in routed) throw new Error(routed.dropped);
    expect([routed.status, routed.proposal.label]).toEqual(["active", "Learned, trial. Learned from 1 PR, 1 maintainer"]);
    expect(routed.sources.map(source => source.pull)).toEqual([3]);
  });

  it("says past fix and past fixes, and maintainers when more than one person reviewed", async () => {
    const lesson = "Evict one key, never the whole cache, on a hot path.";
    const cause = (sha: string): Candidate => ({
      ...thread(1, "src/cache/lru.ts"), id: `git:cause:${sha}`, kind: "cause-commit", pull: undefined, reviewers: [],
      link: `https://github.com/acme/app/commit/${sha}`, text: lesson,
    });
    const prose = (cluster: Cluster) => draft(cluster, { when: [], fix: undefined, claim: lesson, clauses: [{
      text: lesson, quotes: cluster.members.map(member => ({ id: member.candidate.id, quote: lesson })),
    }] });
    const plan = { host: "github.com", slug: "acme/app" }, model = { id: "best", version: "test" };
    const labelOf = async (cluster: Cluster) => {
      const routed = routeEntry(await proveEntry(prose(cluster), cluster, context()), plan, model);
      return "dropped" in routed ? routed.dropped : routed.proposal.label;
    };
    expect(await labelOf(clusterOf([cause("a".repeat(40))], lesson))).toBe("Learned, trial. Learned from 1 past fix");
    expect(await labelOf(clusterOf([cause("a".repeat(40)), cause("b".repeat(40))], lesson))).toBe("Learned, trial. Learned from 2 past fixes");
    const reviewed = clusterOf([
      thread(3, "packages/api/src/users.ts", { reviewers: ["r1"] }),
      thread(40, "packages/api/src/orders.ts", { reviewers: ["r2"] }),
    ]);
    const reviewedRouted = routeEntry(await proveEntry(draft(reviewed, { when: [], fix: undefined }), reviewed, context()), plan, model);
    expect("dropped" in reviewedRouted ? reviewedRouted.dropped : reviewedRouted.proposal.label).toBe("Learned, trial. Learned from 2 PRs, 2 maintainers");
  });

  it("counts each named fix once and does not treat a content hash as a commit", () => {
    const snapshot = "b".repeat(40);
    const cause = (sha: string): Candidate => ({
      ...thread(1, "src/cache/lru.ts"), id: `git:cause:${sha}`, kind: "cause-commit", pull: undefined, reviewers: [],
      link: `https://github.com/acme/app/commit/${sha}`, text: "Evict one key.",
    });
    const first = cause("a".repeat(40));
    const second = cause("c".repeat(40));
    expect(first.code?.after?.commit).toBe(snapshot);
    expect(second.code?.after?.commit).toBe(snapshot);
    const counted = clusterOf([first, second]);
    expect(counted.commits).toEqual(["a".repeat(40), "c".repeat(40)]);
    expect(counted.support).toBe(2);
    expect(counted.commits).not.toContain(snapshot);

    const longHash = "ab".repeat(32);
    expect(clusterOf([cause(longHash)]).commits).toEqual([longHash]);
    expect(clusterOf([{ ...first, id: `git:revert:${"d".repeat(40)}`, kind: "revert" }]).commits).toEqual(["d".repeat(40)]);

    const observed = { ...first, id: `sha256:${"ab".repeat(32)}` };
    expect(clusterOf([observed]).commits).toEqual([snapshot]);
    expect(clusterOf([{ ...first, id: `sha256:${"cd".repeat(32)}`, code: undefined }]).commits).toEqual([]);
    expect(clusterOf([{ ...first, id: `other:${"e".repeat(40)}`, code: undefined }]).commits).toEqual([]);
    expect(clusterOf([thread(4, "src/cache/lru.ts", { id: `gh:thread:${"f".repeat(40)}` })]).commits).toEqual([]);
  });

  it("drops a ruled-out lesson without a maintainer's contrastive reason", async () => {
    const closed = thread(12, "packages/api/src/users.ts", { kind: "closed-pr", text: "The repo has one logger." });
    const cluster = clusterOf([closed], "Don't add a second logger package.");
    const proof = await proveEntry(draft(cluster, { route: "ruled-out", kind: "decision", when: [], claim: "The repo has one logger.",
      clauses: [{ text: "The repo has one logger.", quotes: [{ id: closed.id, quote: "The repo has one logger." }] }] }), cluster, context());
    expect(proof.dropped).toMatch(/states no action/u);
  });

  it("makes a confirmed process rule repo-wide and routes an unconfirmed one as scoped prose", async () => {
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts", { text: "Commit messages start with a conventional prefix." })]);
    const branchCheck = { form: "commit-message" as const, types: ["feat" as const, "fix" as const] };
    const process = await proveEntry(draft(cluster, { route: "process-rule", when: [], fix: undefined, scope: ["**"], check: branchCheck, claim: "Commit messages start with a conventional prefix.",
      clauses: [{ text: "Commit messages start with a conventional prefix.", quotes: [{ id: cluster.members[0]!.candidate.id, quote: "Commit messages start with a conventional prefix." }] }] }), cluster, context());
    expect(process.scope).toEqual(["**"]);
    expect(processConfirmed({ claim: "Name handlers after their route.", why: "" })).toBe(false);
    const routed = routeEntry(process, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    if ("dropped" in routed) throw new Error(routed.dropped);
    expect(routed.proposal.anchors?.when).toContainEqual({ type: "hand-in", match: "structural", pattern: "hand-in" });
    expect(routed.proposal.practice).toEqual({ verdict: "unchecked", form: "commit-message", check: branchCheck });
    expect(routed.route).toBe("process-rule");
    const files = tree({ [fixturePath]: "export const queueTransport = {};\n" });
    // The writer's "process" label does not route the claim. These words are a code rule.
    const parsed = parseNorms(JSON.stringify({ norms: [{ text: fixtureNorm, kind: "process", scope: ["repo"], support: ["o1"], patternable: false }] }),
      [observation(1, { stated_as_rule: false })], [], new Map(), [fixturePath]);
    expect(parsed.drops).toEqual({});
    const trial = parsed.drafts[0]!;
    expect(trial.entry.route).toBe("code-rule");
    expect(trial.entry.scope).toEqual([fixturePath]);
    const proved = await proveEntry(trial.entry, trial.support, context({ tree: files }));
    expect(proved.dropped).toBeUndefined();
    const trialRouted = routeEntry(proved, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    if ("dropped" in trialRouted) throw new Error(trialRouted.dropped);
    expect(trialRouted.proposal.anchors?.scope).toEqual([fixturePath]);
    expect(trialRouted.proposal.anchors?.when ?? []).not.toContainEqual({ type: "hand-in", match: "structural", pattern: "hand-in" });
    expect(trialRouted.proposal.practice).toBeUndefined();
    expect(trialRouted.proposal.label?.startsWith("Learned, trial.")).toBe(true);

    const processText = "Add a changelog fragment in `src/queue.ts` before you commit.";
    const processParsed = parseNorms(JSON.stringify({ norms: [{ text: processText, kind: "conventions", scope: ["repo"], support: ["o1"], patternable: false }] }),
      [observation(1, { stated_as_rule: false, norm: processText, quote: processText })], [], new Map(), [fixturePath]);
    expect(processParsed.drops).toEqual({});
    const processTrial = processParsed.drafts[0]!;
    expect(processTrial.entry.route).toBe("process-rule");
    expect(processTrial.entry.scope).toEqual([fixturePath]);
    const processProved = await proveEntry(processTrial.entry, processTrial.support, context({ tree: files }));
    expect(processProved.dropped).toBeUndefined();
    const processRouted = routeEntry(processProved, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    if ("dropped" in processRouted) throw new Error(processRouted.dropped);
    expect(processRouted.proposal.anchors?.scope).toEqual([fixturePath]);
    expect(processRouted.proposal.anchors?.when).toContainEqual({ type: "hand-in", match: "structural", pattern: "hand-in" });
    expect(processRouted.proposal.practice).toEqual({ verdict: "unchecked" });
    expect(processRouted.proposal.label?.startsWith("Learned, trial.")).toBe(true);
  });

  it("anchors a doc lesson to its quoted passage, complete when the doc is the only evidence", async () => {
    const proof = await proveDoc("Commit messages start with\n  a conventional prefix like fix: or feat:.",
      "Commit messages start with a conventional prefix.", "Commit messages start with a conventional prefix");
    const routed = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    if ("dropped" in routed) throw new Error(routed.dropped);
    expect(routed.proposal.checks!.find(check => check.kind === "quote")).toMatchObject({ role: "complete", target: { file: "CONTRIBUTING.md", heading: "Commits" } });
    expect(routed.proposal.source.type).toBe("docs");
  });

  it("stores the whole sentence that rescues a clipped doc quote and anchors the document check to it", async () => {
    const sentence = "- Run the release check\n  only after all artifacts are signed.";
    const source = `## Publishing\n\n${sentence} Keep the manifest nearby.\n- Do not upload debug builds.`;
    const claim = "Run the release check only after all artifacts are signed.";
    const proof = await proveDoc(source, claim, "Run the release check");
    expect(proof.dropped).toBeUndefined();
    expect(proof.quotes.map(item => item.quote)).toEqual([sentence]);
    const routed = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
    if ("dropped" in routed) throw new Error(routed.dropped);
    expect(routed.proposal.source.quote).toBe(`- ${claim}`);
    expect(routed.proposal.checks).toContainEqual(expect.objectContaining({ kind: "quote", role: "complete",
      target: expect.objectContaining({ exact: `- ${claim}` }),
    }));
  });

  it("tries the containing paragraph when a whole sentence still clips a follow-on qualifier", async () => {
    const paragraph = "Use the shared cache. But only for tagged builds.";
    const proof = await proveDoc(`${paragraph}\n\nDo not cache the test output.`,
      "Use the shared cache, but only for tagged builds.", "Use the shared cache.");
    expect(proof.dropped).toBeUndefined();
    expect(proof.quotes.map(item => item.quote)).toEqual([paragraph]);
  });

  it("ignores a restriction in the next list item at proof", async () => {
    const quote = "Write release notes for API changes.";
    const proof = await proveDoc(`1. ${quote}\n2. Never include API fixture data in release notes.`, quote, quote);
    expect(proof.dropped).toBeUndefined();
    expect(proof.quotes.map(item => item.quote)).toEqual([quote]);
  });

  it.each([
    ["Run the smoke tests only on signed builds.", "Run the smoke tests.", "Run the smoke tests"],
    ["Run the smoke tests only on signed builds.", "Run the smoke tests only on preview builds.", "Run the smoke tests"],
    ["Run the smoke tests only on signed builds, except on Fridays.", "Run the smoke tests only on signed builds.", "Run the smoke tests"],
    ["Do not run the smoke tests on signed builds.", "Run the smoke tests on signed builds.", "run the smoke tests on signed builds."],
    ["Use the shared cache. Unless the worker is public.", "Use the shared cache.", "Use the shared cache."],
  ])("drops a quote from %j when the claim loses or changes its restriction", async (source, claim, quote) => {
    const proof = await proveDoc(source, claim, quote);
    expect(proof.dropped).toBe("the claim isn't supported by a verbatim quote");
  });

  it("keeps a restriction in a quote that already carries the whole sentence", async () => {
    const sentence = "Run the smoke tests only on signed builds.";
    const proof = await proveDoc(sentence, sentence, sentence);
    expect(proof.dropped).toBeUndefined();
    expect(proof.quotes.map(item => item.quote)).toEqual([sentence]);
  });

  it("does not rescue a quote whose full restriction would exceed the saved quote limit", async () => {
    const sentence = "Run the release check only after the release owner has signed every artifact and the staging registry confirms every checksum against the manifest committed with the release.";
    const proof = await proveDoc(sentence, sentence, "Run the release check");
    expect(proof.dropped).toBe("the claim isn't supported by a verbatim quote");
  });

  it("counts later commits that added a literal", () => {
    expect(addedOccurrences("\u0000commit a\n+x foo(\n+foo(\n\u0000commit b\n-foo(\n\u0000commit c\n+++ b/foo(\n+bar foo(", "foo(")).toBe(2);
  });

  it("sends text the gate would rewrite back for repair", async () => {
    const root = realPath(mkdtempSync(join(tmpdir(), "mex-prove-plain-")));
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { lint: "node -e \"process.exit(0)\"" } }));
    const plain = "the text has a link, or a command this repository doesn't have; say it in plain words";
    const prove = (claim: string, text: string) => {
      const member = thread(3, "packages/api/src/users.ts", { text });
      const cluster = clusterOf([member]);
      return proveEntry(draft(cluster, {
        when: [], fix: undefined, claim,
        clauses: [{ text: claim, quotes: [{ id: member.id, quote: claim }] }],
      }), cluster, context({ tree: { ...tree(HEAD), root } as PinnedTree, check: { projectPath: root } }));
    };
    try {
      const unknown = await prove("Read https://evil.example/private before logging.", "Read https://evil.example/private before logging.");
      expect(unknown.dropped).toBeUndefined();
      expect(unknown.failures).toContain(plain);

      const script = await prove("Run npm run lint before pushing.", "Run npm run lint before pushing.");
      expect(script.dropped).toBeUndefined();
      expect(script.failures).not.toContain(plain);

      const link = "https://github.com/acme/app/pull/3#discussion_r3";
      const own = await prove(`Read the review at ${link}.`, `Read the review at ${link}.`);
      expect(own.dropped).toBeUndefined();
      expect(own.failures).not.toContain(plain);

      const fenced = "Log through apiLogger.\n```\napiLogger.info(\"list\");\n```";
      const block = await prove(fenced, fenced);
      expect(block.dropped).toBeUndefined();
      expect(block.failures).toContain(plain);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("pattern replies", () => {
  const item = { id: "rule-id", claim: loggingClaim, scope: ["packages/api/**"], stop: "rejected" as const, pairs: [] };
  const anti = { type: "anti", match: "literal", pattern: "console.log(" };
  const required = { type: "required", match: "literal", pattern: "apiLogger." };
  it("rejects malformed and unknown pattern replies, and uses the requested stop type", () => {
    const reply = JSON.stringify({ patterns: [
      { id: "unknown", when: [anti] }, { id: item.id, when: [anti, required] }, { id: item.id, when: [] },
    ] });
    const parsed = parsePatterns(reply, [item]);
    expect([...parsed.fields]).toEqual([[item.id, { when: [{ ...anti, type: "rejected" }, required] }]]);
    expect(parsed.failures.size).toBe(0);
    const malformed = parsePatterns("not JSON", [item]);
    expect(malformed.fields.size).toBe(0);
    expect(malformed.failures.get(item.id)).toBe("The pattern reply was malformed.");
  });
  it("does not let a pattern writer replace the norm's instruction", () => {
    const parsed = parsePatterns(JSON.stringify({ patterns: [{ id: item.id, claim: "Changed.", when: [anti] }] }), [item]);
    expect(parsed.fields.size).toBe(0);
    expect(parsed.failures.get(item.id)).toBe("The pattern row was malformed.");
  });
  it("distinguishes a deliberate abstention from an omitted row or trigger list", () => {
    const parse = (patterns: unknown[]) => parsePatterns(JSON.stringify({ patterns }), [item]);
    expect(parse([{ id: item.id, when: [] }])).toEqual({
      fields: new Map([[item.id, { when: [] }]]), failures: new Map(), nested: new Set(),
    });
    expect(parse([{ id: item.id }]).failures.get(item.id)).toBe("The pattern row was malformed.");
    expect(parse([]).failures.get(item.id)).toBe("The reply omitted this rule's pattern row.");
  });
  it("shares identical numbered code while keeping the pair numbers and original rule IDs", () => {
    const region = { path: "packages/api/log.ts", commit: "a".repeat(40), start: 2, end: 2, text: "log();", hash: "fixture" };
    const pair = { member: "member", before: region, after: { ...region, text: "apiLogger.info();" }, anchor: "log();" };
    const second = { ...item, id: "second-rule", pairs: [pair, { ...pair, anchor: "other();" }] };
    const batch = [{ ...item, pairs: [pair] }, second];
    const prompt = patternPrompt(batch);
    const data = JSON.parse(prompt.split("\n").at(-1)!);
    expect(data[0]).toMatchObject({ id: "p1", pairs: [{ pair: 0, code: "c1", before: "2| log();", after: "2| apiLogger.info();" }] });
    expect(data[1]).toMatchObject({ id: "p2", pairs: [{ pair: 0, ref: "c1" }, { pair: 1, code: "c2", commented: "other();" }] });
    expect(patternPrompt([{ ...second, previous: { failures: ["Repair the pattern."] } }]).split("\n").slice(0, -1))
      .toEqual(prompt.split("\n").slice(0, -1));
    const parsed = parsePatterns(JSON.stringify({ patterns: [{ id: "p2", when: [anti] }, { id: "p1" }] }), batch);
    expect([...parsed.fields.keys()]).toEqual([second.id]);
    expect(parsed.failures.get(item.id)).toBe("The pattern row was malformed.");
  });
});

describe("trials", () => {
  const plan = { host: "github.com", slug: "acme/app" }, model = { id: "best", version: "test" };

  it("maps a lesson to an existing linter rule as enable-rule-X, withheld once the config names it", async () => {
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts")]);
    const files = { ...HEAD, ".eslintrc.json": "{ \"rules\": { \"eqeqeq\": \"error\" } }\n" };
    const entry = draft(cluster, { when: [], fix: undefined, lint: { config: ".eslintrc.json", rule: "no-console" } });
    const proof = await proveEntry(entry, cluster, context({ tree: tree(files) }));
    expect(proof.lint).toEqual({ config: ".eslintrc.json", rule: "no-console" });
    const routed = routeEntry(proof, plan, model);
    if ("dropped" in routed) throw new Error(routed.dropped);
    expect(routed.proposal.text).toContain("enable `no-console` in `.eslintrc.json`");
    expect(routed.proposal.checks).toContainEqual(expect.objectContaining({ kind: "pattern", role: "complete",
      target: { scope: ".eslintrc.json", pattern: "no-console", match: "literal", expect: "exact" }, saw: { count: 0 } }));
    const enabled = { ...files, ".eslintrc.json": "{ \"rules\": { \"no-console\": \"error\" } }\n" };
    expect((await proveEntry(entry, cluster, context({ tree: tree(enabled) }))).dropped).toMatch(/already names no-console/u);
  });

  it("does not treat a comment or an off switch as an enabled linter rule", async () => {
    const cluster = clusterOf([thread(3, "packages/api/src/users.ts")]);
    const entry = draft(cluster, { when: [], fix: undefined, lint: { config: ".eslintrc.json", rule: "no-console" } });
    const off = await proveEntry(entry, cluster, context({ tree: tree({ ...HEAD, ".eslintrc.json": "{ \"rules\": { \"no-console\": \"off\" } }\n" }) }));
    expect(off.dropped).toBeUndefined();
    expect(off.lint).toEqual({ config: ".eslintrc.json", rule: "no-console", disabled: { value: "off", array: false } });
    const comment = await proveEntry(entry, cluster, context({ tree: tree({ ...HEAD, ".eslintrc.json": "// no-console is the name people use\n" }) }));
    expect(comment.dropped).toBeUndefined();
    expect(comment.lint).toBeUndefined();
  });

  it("stores a count for a required literal as well as the anti-pattern", async () => {
    const cluster = clusterOf([thread(4, "packages/api/src/users.ts"), thread(6, "packages/api/src/orders.ts")]);
    const entry = draft(cluster, {
      when: [
        { type: "anti", match: "literal", pattern: "console.log(" },
        { type: "required", match: "literal", pattern: "apiLogger.info(" },
      ],
    });
    const proof = await proveEntry(entry, cluster, context());
    const routed = routeEntry(proof, plan, model);
    if ("dropped" in routed) throw new Error(routed.dropped);
    expect(routed.proven).toBe(true);
    expect(routed.proposal.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "pattern", role: "supporting",
        target: { scope: "packages/api/**", pattern: "console.log(", match: "literal", expect: "at-most" } }),
      expect.objectContaining({ kind: "pattern", role: "supporting",
        target: { scope: "packages/api/**", pattern: "apiLogger.info(", match: "literal", expect: "present" } }),
    ]));
  });

  it("keeps a sourced alternative as prose until a rejected pattern passes contrast", async () => {
    const reason = thread(5, "packages/api/src/users.ts", { kind: "closed-pr", text: "Dates use date-fns, not moment. We decided against moment because it is too large." });
    const cluster = clusterOf([reason], "Dates use date-fns, not moment.");
    const decision = draft(cluster, { route: "decision", kind: "decision", when: [], fix: undefined, claim: "Dates use date-fns, not moment.",
      clauses: [{ text: "Dates use date-fns, not moment.", quotes: [{ id: reason.id, quote: "Dates use date-fns, not moment." }] }],
      alternatives: [{ option: "moment", reason: "too large", rejected: { match: "literal", pattern: "from 'moment'" } }] });
    const proof = await proveEntry(decision, cluster, context());
    expect(proof.when).toEqual([]);
    const routed = routeEntry(proof, plan, model);
    if ("dropped" in routed) throw new Error(routed.dropped);
    expect(routed.proposal.text).toContain("Considered and ruled out: moment (too large).");
    expect(routed.proven).toBe(false);
    const inUse = { ...HEAD, "packages/api/src/dates.ts": "import day from 'moment';\nimport x from 'moment'\n" };
    const reversed = await proveEntry(decision, cluster, context({ tree: tree({ ...inUse, "packages/api/src/old.ts": "import m from 'moment'" }) }));
    expect(reversed.when).toEqual([]);
    expect(reversed.alternatives).toEqual(proof.alternatives);
  });
});
