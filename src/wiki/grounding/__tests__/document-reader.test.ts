import { expect, it } from "vitest";
import { findMexAnchors } from "../../../markdown.js";
import {
  entityBlockGroundings,
  groundingAnchorEntities,
  groundingAnchorOwner,
  groundingEntityTitle,
  groundingFailureEntities,
} from "../document-reader.js";

const ENTITY = "mx_01ARZ3NDEKTSV4RRFFQ69G5FAA";
const BLOCK = "mx_01AAAAAAAAAAAAAAAAAAAAAAAA";

it("names a block entity grounding written as a node id alone", () => {
  const content = `# Doc

<!-- mex:entity
id: ${BLOCK}
type: fact
status: promoted
revision: 1
grounds_to:
  - node: function:entity
-->
## Title

Prose.
`;
  expect(entityBlockGroundings(content)).toEqual([
    { entity: BLOCK, grounding: { node: "function:entity", fingerprint: "" } },
  ]);
});

it("protects a block anchor occurrence when a root entry shares the node id", () => {
  const content = `---
grounds_to:
  - node: function:shared
    fingerprint: pending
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
    fingerprint: pending
-->
## Entity fact

See [entity](mex://function:shared).
`;
  const anchors = findMexAnchors(content);
  const ownerAt = groundingAnchorEntities(content);
  expect(anchors).toHaveLength(2);
  expect(ownerAt(anchors[0]!.start)).toBeNull();
  expect(ownerAt(anchors[1]!.start)).toBe(ENTITY);
  expect(groundingFailureEntities(content)("function:shared")).toBeNull();
});

it("owns an anchor at the first character of a BOM file-level body", () => {
  const content = `\uFEFF---
mex:
  id: ${ENTITY}
  type: pattern
  status: promoted
  revision: 1
  title: CORS
  grounds_to:
    - node: function:cors
      fingerprint: pending
---
# CORS
[cors](mex://function:cors)
`;
  const [anchor] = findMexAnchors(content);
  expect(content.startsWith("\uFEFF")).toBe(true);
  expect(anchor!.start).toBe(content.indexOf("[cors]") - 1);
  expect(groundingAnchorEntities(content)(anchor!.start)).toBe(ENTITY);
});

it("keeps shared-id occurrence ownership on a BOM file", () => {
  const content = `\uFEFF---
grounds_to:
  - node: function:shared
    fingerprint: pending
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
    fingerprint: pending
-->
## Entity fact
[entity](mex://function:shared)
`;
  const anchors = findMexAnchors(content);
  const ownerAt = groundingAnchorEntities(content);
  expect(anchors).toHaveLength(2);
  expect(ownerAt(anchors[0]!.start)).toBeNull();
  expect(ownerAt(anchors[1]!.start)).toBe(ENTITY);
});

it("still attributes every file-level Wiki anchor to the root entity", () => {
  const content = `---
mex:
  id: ${ENTITY}
  type: pattern
  status: promoted
  revision: 1
  title: CORS
  grounds_to:
    - node: function:cors
      fingerprint: pending
---

# CORS

See [cors](mex://function:cors).
`;
  const [anchor] = findMexAnchors(content);
  expect(groundingAnchorEntities(content)(anchor!.start)).toBe(ENTITY);
  expect(groundingFailureEntities(content)("function:cors")).toBe(ENTITY);
});

it("returns the same owner and title for every occurrence inside one entity body", () => {
  const content = `---
mex:
  id: ${ENTITY}
  type: pattern
  status: promoted
  revision: 1
  title: CORS
  grounds_to:
    - node: function:cors
      fingerprint: pending
---

# CORS

See [first](mex://function:cors) and [second](mex://function:cors).
`;
  const anchors = findMexAnchors(content);
  const ownerAt = groundingAnchorOwner(content);
  expect(anchors).toHaveLength(2);
  expect(ownerAt(anchors[0]!.start)).toEqual({ id: ENTITY, title: "CORS" });
  expect(ownerAt(anchors[1]!.start)).toEqual({ id: ENTITY, title: "CORS" });
  expect(groundingAnchorEntities(content)(anchors[0]!.start)).toBe(ENTITY);
  expect(groundingAnchorEntities(content)(anchors[1]!.start)).toBe(ENTITY);
  expect(groundingEntityTitle(content, ENTITY)).toBe("CORS");
});

it("keeps occurrence ownership when the same node appears twice in one entity and once outside", () => {
  const content = `---
grounds_to:
  - node: function:shared
    fingerprint: pending
---

# Mixed

See [legacy](mex://function:shared).

<!-- mex:entity
id: ${ENTITY}
type: fact
status: promoted
revision: 1
title: Shared fact
grounds_to:
  - node: function:shared
    fingerprint: pending
-->
## Entity fact

See [first](mex://function:shared) and [second](mex://function:shared).
`;
  const anchors = findMexAnchors(content);
  const ownerAt = groundingAnchorOwner(content);
  expect(anchors).toHaveLength(3);
  expect(ownerAt(anchors[0]!.start)).toBeNull();
  expect(ownerAt(anchors[1]!.start)).toEqual({ id: ENTITY, title: "Entity fact" });
  expect(ownerAt(anchors[2]!.start)).toEqual({ id: ENTITY, title: "Entity fact" });
  expect(groundingEntityTitle(content, ENTITY)).toBe("Entity fact");
});

it("owns every BOM occurrence at the mapped file offset and still titles the entity", () => {
  const content = `\uFEFF---
mex:
  id: ${ENTITY}
  type: pattern
  status: promoted
  revision: 1
  title: CORS
  grounds_to:
    - node: function:cors
      fingerprint: pending
---
# CORS
[first](mex://function:cors) [second](mex://function:cors)
`;
  const anchors = findMexAnchors(content);
  const ownerAt = groundingAnchorOwner(content);
  expect(content.startsWith("\uFEFF")).toBe(true);
  expect(anchors).toHaveLength(2);
  expect(anchors[0]!.start).toBe(content.indexOf("[first]") - 1);
  expect(ownerAt(anchors[0]!.start)).toEqual({ id: ENTITY, title: "CORS" });
  expect(ownerAt(anchors[1]!.start)).toEqual({ id: ENTITY, title: "CORS" });
  expect(groundingEntityTitle(content, ENTITY)).toBe("CORS");
});
