import { expect, it } from "vitest";
import { parseDocs, parseNorms, packObservations, normPrompt } from "../norm-writer.js";
import { candidate, observation, fixtureNorm, fixturePath, promptObservations } from "./fixtures/observations.js";

const norm = { text: fixtureNorm, kind: "api-design", scope: [fixturePath], patternable: false };
const parse = (items: ReturnType<typeof observation>[], support = items.map(item => item.id), extra = {}, paths = [fixturePath]) =>
  parseNorms(JSON.stringify({ policies: [], norms: [{ ...norm, support, ...extra }] }), items, [], new Map(), paths);

it.each(["issue", "closed-pr"] as const)("requires write access, contrast and a resolved file for %s evidence", sourceKind => {
  const text = "Avoid `directTransport` in `src/queue.ts`.";
  const quoted = "We decided against `directTransport` in `src/queue.ts` because messages can arrive out of order.";
  const first = observation(1, { form: "decision", quote: quoted, norm: text, at: "2026-11-16T00:00:00.000Z" });
  const other = observation(2, { form: "decision", sourceKind, quote: quoted, norm: text, writeVerified: true,
    ...(sourceKind === "issue" ? { pull: undefined } : {}) });
  const review = (item = other, scope: string | string[] = [fixturePath], guards = true) =>
    parseNorms(JSON.stringify({ norms: [{ ...norm, text, scope, support: ["o1", "o2"] }] }),
      [first, item], [], new Map(), [fixturePath, "README.md"], false, guards);
  expect(review().drafts[0]?.entry.route).toBe("ruled-out");
  expect(review({ ...other, writeVerified: undefined }).drafts).toHaveLength(0);
  const positive = "Use queueTransport, not directTransport in src/queue.ts.";
  const reworded = (verified: true | undefined) => parse([{ ...first, norm: positive }, { ...other, norm: positive,
    writeVerified: verified }], undefined, { text: positive });
  expect(reworded(true).drafts[0]?.entry.route).toBe("decision");
  expect(reworded(undefined).drafts).toHaveLength(0);
  const line = { id: other.source.node!, hash: other.source.hash, at: other.at, role: "maintainer" as const,
    text: quoted, writeVerified: true as const };
  const refreshed = (grant: true | undefined, hash = line.hash, saved?: true) => {
    const current = candidate(2, quoted, { id: other.source.id, kind: sourceKind, nodeIds: [line.id],
      lines: [{ ...line, hash, writeVerified: grant }] });
    return parseNorms(JSON.stringify({ norms: [{ ...norm, text, support: ["o1", "o2"] }] }),
      [first, { ...other, writeVerified: saved }], [], new Map([[current.id, current]]), [fixturePath]);
  };
  expect(refreshed(true).drafts).toHaveLength(1);
  expect(refreshed(true, first.source.hash + "mismatch").drafts).toHaveLength(0);
  expect(refreshed(undefined, line.hash, true).drafts).toHaveLength(0);
  expect(review({ ...other, quote: "The queue uses `directTransport`." }).drafts).toHaveLength(0);
  expect(review(other, "repo").drafts).toHaveLength(0);
  expect(review(other, ["src/missing.ts"]).drafts).toHaveLength(0);
  expect(review({ ...other, writeVerified: undefined }, "repo", false).drafts).toHaveLength(1);
});

it("combines repeated decisions across distinct PRs and counts each PR only once", () => {
  const first = observation(1, { form: "decision", why: "Queue ordering.", stated_as_rule: false });
  const second = observation(2, { form: "decision", why: "Ordering must not change.", stated_as_rule: false });
  const samePull = observation(3, { pull: 2, stated_as_rule: false });
  const { drafts } = parse([first, second, samePull], [first.id, second.id, second.id, samePull.id]);
  expect(drafts).toHaveLength(1);
  expect(drafts[0]!.support).toMatchObject({ support: 2, pulls: [1, 2] });
  expect(drafts[0]!.entry.clauses[0]!.quotes).toHaveLength(3);
});

