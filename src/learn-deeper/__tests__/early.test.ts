import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { setCheckoutEnabled } from "../../controls/index.js";
import { claimModelBatch, enqueueModelBatch } from "../../model-runner/budget-queue.js";
import { ModelRunError } from "../../model-runner/errors.js";
import { ModelWaitError, type runModel } from "../../model-runner/index.js";
import { openRecord } from "../../record/index.js";
import { enqueueJob, ownerId, type JobRow } from "../../record/jobs.js";
import { ZERO } from "../../record/usage.js";
import { activityKey } from "../activity.js";
import { readObservations } from "../observations.js";
import { initialState, runPipelineBatch, type PipelineInput } from "../pipeline.js";
import { packUnits, prUnits } from "../pr-units.js";
import { LEARN_KIND } from "../plan.js";
import { promptText } from "../prompt-parts.js";
import { sourceDigest } from "../source.js";
import { triageParts } from "../triage.js";
import { candidate, fixtureNorm, fixturePath, fixtureAt } from "./fixtures/observations.js";
import "../job.js";

function firstObservation(norm = fixtureNorm, item = "i1") {
  return { i: item, q: fixtureNorm, n: norm, s: [fixturePath], k: "tests", f: "stated", g: false, r: "unknown" };
}

function splitFixture(answers: (call: number) => boolean, raw?: (call: number) => string | Error | undefined,
  { agent = "codex", items = 16, pulls = items, width = 1600, ceiling = 200_000, hunk = "" }:
  { agent?: "claude-code" | "codex"; items?: number; pulls?: number; width?: number; ceiling?: number; hunk?: string } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mex-triage-split-")));
  const writer = openRecord({ home: join(root, "mex"), projectPath: root, isNetwork: () => false });
  const { project_id: project, path: checkout } = setCheckoutEnabled(writer, root, true);
  const job = enqueueJob(writer, { kind: LEARN_KIND, projectId: project }).job;
  const claimed: JobRow = { ...job, state: "running", owner: ownerId("foreground") };
  writer.db.prepare("UPDATE jobs SET state='running',owner=? WHERE id=?").run(claimed.owner, job.id);
  const selected = Array.from({ length: items }, (_, i) => {
    const text = fixtureNorm + " " + "x".repeat(width);
    return candidate(i + 1, text, { pull: i % pulls + 1, ...(hunk ? { lines: [
      { id: "line" + i, role: "maintainer", at: fixtureAt, text, hunk },
    ] } : {}) });
  });
  const units = packUnits(prUnits(selected));
  expect(units).toHaveLength(1);
  const put = writer.db.prepare("INSERT INTO settings VALUES(?,?,?)");
  const prefix = "learning.deep.v2." + job.id + ".";
  put.run(project, prefix + "cand.0", JSON.stringify(selected));
  put.run(project, prefix + "triage.units.0", JSON.stringify(units[0]));
  const prompts: string[] = [];
  const model = vi.fn<typeof runModel>(async request => {
    prompts.push(request.prompt);
    const override = raw?.(prompts.length);
    if (override instanceof Error) throw override;
    const o = answers(prompts.length) ? [firstObservation()] : [];
    return { text: override ?? JSON.stringify({ o }), selectedModel: "fixture", usage: { ...ZERO, model: "fixture", estimated: false } };
  });
  const withCheckFiles = async (_home: string, _id: string, _paths: string[], run: (dir: string) => Promise<unknown>) => run(root);
  const gaps = new Set<string>();
  const run = () => runPipelineBatch({ context: { writer, job: claimed, params: {}, checkpoint: undefined },
    plan: { checkout, agent, setup: "mixed", ceiling } as PipelineInput["plan"],
    state: { ...initialState(), phase: "triage", chunks: 1, early: true, harvestDone: true, batches: 1 }, weekly: false, gaps,
    deps: { tree: { withCheckFiles } as PipelineInput["deps"]["tree"], model, now: () => Date.parse(fixtureAt) } });
  const charge = (stage: string, tokens: number) => {
    const batch = enqueueModelBatch(writer, { agent: "codex", model: "fixture", projectPath: root,
      job: { jobId: job.id, projectId: project, batch: 0, stage },
      consented: { ceiling, estimate: { ...ZERO, input: tokens } } });
    expect(claimModelBatch(writer, batch)).toBeUndefined();
    writer.db.prepare("UPDATE model_batches SET state='done',charged_units=reserved_units WHERE id=?").run(batch.id);
  };
  const handOff = () => {
    claimed.owner = ownerId("background");
    writer.db.prepare("UPDATE jobs SET owner=? WHERE id=?").run(claimed.owner, job.id);
  };
  const saveHistoricalSplit = () => {
    const batch = units[0]!;
    const saveReply = (suffix: string, units: typeof batch, o: unknown[]) => put.run(project, prefix + "reply.triage.0" + suffix,
      JSON.stringify({ text: JSON.stringify({ o }), model: { id: "fixture", version: "fixture" }, tokens: 0,
        promptHash: sourceDigest(promptText(triageParts(units, initialState().version, true))) }));
    saveReply("", batch, []);
    saveReply(".a", batch.slice(0, Math.floor(batch.length / 2)), [firstObservation()]);
  };
  return { writer, project, job: job.id, startedAt: job.created_at, gaps, prompts, model, run, charge, handOff, saveHistoricalSplit,
    dispose() { writer.close(); rmSync(root, { recursive: true, force: true }); } };
}

