import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriftIssue, DriftReport, MexConfig } from "../../types.js";

const drift = vi.hoisted(() => ({ runDriftCheck: vi.fn() }));
vi.mock("../../drift/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../drift/index.js")>();
  return { ...actual, runDriftCheck: drift.runDriftCheck };
});
vi.mock("../../cli-tools.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../cli-tools.js")>();
  return { ...actual, isCliAvailable: () => true };
});
vi.mock("../../graph/runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../graph/runtime.js")>();
  return {
    ...actual,
    loadGroundingRuntime: async () => null,
    captureGroundingBaselines: async () => ({ captured: 0, skipped: 0 }),
  };
});

import { runSync } from "../index.js";

const roots: string[] = [];
const ENTITY_ID = "mx_01ARZ3NDEKTSV4RRFFQ69G5FAA";

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

beforeEach(() => {
  drift.runDriftCheck.mockReset();
});

function fixture(): { root: string; config: MexConfig } {
  const root = mkdtempSync(join(tmpdir(), "mex-sync-review-"));
  roots.push(root);
  mkdirSync(join(root, ".mex", "context"), { recursive: true });
  writeFileSync(join(root, ".mex", "ROUTER.md"), "# Router\n");
  writeFileSync(join(root, ".mex", "context", "cors.md"), "# CORS defaults\n");
  writeFileSync(join(root, ".mex", "context", "auth.md"), "# Auth defaults\n");
  return { root, config: { projectRoot: root, scaffoldRoot: join(root, ".mex"), aiTools: ["claude"] } };
}

function report(issues: DriftIssue[], score = issues.length === 0 ? 100 : 80): DriftReport {
  return { score, issues, filesChecked: 2, timestamp: "2026-12-30T00:00:00.000Z" };
}

function entityIssue(file: string, title: string, overrides: Partial<DriftIssue> = {}): DriftIssue {
  return {
    code: "GROUNDING_DRIFT", severity: "warning", file, line: null,
    message: `Grounded node body changed: function:cors; entity: ${ENTITY_ID} "${title}"`,
    verdict: "changed",
    entity: { id: ENTITY_ID, title },
    ...overrides,
  };
}

async function runReview(config: MexConfig, agentOk: boolean, post: DriftIssue[]): Promise<string> {
  const initial = [
    entityIssue(".mex/context/cors.md", "CORS defaults"),
    entityIssue(".mex/context/auth.md", "Auth defaults"),
  ];
  let checks = 0;
  drift.runDriftCheck.mockImplementation(async () => report(++checks === 1 ? initial : post, post.length === 0 ? 100 : 80));
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await runSync(config, {}, {
    ask: async () => "1",
    runAgent: () => agentOk,
    reviewGrounding: false,
  });
  return lines.map((line) => stripVTControlCharacters(line)).join("\n");
}

