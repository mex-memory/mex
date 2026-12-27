import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { rebuildGraph, refreshGraph } from "../maintenance.js";
import { inspectRepoState } from "../status.js";

let scratch: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

/** A checkout whose own path is past Windows' 260-character limit on a working folder. */
function longRoot(): string | undefined {
  scratch = mkdtempSync(join(tmpdir(), "mex-long-root-"));
  vi.stubEnv("MEX_HOME", join(scratch, "home"));
  let root = join(scratch, "checkout");
  while (root.length < 300) root = join(root, "a-folder-name-that-makes-the-root-long");
  try { mkdirSync(root, { recursive: true }); } catch { return undefined; }
  writeFileSync(join(root, "leaf.ts"), "export function leaf() { return 1; }\nexport function caller() { return leaf(); }\n");
  return root;
}

function refusedByThisGit(diagnostics: { code: string }[]): string | undefined {
  if (!diagnostics.some(item => item.code === "GRAPH_REPO_PATH_TOO_LONG")) return undefined;
  let version = "git version unknown";
  try { version = execFileSync("git", ["version"], { encoding: "utf8", windowsHide: true }).trim(); } catch { /* keep the unknown line */ }
  return `${version}: current Git for Windows refuses a checkout past 260 characters even through a junction`;
}

it("reads the Git state of a checkout whose path is past 260 characters", async ({ skip }) => {
  const root = longRoot();
  if (!root) return skip("This platform cannot create a path this long.");
  const observed = await inspectRepoState(root, "2026-11-01T00:00:00.000Z");
  const refused = refusedByThisGit(observed.diagnostics);
  if (refused) return skip(refused);
  expect(observed).toMatchObject({ complete: true, state: { head: null }, diagnostics: [] });
  expect(observed.diagnostics.some(item => item.code === "GRAPH_REPO_PATH_TOO_LONG")).toBe(false);
});

it("builds and refreshes a fresh graph for a checkout whose path is past 260 characters", async ({ skip }) => {
  const root = longRoot();
  if (!root) return skip("This platform cannot create a path this long.");
  const observed = await inspectRepoState(root, "2026-11-01T00:00:00.000Z");
  const refused = refusedByThisGit(observed.diagnostics);
  if (refused) return skip(refused);
  expect(await rebuildGraph(root)).toMatchObject({ filesIndexed: 1, status: { status: "fresh" } });
  appendFileSync(join(root, "leaf.ts"), "export function second() { return leaf(); }\n");
  expect((await refreshGraph(root)).status).toMatchObject({ status: "fresh" });
}, 90_000);
