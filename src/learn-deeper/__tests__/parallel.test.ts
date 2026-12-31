import { isNormPrompt } from "./fixtures/gate.js";
import { expect, it, vi } from "vitest";
import { ModelRunError, type runModel } from "../../model-runner/index.js";
import * as budget from "../../model-runner/budget-queue.js";
import { recordedModelSpend } from "../../model-runner/consent.js";
import { openRecord } from "../../record/index.js";
import { ownerId, recoverInterruptedJobs, registerJobKind, requestJob, runOneBatch } from "../../record/jobs.js";
import { learningRunPrefix } from "../../record/learning-rows.js";
import { ZERO } from "../../record/usage.js";
import { renderAnalysisActivity } from "../../repo-start/analysis-screen.js";
import { readActivity } from "../activity.js";
import { ForgeClient } from "../forge.js";
import { documentCandidates } from "../harvest/documents.js";
import { DOC_CHAR_LIMIT } from "../harvest/estimate.js";
import { Gaps } from "../harvest/evidence.js";
import * as harvest from "../harvest/index.js";
import { createLearnKind } from "../job.js";
import { readObservations } from "../observations.js";
import { initialState, reviewRows } from "../pipeline.js";
import { packUnits, reviewUnits } from "../pr-units.js";
import { runStageCalls } from "../stage-calls.js";
import { Reviewers } from "../reviewers.js";
import { triagePrompt } from "../triage.js";
import { USAGE_LIMIT_WAIT, usageLimitMessage } from "../usage-limit.js";
import { accept, advance, claim, doc, docReply, jobRow, only, original, path, reply, repo, state, useLearningFixture } from "./fixtures/learning.js";
import { candidate, fixtureNorm } from "./fixtures/observations.js";

useLearningFixture();

const now = Date.parse("2026-12-01T00:00:00Z");
const at = "2026-11-30T00:00:00Z";
const deadPid = 2_000_000_000;
const sources = Array.from({ length: 6 }, (_, index) => {
  const number = index + 1;
  return candidate(number, fixtureNorm, { at, lines: [{
    id: "line-" + number, role: "maintainer", at, text: fixtureNorm, hunk: "context ".repeat(4_000),
  }] });
});
const baselineUnits = packUnits(reviewUnits(sources, initialState().version));
const baselinePrompts = baselineUnits.map(units => triagePrompt(units, initialState().version));

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

it("returns the same ordered results in two delays instead of six", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const check = async (width: number) => {
      const start = Date.now();
      const pending = runStageCalls(baselinePrompts.map((prompt, index) => async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 110));
        return { prompt, index };
      }), width);
      await vi.runAllTimersAsync();
      return { sorted: await pending, elapsed: Date.now() - start };
    };
    const before = await check(1), after = await check(3);
    expect(before.elapsed).toBe(660);
    expect(after).toEqual({ sorted: before.sorted, elapsed: 220 });
  } finally { vi.useRealTimers(); }
});

