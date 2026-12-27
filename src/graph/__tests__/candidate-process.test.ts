import { currentGraphPath, graphLocation, graphTemporary } from "../storage.js";
import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { boundedCandidateMessage, graphCandidateRequest } from "../candidate-protocol.js";
import { createGraphCandidateProgressSender } from "../candidate-progress.js";
import { GRAPH_CANDIDATE_DIAGNOSTIC_BYTES, GraphCandidateProcessError, graphWorkerJobReason, runGraphCandidateProcess } from "../candidate-process.js";
import { GRAPH_CORPUS_LIMITS } from "../corpus-policy.js";
import { createGraphEngine } from "../engine-impl.js";
import { rebuildGraph, refreshGraph, type GraphMaintenanceExecutionOptions } from "../maintenance.js";
import { GRAPH_ENGINE_ENV, GRAPH_ENGINE_LANGUAGES_ENV, graphEngineBinary } from "../native-engine.js";
import { openSqlite } from "../db/sqlite.js";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const roots: string[] = [];
beforeEach(() => {
  vi.stubEnv("MEX_GRAPH_STORAGE", "v4");
  vi.stubEnv(GRAPH_ENGINE_LANGUAGES_ENV, "javascript,typescript");
});
afterEach(() => vi.unstubAllEnvs());
const children = new Set<ChildProcess>();
const orphanWorkspaces: string[] = [];
let bundleDir: string;
let realEntry: string;
let busyEntry: string;
let crashEntry: string;
let lateEntry: string;
let disconnectedEntry: string;
let parentEntry: string;
let startupCrashEntry: string;
let noReadyEntry: string;
let malformedEntry: string;
let diagnosticEntry: string;
let heapLimitEntry: string;
let reportedHeapTextEntry: string;

function root(): string {
  const path = mkdtempSync(join(tmpdir(), "mex-candidate-process-test-"));
  roots.push(path);
  mkdirSync(join(path, ".mex"));
  writeFileSync(join(path, "service.py"), "def service():\n    return 1\n");
  return path;
}

async function bundle(name: string, source: string): Promise<string> {
  const outfile = join(bundleDir, `${name}.mjs`);
  await build({
    stdin: { contents: source, resolveDir: repository, sourcefile: `${name}.ts`, loader: "ts" },
    outfile, bundle: true, platform: "node", format: "esm", target: "node22", packages: "external", logLevel: "silent",
  });
  return outfile;
}

