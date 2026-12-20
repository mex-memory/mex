import { expect, it } from "vitest";
import type { Candidate, DiscussionLine } from "../harvest/types.js";
import { normParts, normPrompt, packObservations, parseNorms, proposalFiles, writerSources } from "../norm-writer.js";
import type { Observation } from "../triage.js";
import { candidate, fixtureAt, observation } from "./fixtures/observations.js";

const quote = "We won't let clients supply the queue token, only renew it.";
const claim = "When clients request a queue token, allow renewal but never accept a client-supplied value.";
const area = "src/jobs", file = area + "/handler.ts", nested = area + "/commands/index.ts";
const files = [file, nested, area + "/commands/set-queue-token.ts"];
const seed = candidate(1, quote);
const line: DiscussionLine = { id: seed.nodeIds[0]!, role: "maintainer", text: quote, hash: seed.hash,
  reviewer: seed.reviewers[0], at: fixtureAt, writeVerified: true };
const source: Candidate = { ...seed, kind: "closed-pr", prState: "closed", title: "Set the queue token",
  changedPaths: files, changedFileCount: files.length, lines: [line], commentHashes: { [line.id]: seed.hash } };
const item = observation(1, { form: "decision", quote, norm: claim, sourceKind: "closed-pr", writeVerified: true,
  scope: [area], source: { id: seed.id, link: seed.link, hash: seed.hash, node: line.id, reviewers: seed.reviewers } });
const code = new Map([[file, "export class Jobs { renewQueueToken() {} }"], [nested, "export { renewQueueToken } from './renew';"]]);

function locate(change: Partial<Candidate> = {}, revision: Partial<Observation> = {}, tree = code) {
  const row = { ...item, ...revision };
  const map = new Map([[seed.id, { ...source, ...change }]]);
  return proposalFiles([row], map, writerSources([row], map, [...tree.keys()]),
    { has: file => tree.has(file), readMany: async paths => paths.map(path => tree.get(path)) });
}

it("offers one surviving implementation as a candidate without changing the quote, reviewed file or parser", async () => {
  const map = new Map([[seed.id, source]]);
  const paths = [...code.keys(), "src/other.ts"];
  const sources = writerSources([item], map, paths);
  const before = { decisions: true, sources };
  const hints = await locate();
  expect([...hints]).toEqual([[item.id, file]]);
  const older = normParts([item], [], false, true, before);
  const current = normParts([item], [], false, true, { ...before, proposalFiles: hints });
  expect(older.evidence).not.toContain(file);
  expect(current.fixed).toBe(older.fixed);
  expect(current.evidence.startsWith(older.evidence + "\n")).toBe(true);
  expect(current.evidence).toContain(JSON.stringify({ o1: file }));
  expect(sources.get(item.id)?.file).toBeUndefined();
  const parse = (path: string, evidence: Candidate) => parseNorms(JSON.stringify({ norms: [
    { text: claim, scope: [path], kind: "api-design", patternable: false, support: ["o1"] },
  ] }), [item], [], new Map([[seed.id, evidence]]), paths, false, true, true, true, undefined, true);
  expect(parse(area, source).drafts).toHaveLength(0);
  expect(parse(file, source).drafts[0]?.entry.claim).toBe(claim);
  expect(parse(file, { ...source, lines: [{ ...line, writeVerified: undefined }] }).drafts).toHaveLength(0);
});

