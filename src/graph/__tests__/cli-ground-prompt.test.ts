import { expect, it } from "vitest";
import { buildGroundMigrationPrompt } from "../cli-ground.js";

it("tells migration to skip protected Wiki entity entries and keep non-entity capture", () => {
  const prompt = buildGroundMigrationPrompt();
  expect(prompt).toContain("Write the node id only; MEX records the fingerprint and body hash");
  expect(prompt).toContain("Wiki entity files are protected");
  expect(prompt).toContain("skip it");
  expect(prompt).toContain("does not fill node-only");
  expect(prompt).toContain("flag it by file plus entity id for review");
  expect(prompt).toContain("Capture still records fingerprints and");
  expect(prompt).toContain("non-entity entries");
  expect(prompt).not.toContain("move the root entries under mex.grounds_to");
});
