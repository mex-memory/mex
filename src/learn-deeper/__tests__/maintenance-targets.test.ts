import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildIndex } from "../../file-index/build.js";
import { indexDirectory } from "../../file-index/store.js";
import { behaviorHookBinary } from "../../hooks/__tests__/fixtures/behavior-hook.js";
import type { EntryCheck } from "../../knowledge/entry.js";
import type { Proposal } from "../../knowledge/gate.js";
import { shortHash } from "../../record/project.js";
import { PinnedTree } from "../git.js";
import { newCandidate } from "../harvest/evidence.js";
import type { Candidate, Region } from "../harvest/types.js";
import { planMaintenance } from "../maintenance.js";
import { contradicts, reviewedSites, withReviewedTargets } from "../maintenance-targets.js";

let home: string;
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "mex-learn-targets-"));
  vi.stubEnv("MEX_HOOK_BINARY", await behaviorHookBinary(home));
}, 300_000);
afterAll(() => {
  vi.unstubAllEnvs();
  if (home) rmSync(home, { recursive: true, force: true });
});

// Only the blob read is stubbed. Staging, indexing and recording are the production ones.
function pinned(sources: Record<string, string>): PinnedTree {
  const tree = new PinnedTree(home, "a".repeat(40), new Map(Object.keys(sources).map(path => [path, "b".repeat(40)])));
  return Object.assign(tree, { readPatternBlob: async (path: string) =>
    sources[path] === undefined ? undefined : Buffer.from(sources[path]!) });
}
const region = (path: string, text: string): Region =>
  ({ path, commit: "c".repeat(40), start: 1, end: text.split("\n").length, text, hash: "sha256:" + "d".repeat(64) });

/** A review whose comment turned `from` into `to` in this excerpt. */
function review(path: string, after: string, to: string, from: string, extra: Partial<Candidate> = {}, actedOn = true): Candidate {
  if (!after.includes(to)) throw new Error("The excerpt has no such code.");
  return newCandidate({ id: "thread:1", kind: "review-thread", link: "https://example.invalid/pull/1", hash: "sha256:" + "e".repeat(64),
    nodeIds: [], at: "2026-01-01T00:00:00Z", pull: 1, prState: "merged", text: "Please fix this.", reviewers: [], path,
    code: { before: region(path, after.replace(to, () => from)), after: region(path, after), ...(from ? { anchor: from } : {}) }, ...extra,
  }, { actedOn });
}
function rule(scope: string[], extra: Partial<Proposal> = {}): Proposal {
  const text = "Handle the stale case before returning.";
  return { producer: "learn-deeper", source: { type: "review", ref: "PR", quote: text }, kind: "rule", oneLine: text, text,
    anchors: { scope }, model: "none", checks: scope.map(glob => ({ kind: "scope", role: "complete", target: { glob } })), ...extra };
}
async function attach(sources: Record<string, string>, items: Array<[Proposal, Candidate[]]>, recorded: EntryCheck[] = []): Promise<Proposal[]> {
  return pinned(sources).withPatternCheckTree(home, randomUUID(), Object.keys(sources), 100, async (checkout, staged) => {
    const recordDirectory = join(checkout, ".mex"), projectId = "f-" + shortHash(checkout);
    mkdirSync(indexDirectory(recordDirectory, projectId), { recursive: true });
    await buildIndex({ root: checkout, projectId, recordDirectory, workers: 0 });
    return withReviewedTargets(items.map(([proposal]) => proposal), i => items[i]![1], staged,
      { checkout, recordDirectory, projectId }, () => recorded);
  });
}
const watches = (proposal: Proposal) => (proposal.checks ?? []).flatMap(check => check.kind === "symbol" ? [check] : []);
const names = (proposal: Proposal) => watches(proposal).map(check => check.target.symbol);

const file = "src/cache.ts";
const fixed = "    return item.expired() ? undefined : item.value";
const original = "    return item.value";
const cache = [
  "export class Cache {",
  "  get(key: string) {",
  "    const item = this.items.get(key)",
  fixed,
  "  }",
  "  drop(key: string) {",
  "    // Nothing to flush.",
  "    this.items.delete(key)",
  "  }",
  "}",
].join("\n");

