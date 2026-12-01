import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { runModel } from "../../model-runner/index.js";
import { openRecord, projectIdentity } from "../../record/index.js";
import { enqueueJob, ownerId, type JobRow } from "../../record/jobs.js";
import { learningRunPrefix } from "../../record/learning-rows.js";
import { candidate } from "./fixtures/observations.js";
import "../job.js";
import { initialState, runPipelineBatch, type PipelineInput } from "../pipeline.js";
import { LEARN_KIND } from "../plan.js";
import { saveScreenRead } from "../screen-read.js";
import { censusFor, estimateCensus } from "../harvest/estimate.js";
import type { HarvestPlan } from "../harvest/types.js";

it.each([true, false])("saves a long reused read as modest rows when done=%s", async done => {
  const root = mkdtempSync(join(tmpdir(), "mex-candidate-chunks-"));
  const writer = openRecord({ home: join(root, "mex"), isNetwork: () => false });
  try {
    const projectId = writer.register(projectIdentity(root)).id;
    const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId });
    const claimed: JobRow = { ...job, state: "running", owner: ownerId("foreground") };
    writer.db.prepare("UPDATE jobs SET state='running', owner=? WHERE id=?").run(claimed.owner, job.id);
    const head = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: process.cwd(), encoding: "utf8" }).trim();
    const since = "2026-01-01T00:00:00.000Z";
    const until = "2026-06-01T00:00:00.000Z";
    const origin = { host: "github.com", slug: "example/transport" };
    const now = Date.parse("2026-06-01T12:00:00.000Z");
    const text = "n".repeat(200_000);
    const saved = [1, 2].map(number => candidate(number, text));
    saveScreenRead(writer.db, projectId, job.id, {
      version: 1, at: new Date(now - 1000).toISOString(), head, origin, since, until, done,
      gaps: [], descriptions: { decisions: 0, plain: 0 }, cursor: { sources: {} },
    }, saved);
    const budget = estimateCensus(censusFor(saved, { paths: () => [] }), "codex", "harvest").total;
    const harvest = {
      checkout: process.cwd(), head, defaultHead: head, id: "fixture", source: origin, agent: "codex",
      since, until, mode: "backfill", budget, requestBudget: 0, gaps: [], estimate: 0, ceiling: 100_000,
      inventory: { bands: [], hotPaths: [], revertLinks: {}, local: { revert: [], cause: [], adr: [],
        doc: done ? [] : [{ id: "CONTRIBUTING.md", at: "2026-02-01T00:00:00.000Z" }],
      } },
    } as HarvestPlan;
    const plan = {
      agent: "codex", setup: "mixed", checkout: process.cwd(), head, origin, since, until, ceiling: 100_000, harvest,
    } as PipelineInput["plan"];
    const model = vi.fn<typeof runModel>(async () => { throw new Error("no model"); });
    const read = vi.fn(async () => "# Development\n\nYou must run the smoke tests.");
    const result = await runPipelineBatch({
      context: { writer, job: claimed, params: {}, checkpoint: undefined },
      plan, state: initialState(), weekly: false, gaps: new Set(),
      deps: { model, now: () => now, tree: { root, head, read } as unknown as PipelineInput["deps"]["tree"] },
    });
    const prefix = learningRunPrefix(job.id);
    const rows = writer.db.prepare("SELECT key, value FROM settings WHERE scope=? AND key GLOB ? ORDER BY key")
      .all(projectId, prefix + "cand.*") as Array<{ key: string; value: string }>;
    expect(rows.map(row => row.key)).toEqual([prefix + "cand.0", prefix + "cand.1"]);
    expect(rows.map(row => (JSON.parse(row.value) as Array<{ id: string }>).map(item => item.id))).toEqual([
      [saved[0]!.id], [saved[1]!.id],
    ]);
    expect(model).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(result.state.harvestDone).toBe(true);
  } finally {
    writer.close();
    rmSync(root, { recursive: true, force: true });
  }
});