it("saves the run's start before the first call and keeps it after a new owner takes over", async () => {
  const f = splitFixture(() => false);
  try {
    const startedAt = () => JSON.parse(f.writer.setting(f.project, activityKey(f.job))!).startedAt;
    await f.run();
    expect(startedAt()).toBe(f.startedAt);
    // An older worker saved the time of its first activity. The new worker knows the run's actual start.
    const old = JSON.parse(f.writer.setting(f.project, activityKey(f.job))!);
    f.writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?")
      .run(JSON.stringify({ ...old, startedAt: fixtureAt }), f.project, activityKey(f.job));
    f.handOff();
    await f.run();
    expect(startedAt()).toBe(f.startedAt);
  } finally { f.dispose(); }
});

it("splits a large empty reply once at PR boundaries before writing", async () => {
  const f = splitFixture(call => call > 2);
  try {
    const result = await f.run();
    expect(f.prompts).toHaveLength(4);
    expect(f.prompts[1]).toBe(f.prompts[0]);
    expect(f.prompts[2]).toContain("=== PR #1 ");
    expect(f.prompts[2]).not.toContain("=== PR #9 ");
    expect(f.prompts[3]).toContain("=== PR #9 ");
    expect(result.state.counts).toMatchObject({ "calls.triage": 4, "triage-retried": 1, "triage-splits": 1, "triage-kept": 2 });
    expect(readObservations(f.writer.db, f.project, fixtureAt).map(item => item.pull).sort((a, b) => a! - b!)).toEqual([1, 9]);
  } finally { f.dispose(); }
});

it("retains a sparse parent observation when the split only finds the other half", async () => {
  const f = splitFixture(call => call !== 3);
  try {
    const result = await f.run();
    expect(f.prompts).toHaveLength(4);
    expect(result.state.counts).toMatchObject({ "triage-retried": 1, "triage-splits": 1, "triage-kept": 2 });
    expect(readObservations(f.writer.db, f.project, fixtureAt).map(item => item.pull).sort((a, b) => a! - b!)).toEqual([1, 9]);
  } finally { f.dispose(); }
});

it("finishes a paid split after code removal makes the original batch shorter", async () => {
  const f = splitFixture(() => true, undefined, { width: 10, hunk: "old hunk content ".repeat(110) });
  try {
    f.saveHistoricalSplit();
    const result = await f.run();
    expect(f.model).toHaveBeenCalledTimes(1);
    expect(f.prompts[0]).toContain("=== PR #9 ");
    expect(f.prompts[0]).not.toContain("old hunk content");
    expect(result.state.counts).toMatchObject({ "calls.triage": 3, "triage-splits": 1, "triage-kept": 2 });
    expect(readObservations(f.writer.db, f.project, fixtureAt).map(item => item.pull).sort((a, b) => a! - b!)).toEqual([1, 9]);
  } finally { f.dispose(); }
});

