import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { setCheckoutEnabled } from "../../controls/index.js";
import "../../file-index/job.js";
import { recallLearned } from "../../knowledge/recall-learned.js";
import type { runModel } from "../../model-runner/index.js";
import { openRecord } from "../../record/index.js";
import { ownerId, registerJobKind, runOneBatch, type JobRow } from "../../record/jobs.js";
import { createLearnKind } from "../job.js";
import { offerLearning } from "../offer.js";
import { gateReply, isGatePrompt } from "./fixtures/gate.js";
import { advance, commit, jobRow, notes, only, path, reply, repo, useLearningFixture } from "./fixtures/learning.js";

useLearningFixture();

it("requires every independently changeable passage through the writer, gate, index and native checks", async () => {
  const main = "Request review before submitting a public API change.";
  const extra = "Use the compatibility form for public API reviews.";
  const claim = "Before submitting a public API change, request review using the compatibility form.";
  const edit = (rule: string) => writeFileSync(join(repo, path), "# Development\n\n" + main + "\n\n## Compatibility\n\n" + rule + "\n");
  edit(extra);
  commit("Document the form in a separate section");
  const writer = openRecord({ projectPath: repo, isNetwork: () => false });
  try {
    const { path: checkout, project_id: projectId } = setCheckoutEnabled(writer, repo, true);
    const model = vi.fn<typeof runModel>(async request => {
      if (isGatePrompt(request.prompt)) return reply(gateReply(request.prompt));
      return reply({ rules: [{ text: claim, source: path, kind: "process", scope: "repo",
        quote: main, also: [{ source: path, quote: extra }] }] });
    });
    registerJobKind(createLearnKind({ model }));
    const lines: string[] = [];
    await offerLearning({ root: checkout, projectId, interactive: true, explicit: true, confirm: async () => true,
      write: line => lines.push(line) });
    const done = await advance(writer, jobRow(writer));
    expect(done, lines.join("\n")).toMatchObject({ state: "done", results: 1 });
    const gate = model.mock.calls.map(([req]) => req.prompt).find(isGatePrompt);
    expect(gate).toContain(JSON.stringify([main, extra]));
    expect(gate).toContain("uncited passage");
    const published = notes(writer, done);
    expect(published).toHaveLength(1);
    const mex = published[0]!.mex;
    expect(mex.status).toBe("active");
    expect(mex.checks.filter(check => check.kind === "quote").map(check => check.target.exact)).toEqual([main, extra]);
    const index = writer.db.prepare("SELECT * FROM jobs WHERE kind='file-index'").get() as unknown as JobRow;
    expect(await runOneBatch(writer, ownerId("background"), only(index))).toBe("ran");
    const recall = () => recallLearned(mex.id, { projectPath: checkout, home: writer.location.home });
    expect(recall()).toMatchObject({ verdict: "held", action: "given" });
    edit("No form is needed for public API reviews.");
    const changed = recall();
    expect(changed).toBeDefined();
    expect(["broken", "changed"]).toContain(changed?.verdict);
    expect(["withheld", "replaced"]).toContain(changed?.action);
    expect(model).toHaveBeenCalledTimes(2);
  } finally { writer.close(); }
}, 60_000);
