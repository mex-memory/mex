/**
 * The code map job setup queues (contracts/setup-jobs.md): it builds the graph
 * in the background, says "N of M files" while reading code, and ends with a
 * plain summary. A second run finds the map current.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRecord, type RecordWriter } from "../../record/index.js";
import { projectIdentity, realPath } from "../../record/project.js";
import { listJobs, MAX_SAME_FAILURES, runOneBatch, type JobRow } from "../../record/jobs.js";
import { renderJobs } from "../../record/jobs-command.js";
import "../../record/job-kinds.js";
import { finishWork } from "../../repo-start/finish.js";
import { Rich } from "../../repo-start/rich.js";
import { renderFindings } from "../../repo-start/screen.js";
import { formatStatus, readStatus } from "../../status.js";
import { GRAPH_CORPUS_LIMITS } from "../corpus-policy.js";
import { graphBuildProgress, graphBuildTestHooks } from "../jobs.js";
import { queueGraphBuild } from "../queue.js";
import { withGraphSourceFileLimit } from "../read-discovery.js";
import { readGraphPointer, graphLocation } from "../storage.js";

describe("the code map job", () => {
  let root: string, checkout: string, writer: RecordWriter, projectId: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "mex-graph-build-job-"));
    vi.stubEnv("MEX_HOME", join(root, "home"));
    checkout = join(root, "repo");
    mkdirSync(join(checkout, "src"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: checkout });
    writeFileSync(join(checkout, "src", "a.ts"), "export function a(): number {\n  return 1;\n}\n");
    writeFileSync(join(checkout, "src", "b.ts"), "import { a } from \"./a\";\nexport const b = () => a() + 1;\n");
    writer = openRecord({ projectPath: checkout });
    projectId = writer.checkout(checkout)!.project_id;
  });

  afterAll(() => {
    writer?.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const job = (id: string) => writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as unknown as JobRow;
  const summary = (id: string) => (writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY rowid DESC LIMIT 1").get(id) as { summary: string } | undefined)?.summary;

  it("builds the map in the background and says what it did", async () => {
    const id = queueGraphBuild(writer, projectId, checkout);
    // Queued twice, it's the same job.
    expect(queueGraphBuild(writer, projectId, checkout)).toBe(id);
    await runOneBatch(writer, "test", { only: new Set([id]) });
    expect(job(id).state).toBe("done");
    expect(summary(id)).toMatch(/^Code map built: 2 files, \d+ definitions$/u);
    expect(readGraphPointer(graphLocation(checkout))?.base).toMatch(/^graph-base-/u);
  }, 180_000);

  it("finds the map current the second time", async () => {
    const id = queueGraphBuild(writer, projectId, checkout);
    await runOneBatch(writer, "test", { only: new Set([id]) });
    expect(job(id).state).toBe("done");
    expect(summary(id)).toBe("The code map was already current");
  }, 180_000);

  it("reports progress the way the file index does", () => {
    expect(graphBuildProgress({ phase: "parse", completed: 1200, total: 4500 })).toBe("1,200 of 4,500 files");
    expect(graphBuildProgress({ phase: "resolve" })).toBe("connecting calls and imports");
  });

  it("fails once over the source cap, shows how to fix it, and builds after excluding a folder", async () => {
    const folder = join(root, "large-repo");
    mkdirSync(join(folder, "generated"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: folder });
    writeFileSync(join(folder, "source.ts"), "export const source = true;");
    writeFileSync(join(folder, "generated", "input.ts"), "export const input = true;");
    const record = openRecord({ projectPath: folder });
    const project = record.checkout(folder)!.project_id;
    record.close();
    const id = queueGraphBuild(writer, project, realPath(folder));
    const reason = "Found at least 2 source files. The limit is 1. Add folders to graph.ignore in .mex/config.json.";
    const run = (jobId: string) => withGraphSourceFileLimit(1, () => runOneBatch(writer, "test", { only: new Set([jobId]) }));
    const mode = { color: false, ascii: true, plain: true, width: 70 };

    const { findings } = await withGraphSourceFileLimit(1, () => finishWork({
      writer, projectId: project, jobs: [{ id, kind: "graph-build" }],
      capMs: 15_000, live: false, mode,
    }));
    expect(job(id)).toMatchObject({ state: "failed", failures: 1, batch: 0, reason });
    expect(await run(id)).toBe("idle");
    expect(readGraphPointer(graphLocation(folder))).toBeUndefined();

    const rich = new Rich({ NO_COLOR: "1" }, 78);
    const plain = renderFindings(findings, mode);
    for (const screen of [plain, rich.rows(findings)]) {
      expect(screen.join(" ").replace(/\s+/gu, " ")).toContain(reason);
    }
    const items = listJobs({ all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never }, 1, { projectId: project });
    expect(renderJobs(items, undefined).join("\n")).toContain(reason);
    const status = readStatus({ cwd: folder });
    expect(status.codeMapFailure).toBe(reason);
    expect(formatStatus(status)).toContain(reason);

    mkdirSync(join(folder, ".mex"));
    writeFileSync(join(folder, ".mex", "config.json"), JSON.stringify({ graph: { ignore: ["generated/**"] } }));
    const retry = queueGraphBuild(writer, project, realPath(folder));
    await run(retry);
    expect(job(retry)).toMatchObject({ state: "done", results: 1 });
    expect(readStatus({ cwd: folder }).codeMapFailure).toBeUndefined();

    const published = readGraphPointer(graphLocation(folder));
    expect(published).toBeDefined();
    writeFileSync(join(folder, ".mex", "config.json"), "{}");
    const refresh = queueGraphBuild(writer, project, realPath(folder));
    await run(refresh);
    expect(job(refresh)).toMatchObject({ state: "failed", failures: 1, reason });
    expect(readGraphPointer(graphLocation(folder))).toEqual(published);
  }, 180_000);

  it("keeps a config limit failure across the isolated worker boundary", async () => {
    const previous = process.env.MEX_GRAPH_STORAGE;
    const folder = join(root, "large-config-repo");
    mkdirSync(folder);
    execFileSync("git", ["init", "-q"], { cwd: folder });
    writeFileSync(join(folder, "source.ts"), "export const source = true;");
    writeFileSync(join(folder, "package.json"), " ".repeat(GRAPH_CORPUS_LIMITS.maxConfigFileBytes + 1));
    const project = writer.register(projectIdentity(folder)).id;
    try {
      vi.stubEnv("MEX_GRAPH_STORAGE", "v4");
      const id = queueGraphBuild(writer, project, folder);
      await runOneBatch(writer, "test", { only: new Set([id]) });
      expect(job(id)).toMatchObject({
        state: "failed", failures: 1,
        reason: "A config file exceeds the 2,097,152-byte per-file limit. Add folders to graph.ignore in .mex/config.json.",
      });
      expect(readGraphPointer(graphLocation(folder))).toBeUndefined();
    } finally {
      vi.stubEnv("MEX_GRAPH_STORAGE", previous);
    }
  }, 180_000);

  it("finishes when the worker misses its first startup deadline and the next start works", async () => {
    const previous = process.env.MEX_GRAPH_STORAGE;
    process.env.MEX_GRAPH_STORAGE = "v4";
    const folder = join(root, "retry-repo");
    mkdirSync(join(folder, "src"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: folder });
    writeFileSync(join(folder, "src", "a.ts"), "export const n = 1;\n");
    const project = writer.register(projectIdentity(folder)).id;
    let spawns = 0;
    graphBuildTestHooks.current = { startupTimeoutMs: 1, onSpawn: () => { spawns++; } };
    try {
      const id = queueGraphBuild(writer, project, folder);
      await runOneBatch(writer, "test", { only: new Set([id]) });
      const row = job(id);
      expect(row.state, row.reason ?? summary(id) ?? "no reason recorded").toBe("done");
      expect(spawns).toBe(2);
    } finally {
      graphBuildTestHooks.current = undefined;
      if (previous === undefined) delete process.env.MEX_GRAPH_STORAGE;
      else process.env.MEX_GRAPH_STORAGE = previous;
    }
  }, 180_000);

  it("fails after two startup timeouts and names the reason", async () => {
    const previous = process.env.MEX_GRAPH_STORAGE;
    process.env.MEX_GRAPH_STORAGE = "v4";
    const folder = join(root, "timeout-repo");
    mkdirSync(join(folder, "src"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: folder });
    writeFileSync(join(folder, "src", "a.ts"), "export const n = 1;\n");
    const project = writer.register(projectIdentity(folder)).id;
    const hang = join(folder, "hang-worker.cjs");
    writeFileSync(hang, "setInterval(() => {}, 1000);\n");
    let spawns = 0;
    graphBuildTestHooks.current = {
      entrypoint: hang, startupTimeoutMs: 40, startupRetryTimeoutMs: 40, onSpawn: () => { spawns++; },
    };
    try {
      const id = queueGraphBuild(writer, project, folder);
      for (let batch = 0; batch < MAX_SAME_FAILURES; batch++) await runOneBatch(writer, "test", { only: new Set([id]) });
      const row = job(id);
      const reason = row.reason ?? "no reason recorded";
      expect(row.state, reason).toBe("failed");
      expect(reason).toBe("The graph worker did not become ready before its startup deadline.");
      // Each batch misses twice (the start, then the one retry) before the job counts a failure.
      expect(spawns).toBe(MAX_SAME_FAILURES * 2);
    } finally {
      graphBuildTestHooks.current = undefined;
      if (previous === undefined) delete process.env.MEX_GRAPH_STORAGE;
      else process.env.MEX_GRAPH_STORAGE = previous;
    }
  }, 90_000);
});
