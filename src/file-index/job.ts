import { registerJobKind } from "../record/jobs.js";

export interface IndexJobParams { checkout: string; full?: boolean; learnedFor?: string }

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
  joins(open, params) {
    const current = JSON.parse(open.params) as IndexJobParams;
    // A conditional build may be skipped if learning is cancelled. It
    // cannot satisfy an ordinary request, including one from another tree.
    if (params.learnedFor) return current.checkout === params.checkout;
    if (current.learnedFor) return false;
    return !params.full || (current.full === true && current.checkout === params.checkout);
  },
  display(job, reader) {
    if (job.state !== "done" && job.state !== "done with gaps") return {};
    const result = reader.all<{ summary: string }>("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1", job.id)[0];
    return { summary: result?.summary || undefined };
  },
  async runBatch({ job, params, checkpoint, writer, progress }) {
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
    const result = await buildIndex({
      root: params.checkout, projectId: job.project_id!, recordDirectory: writer.location.directory, full: params.full,
      onProgress: progress ? (done, total) => progress(`${number(done)} of ${number(total)} files`) : undefined,
    });
    const gaps = Object.values(result.notIndexed).reduce((sum, count) => sum + (count ?? 0), 0);
    const reasons = Object.entries(result.notIndexed).map(([reason, count]) =>
      `${number(count)} ${reason === "test data" ? `test data ${count === 1 ? "file" : "files"}` : reason}`).join(", ");
    return {
      checkpoint: { builds: (checkpoint?.builds ?? 0) + 1 },
      done: true,
      results: result.indexed,
      summary: `${number(result.indexed)} of ${number(result.files)} files indexed in ${(result.ms.total / 1000).toFixed(1)} s (${number(result.parsed)} parsed, ${number(gaps)} not indexed${reasons ? `: ${reasons}` : ""})`,
    };
  },
});
