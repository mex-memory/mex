import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { setCheckoutEnabled } from "../../controls/index.js";
import { buildIndex } from "../../file-index/build.js";
import { runCheck } from "../../knowledge/check.js";
import type { runModel } from "../../model-runner/index.js";
import { openRecord } from "../../record/index.js";
import { enqueueJob, registerJobKind } from "../../record/jobs.js";
import { learningRunPrefix } from "../../record/learning-rows.js";
import { splitBundledNorm } from "../bundled.js";
import type { Candidate } from "../harvest/types.js";
import { createLearnKind } from "../job.js";
import { readObservations } from "../observations.js";
import { initialState, reviewRows, trialReceiptKey } from "../pipeline.js";
import { LEARN_KIND, Plan } from "../plan.js";
import { reviewUnits } from "../pr-units.js";
import { sourceDigest } from "../source.js";
import { gateReply, isGatePrompt, isNormPrompt } from "./fixtures/gate.js";
import { advance, commit, fixture, hook, notes, original, reply, repo, useLearningFixture } from "./fixtures/learning.js";

useLearningFixture();

const path = "records.ts";
const claim = "Use redacted customer records for audit logs.";
const literal = "audit(customer)";
function land(text: string) {
  writeFileSync(join(repo, path), text + "\n");
  return { path, commit: commit("Update customer logging"), text, hash: sourceDigest(text), start: 1, end: 1 };
}