it.each(["serial", "normal", "usage limit", "dead worker", "cancel"] as const)(
  "preserves deep analysis results through %s",
  async scenario => {
    await accept();
    const writer = openRecord();
    try {
      const job = jobRow(writer), prefix = learningRunPrefix(job.id);
      const plan = { ...JSON.parse(job.params), ceiling: 2_000_000 };
      const v2 = { ...initialState(), early: true };
      const docs = documentCandidates({ id: path, at }, "doc", doc(), new Reviewers(), new Gaps());
      if (scenario === "serial") {
        vi.spyOn(budget, "supportsParallelModelCalls").mockReturnValue(false);
        Object.assign(v2, { phase: "triage", harvestDone: true, chunks: 1, batches: baselineUnits.length,
          counts: { "harvested.doc": docs.length, "harvested.conversation": sources.length, units: sources.length, "pr-units": sources.length } });
        const insert = writer.db.prepare("INSERT INTO settings VALUES(?,?,?)");
        insert.run(job.project_id, prefix + "cand.0", JSON.stringify([...sources, ...docs]));
        baselineUnits.forEach((units, i) => insert.run(job.project_id, prefix + "triage.units." + i, JSON.stringify(units)));
      }
      writer.db.prepare("UPDATE jobs SET checkpoint=?,params=? WHERE id=?")
        .run(JSON.stringify({ v2, prepared: plan, gaps: [] }), JSON.stringify(plan), job.id);

      const readTail = barrier();
      const firstCall = barrier();
      const threeCalls = barrier();
      const release = barrier();
      const page = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
        const name = new URL(String(url)).pathname.split("/").at(-1);
        if (name === "last") await readTail.promise;
        if (name === "first" || name === "last") return Response.json({});
        return Response.json({ full_name: original.slug, default_branch: "main", private: true });
      });
      const metadataPath = `/repos/${original.slug}`;
      const harvestPhasePaths = [metadataPath, `${metadataPath}/pages/first`, `${metadataPath}/pages/last`];
      const forgePaths = () => page.mock.calls.map(([url]) => new URL(String(url)).pathname);
      const expectIdentityRead = (call: [RequestInfo | URL, RequestInit?] | undefined) => {
        expect(call?.[0] && new URL(String(call[0])).pathname).toBe(metadataPath);
        expect(call?.[1]?.method ?? "GET").toBe("GET");
        expect(call?.[1]?.body).toBeUndefined();
      };
      const read = vi.spyOn(harvest, "harvestBatch").mockImplementation(async (_plan, cursor, deps) => {
        const index = cursor?.sources.merged?.newest.id === "first" ? 1 : 0;
        const point = { id: index === 0 ? "first" : "last", at };
        await deps!.client!.get(`/repos/${original.slug}/pages/${point.id}`);
        return { candidates: index === 0 ? sources.slice(0, 2) : [...sources.slice(2), ...docs], done: index === 1,
          cursor: { sources: { merged: { oldest: point, newest: point } } }, spentEstimate: 0, gaps: [],
          descriptions: { decisions: 0, plain: 0 } };
      });
      const forge = vi.fn(async () => new ForgeClient(original, "fixture", page));
      let attempts = 0, kill = false;
      const prompts: string[] = [];
      const model = vi.fn<typeof runModel>(async request => {
        if (request.role === "best") {
          return isNormPrompt(request.prompt) ? reply({ policies: [], norms: [] }) : docReply(request);
        }
        const admission = await budget.acquireModelAdmission({
          agent: request.agent, model: "fixture", projectPath: request.projectRoot, consented: request.consented,
        });
        expect(admission).toBeDefined();
        const index = ++attempts;
        prompts.push(request.prompt);
        if (index === 1) firstCall.resolve();
        if (index === 3) threeCalls.resolve();
        if (index <= 3) await release.promise;
        const output = reply({ o: [{ i: "i1", q: fixtureNorm, n: fixtureNorm, k: "tests",
          s: "repo", f: "stated", g: true, r: "unknown" }] });
        try {
          if (kill) throw new Error("Worker stopped.");
          admission!.finish({ ...ZERO, input: index, estimated: false, model: "fixture" }, true);
          if (scenario === "usage limit" && index === 2) throw new ModelRunError("usage_limit", "codex", undefined, "session");
          return output;
        } finally { admission!.close(); }
      });
      registerJobKind(createLearnKind({ client: forge, model, now: () => now }));
      const run = () => runOneBatch(writer, ownerId("foreground"), only(job));
      const checkResult = async () => {
        const finished = await advance(writer, job, row => state(row).v2?.phase === "write");
        expect(state(finished).v2.counts).toEqual({
          "harvested.conversation": 6, "harvested.doc": 1, units: 6, "pr-units": 6,
          "calls.triage": 6, "tokens.triage": 21, "observations.conversation": 6, "triage-kept": 6,
        });
        expect(await advance(writer, job)).toMatchObject({ state: "done", results: 1, tokens_used: 21 });
        expect(reviewRows(writer, job.project_id!, job.id)).toMatchObject([{ claim, route: "process-rule", status: "active" }]);
      };
      if (scenario === "serial") {
        release.resolve();
        await checkResult();
        expect(prompts).toEqual(baselinePrompts);
        expect(read).not.toHaveBeenCalled();
        return;
      }
      const batch = run();
      const awaitProgress = async (progress: Promise<void>) => {
        await Promise.race([progress, batch.then(() => {
          throw new Error("Job finished before reaching the fixture barrier: " + jobRow(writer).reason);
        })]);
      };
      try {
        await awaitProgress(firstCall.promise);
        expect(model).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledTimes(2);
        if (scenario === "dead worker") {
          expect(forge).toHaveBeenCalledTimes(1);
          expect(attempts).toBe(1);
          expect(forgePaths()).toEqual(harvestPhasePaths);
          expectIdentityRead(page.mock.calls[0]);
        }
        readTail.resolve();
        await awaitProgress(threeCalls.promise);
        expect(writer.db.prepare("SELECT count(*) n FROM model_batches WHERE state='running'").get()?.n).toBe(3);
        const activity = readActivity({ home: writer.location.home }, job.id)!;
        expect(renderAnalysisActivity(repo, activity, { width: 90 }).join("\n")).toContain("is working on 3 source batches");
        if (scenario === "dead worker") {
          expect(forge).toHaveBeenCalledTimes(1);
          expect(model).toHaveBeenCalledTimes(3);
          expect(attempts).toBe(3);
          expect(read).toHaveBeenCalledTimes(2);
          expect(forgePaths()).toEqual(harvestPhasePaths);
          kill = true;
          writer.db.prepare("UPDATE jobs SET owner=? WHERE id=?").run(ownerId("background", deadPid), job.id);
          writer.db.prepare("UPDATE model_batches SET pid=? WHERE state='running'").run(deadPid);
          expect(recoverInterruptedJobs(writer, ownerId("background"), () => false, true)).toBe(1);
          budget.recoverModelBatches(writer, now, () => false);
          expect(writer.db.prepare("SELECT count(*) n FROM model_batches WHERE state='interrupted'").get()?.n).toBe(3);
        }
        if (scenario === "cancel") requestJob(writer, job.id, "cancel");
      } finally {
        readTail.resolve();
        release.resolve();
        await batch;
      }

      if (scenario === "cancel") {
        expect(jobRow(writer)).toMatchObject({ state: "cancelled", tokens_used: 6, results: 0 });
        expect(attempts).toBe(3);
        expect(writer.setting(job.project_id!, prefix + "reply.triage.0")).toBeUndefined();
        return;
      }
      if (scenario === "usage limit") {
        const paused = jobRow(writer);
        expect(paused).toMatchObject({ state: "waiting", reason: USAGE_LIMIT_WAIT });
        expect(usageLimitMessage(state(paused).usageLimit)).toContain("Your work is saved.");
        expect(attempts).toBe(3);
        expect(recordedModelSpend(writer, job.id)).toBe(6);
        expect(writer.setting(job.project_id!, prefix + "reply.triage.0")).toBeDefined();
        expect(writer.setting(job.project_id!, prefix + "reply.triage.2")).toBeDefined();
        requestJob(writer, job.id, "resume");
        await run();
      }
      if (scenario === "dead worker") {
        expect(forge).toHaveBeenCalledTimes(1);
        expect(attempts).toBe(3);
        expect(read).toHaveBeenCalledTimes(2);
        expect(forgePaths()).toEqual(harvestPhasePaths);
        const harvestedCalls = page.mock.calls.length;
        kill = false;
        await run();
        expect(state(jobRow(writer)).gaps).toContain("A paid model reply could not be recovered after an interruption.");
        // Resume reopens the forge to revalidate source identity and visibility before paid work.
        expect(forge).toHaveBeenCalledTimes(2);
        expect(read).toHaveBeenCalledTimes(2);
        expect(model).toHaveBeenCalledTimes(6);
        expect(attempts).toBe(6);
        expect(page.mock.calls).toHaveLength(harvestedCalls + 1);
        expect(forgePaths()).toEqual([...harvestPhasePaths, metadataPath]);
        expectIdentityRead(page.mock.calls[harvestedCalls]);
        expect(page.mock.calls.slice(harvestedCalls).map(([url]) => new URL(String(url)).pathname)
          .filter(name => name.includes("/pages/"))).toEqual([]);
      }

      const finished = jobRow(writer);
      expect(read).toHaveBeenCalledTimes(2);
      expect(page.mock.calls.map(([url]) => new URL(String(url)).pathname).filter(name => name.includes("/pages/")))
        .toEqual([`/repos/${original.slug}/pages/first`, `/repos/${original.slug}/pages/last`]);
      expect(state(finished).v2).toMatchObject({ phase: "write", triaged: 6, counts: { "calls.triage": 6 } });
      expect(prompts).toEqual(scenario === "usage limit"
        ? [...baselinePrompts.slice(0, 3), ...baselinePrompts.slice(1, 2), ...baselinePrompts.slice(3)]
        : baselinePrompts);
      const observed = readObservations(writer.db, job.project_id!, at).map(row => row.pull).sort();
      expect(observed).toEqual(scenario === "dead worker" ? [4, 5, 6] : [1, 2, 3, 4, 5, 6]);
      expect(state(finished).v2.counts["tokens.triage"]).toBe(finished.tokens_used - (scenario === "usage limit" ? 2 : 0));
      if (scenario === "normal") await checkResult();
    } finally { writer.close(); }
  }, 60_000,
);

