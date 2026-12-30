import { afterEach, describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findAdoptionGaps, wikiInUse } from "../adoption-gaps.js";
import { inventoryScaffold } from "../inventory.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function adopted(name: string, type: string, id: string): string {
  return `---\nname: ${name}\nmex:\n  id: ${id}\n  type: ${type}\n  status: promoted\n`
    + `  revision: 1\n  title: ${name}\n---\n\n# ${name}\n\nProse.\n`;
}

const ADOPTED_ARCHITECTURE = adopted("architecture", "architecture", "mx_01K4FAM7W8N9R3T5Y6Q2ZBCHJD");

const front = (name: string, keys = "") => `---\nname: ${name}\ndescription: "x"\n${keys}last_updated: 2026-09-21\n---\n\n`;

function scaffoldOf(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "mex-adoption-gaps-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  }
  return root;
}

function gapsOf(root: string) {
  return findAdoptionGaps(inventoryScaffold({ scaffoldRoot: root }));
}

describe("knowledge files outside the Wiki (#227)", () => {
  it("reports nothing for a scaffold that has never been migrated", () => {
    const root = scaffoldOf({
      "context/routing.md": front("routing") + "# Routing\n\nProse.\n",
      "patterns/add-route.md": front("add-route") + "# Add a route\n\nSteps.\n",
    });
    const inventory = inventoryScaffold({ scaffoldRoot: root });
    expect(wikiInUse(inventory)).toBe(false);
    expect(findAdoptionGaps(inventory)).toEqual([]);
  });

  it("reports a pattern added after migration, with the entities migration would create", () => {
    const root = scaffoldOf({
      "context/architecture.md": ADOPTED_ARCHITECTURE,
      "patterns/add-route.md": front("add-route") + "# Add a route\n\nSteps.\n",
    });
    expect(gapsOf(root)).toEqual([{
      file: "patterns/add-route.md",
      kind: "not-adopted",
      message: "patterns/add-route.md has no Wiki entry. Legacy classification found 1 entity (pattern).",
    }]);
  });

  it("reports a domain context file that declares no type, and one whose declaration migration refuses", () => {
    const root = scaffoldOf({
      "context/architecture.md": ADOPTED_ARCHITECTURE,
      "context/routing.md": front("routing") + "# Routing\n\nProse.\n",
      "context/payouts.md": front("payouts", "type: requirement\n") + "# Payouts\n\nProse.\n",
    });
    expect(gapsOf(root)).toEqual([
      { file: "context/payouts.md", kind: "invalid-declaration", message: expect.stringContaining("Spec-family") },
      { file: "context/routing.md", kind: "untyped", message: expect.stringContaining("declares no `type`") },
    ]);
  });

  it("does not report untyped files outside `context/`, where nothing says they are knowledge", () => {
    const root = scaffoldOf({
      "context/architecture.md": ADOPTED_ARCHITECTURE,
      "context/nested/deeper.md": front("deeper") + "# Deeper\n\nProse.\n",
      "notes/scratch.md": front("scratch") + "# Scratch\n\nProse.\n",
    });
    expect(gapsOf(root)).toEqual([]);
  });

  it("never reports navigation, generated or Team-owned files", () => {
    const root = scaffoldOf({
      "context/architecture.md": ADOPTED_ARCHITECTURE,
      "ROUTER.md": front("router") + "# Router\n\nProse.\n",
      "patterns/INDEX.md": front("index") + "# Pattern Index\n\nProse.\n",
      "patterns/README.md": front("readme") + "# Patterns\n\nProse.\n",
      "relays/relay_01.md": front("relay", "type: relay\n") + "# Relay\n\nProse.\n",
    });
    expect(gapsOf(root)).toEqual([]);
  });

  it("ignores files that now carry entity metadata while still reporting untyped files", () => {
    const root = scaffoldOf({
      "context/architecture.md": ADOPTED_ARCHITECTURE,
      "context/stack.md": front("stack") + "# Stack\n\n## Core\n\n- TypeScript\n",
      "context/routing.md": front("routing") + "# Routing\n\nProse.\n",
      "patterns/add-route.md": front("add-route") + "# Add a route\n\nSteps.\n",
    });
    expect(gapsOf(root).map((gap) => [gap.file, gap.kind])).toEqual([
      ["context/routing.md", "untyped"],
      ["context/stack.md", "not-adopted"],
      ["patterns/add-route.md", "not-adopted"],
    ]);
    writeFileSync(join(root, "context/stack.md"), adopted("stack", "architecture", "mx_01ARZ3NDEKTSV4RRFFQ69G5FAV"));
    writeFileSync(join(root, "patterns/add-route.md"), adopted("add-route", "pattern", "mx_01ARZ3NDEKTSV4RRFFQ69G5FAW"));
    expect(gapsOf(root).map((gap) => [gap.file, gap.kind])).toEqual([["context/routing.md", "untyped"]]);
  });

  it("distinguishes a declared type from an existing entity", () => {
    const root = scaffoldOf({
      "context/architecture.md": ADOPTED_ARCHITECTURE,
      "context/routing.md": front("routing", "type: component\n") + "# Routing\n\nProse.\n",
    });
    expect(gapsOf(root).map((gap) => gap.kind)).toEqual(["not-adopted"]);
    writeFileSync(join(root, "context/routing.md"), adopted("routing", "component", "mx_01ARZ3NDEKTSV4RRFFQ69G5FAV"));
    expect(gapsOf(root)).toEqual([]);
  });

  it("reports the count and distinct types of the missing decision log entities", () => {
    const root = scaffoldOf({
      "context/architecture.md": ADOPTED_ARCHITECTURE,
      "context/decisions.md": front("decisions") + "# Decisions\n\n## Log\n\n"
        + "### First\n\n**Decision:** keep the original.\n\n### Second\n\n**Decision:** log retries.\n",
    });
    expect(gapsOf(root)).toEqual([{
      file: "context/decisions.md",
      kind: "not-adopted",
      message: expect.stringContaining("3 entities (architecture, decision)"),
    }]);
  });
});
