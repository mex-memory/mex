import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Proposal } from "../../knowledge/gate.js";
import { withCommandEvidence, withGuideEvidence, withVersionEvidence } from "../instruction-evidence.js";

function rule(text: string): Proposal {
  return { producer: "learn-deeper", kind: "rule", text, oneLine: text, model: "none",
    anchors: { scope: ["src/**"] }, source: { type: "docs", ref: "CONTRIBUTING.md" } };
}

it("requires matching version evidence for the root package, including the named release", () => {
  const text = "Keep the bridge until the root package reaches v5.1.";
  const decision: Proposal = { ...rule(text), kind: "decision", source: { type: "docs", ref: "policy.md", quote: text } };
  const result = withVersionEvidence(decision, () => true);
  expect(result.checks?.[0]).toMatchObject({ kind: "until", target: { version: "v5.1" } });
  const upper = text.replace("v5.1", "V5.1");
  expect(withVersionEvidence({ ...decision, oneLine: upper, text: upper, source: { ...decision.source, quote: upper } },
    () => true).checks?.[0]).toMatchObject({ kind: "until", target: { version: "v5.1" } });
  expect(withVersionEvidence(result, () => true)).toBe(result);
  expect(withVersionEvidence(decision, () => false)).toBe(decision);
  for (const quote of [text.replace("v5.1", "v6"), text.replace("the root package", "TypeScript"),
    text.replace("v5.1", "v5.1-rc.1"), text + " Or use a different adapter."]) {
    const other = { ...decision, source: { ...decision.source, quote } };
    expect(withVersionEvidence(other, () => true)).toBe(other);
  }
});

it("binds only direct instructions to read a file in the pinned tree", () => {
  const exists = (path: string) => path === "guide/review.md";
  const original = rule("Consult `./guide/review.md` before signing.");
  const anchored = withGuideEvidence(original, exists);
  expect(anchored.anchors).toEqual(original.anchors);
  expect(anchored.checks).toEqual([{ kind: "scope", role: "complete", target: { glob: "guide/review.md" } }]);
  expect(withGuideEvidence(anchored, exists)).toBe(anchored);
  for (const text of ["Create `guide/review.md`.", "Never read `guide/review.md`.", "Read `gone.md`."]) {
    const proposal = rule(text);
    expect(withGuideEvidence(proposal, exists)).toBe(proposal);
  }
  const unsafe = rule("Read `../guide/review.md`.");
  expect(withGuideEvidence(unsafe, () => true)).toBe(unsafe);
});

it("pins a root script once, leaving absent, conditional and compound commands alone", () => {
  const root = mkdtempSync(join(tmpdir(), "mex-script-check-"));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { verify: "exit 1" } }));
    const positive = rule("Run `npm run verify` before merging.");
    const checked = withCommandEvidence([positive], root)[0]!;
    expect(checked.checks).toHaveLength(1);
    expect(withCommandEvidence([checked], root)[0]).toBe(checked);
    expect(positive.checks).toBeUndefined();
    const other = ["Add `npm run verify`.", "Do not use `npm run verify`.", "Run `npm run absent`.",
      "If installed, run `npm run verify`.", "Run `npm run verify && echo done`."].map(rule);
    expect(withCommandEvidence(other, root)).toEqual(other);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