it("admits three document writers and counts replies that finish out of order", async () => {
  await accept();
  const writer = openRecord();
  try {
    const job = jobRow(writer);
    const plan = { ...JSON.parse(job.params), ceiling: 2_000_000 };
    const v2 = { ...initialState(), phase: "write", harvestDone: true, chunks: 3 };
    writer.db.prepare("UPDATE jobs SET checkpoint=?,params=? WHERE id=?")
      .run(JSON.stringify({ v2, gaps: [] }), JSON.stringify(plan), job.id);
    const insert = writer.db.prepare("INSERT INTO settings VALUES(?,?,?)");
    const prefix = learningRunPrefix(job.id);
    const released = Array.from({ length: 3 }, barrier);
    for (let i = 0; i < released.length; i++) {
      const docPath = `docs/contributing-${i}.md`;
      const source = candidate(i + 1, "Guidance. ".repeat(Math.ceil(DOC_CHAR_LIMIT / 18)), { kind: "doc", path: docPath });
      insert.run(job.project_id, prefix + "cand." + i, JSON.stringify([source]));
    }
    const allRunning = barrier();
    const completed: number[] = [];
    let running = 0;
    const model = vi.fn<typeof runModel>(async request => {
      const index = Number(/=== FILE docs\/contributing-(\d)\.md/u.exec(request.prompt)?.[1]);
      expect(released[index]).toBeDefined();
      const admission = await budget.acquireModelAdmission({
        agent: request.agent, model: "fixture", projectPath: request.projectRoot, consented: request.consented,
      });
      if (++running === 3) allRunning.resolve();
      try {
        await released[index]!.promise;
        admission!.finish({ ...ZERO, input: index + 1, estimated: false, model: "fixture" }, true);
        completed.push(index);
        return reply({ rules: [] });
      } finally { admission!.close(); }
    });
    registerJobKind(createLearnKind({ model, now: () => now }));
    const batch = runOneBatch(writer, ownerId("foreground"), only(job));
    const stalled = AbortSignal.timeout(10_000);
    try {
      await Promise.race([allRunning.promise, new Promise<never>((_resolve, reject) =>
        stalled.addEventListener("abort", () => reject(new Error("The document writers did not overlap.")), { once: true }))]);
      expect(writer.db.prepare("SELECT count(*) n FROM model_batches WHERE state='running'").get()?.n).toBe(3);
    } finally {
      for (const release of [...released].reverse()) release.resolve();
      await batch;
    }
    expect(completed).toEqual([2, 1, 0]);
    expect(state(jobRow(writer)).v2).toMatchObject({ phase: "finish", counts: { "calls.docs": 3, "tokens.docs": 6 } });
  } finally { writer.close(); }
}, 30_000);
