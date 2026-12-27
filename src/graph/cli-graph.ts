export { runGraphStatus, formatGraphSourceChanges } from "./cli-status.js";
import type {
  GraphRefreshResult, GraphStatus,
} from "../team/contracts/graph.js";
import type { Diagnostic } from "../team/contracts/shared.js";
import {
  GraphMaintenanceError,
  ensureGraphCurrent,
  repairGraph,
  rebuildGraph,
  refreshGraph,
  type GraphMaintenanceResult,
} from "./maintenance.js";
import { graphEngineFallbackMessage, graphEngineRuntimeLabel } from "./engine-languages.js";
import { inspectGraphStatus } from "./status.js";
import { coverageFields, readStoredGraphCoverage, type GraphCoverageObservation } from "./coverage.js";
import { composeGraphCommandLine } from "./coverage-line.js";

/**
 * CLI maintenance builds in the graph worker, as the Hub does: the worker gets
 * a heap sized to the machine (see `graphWorkerHeap`) and a heap failure is
 * reported with its cause instead of crashing this process at Node's default
 * limit, which a large TypeScript monorepo exceeds.
 */
const CLI_GRAPH_EXECUTION = { candidateExecution: "process" } as const;

export interface GraphCommandOptions {
  /** Project root to inspect or maintain (defaults to cwd). */
  root?: string;
  /** Emit the complete machine-readable result. */
  json?: boolean;
  /** Rebuild even when the existing graph is fresh. */
  force?: boolean;
}

/** Explicit correctness-first refresh through the existing full semantic sync path. */
export async function runGraphRefresh(options: GraphCommandOptions = {}): Promise<void> {
  const rootDir = options.root ?? process.cwd();
  const result = await refreshGraph(rootDir, CLI_GRAPH_EXECUTION);
  const coverage = await readStoredGraphCoverage(rootDir, result.status.status === "fresh");
  if (options.json) console.log(JSON.stringify({ ...result, ...coverageFields(coverage) }, null, 2));
  else printMaintenance("refreshed", result, coverage);
}

/** Explicit isolated candidate rebuild with atomic publication and recovery. */
export async function runGraphRebuild(options: GraphCommandOptions = {}): Promise<void> {
  const rootDir = options.root ?? process.cwd();
  const result = await rebuildGraph(rootDir, CLI_GRAPH_EXECUTION);
  const coverage = await readStoredGraphCoverage(rootDir, result.status.status === "fresh");
  if (options.json) console.log(JSON.stringify({ ...result, ...coverageFields(coverage) }, null, 2));
  else printMaintenance("rebuilt", result, coverage);
}

/** Ensure a current graph, reusing a fresh store without writing. */
export async function runGraph(options: GraphCommandOptions = {}): Promise<void> {
  const rootDir = options.root ?? process.cwd();
  const result = await ensureGraphCurrent(rootDir, { ...CLI_GRAPH_EXECUTION, force: options.force });
  const coverage = await readStoredGraphCoverage(rootDir, result.status.status === "fresh");
  // The graph is ready: entries that link code by file hash get fingerprints.
  const { upgradeEntryChecks } = await import("../knowledge/check-upgrade.js");
  const upgrade = upgradeEntryChecks({ projectPath: rootDir });
  if (options.json) {
    console.log(JSON.stringify({
      operation: result.operation,
      filesIndexed: result.filesIndexed,
      nodesCreated: result.nodesCreated,
      edgesCreated: result.edgesCreated,
      durationMs: result.durationMs,
      ...(result.refresh ? { refresh: result.refresh } : {}),
      health: {
        ok: result.status.parseHealth.ok,
        partial: result.status.parseHealth.partial,
        failed: result.status.parseHealth.failed,
      },
      ...coverageFields(coverage),
      ...(result.skipped && result.skipped.length > 0 ? { skipped: result.skipped } : {}),
      ...(result.engine ? { engine: result.engine } : {}),
      ...(upgrade.upgraded > 0 ? { checksUpgraded: { entries: upgrade.upgraded, checks: upgrade.checks } } : {}),
    }, null, 2));
    return;
  }
  const line = result.operation === "unchanged"
    ? `Code graph already fresh; no files indexed (${result.durationMs}ms).`
    : `Code graph ${result.operation === "refresh" ? "refreshed" : "built"}: ${result.nodesCreated} nodes, ${result.edgesCreated} edges `
      + `across ${result.filesIndexed} files in ${result.durationMs}ms`;
  emitGraphSummary(line, result, coverage, () => {
    if (upgrade.upgraded > 0) {
      console.log(`Upgraded ${upgrade.checks} file-hash check${upgrade.checks === 1 ? "" : "s"} in ${upgrade.upgraded} note${upgrade.upgraded === 1 ? "" : "s"} to code fingerprints.`);
    }
  });
}