beforeAll(async () => {
  // Resolve the same external dependencies as the build from an owned directory.
  bundleDir = mkdtempSync(join(tmpdir(), "mex-candidate-tests-"));
  symlinkSync(join(repository, "node_modules"), join(bundleDir, "node_modules"),
    process.platform === "win32" ? "junction" : "dir");
  cpSync(join(repository, "src/graph/schema.sql"), join(bundleDir, "schema.sql"));
  cpSync(join(repository, "src/graph/wasm"), join(bundleDir, "wasm"), { recursive: true });
  realEntry = await bundle("real", 'import "./src/graph/candidate-entry.ts";');
  const prefix = `
    import { startGraphCandidateWatchdog } from "./src/graph/candidate-watchdog.ts";
    import { mkdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { DatabaseSync } from "node:sqlite";
    await startGraphCandidateWatchdog();
    process.once("message", (request) => {
      const spool = join(request.workspace, "spool");
      mkdirSync(spool);
      writeFileSync(join(spool, "source"), "private temporary source");
  `;
  const suffix = '}); process.send({ type: "ready" });';
  busyEntry = await bundle("busy", prefix + `
    process.on("SIGTERM", () => {});
    process.send({ type: "progress", progress: { phase: "parse", completed: 1, total: 2 } });
    for (;;) Math.sqrt(Math.random());
  ` + suffix);
  crashEntry = await bundle("crash", prefix + `
    const db = new DatabaseSync(request.candidatePath);
    db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; CREATE TABLE candidate_crash (value TEXT); INSERT INTO candidate_crash VALUES ('unpublished');");
    process.kill(process.pid, "SIGKILL");
  ` + suffix);
  lateEntry = await bundle("late", prefix + `
    process.on("SIGTERM", () => {});
    process.send({ type: "progress", progress: { phase: "parse", completed: 1, total: 1 } });
    process.send({ type: "complete", result: { filesIndexed: 1, nodesCreated: 1, edgesCreated: 0, durationMs: 1 } });
    for (;;) Math.sqrt(Math.random());
  ` + suffix);
  disconnectedEntry = await bundle("disconnected", prefix + `
    process.on("SIGTERM", () => {});
    process.send({ type: "progress", progress: { phase: "parse", completed: 1, total: 2 } });
    process.disconnect();
    setImmediate(() => { for (;;) Math.sqrt(Math.random()); });
  ` + suffix);
  parentEntry = await bundle("parent", `
    import { runGraphCandidateProcess } from "./src/graph/candidate-process.ts";
    await runGraphCandidateProcess({
      projectRoot: process.argv[2], candidatePath: process.argv[3], operation: "rebuild",
      onProgress: () => process.send({ type: "busy" }),
      __internal: { entrypoint: process.argv[4], onSpawn: (pid, workspace) => process.send({ type: "spawned", pid, workspace }) },
    });
  `);
  startupCrashEntry = await bundle("startup-crash", `
    process.stderr.write("Error: missing private runtime dependency\\n");
    process.exit(7);
  `);
  noReadyEntry = await bundle("no-ready", 'setInterval(() => {}, 1000);');
  malformedEntry = await bundle("malformed", 'process.send({ type: "progress", progress: { phase: "parse", source: "private" } }); setInterval(() => {}, 1000);');
  diagnosticEntry = await bundle("diagnostic", prefix + `
    process.send({ type: "progress", progress: { phase: "parse", completed: 1, total: 2 } });
    process.stderr.write("\\x1b[31mPRIVATE_START\\x1b[0m\\x1b]0;INJECTED_TITLE\\x07\\n" + "x".repeat(256 * 1024) + "\\nPRIVATE_END\\n", () => {
      process.send({ type: "failed", category: "failed" });
    });
  ` + suffix);
  heapLimitEntry = await bundle("heap-limit", prefix + `
    process.send({ type: "progress", progress: { phase: "parse", completed: 1, total: 2 } });
    process.stderr.write("x".repeat(10 * 1024) + "\\nFATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\\n" + "y".repeat(10 * 1024), () => process.exit(134));
  ` + suffix);
  reportedHeapTextEntry = await bundle("reported-heap-text", prefix + `
    process.stderr.write("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\\n", () => process.send({ type: "failed", category: "failed" }));
  ` + suffix);
}, 30_000);