it("shows the compact reply's observation count without its rejected IDs", async () => {
  const text = JSON.stringify({ o: [{ i: "i1", q: fixtureNorm, n: fixtureNorm, s: [fixturePath],
    k: "tests", f: "stated", g: false, r: "unknown" }, "i2"] });
  const f = splitFixture(() => true, () => text, { width: 120 });
  try {
    await f.run();
    const activity = JSON.parse(f.writer.setting(f.project, activityKey(f.job))!);
    expect(activity.recent).toMatchObject([{ result: "1 observation kept" }]);
  } finally { f.dispose(); }
});

it.each(["claude-code", "codex"] as const)("sends the shared stage text apart from the evidence for %s", async agent => {
  const f = splitFixture(() => false, undefined, { agent });
  try {
    await f.run();
    const requests = f.model.mock.calls.map(([request]) => request);
    expect(requests.length).toBeGreaterThan(1);
    const fixed = requests[0]?.fixed ?? "";
    expect(fixed).toContain("The source units follow.");
    for (const request of requests) {
      expect(request.fixed).toBe(fixed);
      expect(request.prompt.startsWith(fixed)).toBe(true);
      expect(request.prompt.slice(fixed.length)).toContain("=== PR #");
      expect(request.disablePromptCaching).toBe(agent === "claude-code" ? true : undefined);
    }
  } finally { f.dispose(); }
});

it.each([0, 1])("retries a many-item batch returning %s observation and reuses both replies on resume", async count => {
  const first = JSON.stringify({ o: count ? [firstObservation("Not applicable.")] : [] });
  const better = JSON.stringify({ o: [firstObservation(), firstObservation(fixtureNorm, "i2")] });
  const f = splitFixture(() => false, call => call === 1 ? first : better, { items: 32, pulls: 12, width: 1000 });
  try {
    const result = await f.run();
    expect(result.state.counts).toMatchObject({ "calls.triage": 2, "triage-retried": 1, "triage-kept": 2 });
    expect(f.prompts).toEqual([f.prompts[0], f.prompts[0]]);
    expect((await f.run()).state).toEqual(result.state);
    expect(f.model).toHaveBeenCalledTimes(2);
    expect(readObservations(f.writer.db, f.project, fixtureAt).map(item => item.norm)).toEqual([fixtureNorm, fixtureNorm]);
  } finally { f.dispose(); }
});

it("keeps the first observation when the single retry times out", async () => {
  const f = splitFixture(() => true, call => call === 2 ? new ModelRunError("timeout", "codex") : undefined, { items: 20, width: 120 });
  try {
    const result = await f.run();
    expect(result.state.counts).toMatchObject({ "calls.triage": 2, "triage-retried": 1, "triage-kept": 1 });
    expect((await f.run()).state).toEqual(result.state);
    expect(f.model).toHaveBeenCalledTimes(2);
  } finally { f.dispose(); }
});

it("resumes a retry that was paused before admission", async () => {
  const f = splitFixture(() => true, call => call === 2 ? new ModelWaitError("queue") : undefined, { items: 20, width: 120 });
  try {
    await expect(f.run()).rejects.toMatchObject({ reason: "queue" });
    const result = await f.run();
    expect(result.state.counts).toMatchObject({ "calls.triage": 2, "triage-retried": 1, "triage-kept": 1 });
    expect((await f.run()).state).toEqual(result.state);
    expect(f.model).toHaveBeenCalledTimes(3);
  } finally { f.dispose(); }
});

it("keeps the first observation when the retry will not fit the approved ceiling", async () => {
  const f = splitFixture(() => true, call => {
    if (call === 1) f.charge("call.triage.0", 20_000);
    return undefined;
  }, { items: 20, width: 120, ceiling: 40_000 });
  try {
    const result = await f.run();
    expect(result.state.counts).toMatchObject({ "calls.triage": 1, "triage-kept": 1, "tokens.triage": 20_000 });
    expect(result.state.counts["triage-retried"]).toBeUndefined();
    expect(f.model).toHaveBeenCalledTimes(1);
  } finally { f.dispose(); }
});

it("keeps the batch after an interruption lost a charged retry's reply", async () => {
  const f = splitFixture(() => true, call => {
    if (call === 2) {
      f.charge("call.triage.0.retry", 500);
      return new Error("Interrupted before saving reply");
    }
  }, { items: 20, width: 120 });
  try {
    await expect(f.run()).rejects.toThrow("Interrupted before saving reply");
    const result = await f.run();
    expect(result.state.counts).toMatchObject({ "calls.triage": 2, "triage-retried": 1, "triage-kept": 1, "tokens.triage": 500 });
    expect(f.model).toHaveBeenCalledTimes(2);
    expect([...f.gaps]).toContain("A paid model reply could not be recovered after an interruption.");
    expect(readObservations(f.writer.db, f.project, fixtureAt)).toMatchObject([{ norm: fixtureNorm }]);
  } finally { f.dispose(); }
});

