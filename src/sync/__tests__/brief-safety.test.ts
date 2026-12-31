import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DriftIssue, MexConfig, SyncTarget } from "../../types.js";
import type { GroundingRuntime } from "../../graph/runtime.js";
import { buildCombinedBrief, buildSyncBrief, flaggedWikiEntities } from "../brief-builder.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const ENTITY_ID = "mx_01ARZ3NDEKTSV4RRFFQ69G5FAA";
const RETIRED_CLI = ["--reason", "mex wiki", "wiki reground", "wiki review", "--apply"] as const;

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "mex-brief-safety-"));
  roots.push(root);
  mkdirSync(join(root, ".mex", "context"), { recursive: true });
  writeFileSync(join(root, ".mex", "context", "cors.md"), "# CORS defaults\n");
  writeFileSync(join(root, ".mex", "context", "auth.md"), "# Auth defaults\n");
  writeFileSync(join(root, ".mex", "context", "legacy.md"), "# Legacy grounding\n");
  return root;
}

function entityIssue(file: string, overrides: Partial<DriftIssue> = {}): DriftIssue {
  return {
    code: "GROUNDING_DRIFT", severity: "warning", file, line: null,
    message: "Grounded node body changed: function:cors", verdict: "changed",
    entity: { id: ENTITY_ID, title: "CORS defaults" },
    ...overrides,
  };
}

function expectReviewContract(brief: string): void {
  expect(brief).toContain("complete lists, exclusions, defaults, and negative claims");
  expect(brief).toContain("Adding QUERY falsifies that");
  expect(brief).toContain("every previously named method is still present");
  expect(brief).toContain("Successful agent execution and renewed hashes are not semantic approval");
  expect(brief).toContain("If evidence is incomplete, choose UNSURE");
  expect(brief).toContain("explicit evidence");
  expect(brief).toContain("including constants or helpers outside its one link");
  expect(brief).toContain("Flag missing and ambiguous links for manual review");
  expect(brief).toContain("Leave legacy entity metadata, ids");
  expect(brief).toContain("hashes and flags untouched");
  expect(brief).toContain("Identify each entity by file plus id");
  for (const retired of RETIRED_CLI) expect(brief).not.toContain(retired);
}

async function bothBriefs(targets: SyncTarget[], root: string): Promise<string[]> {
  const briefs = [await buildCombinedBrief(targets, root)];
  if (targets.length === 1) briefs.unshift(await buildSyncBrief(targets[0]!, root));
  return briefs;
}