afterEach(() => {
  for (const child of children) child.kill("SIGKILL");
  children.clear();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
afterAll(async () => {
  if (bundleDir) {
    const dependencies = join(bundleDir, "node_modules");
    if (existsSync(dependencies)) unlinkSync(dependencies);
    rmSync(bundleDir, { recursive: true, force: true });
  }
  // A terminated Windows worker can still hold its working directory during
  // teardown. Give the OS time to release it outside the exit assertion.
  for (const workspace of orphanWorkspaces) {
    await rm(workspace, { recursive: true, force: true, maxRetries: 3 });
  }
});

function hash(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
function artifacts(path: string): string[] {
  return readdirSync(graphLocation(path).directory).filter((name) => name.startsWith("graph-tmp-") || name === "graph.lock");
}
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}
async function baseline(path: string): Promise<string> {
  const engine = createGraphEngine({ rootDir: path });
  try { await engine.build(); } finally { engine.close(); }
  return currentGraphPath(path);
}
/**
 * Give a refresh something to publish. A refresh with nothing to publish
 * returns before any candidate exists (issue #209), and these tests exercise
 * the candidate process itself.
 */
function pendingChange(path: string): void {
  writeFileSync(join(path, "service.py"), "def service():\n    return 2\n");
}
function isolated(entrypoint: string, extra: Record<string, unknown> = {}): GraphMaintenanceExecutionOptions {
  return { candidateExecution: "process", __internal: { candidateProcess: { entrypoint, ...extra } } } as GraphMaintenanceExecutionOptions;
}

describe("isolated graph candidate construction", () => {
  it.skipIf(!graphEngineBinary())("publishes a mixed Rust engine stage job through the isolated worker", async () => {
    const path = root();
    writeFileSync(join(path, "caller.py"), "from service import service\n\ndef caller():\n    return service()\n");
    writeFileSync(join(path, "service.ts"), "export function invoke(): number { return 2; }\n");
    writeFileSync(join(path, "caller.jsx"), 'import { invoke } from "./service.js";\nexport function caller() { return invoke(); }\n');
    const saved = [process.env[GRAPH_ENGINE_ENV], process.env[GRAPH_ENGINE_LANGUAGES_ENV]] as const;
    // The bundled worker runs outside the checkout, so it is pointed at the engine.
    process.env[GRAPH_ENGINE_ENV] = graphEngineBinary()!;
    process.env[GRAPH_ENGINE_LANGUAGES_ENV] = "python,typescript,javascript";
    try {
      const built = await rebuildGraph(path, isolated(realEntry));
      expect(built.state).toBe("succeeded");
      expect(built.status.status).toBe("fresh");
      expect(built.engine).toMatchObject({ languages: ["javascript", "python", "typescript"], files: 4, fallbackFiles: 0 });
      const db = openSqlite(currentGraphPath(path), { readOnly: true });
      try {
        expect(db.prepare(`
          SELECT e.resolution_method FROM edges e JOIN nodes s ON s.id = e.source
          WHERE s.file_path = 'caller.jsx' AND e.kind = 'calls'
        `).all()).toEqual([{ resolution_method: "engine-ecmascript" }]);
      } finally {
        db.close();
      }
    } finally {
      for (const [key, value] of [[GRAPH_ENGINE_ENV, saved[0]], [GRAPH_ENGINE_LANGUAGES_ENV, saved[1]]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("builds and refreshes a real candidate with numeric progress and a closed, valid published database", async () => {
    const path = root();
    const progress: string[] = [];
    const built = await rebuildGraph(path, { ...isolated(realEntry), onProgress: (value) => progress.push(value.phase) });
    expect(built.state).toBe("succeeded");
    expect(built.status.status).toBe("fresh");
    expect(progress).toContain("parse");
    expect(progress).toContain("resolve");
    writeFileSync(join(path, "service.py"), "def service():\n    return 2\n\ndef next_service():\n    return service()\n");
    const refreshed = await refreshGraph(path, isolated(realEntry));
    expect(refreshed.filesIndexed).toBe(1);
    expect(refreshed.status.status).toBe("fresh");
    const db = openSqlite(currentGraphPath(path), { readOnly: true });
    try {
      expect(db.prepare("PRAGMA quick_check").get()).toMatchObject({ quick_check: "ok" });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(db.prepare("SELECT name FROM nodes WHERE name = 'next_service'").all()).toHaveLength(1);
    } finally { db.close(); }
    expect(artifacts(path)).toEqual([]);
  });

  it("publishes rebuild and refresh candidates with an oversized-file gap and cleans their child workspaces", async () => {
    const path = root();
    const filler = `# ${"x".repeat(120)}\n`;
    writeFileSync(join(path, "generated.py"), "def oversized():\n    return True\n"
      + filler.repeat(Math.ceil(GRAPH_CORPUS_LIMITS.maxSourceFileBytes / filler.length) + 1));
    const spawned: Array<{ pid: number; workspace: string }> = [];
    const options = isolated(realEntry, {
      onSpawn: (pid: number, workspace: string) => { spawned.push({ pid, workspace }); },
    });

    for (const operation of ["rebuild", "refresh"] as const) {
      if (operation === "refresh") {
        writeFileSync(join(path, "service.py"), "def service():\n    return 2\n\ndef next_service():\n    return service()\n");
      }
      const result = await (operation === "rebuild" ? rebuildGraph : refreshGraph)(path, options);
      expect(result.state).toBe("succeeded");
      expect(result.filesIndexed).toBe(1);
      expect(result.skipped).toEqual([expect.objectContaining({
        filePath: "generated.py", reason: "corpus-limit", limit: "maxSourceFileBytes",
      })]);
      expect(result.status.changes.total).toBe(0);
      expect(result.status.diagnostics).toContainEqual(expect.objectContaining({
        code: "GRAPH_SOURCE_FILE_SKIPPED", path: "generated.py",
      }));
      const db = openSqlite(currentGraphPath(path), { readOnly: true });
      try {
        const symbol = operation === "rebuild" ? "service" : "next_service";
        expect(db.prepare("SELECT name FROM nodes WHERE name = ?").all(symbol)).toEqual([{ name: symbol }]);
        expect(db.prepare("SELECT name FROM nodes WHERE name = 'oversized'").all()).toEqual([]);
        expect(db.prepare("PRAGMA quick_check").get()).toMatchObject({ quick_check: "ok" });
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally { db.close(); }
      expect(spawned).toHaveLength(operation === "rebuild" ? 1 : 2);
      expect(processAlive(spawned.at(-1)!.pid)).toBe(false);
      expect(existsSync(spawned.at(-1)!.workspace)).toBe(false);
      expect(artifacts(path)).toEqual([]);
    }
  }, 60_000);

  it("cancels real synchronous busy work, waits for process death, and preserves the prior index", async () => {
    const path = root();
    const database = await baseline(path);
    pendingChange(path);
    const before = hash(database);
    const controller = new AbortController();
    let pid = 0;
    let workspace = "";
    let ticks = 0;
    const interval = setInterval(() => ticks++, 10);
    try {
      await expect(refreshGraph(path, {
        ...isolated(busyEntry, { onSpawn: (childPid: number, directory: string) => { pid = childPid; workspace = directory; } }),
        signal: controller.signal,
        onProgress: (value) => { if (value.phase === "parse") setTimeout(() => controller.abort(), 50); },
      })).rejects.toMatchObject({ code: "GRAPH_MAINTENANCE_CANCELLED" });
    } finally { clearInterval(interval); }
    expect(ticks).toBeGreaterThan(2);
    expect(processAlive(pid)).toBe(false);
    expect(existsSync(workspace)).toBe(false);
    expect(hash(database)).toBe(before);
    expect(artifacts(path)).toEqual([]);
  });

  it("cleans the spool and SQLite sidecars after an abrupt child death during an open write transaction", async () => {
    const path = root();
    const database = await baseline(path);
    pendingChange(path);
    const before = hash(database);
    let pid = 0;
    let workspace = "";
    const error = await refreshGraph(path, isolated(crashEntry, {
      onSpawn: (childPid: number, directory: string) => { pid = childPid; workspace = directory; },
    })).catch((error: unknown) => error) as GraphCandidateProcessError;
    expect(error).toBeInstanceOf(GraphCandidateProcessError);
    // Windows reports forced termination as an exit code, without a POSIX signal.
    const exit = process.platform === "win32"
      ? { exitCode: expect.any(Number), signal: null }
      : { exitCode: null, signal: "SIGKILL" };
    expect(error).toMatchObject({ category: "failed", diagnostic: { reason: "exit", ...exit } });
    if (process.platform === "win32") expect(error.diagnostic!.exitCode).not.toBe(0);
    expect(processAlive(pid)).toBe(false);
    expect(existsSync(workspace)).toBe(false);
    expect(hash(database)).toBe(before);
    expect(artifacts(path)).toEqual([]);
  });

  it("preserves a replacement workspace instead of recursively deleting a directory it no longer owns", async () => {
    const path = root();
    const database = await baseline(path);
    pendingChange(path);
    const before = hash(database);
    const original = join(path, "original-candidate-workspace");
    let workspace = "";
    let replacementCreated = false;
    let pid = 0;
    try {
      await expect(refreshGraph(path, isolated(realEntry, {
        onSpawn(childPid: number, directory: string) {
          pid = childPid;
          workspace = directory;
          renameSync(directory, original);
          mkdirSync(directory);
          replacementCreated = true;
          writeFileSync(join(directory, "sentinel"), "replacement directory must survive");
        },
      }))).rejects.toMatchObject({ code: "GRAPH_MAINTENANCE_PATH_UNSAFE" });
      expect(processAlive(pid)).toBe(false);
      expect(readFileSync(join(workspace, "sentinel"), "utf8")).toBe("replacement directory must survive");
      expect(existsSync(original)).toBe(true);
      expect(hash(database)).toBe(before);
      expect(artifacts(path)).toEqual([basename(workspace)]);
    } finally {
      // These are the two exact directories created/moved by this fixture;
      // production cleanup must have left the replacement entirely alone.
      if (replacementCreated) rmSync(workspace, { recursive: true, force: true });
      rmSync(original, { recursive: true, force: true });
    }
  });

  it("does not accept a completion message until the child exits, and cancellation forbids late success", async () => {
    const path = root();
    const controller = new AbortController();
    await expect(runGraphCandidateProcess({
      projectRoot: path, candidatePath: graphTemporary(graphLocation(path, { create: true })), operation: "rebuild",
      signal: controller.signal,
      onProgress: () => setTimeout(() => controller.abort(), 50),
      __internal: { entrypoint: lateEntry },
    })).rejects.toMatchObject({ category: "cancelled" });
  });

  it("stops a child that loses IPC and keeps computing while its parent remains alive", async () => {
    const path = root();
    const database = await baseline(path);
    pendingChange(path);
    const before = hash(database);
    const controller = new AbortController();
    let pid = 0;
    let workspace = "";
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(refreshGraph(path, {
        ...isolated(disconnectedEntry, { onSpawn: (value: number, directory: string) => { pid = value; workspace = directory; } }),
        signal: controller.signal,
        // The watchdog only detects parent death. Without explicit disconnect
        // handling this guard cancels the still-running child instead of the
        // supervisor reporting the expected protocol failure.
        onProgress: (value) => { if (value.phase === "parse") timeout = setTimeout(() => controller.abort(), 2000); },
      })).rejects.toMatchObject({ category: "failed" });
    } finally { if (timeout) clearTimeout(timeout); }
    expect(processAlive(pid)).toBe(false);
    expect(existsSync(workspace)).toBe(false);
    expect(hash(database)).toBe(before);
    expect(artifacts(path)).toEqual([]);
  });

  it("enforces its hang deadline even when the worker ignores SIGTERM", async () => {
    const path = root();
    let pid = 0;
    let spawns = 0;
    await expect(runGraphCandidateProcess({
      projectRoot: path, candidatePath: graphTemporary(graphLocation(path, { create: true })), operation: "rebuild",
      __internal: { entrypoint: busyEntry, buildTimeoutMs: 500, onSpawn: (value) => { pid = value; spawns++; } },
    })).rejects.toMatchObject({ category: "failed", diagnostic: { reason: "build-timeout" } });
    expect(processAlive(pid)).toBe(false);
    // A build that already started is not a startup miss, so it is not retried.
    expect(spawns).toBe(1);
  });

  it("stops an orphaned busy worker when its parent is killed without running cleanup", async () => {
    const path = root();
    const parent = spawn(process.execPath, [parentEntry, path, graphTemporary(graphLocation(path, { create: true })), busyEntry], {
      stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
    });
    children.add(parent);
    let pid = 0;
    let workspace = "";
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Candidate did not start.")), 5000);
      parent.on("message", (raw) => {
        const message = raw as { type: string; pid?: number; workspace?: string };
        if (message.type === "spawned") { pid = message.pid!; workspace = message.workspace!; }
        if (message.type === "busy") { clearTimeout(timeout); resolve(); }
      });
      parent.once("error", reject);
    });
    const closed = new Promise<void>((resolve) => parent.once("close", () => resolve()));
    parent.kill("SIGKILL");
    await closed;
    children.delete(parent);
    await expect.poll(() => processAlive(pid), { timeout: 5000, interval: 25 }).toBe(false);
    // A fatally killed parent cannot run finally. Its private workspace is
    // retained instead of deleting files while a Windows writer might be alive.
    expect(existsSync(workspace)).toBe(true);
    orphanWorkspaces.push(workspace);
  });

  it("names a startup timeout as one stable line for the job", () => {
    const error = new GraphCandidateProcessError("failed", { reason: "startup-timeout", elapsedMs: 15_123 });
    expect(graphWorkerJobReason(error)).toBe("The graph worker did not become ready before its startup deadline.");
    expect(graphWorkerJobReason(new GraphCandidateProcessError("failed", { reason: "spawn", elapsedMs: 40 }))).toBe("The graph worker could not start.");
    expect(graphWorkerJobReason(new GraphCandidateProcessError("failed", { reason: "build-timeout" }))).toBeUndefined();
  });

  it("finishes when the first start misses its deadline and the next one is ready", async () => {
    const path = root();
    const entry = join(path, "retry-worker.cjs");
    writeFileSync(entry, `
      setTimeout(() => {
        process.send({ type: "ready" });
        process.once("message", () => {
          process.send({ type: "complete", result: { filesIndexed: 1, nodesCreated: 1, edgesCreated: 0, durationMs: 1 } }, () => process.disconnect());
        });
      }, 400);
    `);
    let spawns = 0;
    // The worker waits longer than the first deadline, then becomes ready. The retry
    // keeps a real startup window, so the same worker finishes on the second start.
    const result = await runGraphCandidateProcess({
      projectRoot: path, candidatePath: graphTemporary(graphLocation(path, { create: true })), operation: "rebuild",
      __internal: { entrypoint: entry, startupTimeoutMs: 50, onSpawn: () => { spawns++; } },
    });
    expect(result).toMatchObject({ filesIndexed: 1, nodesCreated: 1, edgesCreated: 0 });
    expect(spawns).toBe(2);
  }, 20_000);

  it("fails after two startup timeouts and names the reason", async () => {
    const path = root();
    let spawns = 0;
    const error = await runGraphCandidateProcess({
      projectRoot: path, candidatePath: graphTemporary(graphLocation(path, { create: true })), operation: "rebuild",
      __internal: {
        entrypoint: noReadyEntry, startupTimeoutMs: 50, startupRetryTimeoutMs: 50,
        onSpawn: () => { spawns++; },
      },
    }).catch((caught: unknown) => caught) as GraphCandidateProcessError;
    expect(spawns, error.message).toBe(2);
    expect(error, error.message).toMatchObject({ category: "failed", diagnostic: { reason: "startup-timeout" } });
    expect(error.message).toContain("did not become ready before its startup deadline");
    expect(graphWorkerJobReason(error)).toBe("The graph worker did not become ready before its startup deadline.");
  });

  it("retries a spawn failure once and then starts", async () => {
    const path = root();
    const entry = join(path, "spawn-worker.cjs");
    writeFileSync(entry, `
      process.send({ type: "ready" });
      process.once("message", () => {
        process.send({ type: "complete", result: { filesIndexed: 2, nodesCreated: 0, edgesCreated: 0, durationMs: 1 } }, () => process.disconnect());
      });
    `);
    let attempts = 0;
    const result = await runGraphCandidateProcess({
      projectRoot: path, candidatePath: graphTemporary(graphLocation(path, { create: true })), operation: "rebuild",
      __internal: {
        entrypoint: entry,
        execPath: (attempt) => { attempts = attempt + 1; return attempt === 0 ? join(path, "missing-node.exe") : process.execPath; },
      },
    });
    expect(attempts).toBe(2);
    expect(result).toMatchObject({ filesIndexed: 2 });
  });

  it("fails after two spawn errors and names the reason", async () => {
    const path = root();
    let attempts = 0;
    const error = await runGraphCandidateProcess({
      projectRoot: path, candidatePath: graphTemporary(graphLocation(path, { create: true })), operation: "rebuild",
      __internal: {
        entrypoint: join(path, "unused.js"),
        execPath: () => { attempts++; return join(path, "missing-node.exe"); },
      },
    }).catch((caught: unknown) => caught) as GraphCandidateProcessError;
    expect(attempts, error.message).toBe(2);
    expect(error, error.message).toMatchObject({ category: "failed", diagnostic: { reason: "spawn" } });
    expect(graphWorkerJobReason(error)).toBe("The graph worker could not start.");
  });

  it("rejects unbounded and non-allowlisted protocol values", () => {
    expect(boundedCandidateMessage({ type: "progress", progress: { phase: "parse", completed: 0, total: 0 } })).toBeNull();
    expect(boundedCandidateMessage({ type: "progress", progress: { phase: "parse", total: 10 } })).toBeNull();
    expect(boundedCandidateMessage({ type: "progress", progress: { phase: "parse", completed: 3, total: 2 } })).toBeNull();
    expect(boundedCandidateMessage({ type: "progress", progress: { phase: "parse", source: "private" } })).toBeNull();
    expect(boundedCandidateMessage({ type: "failed", category: "failed", stack: "private" })).toBeNull();
    expect(boundedCandidateMessage({ type: "complete", result: { filesIndexed: -1, nodesCreated: 0, edgesCreated: 0, durationMs: 0 } })).toBeNull();
    expect(boundedCandidateMessage({ type: "failed", category: "x".repeat(1024 * 1024) })).toBeNull();
  });

  it("carries the Rust engine's report and nothing beyond it", () => {
    const result = { filesIndexed: 1, nodesCreated: 1, edgesCreated: 0, durationMs: 1 };
    const engine = { languages: ["python"], files: 1, fallbackFiles: 0, wallMs: 12, peakRssMb: 30 };
    expect(boundedCandidateMessage({ type: "complete", result: { ...result, engine } })).not.toBeNull();
    expect(boundedCandidateMessage({ type: "complete", result: { ...result, engine: { ...engine, path: "src/app.py" } } })).toBeNull();
  });

  it("lets the request lower the source-file limit but never raise it", () => {
    const identity = { realPath: "/x", dev: "1", ino: "2" };
    const request = { version: 1, operation: "rebuild", projectRoot: "/p", candidatePath: "/c", workspace: "/w",
      workspaceIdentity: identity, mexIdentity: identity };
    expect(graphCandidateRequest.safeParse(request).success).toBe(true);
    expect(graphCandidateRequest.safeParse({ ...request, maxSourceFiles: 1 }).success).toBe(true);
    expect(graphCandidateRequest.safeParse({ ...request, maxSourceFiles: 0 }).success).toBe(false);
    expect(graphCandidateRequest.safeParse({ ...request, maxSourceFiles: GRAPH_CORPUS_LIMITS.maxSourceFiles + 1 }).success).toBe(false);
  });

  it("reports a worker startup crash with its exit code and bounded local stderr", async () => {
    const path = root();
    const error = await runGraphCandidateProcess({
      projectRoot: path, candidatePath: graphTemporary(graphLocation(path, { create: true })), operation: "rebuild",
      __internal: { entrypoint: startupCrashEntry },
    }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(GraphCandidateProcessError);
    expect(error).toMatchObject({ category: "failed", diagnostic: { reason: "exit", exitCode: 7, signal: null,
      elapsedMs: expect.any(Number), stderr: "Error: missing private runtime dependency" } });
    expect((error as Error).message).toContain("exit code 7");
    expect((error as Error).message).toContain("missing private runtime dependency");
  });

  it("retains the cause when a progress observer throws", async () => {
    const path = root();
    const error = await runGraphCandidateProcess({
      projectRoot: path, candidatePath: graphTemporary(graphLocation(path, { create: true })), operation: "rebuild",
      onProgress: () => { throw new Error("Progress storage is busy"); },
      __internal: { entrypoint: busyEntry },
    }).catch((error: unknown) => error);
    expect(error).toMatchObject({ category: "failed", diagnostic: { reason: "observer" } });
    expect((error as Error).message).toContain("Graph progress observer failed: Progress storage is busy");
  });

  it.each([
    ["startup deadline", () => noReadyEntry, "startup-timeout"],
    ["invalid protocol", () => malformedEntry, "protocol"],
  ] as const)("distinguishes a %s from graph build failure", async (_label, entrypoint, reason) => {
    const path = root();
    await expect(runGraphCandidateProcess({
      projectRoot: path, candidatePath: graphTemporary(graphLocation(path, { create: true })), operation: "rebuild",
      __internal: { entrypoint: entrypoint(), ...(reason === "startup-timeout" ? { startupTimeoutMs: 100, startupRetryTimeoutMs: 100 } : {}) },
    })).rejects.toMatchObject({ category: "failed", diagnostic: { reason } });
  }, 20_000);

  it("drains excessive worker diagnostics, keeps useful head/tail, strips terminal controls, and reports last progress", async () => {
    const path = root();
    const error = await runGraphCandidateProcess({
      projectRoot: path, candidatePath: graphTemporary(graphLocation(path, { create: true })), operation: "rebuild",
      __internal: { entrypoint: diagnosticEntry },
    }).catch((error: unknown) => error) as GraphCandidateProcessError;
    expect(error.diagnostic).toMatchObject({ reason: "worker-error", progress: { phase: "parse", completed: 1, total: 2 } });
    expect(error.diagnostic!.stderr).toContain("PRIVATE_START");
    expect(error.diagnostic!.stderr).toContain("PRIVATE_END");
    expect(error.diagnostic!.stderr).toContain("truncated");
    expect(error.diagnostic!.stderr).not.toMatch(/\u001b|\u0007|INJECTED_TITLE/u);
    expect(Buffer.byteLength(error.diagnostic!.stderr!)).toBeLessThanOrEqual(GRAPH_CANDIDATE_DIAGNOSTIC_BYTES);
    expect(error.message).toContain("last progress: parse 1/2 files");
    expect(error.message).not.toContain("signal SIGTERM");
    expect(error.message).not.toContain("signal SIGKILL");
    expect(error.diagnostic!.resourceFailure).toBeUndefined();
  });

  it("identifies a heap limit only from Node's explicit fatal runtime diagnostic", async () => {
    const path = root();
    const error = await runGraphCandidateProcess({
      projectRoot: path, candidatePath: graphTemporary(graphLocation(path, { create: true })), operation: "rebuild",
      __internal: { entrypoint: heapLimitEntry },
    }).catch((error: unknown) => error) as GraphCandidateProcessError;
    expect(error.diagnostic).toMatchObject({ reason: "exit", exitCode: 134, resourceFailure: "heap-limit" });
    expect(error.message).toContain("reached Node's JavaScript heap limit");
    expect(error.diagnostic!.stderr).not.toContain("FATAL ERROR");
  });

  it("does not treat a caught worker error containing the heap marker as a fatal runtime crash", async () => {
    const path = root();
    const error = await runGraphCandidateProcess({
      projectRoot: path, candidatePath: graphTemporary(graphLocation(path, { create: true })), operation: "rebuild",
      __internal: { entrypoint: reportedHeapTextEntry },
    }).catch((error: unknown) => error) as GraphCandidateProcessError;
    expect(error.diagnostic!.reason).toBe("worker-error");
    expect(error.diagnostic!.resourceFailure).toBeUndefined();
  });

  it("preserves an actual worker exception on stderr without widening the failure IPC schema", async () => {
    const path = root();
    const error = await runGraphCandidateProcess({
      projectRoot: path, candidatePath: join(path, ".mex", "invalid-candidate-name"), operation: "rebuild",
      __internal: { entrypoint: realEntry },
    }).catch((error: unknown) => error) as GraphCandidateProcessError;
    expect(error.diagnostic).toMatchObject({ reason: "worker-error", stderr: "Error: Invalid candidate path." });
    expect(error.message).not.toContain("signal SIGTERM");
    expect(boundedCandidateMessage({ type: "failed", category: "failed", errorMessage: "private" })).toBeNull();
  });

  it("sends throttled counts during synchronous work without requiring completion callbacks to run", () => {
    let now = 0;
    let blocked = false;
    const sent: number[] = [];
    const callbacks: Array<() => void> = [];
    const progress = createGraphCandidateProgressSender((value, done) => {
      sent.push(value.completed!);
      callbacks.push(done);
      return !blocked;
    }, () => now);
    progress({ phase: "parse", completed: 0, total: 10 });
    now = 100;
    progress({ phase: "parse", completed: 1, total: 10 });
    now = 300;
    progress({ phase: "parse", completed: 2, total: 10 });
    expect(sent).toEqual([0, 2]);
    blocked = true;
    now = 600;
    progress({ phase: "parse", completed: 3, total: 10 });
    now = 900;
    progress({ phase: "parse", completed: 4, total: 10 });
    expect(sent).toEqual([0, 2, 3]);
    callbacks.at(-1)!();
    blocked = false;
    now = 1200;
    progress({ phase: "parse", completed: 5, total: 10 });
    expect(sent).toEqual([0, 2, 3, 5]);
  });

  it.each([true, false])("sends a fast final parse count exactly once with channel writable=%s", (writable) => {
    let now = 0;
    const sent: Array<{ phase: string; completed?: number; total?: number }> = [];
    const progress = createGraphCandidateProgressSender((value) => {
      sent.push(value);
      return writable;
    }, () => now);
    progress({ phase: "parse", completed: 0, total: 3 });
    now = 10;
    progress({ phase: "parse", completed: 1, total: 3 });
    now = 20;
    progress({ phase: "parse", completed: 3, total: 3 });
    progress({ phase: "parse", completed: 3, total: 3 });
    progress({ phase: "resolve" });
    now = 1000;
    progress({ phase: "parse", completed: 3, total: 3 });
    expect(sent).toEqual([
      { phase: "parse", completed: 0, total: 3 },
      { phase: "parse", completed: 3, total: 3 },
      { phase: "resolve" },
    ]);
  });
});