function printEngineReport(report: GraphRefreshResult["engine"]): void {
  if (!report) return;
  const languages = report.languages.join(", ");
  if (report.files === 0 && report.fallbackFiles > 0) {
    console.log(graphEngineFallbackMessage(report));
    return;
  }
  const usage = report.wallMs === undefined ? "" : ` in ${report.wallMs}ms, peak ${report.peakRssMb} MiB`;
  const engine = report.runtime ? `Graph engine (${graphEngineRuntimeLabel(report.runtime)})` : "Rust graph engine";
  console.log(`${engine} built ${report.files} ${languages} file(s)${usage}.`);
  if (report.nativeUnavailable) console.log(`WASI fallback ran because ${report.nativeUnavailable}.`);
  if (report.fallbackFiles > 0) console.log(graphEngineFallbackMessage(report));
}

/**
 * Name the source files no extractor handles, grouped by extension.
 *
 * `filesIndexed` alone cannot distinguish "nothing to index" from "everything
 * except the languages we don't support" — the second looks identical to the
 * first from `Code graph built: 0 nodes`, and an agent asking about a symbol
 * that exists in a `.svelte` or `.go` file gets the same `TARGET_NOT_FOUND`
 * a typo gets. Absent when the histogram found nothing, so existing outputs
 * (and every script consuming them) are unchanged for fully supported repos.
 */
function printUnindexedSources(observation: GraphCoverageObservation | null): void {
  // A zero count, even one flagged as stopped early, names nothing to act on.
  if (!observation || observation.histogram.total === 0) return;
  const coverage = observation.histogram;
  const shown = coverage.entries.slice(0, MAX_SKIPPED_PATHS_SHOWN);
  const breakdown = shown.map((entry) => `${entry.extension} (${entry.files})`).join(", ");
  console.log(
    `Not indexed: ${coverage.total} source file(s) have extensions no extractor handles: ${breakdown}`,
  );
  if (coverage.entries.length > shown.length) {
    console.log("  …and more extensions (use --json for the full breakdown)");
  }
  if (coverage.truncated) {
    console.log("  (count may be higher: the repository walk stopped early)");
  }
}

/**
 * Name the files that are deliberately missing from the graph.
 *
 * Silence here is what made an oversized file look like a graph bug: a symbol
 * was simply absent with nothing to explain it.
 */
function printSkippedSources(skipped: GraphRefreshResult["skipped"]): void {
  if (!skipped || skipped.length === 0) return;
  const shown = skipped.slice(0, MAX_SKIPPED_PATHS_SHOWN);
  console.log(`Skipped ${skipped.length} file(s) the bounded corpus policy will not index:`);
  for (const file of shown) console.log(`  ${file.filePath} — ${file.message}`);
  const omitted = skipped.length - shown.length;
  if (omitted > 0) console.log(`  …and ${omitted} more (use --json for the full list)`);
  console.log("Add a glob to \"graph.ignore\" in .mex/config.json to exclude a path deliberately.");
}



/** Human output stays bounded; `--json` carries the complete list. */
const MAX_SKIPPED_PATHS_SHOWN = 10;

/**
 * Explain a maintenance failure with the observation that caused it.
 *
 * A failed publication used to print one sentence naming the status it
 * refused, and discard the diagnostics the error carries. That left a user
 * with a long build, no graph, and no way to learn which file was responsible
 * or what was skipped along the way.
 */
