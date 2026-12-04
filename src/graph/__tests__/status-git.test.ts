import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runGraphStatus } from "../cli-status.js";
import { rebuildGraph, refreshGraph, type GraphMaintenanceExecutionOptions } from "../maintenance.js";
import { prepareNativeGraphBuild } from "../native-build.js";
import { readGraphGitProvenance } from "../snapshot.js";
import { inspectGraphStatus, inspectRepoState } from "../status.js";
import { graphLocation, readGraphPointer } from "../storage.js";

const { statusOutput, refOutput } = vi.hoisted(() => ({
  statusOutput: vi.fn<() => Promise<{ stdout: string; stderr: string }>>(),
  refOutput: vi.fn<(args: readonly string[]) => unknown>(),
}));

vi.mock("node:child_process", async importOriginal => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const run = promisify(real.execFile);
  return {
    ...real,
    execFile: Object.assign(real.execFile.bind(null), {
      [promisify.custom]: (file: string, args: readonly string[], options: object) =>
        file === "git" && args.includes("--porcelain=v2") ? statusOutput() : run(file, args, options),
    }),
    spawnSync: (file: string, args: readonly string[], options: object) => {
      const result = file === "git" ? refOutput(args) : undefined;
      return result ?? real.spawnSync(file, args, options);
    },
  };
});

const roots: string[] = [];
const observedAt = "2026-11-01T00:00:00.000Z";
const oid = "a".repeat(40);
const healthy = `# branch.oid ${oid}\n# branch.head main\n`;

function output(stdout: string) {
  return { stdout, stderr: "" };
}

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "mex-status-git-"));
  roots.push(root);
  return root;
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function repository() {
  const root = fixture();
  writeFileSync(join(root, "example.py"), "def answer():\n    return 1\n");
  git(root, "init", "-b", "main");
  git(root, "add", "example.py");
  commit(root, "Initial commit");
  return { root, head: git(root, "rev-parse", "HEAD") };
}

function commit(root: string, message: string) {
  git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-qm", message);
}

