import { refreshKnowledgeChecks } from "../knowledge/refresh-checks.js";
import { registerJobKind } from "../record/jobs.js";
import { waitClearsAt } from "../record/wait-hold.js";
import { DISK_FULL, setupPrerequisite } from "../repo-start/setup-job-state.js";
import { setupDiskFull } from "../repo-start/setup-errors.js";

export interface IndexJobParams { checkout: string; full?: boolean; learnedFor?: string; clearSkips?: boolean; setup?: { runId: string; skip: string[] } }

const number = (value: number) => value.toLocaleString("en-US");

/**
 * The background build of one checkout's file index. One batch is one build or
 * refresh; a refresh reads only changed files, so it is short after the first.
 */
registerJobKind<IndexJobParams, { builds: number }>({
  name: "file-index",
  label: "File index",
  scope: "project",
  // A build writes new snapshot files and swaps a pointer; running it twice is harmless.
  sideEffects: "idempotent",
  blockedBy: setupPrerequisite,
  joins(open, params) {
    const current = JSON.parse(open.params) as IndexJobParams;
    // A conditional build may be skipped if learning is cancelled. It
    // cannot satisfy an ordinary request, including one from another tree.
    if (params.learnedFor) return current.checkout === params.checkout;
    if (current.learnedFor) return false;
    if (params.setup) return current.checkout === params.checkout && JSON.stringify(current.setup) === JSON.stringify(params.setup);
    return !params.full || (current.full === true && current.checkout === params.checkout);
  },
  display(job, reader) {
    if (job.state !== "done" && job.state !== "done with gaps") return {};
    const result = reader.all<{ summary: string }>("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1", job.id)[0];
    return { summary: result?.summary || undefined };
  },
  ready(job) { return Date.now() >= (waitClearsAt(job.checkpoint) ?? 0); },
  async runBatch({ job, params, checkpoint, writer, progress, signal }) {
    // Loaded here so listing jobs doesn't load the parsers.
    const { buildIndex } = await import("./build.js");
    const { canIndexLearned, registerFirstPatterns } = await import("./learned.js");
    if (params.learnedFor) {
      if (!canIndexLearned(writer, job.project_id!, params.checkout, params.learnedFor, job.id)) {
        return { checkpoint: { builds: checkpoint?.builds ?? 0 }, done: true, summary: "Skipped the file index after learning." };
      }
    }
    // A broken note must not block an ordinary file index. Missing counts
    // still leave the relevant native checks unresolved.
    try { await registerFirstPatterns(writer, job.project_id!); } catch { /* index other files */ }
    let result;
    try {
      result = await buildIndex({
        root: params.checkout, projectId: job.project_id!, recordDirectory: writer.location.directory, full: params.full, setup: params.setup, clearSkips: params.clearSkips,
        onProgress: progress ? (done, total) => progress(`${number(done)} of ${number(total)} files`) : undefined,
      });
    } catch (error) {
      if (params.setup && setupDiskFull(error)) return { checkpoint: checkpoint ?? { builds: 0 }, wait: DISK_FULL, hold: "soon", until: Date.now() + 5_000 };
      throw error;
    }
    // Deep analysis can finish before the first index (including a build
    // already queued by the user) or a full recount of learned patterns.
    // Re-evaluate with those inputs, without scanning on incremental refreshes.
    if ((result.firstBuild || params.full) && writer.db.prepare(`SELECT 1 FROM jobs
      WHERE project_id=? AND kind IN ('learn-deeper','learn-deeper-weekly') AND state IN ('done','done with gaps')
        AND results>0 AND json_extract(params,'$.checkout')=? LIMIT 1`).get(job.project_id, params.checkout)) {
      await refreshKnowledgeChecks(writer, job.project_id!, params.checkout, signal);
    }
    const gaps = Object.values(result.notIndexed).reduce((sum, count) => sum + (count ?? 0), 0);
    const reasons = Object.entries(result.notIndexed).map(([reason, count]) =>
      `${number(count)} ${reason === "test data" ? `test data ${count === 1 ? "file" : "files"}` : reason}`).join(", ");
    return {
      checkpoint: { builds: (checkpoint?.builds ?? 0) + 1 },
      done: true,
      gaps: !!params.setup?.skip.length,
      results: result.indexed,
      summary: `${number(result.indexed)} of ${number(result.files)} files indexed in ${(result.ms.total / 1000).toFixed(1)} s (${number(result.parsed)} parsed, ${number(gaps)} not indexed${reasons ? `: ${reasons}` : ""})`,
    };
  },
});
