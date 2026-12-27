import { expect, it } from "vitest";
import { existingKnowledge } from "../existing-knowledge.js";
import { PinnedTree } from "../git.js";
import { parseDocs, parseNorms } from "../norm-writer.js";
import { parseRecent, recentInput } from "../recent-decisions.js";
import { recentProposal } from "../recent-publication.js";
import type { LearningPlan } from "../plan.js";
import { candidate, fixtureAt, fixtureNorm, fixturePath, observation } from "./fixtures/observations.js";

const subject = "fix(queue): use queueTransport for retry dispatch in src/queue.ts (#42)";
const reason = "The worker must serialize attempts to preserve ordering.";
const repeat = "Because we should use queueTransport for retry dispatch in src/queue.ts.";
const rule = { kind: "api-design", scope: [fixturePath], patternable: false };

function review(text: string, title = "Queue changes", guards = true, corroborated = false) {
  const items = [observation(1), observation(2)].slice(0, corroborated ? 2 : 1);
  const candidates = [candidate(1, fixtureNorm, { title }), candidate(2, fixtureNorm, { title: "Queue changes" })];
  const reply = JSON.stringify({ norms: [{ ...rule, text, support: items.map(item => item.id) }] });
  return parseNorms(reply, items, [], new Map(candidates.map(item => [item.id, item])), [fixturePath], false, guards);
}

it("checks only the supporting pull title, preserving distinct instructions and independent evidence", () => {
  expect(review(fixtureNorm, subject).drops).toEqual({ "subject-echo": 1 });
  expect(review(fixtureNorm, subject, true, true).drafts[0]?.support.pulls).toEqual([1, 2]);
  expect(review(fixtureNorm + " " + reason, subject, false).drafts[0]?.entry.why).toBe(reason);
  for (const changed of ["Use queueTransport only for retry dispatch in src/queue.ts",
    "Use queueTransport for retry dispatch in src/Queue.ts", "Never use queueTransport for retry dispatch in src/queue.ts"]) {
    expect(review(fixtureNorm, changed).drafts).toHaveLength(1);
  }
});

it.each(["cause-commit", "revert"] as const)("compares the actual %s subject, never the quote or body", kind => {
  const region = { path: fixturePath, commit: "a".repeat(40), start: 1, end: 1, text: "dispatch()", hash: "h" };
  const item = observation(1, { pull: undefined, sourceKind: kind });
  const reply = JSON.stringify({ norms: [{ ...rule, kind: "pitfall", patternable: true, text: fixtureNorm, support: [item.id] }] });
  const parse = (first: string) => {
    const commit = candidate(1, kind === "revert" ? fixtureNorm : first + "\n\n" + fixtureNorm, { kind, pull: undefined,
      ...(kind === "revert" ? { commitSubject: first } : {}),
      related: { cause: region.commit }, code: { before: region, after: region } });
    return parseNorms(reply, [item], [], new Map([[commit.id, commit]]), [fixturePath]);
  };
  expect(parse(subject).drops).toEqual({ "subject-echo": 1 });
  expect(parse("fix: Remove redundant retries").drafts).toHaveLength(1);
  expect(parse("revert: " + fixtureNorm)).toMatchObject({ drafts: [{ requiresPattern: true }] });
});

it("matches a pinned knowledge passage while keeping a change to the recorded retry limit", async () => {
  const known = "Keep the retry dispatch timeout at 30 seconds in `src/queue.ts`.";
  const tree = new PinnedTree("", "", new Map(), new Map([["guide.md", "blob"]]));
  tree.readKnowledge = async path => path === "guide.md" ? "## Retries\n\n- " + known : undefined;
  const duplicate = await existingKnowledge(tree);
  const check = (text: string) => {
    const { entry } = review(text).drafts[0]!;
    return duplicate(entry.claim, entry.claim);
  };
  expect(check(known)).toBe(true);
  expect(check(known.replace("30", "60"))).toBe(false);
  expect(check(known.replace("queue.ts", "Queue.ts"))).toBe(false);
  expect(check(known.replace("30 seconds", "30 seconds only during shutdown"))).toBe(false);
  expect(check(known.replace("at 30", "below 30"))).toBe(false);
  expect(check(known.replace("Keep", "Avoid"))).toBe(false);
  expect(check(fixtureNorm)).toBe(false);
  const recent = await existingKnowledge(tree, "recent");
  expect(recent(fixtureNorm, fixtureNorm)).toBe(false);
  const legacy = await existingKnowledge(tree, "legacy");
  expect(legacy(fixtureNorm, fixtureNorm)).toBe(true);
});

it("clears only a wholly repeated reason without changing quote evidence or legacy inputs", () => {
  const text = fixtureNorm + " " + repeat;
  const entry = review(text).drafts[0]?.entry;
  expect(entry?.why).toBe("");
  expect(entry?.clauses).toEqual([{ text: fixtureNorm, quotes: [{ id: observation(1).id, quote: fixtureNorm }] }]);
  expect(review(text, undefined, false).drafts[0]?.entry.why).toBe(repeat);
  expect(review(text + " " + reason).drafts[0]?.entry.why).toBe(repeat + " " + reason);
  for (const distinct of [repeat.replace("should", "should not"), repeat.replace("use", "only use"), repeat.replace("src", "lib")]) {
    expect(review(fixtureNorm + " " + distinct).drafts[0]?.entry.why).toBe(distinct);
  }
  const doc = candidate(1, fixtureNorm, { kind: "doc", path: "GUIDE.md", title: fixtureNorm });
  const reply = JSON.stringify({ rules: [{ text, source: doc.path, quote: fixtureNorm, kind: rule.kind, scope: rule.scope }] });
  expect(parseDocs(reply, [doc], [fixturePath]).drafts[0]?.entry.why).toBe("");
});

it("uses the cited recent pull's own title and leaves older findings byte-for-byte intact", () => {
  const source = { host: "github.com", slug: "example/queue" };
  const parse = (title: string, guards = true) => {
    const { sources } = recentInput([{ source: "merged", point: { id: "8", at: fixtureAt }, paths: [fixturePath], title,
      texts: [{ text: fixtureNorm, cite: true, at: fixtureAt, link: "https://github.com/example/queue/pull/8" }] }],
    [], "2026-11-16T00:00:00.000Z");
    const reply = JSON.stringify({ findings: [{ headline: "Retry queue", kind: "decided", for_agent: fixtureNorm, why: repeat,
      evidence: [{ source: "s2", quote: fixtureNorm }] }] });
    const finding = parseRecent(reply, sources, () => false, guards)?.decisions[0];
    return finding && recentProposal(finding, { source } as LearningPlan, { id: "test", version: "test" }, () => true)?.proposal;
  };
  expect(parse(subject)).toBeUndefined();
  expect(parse(subject, false)?.text).toBe(fixtureNorm + "\n\n" + repeat);
  expect(parse("Queue changes")).toMatchObject({ text: fixtureNorm, source: { quote: fixtureNorm } });
});