export function describeGraphMaintenanceFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof GraphMaintenanceError) || error.diagnostics.length === 0) return message;
  const lines = [message];
  const shown = error.diagnostics.slice(0, MAX_DIAGNOSTICS_SHOWN);
  lines.push(`Observed ${error.diagnostics.length} diagnostic(s):`);
  for (const diagnostic of shown) {
    const path = (diagnostic as { path?: unknown }).path;
    const where = typeof path === "string" ? ` [${path}]` : "";
    lines.push(`  ${diagnostic.severity.toUpperCase()} ${diagnostic.code}${where}: ${diagnostic.message}`);
  }
  const omitted = error.diagnostics.length - shown.length;
  if (omitted > 0) lines.push(`  …and ${omitted} more`);
  const command = error.diagnostics
    .flatMap((diagnostic) => diagnostic.remediation ?? [])
    .find((action) => action.command)?.command;
  if (command) lines.push(`Next: ${command}`);
  if (error.recoveryPath) lines.push(`Previous index retained at: ${error.recoveryPath}`);
  return lines.join("\n");
}

const MAX_DIAGNOSTICS_SHOWN = 20;

/**
 * Files the published map holds. A run that changes nothing reports
 * `filesIndexed: 0` for this pass, which is not the same as an empty map.
 */
function mappedFileCount(result: { filesIndexed: number; status: GraphStatus }): number {
  return result.status.inspected === false ? result.filesIndexed : result.status.parseHealth.total;
}

function emitGraphSummary(
  line: string,
  result: { filesIndexed: number; status: GraphStatus; skipped?: GraphRefreshResult["skipped"]; engine?: GraphRefreshResult["engine"] },
  coverage: GraphCoverageObservation | null,
  between?: () => void,
): void {
  const mapped = mappedFileCount(result);
  const composed = composeGraphCommandLine(line, mapped, coverage?.histogram);
  console.log(composed.line);
  between?.();
  // The extension list repeats the sentence when the uncovered language is the point.
  if (!composed.namedUncovered) printUnindexedSources(coverage);
  printSkippedSources(result.skipped);
  // An empty map has nothing the engine built; the sentence already said so.
  if (!(composed.namedUncovered && mapped === 0)) printEngineReport(result.engine);
}

function printMaintenance(verb: "refreshed" | "rebuilt", result: GraphMaintenanceResult, coverage: GraphCoverageObservation | null): void {
  const line = verb === "refreshed" && result.status.status === "fresh" && result.filesIndexed === 0 && !result.refresh
    ? "Code graph is current. No files needed indexing."
    : `Code graph ${verb}: ${result.nodesCreated} nodes, ${result.edgesCreated} edges `
      + `across ${result.filesIndexed} files in ${result.durationMs}ms; status ${result.status.status}.`;
  emitGraphSummary(line, result, coverage);
  if (result.recoveryPath) {
    console.log(`Previous index retained for local recovery: ${result.recoveryPath}`);
  }
}

/** Explicit locked candidate repair; the live graph is never opened writable. */
export async function runGraphRepair(
  input: GraphCommandOptions | string = {},
): Promise<number> {
  const options = typeof input === "string" ? { root: input } : input;
  try {
    const result = await repairGraph(options.root ?? process.cwd());
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const recovered = result.recoveredWalBytes > 0
        ? `recovered ${(result.recoveredWalBytes / 1048576).toFixed(1)} MB of WAL`
        : "no WAL data was pending";
      const schema = result.upgraded
        ? `upgraded ${result.lineage} schema ${result.fromSchemaVersion} → ${result.toSchemaVersion}`
        : `validated ${result.lineage} schema ${result.toSchemaVersion}`;
      console.log(`Graph store repaired: ${recovered}; ${schema}; status ${result.status.status}.`);
      for (const diagnostic of result.diagnostics) {
        if (diagnostic.code !== "GRAPH_INDEX_RECOVERY_CLEANUP_INCOMPLETE") continue;
        console.warn(`WARNING ${diagnostic.code}: ${diagnostic.message}`);
      }
    }
    return 0;
  } catch (error) {
    const guidance = error instanceof GraphMaintenanceError
      && (error.code === "GRAPH_INDEX_MISSING" || error.code === "GRAPH_INDEX_NOT_REPAIRABLE")
      ? " Run `mex graph rebuild`."
      : "";
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${message}${message.includes("mex graph rebuild") ? "" : guidance}`);
    return 1;
  }
}