afterEach(() => {
  vi.restoreAllMocks();
  statusOutput.mockReset();
  refOutput.mockReset();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.each([
  "",
  "# branch.head main\n",
  `# branch.oid ${oid}\n`,
  `# branch.oid ${oid}\n# branch.head ma`,
  "# branch.oid abc\n# branch.head main\n",
])("retries unusable Git status output %j and reports incomplete", async stdout => {
  statusOutput.mockResolvedValue(output(stdout));
  expect(await inspectRepoState(fixture(), observedAt)).toMatchObject({
    complete: false,
    diagnostics: [expect.objectContaining({ code: "GRAPH_REPO_STATE_UNAVAILABLE" })],
  });
  expect(statusOutput).toHaveBeenCalledTimes(2);
});

it.each([
  ["", null],
  [Object.assign(new Error("Git was killed"), { signal: "SIGTERM" }), null],
  [Object.assign(new Error("Git output was truncated"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }), null],
  ["# branch.oid (initial)\n# branch.head main\n", "initial"],
  [`# branch.oid ${oid}\r\n# branch.head (detached)\r\n`, "detached"],
])("distinguishes recoverable read failures from legitimate null refs", async (first, kind) => {
  if (first instanceof Error) statusOutput.mockRejectedValueOnce(first);
  else statusOutput.mockResolvedValueOnce(output(first));
  statusOutput.mockResolvedValue(output(healthy));
  expect(await inspectRepoState(fixture(), observedAt)).toMatchObject({
    complete: true,
    state: { branch: kind === "detached" ? null : "main", head: kind === "initial" ? null : oid },
  });
  expect(statusOutput).toHaveBeenCalledTimes(kind === null ? 2 : 1);
});

it("discards a successful callback that arrives after a busy thread misses the deadline", async () => {
  const root = fixture();
  let finish!: (value: { stdout: string; stderr: string }) => void;
  statusOutput.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue(output(healthy));
  const observed = inspectRepoState(root, observedAt);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_050);
  // Deliver a successful callback after the deadline has fired.
  await new Promise(resolve => setTimeout(resolve, 0));
  finish(output(`# branch.oid ${oid}\n# branch.head (detached)\n`));
  expect(await observed).toMatchObject({ complete: true, state: { branch: "main", head: oid } });
  expect(statusOutput).toHaveBeenCalledTimes(2);
});

it("treats Git ref errors as unreadable even if Git returns a numeric failure code", () => {
  refOutput.mockReturnValue({ status: 128, stdout: "", stderr: "fatal: could not read HEAD\n" });
  expect(readGraphGitProvenance(fixture())).toMatchObject({ unreadable: true });
  expect(refOutput).toHaveBeenCalledTimes(2);
});

it("starts the timed Git scan only when native maintenance needs the observation", async () => {
  vi.stubEnv("MEX_GRAPH_STORAGE", "v5");
  const { root, head } = repository();
  statusOutput.mockResolvedValue(output(`# branch.oid ${head}\n# branch.head main\n`));
  const capture = await prepareNativeGraphBuild(root, undefined, undefined, true);
  expect(capture).toBeDefined();
  try {
    expect(statusOutput).not.toHaveBeenCalled();
    expect(await capture!.observation.repo()).toMatchObject({ complete: true, state: { branch: "main", head } });
    expect(await capture!.observation.repo()).toMatchObject({ complete: true });
    expect(statusOutput).toHaveBeenCalledTimes(1);
  } finally {
    capture?.dispose();
  }
});

it("publishes an otherwise valid candidate when Git status stays incomplete", async () => {
  vi.stubEnv("MEX_GRAPH_STORAGE", "v4");
  const { root, head } = repository();
  statusOutput.mockRejectedValue(new Error("Git status could not be read"));
  const result = await rebuildGraph(root);
  expect(result).toMatchObject({ state: "succeeded", status: { status: "degraded", indexedHead: head } });
  expect(readGraphPointer(graphLocation(root))).toMatchObject({ head });
  const status = await inspectGraphStatus({ projectRoot: root });
  expect(status.changes.branchChanged).toBe(false);
  expect(status.diagnostics.map(diagnostic => diagnostic.code)).toContain("GRAPH_REPO_STATE_UNAVAILABLE");
  expect(status.diagnostics.map(diagnostic => diagnostic.code)).not.toContain("GRAPH_INDEX_BRANCH_CHANGED");
  expect(status.diagnostics.map(diagnostic => diagnostic.code)).not.toContain("GRAPH_INDEX_HEAD_CHANGED");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await runGraphStatus({ root });
  expect(log).toHaveBeenCalledWith("Repository: Git state unavailable");
});

it("refreshes a published graph when Git status stays incomplete", async () => {
  vi.stubEnv("MEX_GRAPH_STORAGE", "v4");
  const { root, head } = repository();
  statusOutput.mockResolvedValue(output(`# branch.oid ${head}\n# branch.head main\n`));
  await rebuildGraph(root);
  statusOutput.mockRejectedValue(new Error("Git status could not be read"));
  writeFileSync(join(root, "example.py"), "def answer():\n    return 2\n");
  expect(await refreshGraph(root)).toMatchObject({ state: "succeeded", status: { status: "degraded", indexedHead: head } });
});

it.each(["branch", "HEAD"])("refuses a real %s change after candidate validation", async changed => {
  vi.stubEnv("MEX_GRAPH_STORAGE", "v4");
  const { root, head } = repository();
  statusOutput.mockResolvedValue(output(`# branch.oid ${head}\n# branch.head main\n`));
  await rebuildGraph(root);
  const before = readGraphPointer(graphLocation(root));
  await expect(rebuildGraph(root, { __internal: {
    afterCandidateValidated() {
      if (changed === "branch") {
        git(root, "branch", "other");
        git(root, "symbolic-ref", "HEAD", "refs/heads/other");
      } else {
        commit(root, "Move HEAD without changing the corpus");
      }
    },
  } } as GraphMaintenanceExecutionOptions)).rejects.toMatchObject({
    code: "GRAPH_SOURCE_STAGING_FAILED",
    failures: [expect.objectContaining({
      filePath: ".git/HEAD",
      message: "Git branch or HEAD changed during graph construction.",
    })],
  });
  expect(readGraphPointer(graphLocation(root))).toEqual(before);
});