it("accepts an undisputed general rule and rejects a vague or disputed single PR", () => {
  expect(parse([observation(1)]).drafts).toHaveLength(1);
  expect(parse([observation(1, { stated_as_rule: false })], undefined, { text: "Prefer the existing retry helper for this queue." }).drops).toEqual({ support: 1 });
  expect(parse([observation(1, { response: "disputed" })]).drops).toEqual({ support: 1 });
});

it("requires independent verbatim recent process evidence for an unnamed repo-wide policy", () => {
  const rule = "Add a changelog fragment to every pull request.";
  const recent = (pull: number, quote = rule) => {
    const item = observation(pull, { quote, norm: rule, kind: "process", stated_as_rule: false, form: "decision", scope: ["**"] });
    return { ...item, source: { ...item.source, id: "recent:" + item.source.id } };
  };
  const first = recent(1), second = recent(2);
  const draft = (items: ReturnType<typeof observation>[]) => parse(items, undefined, { text: rule, kind: "process", scope: "repo" });
  expect(draft([first, second]).drafts[0]?.entry.route).toBe("process-rule");
  expect(draft([first, { ...second, pull: 1 }]).drafts).toEqual([]);
  expect(draft([first, recent(2, "A changelog fragment would help.")]).drops).toEqual({ unnamed: 1 });
  const closed = { ...second, sourceKind: "closed-pr" as const, writeVerified: true as const };
  expect(draft([first, closed]).drafts[0]?.entry.route).toBe("process-rule");
  expect(draft([first, { ...closed, writeVerified: undefined }]).drops).toEqual({ "decision-evidence": 1 });
  expect(draft([first, { ...closed, sourceKind: "issue" }]).drafts).toEqual([]);
  expect(draft([first, recent(3), { ...closed, quote: "Sometimes include release notes." }]).drafts).toEqual([]);
});

it.each([
  ["Use the retry queue for dispatch.", "process", "code-rule"],
  ["Release the lock after the queue drains.", "process", "code-rule"],
  ["Merge overlapping intervals before dispatch.", "process", "code-rule"],
  ["Parse PR titles with parseTitle in the importer.", "process", "code-rule"],
  ["Use the retry queue for dispatch. CI depends on it.", "process", "code-rule"],
  ["Target the stable branch for transport fixes.", "api-design", "process-rule"],
  ["Send transport fixes to the release/0.9 branch.", "compatibility", "process-rule"],
  ["Put the issue number in the PR title.", "conventions", "process-rule"],
  ["Add a changelog entry for transport changes.", "docs-comments", "process-rule"],
  ["Run npm run verify before cutting a release.", "tests", "process-rule"],
])("routes %s from its action even when the writer calls it %s", (text, kind, route) => {
  const one = observation(1, { quote: text, norm: text });
  expect(parse([one], undefined, { text, kind }, [fixturePath, "README.md"]).drafts[0]?.entry.route).toBe(route);
});

it("keeps a specific one-PR norm only at a concrete file", () => {
  const kept = parse([observation(1, { stated_as_rule: false })], undefined, { scope: ["repo"] });
  expect(kept.drops).toEqual({});
  expect(kept.drafts[0]?.entry.scope).toEqual([fixturePath]);
  expect(kept.drafts[0]?.entry.scope).not.toContain("**");
  expect(parse([observation(1, { stated_as_rule: false, sourceKind: "issue" })]).drops).toEqual({ support: 1 });
  const noFile = parse([observation(1, { stated_as_rule: false, scope: ["**"] })], undefined,
    { text: "Use `queueTransport` for retry dispatch.", scope: ["repo"] }, ["README.md"]);
  expect(noFile.drafts).toEqual([]);
  expect(noFile.drops).toEqual({ support: 1 });
  const first = observation(1, { stated_as_rule: false });
  const second = observation(2, { stated_as_rule: false });
  expect(parse([first, second], [first.id, second.id], { scope: ["repo"] }).drafts[0]?.entry.scope).toEqual(["**"]);
});

