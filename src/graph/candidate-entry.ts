import { ownUsage, withEngineUsage, type ProcessUsage } from "./process-stats.js";
import { graphStoragePathAllowed } from "./storage.js";
import { existsSync, lstatSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { createGraphEngine, GraphSourceStagingError } from "./engine-impl.js";
import type { GraphEngine } from "./engine.js";
import { GraphEngineMemoryLimitError } from "./engine-memory.js";
import { graphCorpusLimitFailure } from "./source-errors.js";
import {
  boundedCandidateMessage,
  graphCandidateRequest,
  type GraphCandidateMessage,
  type GraphCandidateRequest,
} from "./candidate-protocol.js";
import { startGraphCandidateWatchdog } from "./candidate-watchdog.js";
import { createGraphCandidateProgressSender } from "./candidate-progress.js";
import { flushGraphPhaseTimings, timeGraphPhase, timeGraphPhaseAsync } from "./phase-timing.js";
import { withSourceSpoolBudget } from "./source-memo.js";
import { withGraphSourceFileLimit } from "./read-discovery.js";

function checkDirectory(path: string, expected: GraphCandidateRequest["workspaceIdentity"]): void {
  const stats = lstatSync(path, { bigint: true });
  if (!stats.isDirectory() || stats.isSymbolicLink()
    || String(stats.dev) !== expected.dev || String(stats.ino) !== expected.ino
    || realpathSync(path) !== expected.realPath) throw new Error("Candidate directory changed.");
}

function checkPaths(request: GraphCandidateRequest): void {
  if (!isAbsolute(request.projectRoot) || !isAbsolute(request.workspace)
    || !graphStoragePathAllowed(request.projectRoot, request.candidatePath)
    || !/^graph-tmp-\d+-[a-z0-9-]+\.db$/u.test(basename(request.candidatePath))) {
    throw new Error("Invalid candidate path.");
  }
  checkDirectory(dirname(request.candidatePath), request.mexIdentity);
  checkDirectory(request.workspace, request.workspaceIdentity);
  if (existsSync(request.candidatePath)) {
    const stats = lstatSync(request.candidatePath);
    if (!stats.isFile() || stats.isSymbolicLink()) throw new Error("Unsafe candidate file.");
  }
}

function send(message: GraphCandidateMessage): Promise<void> {
  if (!boundedCandidateMessage(message) || !process.send || !process.connected) {
    return Promise.reject(new Error("Invalid candidate protocol state."));
  }
  return new Promise((resolve, reject) => {
    process.send!(message, (error: Error | null) => error ? reject(error) : resolve());
  });
}

function failureCategory(error: unknown): "compatibility" | "staging" | "failed" {
  if (error instanceof GraphSourceStagingError) return "staging";
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  const message = error instanceof Error ? error.message : "";
  if ((error instanceof Error && error.name === "GraphRebuildRequiredError")
    || ["ERR_SQLITE_CORRUPT", "ERR_SQLITE_NOTADB", "ERR_SQLITE_SCHEMA", "SQLITE_CORRUPT", "SQLITE_NOTADB", "SQLITE_SCHEMA"].includes(code.toUpperCase())
    || /(?:database disk image is malformed|file is not a database|malformed database schema|no such (?:table|column)|duplicate column name|unsupported graph schema)/iu.test(message)) {
    return "compatibility";
  }
  return "failed";
}

/** Local stderr only. The private IPC schema and GraphPort keep fixed categories. */
function writeFailureDiagnostic(error: unknown): void {
  const name = error instanceof Error ? error.name : "Error";
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  const message = error instanceof Error ? error.message : String(error);
  const failures = error instanceof GraphSourceStagingError
    ? error.failures.slice(0, 3).map((failure) => `${failure.operation} ${failure.filePath.slice(0, 512)}: ${failure.message.slice(0, 1024)}`).join("\n")
    : "";
  const summary = Buffer.from(`${name.slice(0, 128)}${code ? ` (${code.slice(0, 128)})` : ""}: ${message.slice(0, 2048)}\n${failures}`.slice(0, 4096)).subarray(0, 4096);
  try { writeSync(2, summary); } catch { /* Diagnostics cannot replace the original failure. */ }
}

async function main(): Promise<void> {
  if (!process.send || !process.connected) throw new Error("Candidate construction requires its private parent channel.");
  const stopWatchdog = await startGraphCandidateWatchdog();
  process.once("message", async (raw: unknown) => {
    let engine: GraphEngine | undefined;
    let outcome: GraphCandidateMessage;
    const engineUsage: ProcessUsage = { cpuMs: 0, peakRssMb: 0 };
    const usage = () => {
      const own = ownUsage();
      return { cpuMs: own.cpuMs + engineUsage.cpuMs, peakRssMb: own.peakRssMb + engineUsage.peakRssMb,
        enginePeakRssMb: engineUsage.peakRssMb };
    };
    try {
      const request = graphCandidateRequest.parse(raw);
      checkPaths(request);
      const check = () => checkPaths(request);
      engine = createGraphEngine({
        rootDir: request.projectRoot,
        dbPath: request.candidatePath,
        __internalGraphEngineHooks: {
          sourceSpoolDirectory: request.workspace,
          onBuildProgress: createGraphCandidateProgressSender(),
          beforeDatabaseOpen: check,
          engineFallbackReason: request.engineFallbackReason,
          afterSourcesStaged: check,
          afterExtraction: check,
          beforePublication: check,
        },
      } as Parameters<typeof createGraphEngine>[0]);
      const operate = () => withSourceSpoolBudget(() => request.operation === "refresh" ? engine!.sync([]) : engine!.build());
      // Both engines must enforce the same source-file limit as the parent that validates the candidate.
      const result = await timeGraphPhaseAsync("candidate.operation", () =>
        withEngineUsage(engineUsage, () => request.maxSourceFiles === undefined ? operate()
          : withGraphSourceFileLimit(request.maxSourceFiles, operate)));
      timeGraphPhase("candidate.close", () => engine!.close());
      engine = undefined;
      flushGraphPhaseTimings(`candidate-${request.operation}`, request.projectRoot);
      outcome = {
        type: "complete",
        result,
        usage: usage(),
      };
      if (!boundedCandidateMessage(outcome)) throw new Error("Graph result exceeded its private message bound.");
    } catch (error) {
      writeFailureDiagnostic(error);
      try { engine?.close(); } catch { /* The supervisor removes the unpublished candidate after close. */ }
      const corpusLimit = graphCorpusLimitFailure(error);
      outcome = {
        type: "failed", category: failureCategory(error), usage: usage(),
        ...(error instanceof GraphEngineMemoryLimitError ? { engineMemoryLimitMb: error.memoryMb } : {}),
        ...(corpusLimit ? { corpusLimit: corpusLimit.limit } : {}),
      };
    }
    try {
      await send(outcome);
      await stopWatchdog();
      process.exitCode = outcome.type === "complete" ? 0 : 1;
      process.disconnect();
    } catch (error) {
      writeFailureDiagnostic(error);
      process.exit(1);
    }
  });
  await send({ type: "ready" });
}

main().catch((error) => { writeFailureDiagnostic(error); process.exit(1); });