describe("grounding review briefs", () => {
  it("requires complete-list and negative-claim review before renewing a baseline", async () => {
    const root = fixture();
    const target: SyncTarget = { file: ".mex/context/cors.md", gitDiff: null, issues: [entityIssue(".mex/context/cors.md")] };
    for (const brief of await bothBriefs([target], root)) {
      expectReviewContract(brief);
      expect(brief).toContain(`.mex/context/cors.md ${ENTITY_ID}`);
      expect(brief).toContain("GROUNDING_DRIFT (changed)");
      expect(brief).not.toContain("Update the file to fix these issues");
      expect(brief).not.toContain("Update each file to fix its issues");
      expect(brief).not.toContain("Remove obsolete");
      expect(brief).not.toContain("GROUNDING REPAIR");
    }
  });

  it("keeps GONE and AMBIGUOUS entity links on manual review in both builders", async () => {
    const root = fixture();
    for (const issue of [
      entityIssue(".mex/context/cors.md", {
        code: "GROUNDING_GONE", severity: "error", verdict: "missing",
        message: "Grounded node no longer exists: function:cors",
      }),
      entityIssue(".mex/context/cors.md", {
        code: "GROUNDING_AMBIGUOUS", verdict: "ambiguous",
        message: "Grounded node may have moved: function:cors; candidate: function:corsV2",
      }),
    ]) {
      const target: SyncTarget = { file: ".mex/context/cors.md", gitDiff: null, issues: [issue] };
      for (const brief of await bothBriefs([target], root)) {
        expectReviewContract(brief);
        expect(brief).toContain(issue.verdict === "missing" ? "GROUNDING_GONE (missing)" : "GROUNDING_AMBIGUOUS (ambiguous)");
        expect(brief).toContain("manual review");
        expect(brief).not.toContain("Remove obsolete");
        expect(brief).not.toContain("update grounds_to and any matching inline anchor");
        expect(brief).not.toContain("Fix all of them in one pass");
      }
    }
  });

  it("keeps non-entity repair and explicit acceptance, including mixed files", async () => {
    const root = fixture();
    const nonEntity: DriftIssue = {
      code: "GROUNDING_GONE", severity: "error", file: ".mex/context/legacy.md", line: null,
      message: "Grounded node no longer exists: function:legacy", verdict: "missing",
    };
    const mixed: SyncTarget = {
      file: ".mex/context/cors.md", gitDiff: null,
      issues: [
        entityIssue(".mex/context/cors.md", {
          code: "GROUNDING_GONE", severity: "error", verdict: "missing",
          message: "Grounded node no longer exists: function:cors",
        }),
        { ...nonEntity, file: ".mex/context/cors.md" },
        {
          code: "MISSING_PATH", severity: "error", file: ".mex/context/cors.md", line: 1,
          message: "Referenced path does not exist: src/missing.ts",
          claim: { kind: "path", value: "src/missing.ts", source: ".mex/context/cors.md", line: 1, section: null, negated: false },
        },
      ],
    };
    for (const brief of await bothBriefs([mixed], root)) {
      expectReviewContract(brief);
      expect(brief).toContain("GROUNDING REPAIR");
      expect(brief).toContain("user explicitly accepts that entry");
      expect(brief).toContain("Remove obsolete");
      expect(brief).toContain("Apply this only to a link that names no Wiki entity");
      expect(brief).toContain("Repair only issues that do not belong to a Wiki entity");
      expect(brief).toContain("Leave Wiki entity metadata, ids, hashes, flags and links untouched");
      expect(brief).toContain("ordinary drift issues to repair and Wiki entity grounding issues that need review");
      expect(brief).toContain("referenced path in an ordinary issue");
      expect(brief).not.toContain("Fix all of them in one pass");
      expect(brief).not.toContain("Update the file to fix these issues");
      expect(brief).not.toContain("Update each file to fix its issues");
    }

    const combined = await buildCombinedBrief([
      mixed,
      { file: ".mex/context/legacy.md", gitDiff: null, issues: [nonEntity] },
    ], root);
    expectReviewContract(combined);
    expect(combined).toContain("GROUNDING REPAIR");
    expect(combined).toContain(".mex/context/legacy.md");
    expect(combined).toContain("Repair only issues that do not belong to a Wiki entity");
    expect(combined).not.toContain("Fix all of them in one pass");
  });

  it("keeps path guidance off review-only and mixed files without ordinary path issues", async () => {
    const root = fixture();
    const review: SyncTarget = { file: ".mex/context/cors.md", gitDiff: null, issues: [entityIssue(".mex/context/cors.md")] };
    for (const brief of await bothBriefs([review], root)) {
      expectReviewContract(brief);
      expect(brief).not.toContain("referenced path");
    }
    const mixedNoPath: SyncTarget = {
      file: ".mex/context/cors.md", gitDiff: null,
      issues: [
        entityIssue(".mex/context/cors.md"),
        {
          code: "GROUNDING_GONE", severity: "error", file: ".mex/context/cors.md", line: null,
          message: "Grounded node no longer exists: function:legacy", verdict: "missing",
        },
      ],
    };
    for (const brief of await bothBriefs([mixedNoPath], root)) {
      expect(brief).toContain("Repair only issues that do not belong to a Wiki entity");
      expect(brief).not.toContain("Fix all of them in one pass");
      expect(brief).not.toContain("referenced path");
    }
  });

  it("parses candidate ids before an entity suffix and withholds mismatched old evidence", async () => {
    const root = fixture();
    const oldBody = "function cors() { return 1; }";
    const newBody = "function corsV2() { return 2; }";
    const bodyHash = createHash("sha256").update(oldBody.replace(/\s+/g, " ").trim()).digest("hex");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "cors.ts"), `${newBody}\n`);
    writeFileSync(join(root, ".mex", "context", "cors.md"),
      `---\ngrounds_to:\n  - node: function:cors\n    fingerprint: pending\n    bodyHash: ${bodyHash}\n---\n# CORS defaults\n`);
    const config: MexConfig = { projectRoot: root, scaffoldRoot: join(root, ".mex"), aiTools: [] };
    const runtime = {
      reconciler: {
        getGroundedSource: () => ({
          scaffoldFile: ".mex/context/cors.md", nodeId: "function:cors",
          source: oldBody, bodyHash, fingerprint: "pending",
        }),
      },
      graph: {
        getNode: (id: string) => id === "function:corsV2"
          ? { id, filePath: "src/cors.ts", startLine: 1, endLine: 1 }
          : null,
      },
    } as unknown as GroundingRuntime;
    const issue: DriftIssue = {
      code: "GROUNDING_AMBIGUOUS", severity: "warning", file: ".mex/context/cors.md", line: null,
      message: `Grounded node may have moved: function:cors; candidate: function:corsV2; entity: ${ENTITY_ID} "CORS defaults"`,
      verdict: "ambiguous",
      entity: { id: ENTITY_ID, title: "CORS defaults" },
    };
    const brief = await buildCombinedBrief(
      [{ file: ".mex/context/cors.md", gitDiff: null, issues: [issue] }],
      root,
      { config, runtime },
    );
    expect(brief).toContain("Node: function:cors (candidate: function:corsV2)");
    expect(brief).not.toContain("(candidate: function:corsV2;)");
    expect(brief).toContain(oldBody);
    expect(brief).toContain(newBody);

    const mismatched = {
      ...runtime,
      reconciler: {
        getGroundedSource: () => ({
          scaffoldFile: ".mex/context/cors.md", nodeId: "function:cors",
          source: "stale unrelated body", bodyHash, fingerprint: "pending",
        }),
      },
    } as unknown as GroundingRuntime;
    const withheld = await buildCombinedBrief(
      [{ file: ".mex/context/cors.md", gitDiff: null, issues: [issue] }],
      root,
      { config, runtime: mismatched },
    );
    expect(withheld).not.toContain("stale unrelated body");
    expect(withheld).not.toContain("Grounded node scope");
  });

  it("identifies duplicate ids by file plus id in both builders", async () => {
    const root = fixture();
    const cors: SyncTarget = { file: ".mex/context/cors.md", gitDiff: null, issues: [entityIssue(".mex/context/cors.md")] };
    const auth: SyncTarget = {
      file: ".mex/context/auth.md", gitDiff: null,
      issues: [entityIssue(".mex/context/auth.md", { entity: { id: ENTITY_ID, title: "Auth defaults" }, message: "Grounded node body changed: function:auth" })],
    };
    expect(flaggedWikiEntities([cors, auth])).toEqual([
      expect.objectContaining({ file: ".mex/context/cors.md", id: ENTITY_ID, title: "CORS defaults" }),
      expect.objectContaining({ file: ".mex/context/auth.md", id: ENTITY_ID, title: "Auth defaults" }),
    ]);
    const combined = await buildCombinedBrief([cors, auth], root);
    expectReviewContract(combined);
    expect(combined).toContain(`.mex/context/cors.md ${ENTITY_ID} "CORS defaults"`);
    expect(combined).toContain(`.mex/context/auth.md ${ENTITY_ID} "Auth defaults"`);
    expect(combined).not.toContain("Fix all of them in one pass");
    for (const brief of await bothBriefs([cors], root)) {
      expect(brief).toContain(`.mex/context/cors.md ${ENTITY_ID}`);
    }
  });

  it("keeps a protected mixed-shape split on manual review and never copies a consolidation instruction", async () => {
    const root = fixture();
    const mixed: DriftIssue = {
      code: "GROUNDING_MIXED_SHAPE", severity: "info", file: ".mex/context/cors.md", line: null,
      message: "Groundings are split between a root `grounds_to` and `mex.grounds_to`; both are checked. " +
        "Review both sets of links and keep one entry per node under `mex.grounds_to`.",
      entity: { id: ENTITY_ID, title: "CORS defaults" },
    };
    const conflict: DriftIssue = {
      ...mixed,
      severity: "warning",
      message: "Root `grounds_to` and `mex.grounds_to` ground the same node differently: function:cors. " +
        "The `mex.grounds_to` entry is checked; keep the right one and delete the other.",
    };
    for (const issue of [mixed, conflict]) {
      const target: SyncTarget = { file: ".mex/context/cors.md", gitDiff: null, issues: [issue] };
      for (const brief of await bothBriefs([target], root)) {
        expectReviewContract(brief);
        expect(brief).toContain(`.mex/context/cors.md ${ENTITY_ID}`);
        expect(brief).toContain("GROUNDING_MIXED_SHAPE");
        expect(brief).toContain("Manual review required");
        expect(brief).toContain("Leave Wiki entity metadata, ids, hashes, flags and links untouched");
        expect(brief).not.toContain("keep one entry per node");
        expect(brief).not.toContain("delete the other");
        expect(brief).not.toContain("keep the right one");
        expect(brief).not.toContain("Fix all of them in one pass");
        expect(brief).not.toContain("Update the file to fix these issues");
        expect(brief).not.toContain("GROUNDING REPAIR");
      }
    }
  });

  it("still repairs ordinary issues beside a protected mixed-shape split", async () => {
    const root = fixture();
    const target: SyncTarget = {
      file: ".mex/context/cors.md", gitDiff: null,
      issues: [
        {
          code: "GROUNDING_MIXED_SHAPE", severity: "info", file: ".mex/context/cors.md", line: null,
          message: "Groundings are split between a root `grounds_to` and `mex.grounds_to`; both are checked. " +
            "Review both sets of links and keep one entry per node under `mex.grounds_to`.",
          entity: { id: ENTITY_ID, title: "CORS defaults" },
        },
        {
          code: "MISSING_PATH", severity: "error", file: ".mex/context/cors.md", line: 1,
          message: "Referenced path does not exist: src/missing.ts",
          claim: { kind: "path", value: "src/missing.ts", source: ".mex/context/cors.md", line: 1, section: null, negated: false },
        },
        {
          code: "GROUNDING_GONE", severity: "error", file: ".mex/context/cors.md", line: null,
          message: "Grounded node no longer exists: function:legacy", verdict: "missing",
        },
      ],
    };
    for (const brief of await bothBriefs([target], root)) {
      expectReviewContract(brief);
      expect(brief).toContain("GROUNDING REPAIR");
      expect(brief).toContain("Remove obsolete");
      expect(brief).toContain("Repair only issues that do not belong to a Wiki entity");
      expect(brief).toContain("referenced path in an ordinary issue");
      expect(brief).toContain("Manual review required");
      expect(brief).not.toContain("keep one entry per node");
      expect(brief).not.toContain("delete the other");
      expect(brief).not.toContain("Fix all of them in one pass");
    }
  });

  it("still consolidates an unowned mixed-shape split on an ordinary file", async () => {
    const root = fixture();
    const target: SyncTarget = {
      file: ".mex/context/legacy.md", gitDiff: null,
      issues: [{
        code: "GROUNDING_MIXED_SHAPE", severity: "info", file: ".mex/context/legacy.md", line: null,
        message: "Groundings are split between a root `grounds_to` and `mex.grounds_to`; both are checked. " +
          "Review both sets of links and keep one entry per node under `mex.grounds_to`.",
      }],
    };
    const [single, combined] = await bothBriefs([target], root);
    for (const brief of [single, combined]) {
      expect(brief).toContain("keep one entry per node under `mex.grounds_to`");
      expect(brief).toContain("GROUNDING REPAIR");
      expect(brief).toContain("drift issues that need fixing");
    }
    expect(single).toContain("Update the file to fix these issues");
    expect(combined).toContain("Fix all of them in one pass");
  });
});