it("resolves a maintainer's quoted filename inside one observed directory for a one-PR trial", () => {
  const text = "Move shared retry helpers into `queue.ts`.";
  const one = observation(1, { sourceKind: "review-thread", source: { ...observation(1).source, reviewers: candidate(1).reviewers },
    stated_as_rule: false, response: "changed",
    scope: ["src/"], norm: text, quote: "Can we move those helpers into queue.ts?" });
  const paths = [fixturePath, "src/worker.ts", "tests/queue.ts"];
  const run = (item = one, claim = text, files = paths, scope: string[] | "repo" = "repo", resolve = true) =>
    parseNorms(JSON.stringify({ norms: [{ ...norm, text: claim, scope, support: ["o1"] }] }),
      [item], [], new Map(), files, false, true, resolve);

  expect(run().drafts[0]).toMatchObject({ entry: { scope: [fixturePath] }, support: { support: 1, pulls: [1] } });
  expect(run({ ...one, scope: ["src"] }, text, paths, ["src/**"]).drafts[0]?.entry.scope).toEqual([fixturePath]);
  expect(run(one, text, paths, "repo", false).drops).toEqual({ support: 1 });
  for (const scope of ["repo" as const, ["**"], ["src", "tests"], ["missing"], ["src/**"]]) {
    expect(run({ ...one, scope }).drops).toEqual({ support: 1 });
  }
  expect(run(one, text, paths, ["tests/"]).drops).toEqual({ support: 1 });
  expect(run(one, text, ["tests/queue.ts"]).drops).toEqual({ support: 1 });
  expect(run(one, text, [...paths, "src/nested/queue.ts"]).drops).toEqual({ support: 1 });
  expect(run({ ...one, response: "disputed" }).drops).toEqual({ support: 1 });
  expect(run({ ...one, sourceKind: "conversation" }).drops).toEqual({ support: 1 });
  expect(run({ ...one, source: { ...one.source, reviewers: [] } }).drops).toEqual({ support: 1 });
  for (const quote of ["Move these helpers.", "Move to old-queue.ts", "Move to Queue.ts", "Move to other/queue.ts",
    "Move from worker.ts to queue.ts", "Move to queue.ts.bak"]) {
    expect(run({ ...one, quote }).drops).toEqual({ support: 1 });
  }
  expect(run(one, "Move shared retry helpers. See `queue.ts`.").drops).toEqual({ support: 1 });
  expect(run(one, "Move helpers to `queue.ts`, not `worker.ts`.").drops).toEqual({ support: 1 });
  const shadow = [...paths, "queue.ts"];
  expect(run(one, text, shadow).drafts[0]?.entry.scope).toEqual([fixturePath]);
  expect(run(one, text, shadow, "repo", false).drafts[0]?.entry.scope).toEqual(["queue.ts"]);
  expect(run(one, text, [...shadow, "src/nested/queue.ts"]).drops).toEqual({ support: 1 });
  expect(run(one, text, ["queue.ts", "src/worker.ts"]).drops).toEqual({ support: 1 });
  expect(run(one, text, shadow, ["queue.ts"]).drops).toEqual({ support: 1 });
  expect(run({ ...one, scope: ["queue.ts"] }, text, shadow).drafts[0]?.entry.scope).toEqual(["queue.ts"]);
});

it("refuses unsupported ids, generic wording, unknown scope and later disputed evidence", () => {
  const one = observation(1);
  expect(parse([one], [one.id, "made-up"]).drops).toEqual({ "unknown-support": 1 });
  expect(parse([one], [one.id], { text: "Keep code clear and validate input." }).drops).toEqual({ unnamed: 1 });
  expect(parse([one], [one.id], { scope: ["other/**"] }).drops).toEqual({ "invalid-claim-or-scope": 1 });
  const later = observation(2, { at: "2026-11-16T00:00:00.000Z", response: "disputed" });
  expect(parse([later, one]).drops).toEqual({ support: 1 });
});

it.each([
  [["src/**/*.?s"], ["src/**/*.?s"]],
  [["src"], ["src/**"]],
  [["src/", "src/**", "src"], ["src/**"]],
  [["repo"], ["**"]],
  [["**/**", "src"], ["src/**"]],
])("resolves %j against the pinned files as %j", (scope, expected) => {
  const { drafts, drops } = parse([observation(1)], undefined, { scope });
  expect(drops).toEqual({});
  expect(drafts[0]?.entry.scope).toEqual(expected);
});

