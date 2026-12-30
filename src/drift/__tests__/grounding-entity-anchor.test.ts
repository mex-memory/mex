import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { DriftIssue, SyncTarget } from "../../types.js";
import type { GraphEngine } from "../../graph/engine.js";
import { createFingerprint, serializeFingerprint } from "../../graph/fingerprint.js";
import type { Reconciler } from "../../graph/reconcile.js";
import { buildCombinedBrief, buildSyncBrief } from "../../sync/brief-builder.js";
import { makeGroundingChecker } from "../checkers/grounding.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const ENTITY = "mx_01ARZ3NDEKTSV4RRFFQ69G5FAA";
const CORS = "function:c0ffeec0ffeec0ffeec0ffeec0ffee01";
const CORS_V2 = "function:c0ffeec0ffeec0ffeec0ffeec0ffee02";
const SHARED = "function:5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a01";
const SHARED_V2 = "function:5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a02";
const fingerprint = createFingerprint(["moved", "body", "tokens", "here"]);
const serialized = serializeFingerprint(fingerprint);

const NOTICE = new Set<DriftIssue["code"]>([
  "GROUNDING_MOVED_BY_NEIGHBORS",
  "GROUNDING_COMMENT_DRIFT",
  "GROUNDING_MOVED",
  "GROUNDING_NEARBY_DRIFT",
]);

function scaffold(content: string): { root: string; file: string } {
  const root = mkdtempSync(join(tmpdir(), "mex-entity-anchor-"));
  roots.push(root);
  mkdirSync(join(root, ".mex", "context"), { recursive: true });
  const file = join(root, ".mex", "context", "cors.md");
  writeFileSync(file, content);
  return { root, file };
}

function movedChecker() {
  const graph = {
    getNode: (id: string) => id === CORS_V2 || id === SHARED_V2
      ? { id, bodyHash: "old", filePath: "src/a.ts", startLine: 1, endLine: 1 }
      : null,
  } as unknown as GraphEngine;
  const reconciler = {
    getFingerprint: () => fingerprint,
    reconcile: (id: string) => id === SHARED
      ? { kind: "MOVED" as const, nodeId: SHARED_V2 }
      : { kind: "MOVED" as const, nodeId: CORS_V2 },
  } as Reconciler;
  return makeGroundingChecker(graph, reconciler);
}

it("attaches the Wiki entity to a moved inline anchor so the sync prompt stays review-only", async () => {
  const { root, file } = scaffold(`---
mex:
  id: ${ENTITY}
  type: pattern
  status: promoted
  revision: 1
  title: CORS
  grounds_to:
    - node: ${CORS}
      fingerprint: ${serialized}
      bodyHash: old
---

# CORS

See [cors](mex://${CORS}).
`);
  const issues = movedChecker()(null, file, ".mex/context/cors.md", root, join(root, ".mex"));
  const declared = issues.find((issue) => issue.code === "GROUNDING_MOVED" && !issue.message.startsWith("Inline anchor"));
  const inline = issues.find((issue) => issue.message.startsWith("Inline anchor should move"));
  expect(declared?.entity).toEqual({ id: ENTITY, title: "CORS" });
  expect(inline).toMatchObject({
    code: "GROUNDING_DRIFT",
    entity: { id: ENTITY, title: "CORS" },
  });

  const remaining = issues.filter((issue) => !NOTICE.has(issue.code));
  expect(remaining.length).toBeGreaterThan(0);
  expect(remaining.every((issue) => issue.entity?.id === ENTITY)).toBe(true);
  const target: SyncTarget = { file: ".mex/context/cors.md", gitDiff: null, issues: remaining };
  for (const brief of [await buildSyncBrief(target, root), await buildCombinedBrief([target], root)]) {
    expect(brief).toContain("Wiki entity grounding issues that need review");
    expect(brief).toContain(`${ENTITY}`);
    expect(brief).toContain("Do not edit these files to clear a Wiki entity warning");
    expect(brief).not.toContain("Fix all of them in one pass");
    expect(brief).not.toContain("Update the file to fix these issues");
    expect(brief).not.toContain("GROUNDING REPAIR");
  }
});