describe("runSync wiki entity review reporting", () => {
  it("does not treat agent success or vanished flags as semantic clearance", async () => {
    const { config } = fixture();
    const output = await runReview(config, true, []);
    expect(output).toContain("Wiki entity review requires a person");
    expect(output).toContain(`not confirmed, still needs manual review: .mex/context/cors.md ${ENTITY_ID} "CORS defaults"`);
    expect(output).toContain(`not confirmed, still needs manual review: .mex/context/auth.md ${ENTITY_ID} "Auth defaults"`);
    expect(output).toContain("That is not semantic approval of the reviewed claims.");
    expect(output).not.toContain("cleared,");
    expect(output).not.toContain("All issues resolved");
    expect(output).not.toContain("--reason");
  });

  it("does not treat agent failure as completed review or clearance", async () => {
    const { config } = fixture();
    const output = await runReview(config, false, []);
    expect(output).toContain("session failed");
    expect(output).toContain("Wiki entity review did not complete because the agent session failed");
    expect(output).toContain(`not confirmed, still needs manual review: .mex/context/cors.md ${ENTITY_ID}`);
    expect(output).toContain("That is not semantic approval of the reviewed claims.");
    expect(output).not.toContain("All issues resolved");
  });

  it("keeps still-flagged entities identified by file plus id after success", async () => {
    const { config } = fixture();
    const output = await runReview(config, true, [
      entityIssue(".mex/context/cors.md", "CORS defaults"),
    ]);
    expect(output).toContain(`still flagged, not cleared: .mex/context/cors.md ${ENTITY_ID} "CORS defaults" — changed`);
    expect(output).toContain(`not confirmed, still needs manual review: .mex/context/auth.md ${ENTITY_ID} "Auth defaults"`);
    expect(output).not.toContain("All issues resolved");
  });

  it("does not treat missing metadata or an unavailable graph as resolved", async () => {
    const { config } = fixture();
    const metadataGone = await runReview(config, true, [{
      code: "GROUNDING_DRIFT", severity: "warning", file: ".mex/context/cors.md", line: null,
      message: "Grounded node body changed: function:cors", verdict: "changed",
    }]);
    expect(metadataGone).toContain(`not confirmed, still needs manual review: .mex/context/cors.md ${ENTITY_ID}`);
    expect(metadataGone).not.toContain("All issues resolved");

    const graphGone = await runReview(config, true, [{
      code: "GROUNDING_UNVERIFIED", severity: "warning", file: ".mex/context/cors.md", line: null,
      message: "Grounded node cannot be verified: function:cors (graph unavailable)", verdict: "unverified",
    }]);
    expect(graphGone).toContain("an unavailable graph");
    expect(graphGone).toContain(`not confirmed, still needs manual review: .mex/context/cors.md ${ENTITY_ID}`);
    expect(graphGone).not.toContain("All issues resolved");
  });

  it("does not re-invoke the agent when only Wiki entity GONE remains", async () => {
    const { config } = fixture();
    const gone = entityIssue(".mex/context/cors.md", "CORS defaults", {
      code: "GROUNDING_GONE", severity: "error", verdict: "missing",
      message: `Grounded node no longer exists: function:cors; entity: ${ENTITY_ID} "CORS defaults"`,
    });
    let checks = 0;
    drift.runDriftCheck.mockImplementation(async () => report(++checks === 1 ? [gone] : [gone], 80));
    const agents: boolean[] = [];
    const questions: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    await runSync(config, {}, {
      ask: async (question) => { questions.push(question); return "1"; },
      runAgent: () => { agents.push(true); return true; },
      reviewGrounding: false,
    });
    expect(agents).toHaveLength(1);
    expect(questions.some((question) => question.includes("remain"))).toBe(false);
  });

  it("does not re-invoke the agent for review-only leftovers under --warnings or after failure", async () => {
    const { config } = fixture();
    const warning = entityIssue(".mex/context/cors.md", "CORS defaults");
    let checks = 0;
    drift.runDriftCheck.mockImplementation(async () => report(++checks === 1 ? [warning] : [warning], 80));
    const warningAgents: boolean[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    await runSync(config, { includeWarnings: true }, {
      ask: async () => "1",
      runAgent: () => { warningAgents.push(true); return true; },
      reviewGrounding: false,
    });
    expect(warningAgents).toHaveLength(1);

    const gone = entityIssue(".mex/context/auth.md", "Auth defaults", {
      code: "GROUNDING_GONE", severity: "error", verdict: "missing",
      message: `Grounded node no longer exists: function:auth; entity: ${ENTITY_ID} "Auth defaults"`,
    });
    checks = 0;
    drift.runDriftCheck.mockImplementation(async () => report(++checks === 1 ? [gone] : [gone], 80));
    const failedAgents: boolean[] = [];
    const questions: string[] = [];
    await runSync(config, {}, {
      ask: async (question) => { questions.push(question); return "1"; },
      runAgent: () => { failedAgents.push(false); return false; },
      reviewGrounding: false,
    });
    expect(failedAgents).toHaveLength(1);
    expect(questions.some((question) => question.includes("remain"))).toBe(false);
  });
});

describe("runSync outstanding grounding moves", () => {
  it("surfaces an unrepaired entity move with file and entity id instead of a false green", async () => {
    const { config } = fixture();
    drift.runDriftCheck.mockImplementation(async () => report([{
      code: "GROUNDING_MOVED", severity: "info", file: ".mex/context/cors.md", line: null,
      message: `Grounded node moved: function:cors; candidate: function:corsV2; entity: ${ENTITY_ID} "CORS defaults"`,
      verdict: "moved",
      entity: { id: ENTITY_ID, title: "CORS defaults" },
    }], 100));
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    await runSync(config, {}, {
      ask: async () => "3",
      runAgent: () => true,
      reviewGrounding: false,
    });
    const output = lines.map((line) => stripVTControlCharacters(line)).join("\n");
    expect(output).toContain("GROUNDING_MOVED");
    expect(output).toContain(".mex/context/cors.md");
    expect(output).toContain(ENTITY_ID);
    expect(output).toContain("function:cors");
    expect(output).toContain("Grounding moves remain");
    expect(output).not.toContain("No drift detected");
    expect(output).not.toContain("Everything is in sync");
    expect(output).not.toContain("All issues resolved");
  });
});

describe("runSync protected mixed-shape review", () => {
  function mixedShape(file: string, overrides: Partial<DriftIssue> = {}): DriftIssue {
    return {
      code: "GROUNDING_MIXED_SHAPE", severity: "info", file, line: null,
      message: `Groundings are split between a root \`grounds_to\` and \`mex.grounds_to\`; both belong to the file-level entity. Review the split by file and entity id; leave Wiki entity metadata untouched.; entity: ${ENTITY_ID} "CORS defaults"`,
      entity: { id: ENTITY_ID, title: "CORS defaults" },
      ...overrides,
    };
  }

  it("keeps a protected mixed-shape split visible and never sends it to the agent", async () => {
    const { config } = fixture();
    const issue = mixedShape(".mex/context/cors.md");
    drift.runDriftCheck.mockImplementation(async () => report([issue], 99));
    const agents: string[] = [];
    const questions: string[] = [];
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    await runSync(config, {}, {
      ask: async (question) => { questions.push(question); return "1"; },
      runAgent: (_tool, brief) => { agents.push(brief); return true; },
      reviewGrounding: false,
    });
    const output = lines.map((line) => stripVTControlCharacters(line)).join("\n");
    expect(agents).toHaveLength(0);
    expect(questions.some((question) => question.includes("How should we fix") || question.includes("remain"))).toBe(false);
    expect(output).toContain("GROUNDING_MIXED_SHAPE");
    expect(output).toContain(".mex/context/cors.md");
    expect(output).toContain(ENTITY_ID);
    expect(output).toContain("Split grounding stores remain");
    expect(output).not.toContain("No drift detected");
    expect(output).not.toContain("Everything is in sync");
    expect(output).not.toContain("All issues resolved");
    expect(output).not.toContain("keep one entry");
    expect(output).not.toContain("delete the other");
  });

  it("does not retry the agent when only a protected mixed-shape split remains", async () => {
    const { config } = fixture();
    const gone: DriftIssue = {
      code: "GROUNDING_GONE", severity: "error", file: ".mex/context/legacy.md", line: null,
      message: "Grounded node no longer exists: function:legacy", verdict: "missing",
    };
    writeFileSync(join(config.projectRoot, ".mex", "context", "legacy.md"), "# Legacy grounding\n");
    let checks = 0;
    drift.runDriftCheck.mockImplementation(async () => report(
      ++checks === 1 ? [gone, mixedShape(".mex/context/cors.md")] : [mixedShape(".mex/context/cors.md")],
      90,
    ));
    const agents: string[] = [];
    const questions: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    await runSync(config, {}, {
      ask: async (question) => { questions.push(question); return "1"; },
      runAgent: (_tool, brief) => { agents.push(brief); return true; },
      reviewGrounding: false,
    });
    expect(agents).toHaveLength(1);
    expect(agents[0]).toContain("GROUNDING_GONE");
    expect(agents[0]).not.toContain("keep one entry");
    expect(questions.some((question) => question.includes("remain"))).toBe(false);
  });

  it("still repairs an ordinary file when a protected mixed-shape split is also present", async () => {
    const { config } = fixture();
    writeFileSync(join(config.projectRoot, ".mex", "context", "legacy.md"), "# Legacy grounding\n");
    const gone: DriftIssue = {
      code: "GROUNDING_GONE", severity: "error", file: ".mex/context/legacy.md", line: null,
      message: "Grounded node no longer exists: function:legacy", verdict: "missing",
    };
    drift.runDriftCheck.mockImplementation(async () => report([gone, mixedShape(".mex/context/cors.md")], 80));
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    await runSync(config, { dryRun: true }, {
      ask: async () => "1",
      runAgent: () => true,
      reviewGrounding: false,
    });
    const output = lines.map((line) => stripVTControlCharacters(line)).join("\n");
    expect(output).toContain("GROUNDING_MIXED_SHAPE");
    expect(output).toContain(".mex/context/cors.md");
    expect(output).toContain("GROUNDING_GONE");
    expect(output).toContain(".mex/context/legacy.md");
    expect(output).toContain("GROUNDING REPAIR");
    expect(output).toContain("Remove obsolete");
    expect(output).not.toContain("keep one entry");
    expect(output).not.toContain("delete the other");
  });
});
