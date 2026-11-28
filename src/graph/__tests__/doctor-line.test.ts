import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { GraphStatus } from "../../team/contracts/graph.js";
import { codeMapLine, readCodeMapLine } from "../doctor-line.js";
import { rebuildGraph } from "../maintenance.js";
import { graphEngineBinary } from "../native-engine.js";

let scratch: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  scratch = undefined;
});

const NOW = "2026-11-01T00:00:00.000Z";
function status(overrides: Partial<GraphStatus> = {}): GraphStatus {
  return {
    status: "fresh", observedAt: NOW,
    currentRepo: { branch: "main", head: null, dirty: false, observedAt: NOW },
    lastSuccessfulIndexAt: NOW, indexedAt: NOW, indexedBranch: "main", indexedHead: null,
    schemaVersion: 5, extractorVersion: "test", grammarVersion: "test", engineRuntime: "native",
    parseHealth: { total: 2, ok: 2, partial: 0, failed: 0, failedPaths: [], failedPathsTruncated: false },
    changes: {
      total: 0, added: [], modified: [], deleted: [], truncated: false,
      branchChanged: false, manifestChanged: false, configChanged: false, grammarChanged: false,
    },
    diagnostics: [],
    ...overrides,
  };
}

it.each<[string, GraphStatus | undefined, boolean, string, string]>([
  ["a fresh map", status(), false, "fresh", "built and fresh"],
  ["a running build", undefined, true, "building", "building in the background (mex jobs)"],
  ["a stale map", status({
    status: "stale", changes: { ...status().changes, total: 3 },
    diagnostics: [{ code: "GRAPH_SOURCE_CORPUS_MISMATCH", severity: "warning", message: "changed", remediation: [{ label: "Refresh graph", command: "mex graph refresh" }] }],
  }), false, "stale", "stale: 3 changes since the last build · mex graph refresh"],
  ["a Node fallback", status({
    engineRuntime: "node",
    engineFallback: { languages: ["python"], files: 0, fallbackFiles: 2, fellBack: "no mex-graph binary was found" },
  }), false, "degraded", "degraded: Node fallback: no mex-graph binary was found"],
  ["a degraded inspection", status({
    status: "degraded",
    diagnostics: [
      { code: "GRAPH_REPO_PATH_TOO_LONG", severity: "info", message: "a note" },
      { code: "GRAPH_REPO_INSPECTION_INCOMPLETE", severity: "warning", message: "Git state could not be read." },
    ],
  }), false, "degraded", "degraded: Git state could not be read."],
  ["a missing map", status({ status: "missing", indexedAt: null }), false, "missing", "missing: run mex graph to build it"],
  ["a corrupt map", status({ status: "corrupt" }), false, "broken", "failed its integrity check: run mex graph rebuild"],
])("says one line for %s", (_name, input, building, state, detail) => {
  expect(codeMapLine(input, building)).toEqual({ state, detail });
});

it("reads a checkout's map without building it: missing, then fresh, then stale", async () => {
  scratch = mkdtempSync(join(tmpdir(), "mex-doctor-line-"));
  const root = mkdtempSync(join(scratch, "repo-"));
  vi.stubEnv("MEX_HOME", join(scratch, "home"));
  writeFileSync(join(root, "leaf.ts"), "export function leaf() { return 1; }\n");
  expect(await readCodeMapLine(root, false)).toEqual({ state: "missing", detail: "missing: run mex graph to build it" });
  await rebuildGraph(root);
  expect(await readCodeMapLine(root, false)).toEqual(graphEngineBinary()
    ? { state: "fresh", detail: "built and fresh" }
    : { state: "degraded", detail: "degraded: Node fallback: no mex-graph binary was found" });
  appendFileSync(join(root, "leaf.ts"), "export function second() { return leaf(); }\n");
  expect(await readCodeMapLine(root, false)).toMatchObject({ state: "stale", detail: expect.stringMatching(/^stale: 1 change since the last build/u) });
}, 90_000);