it("records the reviewed declaration when the rule names no code", async () => {
  const proposal = rule([file]), evidence = [review(file, cache, fixed, original)];
  expect(planMaintenance(pinned({ [file]: cache }), [proposal]).paths).toEqual([]);
  const [result] = await attach({ [file]: cache }, [[proposal, evidence]]);
  const [check] = watches(result!);
  expect(names(result!)).toEqual(["Cache.get"]);
  expect(check).toMatchObject({ role: "supporting", target: { file } });
  expect(check!.saw?.fingerprint).toBeTruthy();
  // The rest of the proposal, its triggers included, is untouched.
  expect({ ...result, checks: result!.checks!.slice(0, -1) }).toEqual(proposal);

  const elsewhere = cache.replace("items.delete(key)", "items.clear()") + "\nexport const size = 1\n";
  const [moved] = await attach({ [file]: elsewhere }, [[proposal, evidence]]);
  expect(watches(moved!)[0]?.saw).toEqual(check!.saw);
}, 60_000);

it("keeps a reviewed definition alongside a literal and respects default counts on held entries", async () => {
  const marker = { kind: "pattern", role: "supporting", saw: { count: 0 },
    target: { scope: file, pattern: "@skip-transform", match: "literal", expect: "exact" } } as const;
  const proposal = rule([file]);
  proposal.checks!.push(marker);
  const [result] = await attach({ [file]: cache }, [[proposal, [review(file, cache, fixed, original)]]]);
  expect(names(result!)).toEqual(["Cache.get"]);
  expect(result!.checks).toContainEqual(marker);
  const held: EntryCheck = { ...marker, target: { scope: file, pattern: marker.target.pattern }, files: {} };
  expect(contradicts(marker, held)).toBe(false);
  expect(contradicts(marker, { ...held, saw: { count: 1 } })).toBe(true);
}, 60_000);

it("finds the declaration in each indexed language and after a deletion", async () => {
  const python = ["class Batch:", "    def commit(self):", "        rows = self.rows", "        self.flush(rows)", "        return len(rows)",
    "", "    def reset(self):", "        self.rows = []", ""].join("\n");
  const rust = ["pub struct Buffer { size: usize }", "impl Buffer {", "    pub fn drain(&mut self) {", "        let size = self.size;",
    "        self.release(size);", "        self.size = 0;", "    }", "}", ""].join("\n");
  const csharp = ["class Queue {", "    public void Send(string item) {", "        var text = item.Trim();", "        this.Post(text);",
    "        this.count++;", "    }", "}", ""].join("\n");
  const script = ["function save(item) {", "  const row = encode(item)", "  store(row)", "}", "function load() { return 1 }", ""].join("\n");
  const sources = { "src/batch.py": python, "src/buffer.rs": rust, "src/Queue.cs": csharp, "src/save.js": script };
  const removed = review("src/save.js", script, "  store(row)", "  audit(row)\n  store(row)", {});
  removed.code!.anchor = "  audit(row)";
  const results = await attach(sources, [
    [rule(["src/batch.py"]), [review("src/batch.py", python, "        self.flush(rows)", "        self.write(rows)")]],
    [rule(["src/buffer.rs"]), [review("src/buffer.rs", rust, "        self.release(size);", "        self.free(size);")]],
    [rule(["src/Queue.cs"]), [review("src/Queue.cs", csharp, "        this.Post(text);", "        this.Push(text);")]],
    [rule(["src/save.js"]), [removed]],
  ]);
  expect(results.map(names)).toEqual([["Batch.commit"], ["Buffer.drain"], ["Queue.Send"], ["save"]]);
}, 60_000);

