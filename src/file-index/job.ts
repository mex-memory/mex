import { registerJobKind } from "../record/jobs.js";

export interface IndexJobParams { checkout: string; full?: boolean }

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