it("keeps both the tracked directory and exact file of a mixed scope", () => {
  const file = "tokio-util/tests/task_join_map.rs";
  const { drafts } = parse([observation(1)], undefined,
    { scope: ["tokio/tests", file, "tokio/missing", "tokio/**/*.md"] }, ["tokio/tests/rt.rs", file]);
  expect(drafts[0]?.entry.scope).toEqual(["tokio/tests/**", file]);
});

it.each(["src/**/*.md", "sr", "src/queue.ts/"])("drops a scope with no tracked match for %s", scope => {
  expect(parse([observation(1)], undefined, { scope: [scope] }).drops).toEqual({ "invalid-claim-or-scope": 1 });
});

const secret = "AKIA" + "A".repeat(16);
it.each([
  "/src/**", "C:/src/**", "src\\**", "./src/**", "src//**", "src/../**",
  ".git/**", ".MEX/**", "{src,.g}{,it}/**", "{src,..}/**",
  "src/que\u200bue*", `src/${secret}*`,
])("drops unsafe scope %s even when the matcher has a file", scope => {
  const paths = [fixturePath, ".git/config", ".MEX/settings.yml", "src/que\u200bue.ts", `src/${secret}.ts`];
  expect(parse([observation(1)], undefined, { scope: [scope] }, paths).drops).toEqual({ "invalid-claim-or-scope": 1 });
});

it("does not use a hidden filename as the only evidence of a match", () => {
  const { drops } = parse([observation(1)], undefined, { scope: ["src/**"] }, ["src/que\u200bue.ts"]);
  expect(drops).toEqual({ "invalid-claim-or-scope": 1 });
});

it("accepts a matching brace glob from a doc rule", () => {
  const source = "CONTRIBUTING.md", scope = ["src/**/*.{ts,js}"];
  const doc = candidate(1, fixtureNorm, { kind: "doc", path: source });
  const reply = JSON.stringify({ rules: [{ text: fixtureNorm, quote: fixtureNorm, kind: "conventions", scope, source }] });
  expect(parseDocs(reply, [doc], [source, fixturePath]).drafts[0]?.entry.scope).toEqual(scope);
});

it("retains a named AI policy reference the docs reply omitted, with its condition and source", () => {
  const source = "docs/contributing/pull-requests.mdx", path = "docs/AI_Contribution_Policy.mdx";
  const quote = "Please read our [AI Contribution Policy](../AI_Contribution_Policy.mdx) if you use AI on a pull request.";
  const doc = candidate(1, quote, { kind: "doc", path: source });
  const { drafts, drops } = parseDocs('{"rules":[]}', [doc], [source, path, fixturePath]);
  expect(drops).toEqual({});
  expect(drafts).toMatchObject([{
    entry: { kind: "rule", route: "process-rule", scope: ["**"], when: [],
      claim: "Read `" + path + "` if you use AI on a pull request.",
      clauses: [{ quotes: [{ id: doc.id, quote }] }] },
    support: { source: "docs", members: [{ candidate: doc }] },
    patternable: false,
  }]);
});

it("does not add a second draft when the docs reply preserves the quoted policy reference", () => {
  const source = "CONTRIBUTING.md", path = "AI_POLICY.md";
  const quote = "If you use AI tools for a contribution, please follow the\n[AI policy](AI_POLICY.md) before opening a PR.";
  const doc = candidate(1, quote, { kind: "doc", path: source });
  const text = "Follow `AI_POLICY.md` before opening a PR with AI-assisted changes.";
  const reply = JSON.stringify({ rules: [{ text, quote, source, scope: "repo", kind: "process" }] });
  expect(parseDocs(reply, [doc], [source, path]).drafts.map(draft => draft.entry.claim)).toEqual([text]);
});