it("leaves the rule as it was when the review does not establish one declaration", async () => {
  const helper = "src/helper.py";
  const python = ["def save(rows):", "    \"\"\"Write the rows.\"\"\"", "    total = len(rows)", "    return total", ""].join("\n");
  const comment = "    // Nothing to flush.";
  const good = review(file, cache, fixed, original);
  const exact = rule([file]);
  const cases: Array<[string, Proposal, Candidate[]]> = [
    ["comment", exact, [review(file, cache, comment, "    // Flush later.")]],
    ["docstring", rule([helper]), [review(helper, python, "    \"\"\"Write the rows.\"\"\"", "    \"\"\"Save.\"\"\"")]],
    ["layout", exact, [review(file, cache, fixed, fixed.replace(" ? ", "  ?  "))]],
    ["two declarations", exact, [review(file, cache, fixed + "\n  }\n  drop(key: string) {", original)]],
    ["not acted on", exact, [review(file, cache, fixed, original, {}, false)]],
    ["closed", exact, [review(file, cache, fixed, original, { prState: "closed" })]],
    ["folder rule", rule(["src/**"]), [good]],
    ["other file", rule([helper]), [good]],
    ["no source", exact, []],
    ["process rule", rule([file], { anchors: { scope: [file], when: [{ type: "hand-in", match: "structural", pattern: "hand-in" }] } }), [good]],
    ["code proof", rule([file], { checks: [{ kind: "pattern", role: "supporting", target: { scope: file, pattern: "expired" } }] }), [good]],
    ["named already", rule([file], { checks: [{ kind: "symbol", role: "supporting", target: { file, symbol: "Cache.drop" } }] }), [good]],
  ];
  const results = await attach({ [file]: cache, [helper]: python }, cases.map(([, proposal, evidence]) => [proposal, evidence]));
  for (const [i, [name, proposal]] of cases.entries()) expect(results[i], name).toEqual(proposal);
}, 60_000);

it("does not guess where a reviewed change went", async () => {
  const proposal = rule([file]), evidence = [review(file, cache, fixed, original)];
  const method = ["  read(key: string) {", "    const a = open(key)", "    const b = a.next()", "    const c = check(b)",
    "    use(c)", "    close(a)", "    return c", "  }"].join("\n");
  const copied = review(file, method, "    const c = check(b)", "    const c = b");
  for (const [name, source, sources] of [
    ["undone", cache.replace(fixed, () => original), evidence],
    ["commented out", "/*\n" + cache + "\n*/\nexport const ready = true\n", evidence],
    ["does not parse", cache + "\nfunction broken( {\n", evidence],
    ["two copies", "class One {\n" + method + "\n}\nclass Two {\n" + method + "\n}\n", [copied]],
    ["two overloads", cache.replace("  get(key: string) {", "  get(key: string): string\n  get(key: string) {"), evidence],
  ] as const) {
    const [result] = await attach({ [file]: source }, [[proposal, [...sources]]]);
    expect(result, name).toEqual(proposal);
  }
  // One copy is enough, so the case above fails only because of the second.
  const [once] = await attach({ [file]: "class One {\n" + method + "\n}\n" }, [[proposal, [copied]]]);
  expect(names(once!)).toEqual(["One.read"]);
}, 120_000);

it("keeps a good watch beside a bad one and never contradicts another entry", async () => {
  const proposal = rule([file]);
  const evidence = [review(file, cache, fixed, original), review(file, cache, "    // Nothing to flush.", "    // Flush later.")];
  const [result] = await attach({ [file]: cache }, [[proposal, evidence]]);
  expect(names(result!)).toEqual(["Cache.get"]);
  const { target, saw } = watches(result!)[0]!;
  const held: EntryCheck = { kind: "symbol", role: "supporting", target, saw: { fingerprint: saw!.fingerprint }, files: {} };
  const [agrees] = await attach({ [file]: cache }, [[proposal, evidence]], [held]);
  expect(names(agrees!)).toEqual(["Cache.get"]);
  const [differs] = await attach({ [file]: cache }, [[proposal, evidence]], [{ ...held, saw: { fingerprint: "t1:method:other" } }]);
  expect(differs).toEqual(proposal);
}, 60_000);

it("reads a change only between matching lines and at the reviewed place", () => {
  const before = region(file, "a()\nold()\nb()\nsecond()\nc()");
  // The second region shows more of the file. That context was not changed.
  const single = reviewedSites({ before: region(file, "a()\nold()\nb()"), after: region(file, "top()\na()\nnew()\nb()\nend()") });
  expect(single).toEqual([{ file, removed: ["old()"], added: ["new()"], above: ["a()"], below: ["b()"] }]);
  const after = region(file, "a()\nnew()\nb()\nthird()\nc()");
  expect(reviewedSites({ before, after })).toEqual([]);
  expect(reviewedSites({ before, after, anchor: "second()" })).toMatchObject([{ removed: ["second()"], added: ["third()"] }]);
  expect(reviewedSites({ before, after, anchor: "b()" })).toEqual([]);
  expect(reviewedSites({ before, after: before })).toEqual([]);
});
