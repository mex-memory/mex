import { expect, it } from "vitest";
import { sourceDigest } from "../source.js";
import { normParts, parseNorms } from "../norm-writer.js";
import { prUnits } from "../pr-units.js";
import { DECISION_FIDELITY_VERSION, parseTriage, triageParts } from "../triage.js";
import { candidate, fixtureAt } from "./fixtures/observations.js";
import type { Candidate } from "../harvest/types.js";

const area = "src/transport/";
const path = area + "queue.ts";
const quote = "keep priority labels in the display and always use the numeric priority in the stored record";
const norm = "Keep labels in the display; always store the numeric priority in the record.";
const comment = "Thanks for the patch! I changed the logic to " + quote + ".";
const line = { id: "IC_fixture4", at: fixtureAt, role: "maintainer" as const, text: comment };
const row = { i: "i1", q: quote, n: norm, k: "placement", s: [area], f: "stated", g: false, r: "unknown" };

function extract(fields = {}, text = comment, changes: Partial<Candidate> = {}, version = DECISION_FIDELITY_VERSION) {
  const source = candidate(4, text, { prState: "merged", lines: [{ ...line, text }], changedPaths: [path], ...changes });
  const result = parseTriage(JSON.stringify({ o: [{ ...row, ...fields }] }), prUnits([source]), new Map([[source.id, source]]), version);
  expect(result.drops).toEqual({});
  return result.observations[0]!;
}

it("recognizes an explicit invariant within one changed area and keeps the original observation", () => {
  const old = extract({}, comment, {}, 34);
  const current = extract();
  expect(old.stated_as_rule).toBe(false);
  expect(current).toEqual({ ...old, stated_as_rule: true });
  expect(JSON.parse(normParts([current], []).evidence).obs[8]).toBe(true);
  const response = JSON.stringify({ norms: [{ text: "Always store the numeric priority in the record.", kind: row.k,
    scope: [area], support: ["o1"], patternable: false }] });
  const parse = (item: typeof old) => parseNorms(response, [item], [], new Map(), [path, "src/other.ts"]);
  expect(parse(old).drops).toEqual({ support: 1 });
  expect(parse(current).drafts[0]?.entry.scope).toEqual([area + "**"]);
  const action = "Always send the session identifier.";
  expect(extract({ q: true, n: action }, action).stated_as_rule).toBe(true);
});

it("leaves old prompts and the text-only evidence boundary intact", () => {
  const source = candidate(4, comment, { lines: [{ ...line, hunk: "@@ -1 +1 @@\n-old\n+new" }] });
  const batch = prUnits([source]);
  const current = triageParts(batch, DECISION_FIDELITY_VERSION);
  expect(current.fixed).toContain("explicit standing convention or invariant");
  expect(current.fixed).toContain("conditions, exceptions, strength and named replacements");
  expect(current.evidence).toEqual(triageParts(batch, 34).evidence);
  expect(current.evidence).not.toContain("@@");
  for (let version = 25; version <= 34; version++) {
    expect(sourceDigest(triageParts(batch, version).fixed))
      .toBe("sha256:4e57293491963615cc7eb6f298c8decd0213d7f8fa43e84bb48e0db172a8b45b");
    expect(sourceDigest(triageParts(batch, version, true).fixed))
      .toBe("sha256:3425a72316ec0d3500edaa2864a8b17f3f0345195639bb38c22c846ec693ddfd");
  }
});

it("does not promote advice limited by its context, even outside the excerpt", () => {
  for (const text of [
    "I prefer to " + quote, "We could " + quote, "It is optional to " + quote, "Do not " + quote,
    "Only for this migration, " + quote, "For now, " + quote, "For every other message, " + quote,
    "Would you " + quote + "?", "If the peer supports it, " + quote, comment + " Unless the record is empty.",
    comment + " Except for imported records.", "For example, " + quote, "> " + quote, comment + "\n\n```\nold()\n```",
  ]) expect(extract({}, text).stated_as_rule, text).toBe(false);
});

it("requires an undisputed prescription with matching action evidence in a concrete scope", () => {
  for (const fields of [
    { r: "disputed" }, { f: "decision", w: "UI constraint" }, { s: "repo" }, { s: ["**"] },
    { s: ["src/transport-old/"] }, { s: [area, "src/other/"] }, { n: "Always use the billing account." },
    { n: "Prefer to always store the numeric priority." }, { n: "Never store the numeric priority." },
  ]) expect(extract(fields).stated_as_rule).toBe(false);
  for (const change of [{ kind: "pr-text" }, { prState: "closed" }, { reviewers: [] }, { nodeIds: [] },
    { changedPaths: ["src/transport-old/queue.ts"] }] satisfies Partial<Candidate>[]) {
    expect(extract({}, comment, change).stated_as_rule).toBe(false);
  }
  expect(extract({ q: "always send the session identifier", n: "Always send the session identifier." },
    "The clients always send the session identifier.").stated_as_rule).toBe(false);
  expect(extract({ q: true, n: "Always discard the session identifier." },
    "Always send the session identifier.").stated_as_rule).toBe(false);
  expect(extract({ q: "Always send the session identifier", n: "Always send the session identifier." },
    "Always send the session identifier on trusted connections.").stated_as_rule).toBe(false);
  for (const text of ["The client will always send the session identifier.", "Always prefer the numeric priority.",
    "Always send the session identifier unless the endpoint is public."]) {
    expect(extract({ q: true, n: text }, text).stated_as_rule, text).toBe(false);
  }
});
