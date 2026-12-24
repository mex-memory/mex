import { afterEach, expect, it } from "vitest";
import { followPaths, learnedFileWhen, learnedFollowUpsEnabled } from "../follow.js";
import { normParts, parseNorms } from "../norm-writer.js";
import { normWriter } from "../writer-prompts.js";
import { fixtureNorm, fixturePath, observation } from "./fixtures/observations.js";

const previous = process.env.MEX_LEARNED_FOLLOWUPS;
afterEach(() => {
  if (previous === undefined) delete process.env.MEX_LEARNED_FOLLOWUPS;
  else process.env.MEX_LEARNED_FOLLOWUPS = previous;
});

it("keeps a path a review named and drops a line that does not name one", () => {
  expect(followPaths([".changeset/*.md", "CHANGELOG.md", "I tested my change", "tested", "../secret.md", "/tmp/x.md", "**"])).toEqual([
    ".changeset/*.md", "CHANGELOG.md",
  ]);
  expect(learnedFollowUpsEnabled({})).toBe(false);
  expect(learnedFileWhen(["CHANGELOG.md"], {})).toEqual([]);
  expect(learnedFileWhen(["CHANGELOG.md"], { MEX_LEARNED_FOLLOWUPS: "1" })).toEqual([
    { type: "file", match: "literal", pattern: "CHANGELOG.md" },
  ]);
});

it("stores follow paths on the draft and leaves the default prompt unchanged", () => {
  delete process.env.MEX_LEARNED_FOLLOWUPS;
  const item = observation(1);
  const reply = JSON.stringify({ policies: [], norms: [{
    text: fixtureNorm, kind: "api-design", scope: [fixturePath], patternable: false, support: [item.id],
    follow: ["CHANGELOG.md", "I tested my change"],
  }] });
  const { drafts } = parseNorms(reply, [item], [], new Map(), [fixturePath]);
  expect(drafts[0]?.entry.follow).toEqual(["CHANGELOG.md"]);
  expect(normWriter(false)).toBe(normWriter(false, false));
  expect(normWriter(false)).not.toContain("Optional follow is a list");
  expect(normParts([item], []).fixed).not.toContain("Optional follow is a list");
  process.env.MEX_LEARNED_FOLLOWUPS = "1";
  expect(normWriter(false, true)).toContain("Optional follow is a list");
  expect(normParts([item], []).fixed).toContain("Optional follow is a list");
  expect(learnedFileWhen(drafts[0]?.entry.follow)).toEqual([{ type: "file", match: "literal", pattern: "CHANGELOG.md" }]);
});
