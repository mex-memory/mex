import { expect, it } from "vitest";
import { changedFilesLine, packUnits, prUnits } from "../pr-units.js";
import { parseTriage, triageParts } from "../triage.js";
import { candidate, fixtureAt } from "./fixtures/observations.js";

it("shows a lone changed file by its full path", () => {
  expect(changedFilesLine(["packages/core/src/transport.ts"])).toBe("Files (1): packages/core/src/transport.ts");
});

it("keeps root files and groups at the deepest shared folders", () => {
  const paths = ["README.md", "src/index.ts", "src/config.ts",
    "src/core/transport/runtime/read.ts", "src/core/transport/runtime/write.ts", "docs/protocol.md"];
  expect(changedFilesLine(paths)).toBe("Files (6): README.md, src/ (2), src/core/transport/runtime/ (2), docs/protocol.md");
});

it("coalesces crowded directories and bounds unrelated top-level paths", () => {
  const packages = Array.from({ length: 8 }, (_, i) => [`packages/p${i}/read.ts`, `packages/p${i}/write.ts`]).flat();
  expect(changedFilesLine([...packages, "README.md"])).toBe("Files (17): packages/ (16), README.md");

  const roots = ["LICENSE", "README.md", "Makefile", "package.json", "tsconfig.json", "docs/design.md", "src/a.ts", "src/b.ts"];
  expect(changedFilesLine(roots, 10)).toBe("Files (10): src/ (2), LICENSE, README.md, Makefile, package.json, tsconfig.json and 3 more");
  expect(changedFilesLine([], 5)).toBe("Files (5)");
});

it("uses every known path in a packed PR header and keeps the review's exact path", () => {
  const workerFiles = Array.from({ length: 18 }, (_, i) => `apps/api/src/worker/task-${i}.ts`);
  const files = ["docs/api.md", "docs/worker.md", "docs/config.md", ...workerFiles,
    "packages/engine/src/read.ts", "package.json", ".github/workflows/check.yml"];
  const text = "Keep retry logic in the worker.";
  const review = candidate(428, text, {
    kind: "review-thread", title: "Route retries", prText: "Update the worker dispatch path.",
    changedPaths: files.slice(0, 19),
    lines: [{ id: "review", at: fixtureAt, role: "maintainer", text, path: workerFiles[17], hunk: "await retry();" }],
  });
  const discussion = candidate(428, "Use the existing dispatch queue.", {
    id: "fixture-discussion", changedPaths: files.slice(15),
  });
  const [batch] = packUnits(prUnits([review, discussion]));
  expect(triageParts(batch!).evidence).toBe([
    "=== PR #428 (merged) Route retries",
    "Files (24): docs/ (3), apps/api/src/worker/ (18), packages/engine/src/read.ts, package.json, .github/workflows/check.yml",
    "Description: Update the worker dispatch path.",
    "[i1] maintainer (apps/api/src/worker/task-17.ts): Keep retry logic in the worker.",
    "    Code [h1]: await retry();",
    "[i2] maintainer: Use the existing dispatch queue.",
  ].join("\n"));
  const s = ["apps/api/src/worker/"];
  const reply = { o: [{ i: "i1", q: true, n: text, k: "placement", s, f: "stated", g: true, r: "unknown" }] };
  expect(parseTriage(JSON.stringify(reply), batch!, new Map([[review.id, review]])).observations[0]?.scope).toEqual(s);
});