it("accepts empty halves instead of splitting a quiet batch down to single PRs", async () => {
  const f = splitFixture(() => false);
  try {
    const result = await f.run();
    expect(f.prompts).toHaveLength(4);
    expect(result.state.counts).toMatchObject({ "calls.triage": 4, "triage-retried": 1, "triage-splits": 1 });
    expect(result.state.counts["triage-kept"] ?? 0).toBe(0);
    expect(readObservations(f.writer.db, f.project, fixtureAt)).toEqual([]);
  } finally { f.dispose(); }
});

it("tries a failed command once more as a text-only call, and keeps its answer", async () => {
  const f = splitFixture(() => true, call => call === 1 ? new ModelRunError("failed", "codex") : undefined, { width: 120 });
  try {
    const result = await f.run();
    expect(f.prompts).toHaveLength(2);
    expect(f.model.mock.calls.every(([request]) => request.isolatedText === true)).toBe(true);
    expect(result.state.counts).toMatchObject({ "calls.triage": 1, "triage-kept": 1 });
  } finally { f.dispose(); }
});

it("tries a timed-out call once more, like a failed command, and keeps its answer", async () => {
  const f = splitFixture(() => true, call => call === 1 ? new ModelRunError("timeout", "codex") : undefined, { width: 120 });
  try {
    const result = await f.run();
    expect(f.prompts).toHaveLength(2);
    expect(result.state.counts).toMatchObject({ "calls.triage": 1, "triage-kept": 1 });
  } finally { f.dispose(); }
});

it("gives up on a call that times out twice", async () => {
  const f = splitFixture(() => true, () => new ModelRunError("timeout", "codex"));
  try {
    await expect(f.run()).rejects.toMatchObject({ category: "timeout" });
    expect(f.prompts).toHaveLength(2);
  } finally { f.dispose(); }
});

it("names a missing source batch without calling it a quote", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mex-cleared-sources-")));
  const writer = openRecord({ home: join(root, "mex"), projectPath: root, isNetwork: () => false });
  try {
    const { project_id: project, path: checkout } = setCheckoutEnabled(writer, root, true);
    const job = enqueueJob(writer, { kind: LEARN_KIND, projectId: project }).job;
    const claimed: JobRow = { ...job, state: "running", owner: ownerId("foreground") };
    writer.db.prepare("UPDATE jobs SET state='running',owner=? WHERE id=?").run(claimed.owner, job.id);
    const model = vi.fn<typeof runModel>(async () => { throw new Error("no model"); });
    const withCheckFiles = async (_home: string, _id: string, _paths: string[], run: (dir: string) => Promise<unknown>) => run(root);
    const run = runPipelineBatch({ context: { writer, job: claimed, params: {}, checkpoint: undefined },
      plan: { checkout, agent: "codex", setup: "mixed", ceiling: 200_000 } as PipelineInput["plan"],
      state: { ...initialState(), phase: "triage", chunks: 1, early: true, harvestDone: true, batches: 1 }, weekly: false, gaps: new Set(),
      deps: { tree: { withCheckFiles } as PipelineInput["deps"]["tree"], model, now: () => Date.parse(fixtureAt) } });
    await expect(run).rejects.toThrow("The run's sources were cleared. Start deep analysis again.");
    expect(model).not.toHaveBeenCalled();
  } finally { writer.close(); rmSync(root, { recursive: true, force: true }); }
});

it("bounds a batch that never gets a readable answer at six calls", async () => {
  const f = splitFixture(() => false, () => "not json");
  try {
    await f.run();
    // First read and its retry, then each half once with its own retry. Nothing splits further.
    expect(f.prompts).toHaveLength(6);
    const requests = f.model.mock.calls.map(([request]) => request);
    expect(requests[0]!.fixed).toContain("The source units follow.");
    expect(requests.map(request => request.fixed)).toEqual(Array(6).fill(requests[0]!.fixed));
  } finally { f.dispose(); }
});
