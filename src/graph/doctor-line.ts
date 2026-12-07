// The code map's one line in `mex doctor`. It reads the same status the Hub's
// Health reads, and never builds, refreshes or repairs.

import type { GraphStatus } from "../team/contracts/graph.js";
import { composeDoctorCodeMapDetail } from "./coverage-line.js";

export type CodeMapState = "fresh" | "stale" | "degraded" | "building" | "queued" | "missing" | "broken" | "unknown";
export interface CodeMapLine { state: CodeMapState; detail: string; plain?: boolean; }

const MISSING: CodeMapLine = { state: "missing", detail: "missing: run mex graph to build it" };

function plural(count: number, word: string): string { return `${count} ${word}${count === 1 ? "" : "s"}`; }

/** The doctor line for one inspected status, or for a build that is still running. */
export function codeMapLine(status: GraphStatus | undefined, building: boolean): CodeMapLine {
  if (building) return { state: "building", detail: "building (mex jobs)" };
  if (!status) return { state: "unknown", detail: "unknown: run mex graph status for details" };
  const command = status.diagnostics.flatMap(diagnostic => diagnostic.remediation ?? []).find(action => action.command)?.command;
  switch (status.status) {
    case "missing": return MISSING;
    case "stale": return { state: "stale", detail: `stale: ${plural(status.changes.total, "change")} since the last build · ${command ?? "mex graph refresh"}` };
    case "rebuild_required": return { state: "broken", detail: `needs a rebuild: ${command ?? "mex graph rebuild"}` };
    case "corrupt": return { state: "broken", detail: "failed its integrity check: run mex graph rebuild" };
    case "degraded": {
      const reason = status.diagnostics.find(diagnostic => diagnostic.severity !== "info") ?? status.diagnostics[0];
      return { state: "degraded", detail: `degraded: ${reason ? reason.message : "run mex graph status for details"}` };
    }
    case "fresh": {
      if (status.engineFallback) {
        return { state: "degraded", detail: `degraded: Node fallback: ${status.engineFallback.fellBack ?? "the engine skipped some files"}` };
      }
      if (status.parseHealth.failed > 0 || status.parseHealth.partial > 0) {
        return { state: "degraded", detail: `degraded: ${plural(status.parseHealth.failed + status.parseHealth.partial, "file")} could not be parsed completely` };
      }
      return { state: "fresh", detail: "built and fresh" };
    }
  }
}

/**
 * Inspect a checkout's map for the doctor line. A checkout with no published
 * map is answered from its pointer alone, without a status inspection.
 */
export async function readCodeMapLine(projectRoot: string, building: boolean): Promise<CodeMapLine> {
  if (building) return codeMapLine(undefined, true);
  try {
    const { graphLocation, readGraphPointer } = await import("./storage.js");
    if (!readGraphPointer(graphLocation(projectRoot))) return MISSING;
    const { inspectGraphStatus } = await import("./status.js");
    const status = await inspectGraphStatus({ projectRoot });
    const line = codeMapLine(status, false);
    // Only the "everything is fine" line was wrong. A stale or broken map
    // already says what to do. Coverage is the build's stored histogram:
    // restatting the tree would make doctor walk the repo.
    if (line.state !== "fresh" || status.inspected === false) return line;
    try {
      const { readStoredGraphCoverage } = await import("./coverage.js");
      const coverage = await readStoredGraphCoverage(projectRoot, false);
      return { state: "fresh", detail: composeDoctorCodeMapDetail(line.detail, status.parseHealth.total, coverage?.histogram) };
    } catch {
      return line;
    }
  } catch {
    return codeMapLine(undefined, false);
  }
}