it.each(["keep", "missing", "bundled", "failed proof", "no pattern", "not acted on", "resume v34"] as const)(
  "publishes a plain-language review only with a proven stop and explicit approval (%s)", async mode => {
    const before = land("audit(customer);");
    const after = land("audit(redact(customer));");
    const text = mode === "bundled" ? "Use redacted customer records for audit logs and remove addresses from European reports." : claim;
    // An ordinary bundled draft could split into prose. Neither part may inherit this stop.
    if (mode === "bundled") expect(splitBundledNorm(text)).toHaveLength(2);
    const at = new Date(Date.now() - 60_000).toISOString();
    const node = "PRRC_fixture", reviewer = sourceDigest("reviewer"), hash = sourceDigest(text);
    const candidate: Candidate = {
      id: "gh:thread:1", kind: "review-thread", prState: "merged", pull: 1, path, at, text, hash,
      link: "https://github.com/example/memory/pull/1#discussion_r1", nodeIds: [node], reviewers: [reviewer],
      lines: [{ id: node, role: "maintainer", path, text, at, hash, reviewer }], commentHashes: { [node]: hash },
      code: { before, after, anchor: before.text }, signal: "strong",
      weights: { actedOn: mode !== "not acted on", familiar: false, guidelineLink: false, generalising: true, smallPr: true, hotUnknown: false },
    };
    const model = vi.fn<typeof runModel>(async ({ prompt, role }) => {
      if (role === "cheap") return reply({ o: [{ i: "i1", q: text, n: text, k: "conventions", s: "repo", f: "stated", g: true, r: "changed" }] });
      if (isNormPrompt(prompt)) return reply({ norms: [{ text, kind: "conventions", scope: "repo", support: ["o1"], patternable: true }] });
      if (isGatePrompt(prompt)) return reply(gateReply(prompt, rule => mode === "missing" ? undefined
        : { verdict: mode === "bundled" && rule.text === text ? "drop-bundled" : "keep" }));
      expect(prompt).toMatch(/^Find a code pattern/u);
      if (mode === "no pattern") return reply({ patterns: [{ id: "p1", when: [] }] });
      // A trigger also matching the fixed example must fail both proof attempts.
      return reply({ patterns: [{ id: "p1", when: [{ type: "anti", match: "literal", pattern: mode === "failed proof" ? "audit(" : literal }],
        fix: { pair: 0, start: 1, end: 1 }, examples: { flag: before.text, ok: after.text } }] });
    });

    const writer = openRecord({ home: join(fixture, ".mex"), projectPath: repo, isNetwork: () => false });
    try {
      const { project_id: project, path: checkout } = setCheckoutEnabled(writer, repo, true);
      const index = () => buildIndex({ root: checkout, projectId: project, recordDirectory: writer.location.directory, workers: 0 });
      await index();
      const plan = Plan.parse({ checkout, head: after.commit, origin: original, source: original, visibility: "private",
        agent: "codex", setup: "best-only", since: new Date(Date.now() - 86_400_000).toISOString(), until: new Date().toISOString(),
        preferred: [], pulls: [], docs: [], gaps: [], estimate: 100_000, ceiling: 150_000, harvest: { mode: "backfill" } });
      registerJobKind(createLearnKind({ model }));
      const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId: project, params: plan });
      // Resume just after harvest so the pipeline still sorts, writes, proves, gates and publishes.
      const state = { ...initialState(), phase: "triage", chunks: 1, batches: 1, harvestDone: true };
      if (mode === "resume v34") state.version = 34;
      writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({ pull: 0, doc: 0, gaps: [], v2: state }), job.id);
      const put = writer.db.prepare("INSERT INTO settings VALUES(?,?,?)");
      put.run(project, learningRunPrefix(job.id) + "cand.0", JSON.stringify([candidate]));
      put.run(project, learningRunPrefix(job.id) + "triage.units.0", JSON.stringify(reviewUnits([candidate], state.version)));
      const result = await advance(writer, job);
      expect(result.state, String(result.reason)).toMatch(/^done/u);
      expect(readObservations(writer.db, project, plan.since)).toMatchObject([{
        source: { node, reviewers: [reviewer] }, stated_as_rule: true, response: "changed",
      }]);
      const { counts } = JSON.parse(writer.setting(project, trialReceiptKey(job.id))!);
      const blocked = mode === "not acted on" || mode === "resume v34";
      const unproven = mode === "failed proof" || mode === "no pattern";
      expect(counts["calls.pattern"] ?? 0).toBe(blocked ? 0 : 1);
      if (blocked) expect(counts["norm-dropped.unnamed"]).toBe(1);
      if (unproven) expect(counts["proof-dropped"]).toBe(1);
      if (mode === "failed proof") expect(counts["calls.pattern-repair"]).toBe(1);
      expect(counts["calls.gate"] ?? 0).toBe(blocked || unproven ? 0 : mode === "missing" ? 2 : 1);
      if (mode === "missing") expect(counts["gate.missing"]).toBe(1);
      if (mode === "bundled") expect(counts["gate.drop-bundled"]).toBe(1);
      const rows = reviewRows(writer, project, job.id);
      const saved = notes(writer, job);
      if (mode === "keep") {
        expect(counts["gate.keep"]).toBe(1);
        expect(rows).toMatchObject([{ claim, proven: true, support: 1, status: "active" }]);
        expect(saved).toMatchObject([{ mex: { scope: ["**"], when: [{ type: "anti", match: "literal", pattern: literal }] } }]);
        await index();
        expect(runCheck({ projectPath: checkout }).entries).toContainEqual(expect.objectContaining({ id: rows[0]!.entryId, verdict: "held" }));
      } else {
        expect(rows).toEqual([]);
        expect(saved).toEqual([]);
      }
      const edit = (line: string) => hook("PreToolUse", "audit", { tool_name: "apply_patch", tool_input: { command:
        "*** Begin Patch\n*** Update File: " + path + "\n@@\n-" + after.text + "\n+" + line + "\n*** End Patch" } });
      expect(hook("SessionStart", "audit", { source: "startup" })).not.toContain(text);
      expect(edit("audit(redact(other));")).not.toContain('"deny"');
      const response = edit(before.text);
      expect(response.includes('"deny"'), response).toBe(mode === "keep");
      if (mode === "keep") expect(response).toContain(after.text);
      else expect(response).not.toContain(text);
    } finally { writer.close(); }
  }, 60_000);