it("owns only the entity occurrence when a shared id also appears outside the entity", async () => {
  const { root, file } = scaffold(`---
grounds_to:
  - node: ${SHARED}
    fingerprint: ${serialized}
    bodyHash: old
---

# Mixed

See [legacy](mex://${SHARED}).

<!-- mex:entity
id: ${ENTITY}
type: fact
status: promoted
revision: 1
grounds_to:
  - node: ${SHARED}
    fingerprint: ${serialized}
    bodyHash: old
-->
## Entity fact

See [entity](mex://${SHARED}).
`);
  const issues = movedChecker()(null, file, ".mex/context/cors.md", root, join(root, ".mex"));
  const inline = issues.filter((issue) => issue.message.startsWith("Inline anchor should move"));
  expect(inline).toHaveLength(2);
  expect(inline.filter((issue) => issue.entity === undefined)).toHaveLength(1);
  expect(inline.filter((issue) => issue.entity?.id === ENTITY)).toHaveLength(1);

  const remaining = issues.filter((issue) => !NOTICE.has(issue.code));
  const brief = await buildSyncBrief({ file: ".mex/context/cors.md", gitDiff: null, issues: remaining }, root);
  expect(brief).toContain("ordinary drift issues to repair and Wiki entity grounding issues that need review");
  expect(brief).toContain("Repair only issues that do not belong to a Wiki entity");
  expect(brief).not.toContain("Fix all of them in one pass");
});

it("owns a BOM entity anchor that starts at the first body character", () => {
  const { root, file } = scaffold(`\uFEFF---
mex:
  id: ${ENTITY}
  type: pattern
  status: promoted
  revision: 1
  title: CORS
  grounds_to:
    - node: ${CORS}
      fingerprint: ${serialized}
      bodyHash: old
---
# CORS
[cors](mex://${CORS})
`);
  const issues = movedChecker()(null, file, ".mex/context/cors.md", root, join(root, ".mex"));
  const inline = issues.find((issue) => issue.message.startsWith("Inline anchor should move"));
  expect(inline?.entity).toEqual({ id: ENTITY, title: "CORS" });
});

it("attaches the same Wiki entity to every moved occurrence inside that entity", () => {
  const { root, file } = scaffold(`---
mex:
  id: ${ENTITY}
  type: pattern
  status: promoted
  revision: 1
  title: CORS
  grounds_to:
    - node: ${CORS}
      fingerprint: ${serialized}
      bodyHash: old
---

# CORS

See [first](mex://${CORS}) and [second](mex://${CORS}).
`);
  const issues = movedChecker()(null, file, ".mex/context/cors.md", root, join(root, ".mex"));
  const inline = issues.filter((issue) => issue.message.startsWith("Inline anchor should move"));
  expect(inline).toHaveLength(2);
  expect(inline.every((issue) => issue.entity?.id === ENTITY && issue.entity?.title === "CORS")).toBe(true);
});

it("owns each moved occurrence independently when a shared id repeats inside the entity", () => {
  const { root, file } = scaffold(`---
grounds_to:
  - node: ${SHARED}
    fingerprint: ${serialized}
    bodyHash: old
---

# Mixed

See [legacy](mex://${SHARED}).

<!-- mex:entity
id: ${ENTITY}
type: fact
status: promoted
revision: 1
grounds_to:
  - node: ${SHARED}
    fingerprint: ${serialized}
    bodyHash: old
-->
## Entity fact

See [first](mex://${SHARED}) and [second](mex://${SHARED}).
`);
  const issues = movedChecker()(null, file, ".mex/context/cors.md", root, join(root, ".mex"));
  const inline = issues.filter((issue) => issue.message.startsWith("Inline anchor should move"));
  expect(inline).toHaveLength(3);
  expect(inline.filter((issue) => issue.entity === undefined)).toHaveLength(1);
  expect(inline.filter((issue) => issue.entity?.id === ENTITY && issue.entity?.title === "Entity fact")).toHaveLength(2);
});

it("leaves a present inline anchor without a finding even when the file has Wiki entities", () => {
  const { root, file } = scaffold(`---
mex:
  id: ${ENTITY}
  type: pattern
  status: promoted
  revision: 1
  title: CORS
  grounds_to:
    - node: ${CORS}
      fingerprint: ${serialized}
      bodyHash: old
---

# CORS

See [cors](mex://${CORS}).
`);
  const graph = {
    getNode: (id: string) => id === CORS
      ? { id, bodyHash: "old", filePath: "src/a.ts", startLine: 1, endLine: 1 }
      : null,
  } as unknown as GraphEngine;
  const reconciler = {
    getFingerprint: () => fingerprint,
    reconcile: () => ({ kind: "GONE" as const }),
  } as Reconciler;
  const issues = makeGroundingChecker(graph, reconciler)(null, file, ".mex/context/cors.md", root, join(root, ".mex"));
  expect(issues.filter((issue) => issue.message.startsWith("Inline anchor"))).toEqual([]);
});
