import { expect, it, vi } from "vitest";
import { setCheckoutEnabled } from "../../controls/index.js";
import "../../file-index/job.js";
import { patternId } from "../../file-index/classify.js";
import { serializeEntry } from "../../knowledge/entry.js";
import { publishNotes, snapshotNotes } from "../../knowledge/personal-store.js";
import { openIndex } from "../../file-index/read.js";
import { cachedVerdicts, runNative } from "../../knowledge/check.js";
import { recallLearned } from "../../knowledge/recall-learned.js";
import type { runModel } from "../../model-runner/index.js";
import { openRecord } from "../../record/index.js";
import { enqueueJob, ownerId, registerJobKind, runOneBatch, type JobRow } from "../../record/jobs.js";
import { createLearnKind } from "../job.js";
import { offerLearning } from "../offer.js";
import { gateReply, isGatePrompt } from "./fixtures/gate.js";
import { advance, binary, docReply, jobRow, notes, only, paraphrase, path, reply, repo, sourceId, useLearningFixture } from "./fixtures/learning.js";

useLearningFixture();

// An explicit learn can start on a registered checkout without repo-start's index job.
// The fixture supplies the forge and both model replies. The jobs and native proof are real.
it.each(["missing index", "ordinary build queued", "literal baseline", "proposed only", "no accepted rule"] as const)(
  "runs an explicit learn through local scope verification (%s)", async scenario => {
    const writer = openRecord({ projectPath: repo, isNetwork: () => false });
    try {
      const { path: checkout, project_id: projectId } = setCheckoutEnabled(writer, repo, true);
      const recordDirectory = writer.location.directory;
      const indexJobs = () => writer.db.prepare("SELECT * FROM jobs WHERE kind='file-index'").all() as unknown as JobRow[];
      expect(indexJobs()).toHaveLength(0);
      const ordinary = scenario === "ordinary build queued"
        ? enqueueJob(writer, { kind: "file-index", projectId, params: { checkout } }).job : undefined;
      const rejected = scenario === "no accepted rule";
      const proposed = scenario === "proposed only";
      const model = vi.fn<typeof runModel>(async request => {
        if (proposed && isGatePrompt(request.prompt)) return reply(gateReply(request.prompt, () => undefined));
        if (rejected && isGatePrompt(request.prompt)) return reply(gateReply(request.prompt, () => ({ verdict: "drop-maintainer" })));
        return docReply(request, sourceId, paraphrase);
      });
      registerJobKind(createLearnKind({ model }));
      const lines: string[] = [];
      await offerLearning({ root: checkout, projectId, interactive: true, explicit: true, confirm: async () => true,
        write: line => lines.push(line) });
      const learning = jobRow(writer);
      expect(learning, lines.join("\n")).toMatchObject({ state: "queued", project_id: projectId });
      const done = await advance(writer, learning);
      expect(done, String(done.reason)).toMatchObject({ state: "done", results: rejected ? 0 : 1 });
      expect(model.mock.calls.some(([request]) => isGatePrompt(request.prompt))).toBe(true);
      const published = notes(writer, done);
      const queued = indexJobs();
      if (rejected) {
        expect(published).toHaveLength(0);
        expect(queued).toHaveLength(0);
        return;
      }

      expect(published).toMatchObject([{ mex: { status: proposed ? "proposed" : "active", checks: expect.arrayContaining([
        expect.objectContaining({ kind: "scope", role: "complete", target: { glob: "**" } }),
      ]) } }]);
      if (proposed) {
        expect(queued).toHaveLength(0);
        return;
      }
      expect(queued).toHaveLength(1);
      const indexJob = queued[0]!;
      expect(indexJob).toMatchObject({ state: "queued", project_id: projectId });
      if (ordinary) expect(indexJob).toMatchObject({ id: ordinary.id, params: ordinary.params });
      else expect(JSON.parse(indexJob.params)).toEqual({ checkout, learnedFor: learning.id });

      // Store the actual pre-build verdict so this also exercises a checkout with a cached unknown.
      const id = published[0]!.mex.id;
      const literal = "npm run verify";
      if (scenario === "literal baseline") {
        // Add a real glob baseline like those produced by the pattern route.
        // No persistent index directory existed when the note was written.
        const entry = published[0]!;
        entry.mex.checks.push({ kind: "pattern", role: "supporting",
          target: { scope: "**", pattern: literal, match: "literal", expect: "present" }, saw: { count: 1 }, files: {} });
        const before = snapshotNotes(writer, projectId);
        publishNotes(writer, projectId, before, new Map([[id, serializeEntry(entry)]]), () => {});
      }
      const before = runNative(binary, { action: "evaluate", checkout, project_id: projectId,
        mex_home: writer.location.home, record_directory: recordDirectory, store: true });
      expect(before.stored).toBe(true);
      expect(before.results).toContainEqual(expect.objectContaining({ entry_id: id, verdict: "unknown",
        checks: expect.arrayContaining([expect.objectContaining({ kind: "scope", status: "floor" })]) }));
      const options = { projectPath: checkout, home: writer.location.home };
      expect(cachedVerdicts(options, projectId, checkout)?.get(id)).toBe("unknown");

      const calls = model.mock.calls.length;
      expect(await runOneBatch(writer, ownerId("background"), only(indexJob))).toBe("ran");
      expect(indexJobs()).toMatchObject([{ id: indexJob.id, state: "done", tokens_used: 0 }]);
      expect(model).toHaveBeenCalledTimes(calls);
      const index = openIndex({ checkout, projectId, recordDirectory });
      try {
        expect(index?.root).toBe(checkout);
        expect(index?.indexedPaths()).toContain(path);
        if (scenario === "literal baseline") {
          const key = patternId(literal);
          expect(index?.patternCounts("**", [key])).toEqual({ [key]: 1 });
        }
      } finally { index?.close(); }
      expect(recallLearned(id, options)).toMatchObject({ verdict: "held", action: "given", claim: paraphrase });
    } finally { writer.close(); }
  }, 60_000);