it("omits revoked, modified, disputed or later qualified sources and preserves explicit review locations", async () => {
  const reply = { ...line, id: "next", text: "I withdraw that request.", at: "2026-11-16T10:00:00.000Z" };
  for (const changed of [
    { writeVerified: undefined }, { hash: "stale" }, { text: "New wording" }, { path: file }, { path: "removed.ts" },
    { role: "other user" as const }, { reviewer: "other" }, { text: "Proposal draft\n" + quote },
    { text: "> " + quote + "\n\nI disagree, accept the value." }, { text: "```\n" + quote + "\n```" },
    { text: "They said “" + quote + "” but I disagree." },
  ]) expect((await locate({ lines: [{ ...line, ...changed }] })).size).toBe(0);
  for (const change of [
    { commentHashes: {} }, { kind: "issue" as const }, { pull: 12 }, { prState: "merged" as const },
    { reviewers: [...seed.reviewers, "another"] }, { lines: [line, { ...reply, reviewer: "another" }] },
    { nodeIds: [line.id, reply.id], lines: [line, reply] }, { title: "Update execution" },
    { nodeIds: [line.id, reply.id], lines: [line, { ...reply, text: "I changed my mind. We should accept client-supplied values after all." }] },
  ]) expect((await locate(change)).size).toBe(0);
  for (const revision of [
    { writeVerified: undefined }, { response: "disputed" as const }, { kind: "process" as const }, { stated_as_rule: false },
    { scope: "repo" as const }, { scope: [area, "other"] }, { scope: ["src/**"] },
  ]) expect((await locate({}, revision)).size).toBe(0);
});

it("declines missing or ambiguous paths, partial listings and incidental mentions", async () => {
  for (const changedPaths of [[...files, file], [...files, "src/elsewhere.ts"], [...files, area + "/../other.ts"]]) {
    expect((await locate({ changedPaths, changedFileCount: changedPaths.length })).size).toBe(0);
  }
  expect((await locate({ changedFileCount: 99 })).size).toBe(0);
  const sibling = area + "/sibling.ts";
  expect((await locate({ changedPaths: [...files, sibling], changedFileCount: 4 }, {}, new Map(code).set(sibling, "export {}"))).size).toBe(0);
  const removed = new Map(code);
  removed.delete(file);
  for (const tree of [removed, new Map(code).set(nested, "export function setQueueToken() {}"),
    new Map(code).set(nested, "export const renewQueueToken = () => 1;"),
    new Map(code).set(nested, "const x;"),
    new Map(code).set(file, "export function renewQueueToken() {} const x;"),
    new Map(code).set(file, "declare function renewQueueToken(): void;"),
    new Map(code).set(file, "abstract class Jobs { abstract renewQueueToken(): void; }"),
    new Map(code).set(file, "declare class Jobs { renewQueueToken(): void; }"),
    new Map(code).set(file, "// renewQueueToken\nexport function queueJob() {}"),
    new Map(code).set(file, "const example = 'renewQueueToken()';"),
    new Map(code).set(file, "import { renewQueueToken } from './other';")]) {
    expect((await locate({}, {}, tree)).size).toBe(0);
  }
});

it("does not split a batch, change unrelated rows or add a location to a full prompt", async () => {
  const options = { decisions: true, sources: new Map(), proposalFiles: await locate() };
  const old = { ...options, proposalFiles: undefined };
  const ordinary = observation(2);
  const render = (rows: Observation[], hints: boolean, padding = "") =>
    normPrompt(rows, [{ id: "prior", claim: padding }], false, true, hints ? options : old);
  expect(render([ordinary], true)).toBe(render([ordinary], false));
  const padding = "x".repeat(89_990 - render([item], false).length);
  expect(render([item], true, padding)).toBe(render([item], false, padding));
  const rows = [item, ...Array.from({ length: 299 }, (_, i) => observation(i + 2))];
  expect(packObservations(rows, [], false, true, options)).toEqual(packObservations(rows, [], false, true, old));
});

it("uses one bounded read for all candidates and omits unreadable siblings", async () => {
  const rows = Array.from({ length: 20 }, (_, n) => ({ ...item, id: String(n) }));
  const batches: string[][] = [];
  const hints = await proposalFiles(rows, new Map([[source.id, source]]), new Map(), {
    has: path => code.has(path),
    readMany: async paths => {
      batches.push([...paths]);
      return paths.map((path, i) => i === 1 ? undefined : code.get(path));
    },
  });
  expect(batches).toHaveLength(1);
  expect(batches[0]).toHaveLength(24);
  expect(hints.has(rows[0]!.id)).toBe(false);
  expect(hints.size).toBe(11);
});
