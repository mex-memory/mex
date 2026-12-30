import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { extractGroundings } from "../../markdown.js";
import { wikiGroundingDocumentReader } from "../../wiki/grounding/document-reader.js";
import { createFingerprint, serializeFingerprint } from "../fingerprint.js";
import { persistMovedGroundings, type GroundingRuntime } from "../runtime.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const fingerprint = createFingerprint(["moved", "body", "tokens", "here"]);
const serialized = serializeFingerprint(fingerprint);
const ENTITY = "mx_01ARZ3NDEKTSV4RRFFQ69G5FAA";

function project(content: string): { root: string; file: string; config: { projectRoot: string; scaffoldRoot: string; aiTools: [] } } {
  const root = mkdtempSync(join(tmpdir(), "persist-moved-"));
  roots.push(root);
  mkdirSync(join(root, ".mex", "context"), { recursive: true });
  const file = join(root, ".mex", "context", "mixed.md");
  writeFileSync(file, content);
  return { root, file, config: { projectRoot: root, scaffoldRoot: join(root, ".mex"), aiTools: [] } };
}

function movedRuntime(moves: Record<string, string>, gone: readonly string[] = []): GroundingRuntime {
  const cache = new Map<string, { scaffoldFile: string; nodeId: string; source: string; bodyHash: string; fingerprint: string }>();
  return {
    graph: {
      getNode: (id: string) => Object.values(moves).includes(id) ? { id } : null,
    },
    reconciler: {
      getFingerprint: (id: string) => Object.values(moves).includes(id) || Object.keys(moves).includes(id) ? fingerprint : null,
      getGroundedSource: (_file: string, id: string) => cache.get(id) ?? (moves[id]
        ? { scaffoldFile: ".mex/context/mixed.md", nodeId: id, source: "old", bodyHash: "old", fingerprint: serialized }
        : null),
      explain: (id: string) => gone.includes(id)
        ? { resolution: { kind: "GONE" }, evidence: "body" }
        : moves[id]
          ? { resolution: { kind: "MOVED", nodeId: moves[id] }, evidence: "body" }
          : { resolution: { kind: "GONE" }, evidence: "body" },
    },
    fingerprints: {
      getGroundedSource: (_file: string, id: string) => cache.get(id) ?? (moves[id]
        ? { scaffoldFile: ".mex/context/mixed.md", nodeId: id, source: "old", bodyHash: "old", fingerprint: serialized }
        : null),
      saveGroundedSource: (source: { nodeId: string; scaffoldFile: string; source: string; bodyHash: string; fingerprint: string }) => {
        cache.set(source.nodeId, source);
      },
      deleteGroundedSource: (_file: string, id: string) => { cache.delete(id); },
    },
    anchorFingerprints: new Map(Object.keys(moves).map((id) => [id, fingerprint])),
    close: () => {},
  } as unknown as GroundingRuntime;
}

it("rebounds ordinary mixed-file moves and anchors while leaving Wiki entity metadata untouched", () => {
  const { file, config } = project(`---
grounds_to:
  - node: function:legacy
    fingerprint: ${serialized}
    bodyHash: old
---

# Mixed

See [legacy](mex://function:legacy).

<!-- mex:entity
id: ${ENTITY}
type: fact
status: promoted
revision: 1
grounds_to:
  - node: function:entity
    fingerprint: ${serialized}
    bodyHash: entity-old
-->
## Entity fact

See [entity](mex://function:entity).
`);
  const beforeEntity = readFileSync(file, "utf-8");
  const moved = persistMovedGroundings(
    config,
    [file],
    movedRuntime({ "function:legacy": "function:legacyV2", "function:entity": "function:entityV2" }),
    [],
    wikiGroundingDocumentReader,
  );
  const after = readFileSync(file, "utf-8");
  expect(moved).toBeGreaterThan(0);
  expect(extractGroundings(after).map((entry) => entry.node)).toEqual(["function:legacyV2"]);
  expect(after).toContain("mex://function:legacyV2");
  expect(after).toContain("node: function:entity");
  expect(after).toContain("bodyHash: entity-old");
  expect(after).toContain("mex://function:entity");
  expect(after).not.toContain("function:entityV2");
  expect(beforeEntity).toContain("function:legacy");
});