it.each([
  "Do not read [AI policy](AI_POLICY.md) when submitting a PR.",
  "Please read [AI policy](https://example.invalid/AI_POLICY.md) if you use AI in a PR.",
  "Please read [AI policy](https://example.invalid/../../AI_POLICY.md) if you use AI in a PR.",
  "Please read [AI policy](../AI_POLICY.md) if you use AI in a PR.",
  "Please read [AI policy](untracked/AI_POLICY.md) if you use AI in a PR.",
  "Please read [AI policy](AI_POLICY.md).",
  "```md\nRead [AI policy](AI_POLICY.md) if you use AI in a PR.\n```",
])("leaves unsupported policy references to the docs writer in %s", text => {
  const source = "CONTRIBUTING.md";
  const doc = candidate(1, text, { kind: "doc", path: source });
  expect(parseDocs('{"rules":[]}', [doc], [source, "AI_POLICY.md"]).drafts).toEqual([]);
});

it("lets a verified non-global scope locate an otherwise unnamed norm", () => {
  const text = "Keep retry tests deterministic.";
  const one = observation(1, { norm: text, quote: text });
  const paths = [fixturePath, "README.md"];
  expect(parse([one], undefined, { text, scope: ["src"] }, paths).drafts[0]?.entry.scope).toEqual(["src/**"]);
  for (const scope of [["repo"], ["**/*"], ["src", "README.md"], ["missing/**"]]) {
    expect(parse([one], undefined, { text, scope }, paths).drops).toEqual({ unnamed: 1 });
  }
});

it("sorts the writer's observations and splits a large input by related kinds", () => {
  const recent = observation(1, { at: "2026-11-17T00:00:00.000Z" });
  const past = observation(2, { at: "2026-11-16T00:00:00.000Z" });
  const prompt = normPrompt([recent, past], [{ id: "existing", claim: fixtureNorm }]);
  expect(promptObservations(prompt).map(({ id, pr }) => [id, pr])).toEqual([["o1", past.pull], ["o2", recent.pull]]);
  // The written policy list is where the model groups observations across pull requests before it writes norms.
  expect(prompt).toContain("Work in two steps. First list the policies");
  expect(prompt).toContain('{"policies":[{"policy":"...","support":["o1"],"prs":2}],"norms":[...]}');
  expect(prompt).not.toContain(past.id);
  expect(prompt).toContain('"id":"existing"');
  const group = Array.from({ length: 220 }, (_, i) => observation(i + 1, {
    why: "x".repeat(400), kind: i % 2 ? "api-design" : "tests",
  }));
  const batches = packObservations(group, []);
  expect(batches.length).toBeGreaterThanOrEqual(2);
  expect(batches.flat()).toHaveLength(group.length);
  expect(batches.every(batch => new Set(batch.map(item => item.kind)).size === 1)).toBe(true);
});

it("resolves short and old references to the same evidence without accepting a missing reference", () => {
  const items = [observation(1, { at: "2026-11-16T00:00:00.000Z" }), observation(2, { why: "Keep retry dispatch serialized." })];
  const write = (support: string[], legacy = false) =>
    parseNorms(JSON.stringify({ norms: [{ ...norm, support }] }), items, [], new Map(), [fixturePath], legacy);
  expect(write(["o1", items[1]!.id, "o2"])).toEqual(parse(items));
  expect(write(["o3"]).drops).toEqual({ "unknown-support": 1 });
  expect(write(["o1"], true).drops).toEqual({ envelope: 1 });
  const policy = (support: string[], prs: number) => parseNorms(JSON.stringify({ policies: [{ policy: "Serialize retries.", support, prs }],
    norms: [{ ...norm, support: ["o1", "o2"] }] }), items, [], new Map(), [fixturePath]).drops;
  expect(policy(["o1", "o2"], 2)).toEqual({});
  expect(policy(["o1", "o2"], 1)).toEqual({ "policy-support": 1 });
});

it("keeps sparse observations within the writer reply row limit", () => {
  const group = Array.from({ length: 257 }, (_, i) => observation(i + 1, { quote: "Retry.", norm: "Retry." }));
  expect(packObservations(group, []).map(batch => batch.length)).toEqual([256, 1]);
});