it("does not rewrite file-level Wiki entity groundings or anchors", () => {
  const { file, config } = project(`---
mex:
  id: ${ENTITY}
  type: pattern
  status: promoted
  revision: 1
  title: CORS
  grounds_to:
    - node: function:cors
      fingerprint: ${serialized}
      bodyHash: old
---

# CORS

See [cors](mex://function:cors).
`);
  const before = readFileSync(file, "utf-8");
  expect(persistMovedGroundings(
    config,
    [file],
    movedRuntime({ "function:cors": "function:corsV2" }),
    [],
    wikiGroundingDocumentReader,
  )).toBe(0);
  expect(readFileSync(file, "utf-8")).toBe(before);
});

it("rewrites a shared ordinary root occurrence without moving the block entity anchor", () => {
  const { file, config } = project(`---
grounds_to:
  - node: function:shared
    fingerprint: ${serialized}
    bodyHash: old
---

# Mixed

See [legacy](mex://function:shared).

<!-- mex:entity
id: ${ENTITY}
type: fact
status: promoted
revision: 1
grounds_to:
  - node: function:shared
    fingerprint: ${serialized}
    bodyHash: entity-old
-->
## Entity fact

See [entity](mex://function:shared).
`);
  persistMovedGroundings(
    config,
    [file],
    movedRuntime({ "function:shared": "function:sharedV2" }),
    [],
    wikiGroundingDocumentReader,
  );
  const after = readFileSync(file, "utf-8");
  expect(extractGroundings(after).map((entry) => entry.node)).toEqual(["function:sharedV2"]);
  expect(after).toContain("See [legacy](mex://function:sharedV2)");
  expect(after).toMatch(/<!-- mex:entity[\s\S]*?- node: function:shared\n/);
  expect(after).not.toMatch(/<!-- mex:entity[\s\S]*?- node: function:sharedV2\n/);
  expect(after).toContain("bodyHash: entity-old");
  expect(after).toContain("See [entity](mex://function:shared)");
  expect(after).not.toContain("See [entity](mex://function:sharedV2)");
});

it("does not rewrite a BOM entity anchor that starts at the first body character", () => {
  const { file, config } = project(`\uFEFF---
mex:
  id: ${ENTITY}
  type: pattern
  status: promoted
  revision: 1
  title: CORS
  grounds_to:
    - node: function:cors
      fingerprint: ${serialized}
      bodyHash: old
---
# CORS
[cors](mex://function:cors)
`);
  const before = readFileSync(file, "utf-8");
  expect(before.startsWith("\uFEFF")).toBe(true);
  expect(persistMovedGroundings(
    config,
    [file],
    movedRuntime({ "function:cors": "function:corsV2" }),
    [],
    wikiGroundingDocumentReader,
  )).toBe(0);
  expect(readFileSync(file, "utf-8")).toBe(before);
});

it("rewrites a shared ordinary occurrence on a BOM file without moving the entity anchor", () => {
  const { file, config } = project(`\uFEFF---
grounds_to:
  - node: function:shared
    fingerprint: ${serialized}
    bodyHash: old
---

# Mixed

See [legacy](mex://function:shared).

<!-- mex:entity
id: ${ENTITY}
type: fact
status: promoted
revision: 1
grounds_to:
  - node: function:shared
    fingerprint: ${serialized}
    bodyHash: entity-old
-->
## Entity fact
[entity](mex://function:shared)
`);
  persistMovedGroundings(
    config,
    [file],
    movedRuntime({ "function:shared": "function:sharedV2" }),
    [],
    wikiGroundingDocumentReader,
  );
  const after = readFileSync(file, "utf-8");
  expect(after.startsWith("\uFEFF")).toBe(true);
  expect(after).toContain("See [legacy](mex://function:sharedV2)");
  expect(after).toContain("[entity](mex://function:shared)");
  expect(after).not.toContain("[entity](mex://function:sharedV2)");
  expect(after).toContain("bodyHash: entity-old");
});

it("leaves unresolved ordinary GONE repairs in place", () => {
  const { file, config } = project(`---
grounds_to:
  - node: function:gone
    fingerprint: ${serialized}
    bodyHash: old
---

# Legacy

See [gone](mex://function:gone).
`);
  const before = readFileSync(file, "utf-8");
  expect(persistMovedGroundings(
    config,
    [file],
    movedRuntime({}, ["function:gone"]),
    [],
    wikiGroundingDocumentReader,
  )).toBe(0);
  expect(readFileSync(file, "utf-8")).toBe(before);
});
