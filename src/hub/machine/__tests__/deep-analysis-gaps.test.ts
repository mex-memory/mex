import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { learnedTrialKey, reviewRowsKey } from "../../../learn-deeper/pipeline.js";
import { learnedRefusalKey } from "../../../knowledge/mutations.js";
import { LEARN_KIND } from "../../../learn-deeper/plan.js";
import { openRecord } from "../../../record/index.js";
import { readDeepAnalysis } from "../deep-analysis.js";
import { deepCoverageGaps } from "../deep-gaps.js";

it("explains incomplete review context in full sentences without passing through worker text", () => {
  const gaps = deepCoverageGaps([
    "Some left-side review bases did not match the recorded hunk.",
    "Some discussion comments or reviews exceeded the page limit.",
    "Some thread replies exceeded the reply limit.",
    "Some commit changes had unavailable file contents.",
    "unrecognized private error",
  ]);
  expect(gaps.map(row => row.label)).toEqual(["Earlier code", "Review replies", "Unverified changes", "Page limits", "Other checks"]);
  expect(gaps[0]?.detail).toContain("original code");
  expect(gaps[1]?.detail).toContain("final decision");
  expect(gaps[2]?.detail).toContain("mex couldn’t confirm file contents");
  expect(JSON.stringify(gaps)).not.toMatch(/hunk|left-side|private error/u);
});

it("distinguishes mex reading limits from intentional exclusions and unverified evidence", () => {
  const gaps = deepCoverageGaps([
    "Some changed paths exceeded the file page limit.",
    "Some discussion comments or reviews exceeded the page limit.",
    "Some thread replies exceeded the reply limit.",
    "Some authors' write access could not be verified.",
    "Review threads on changes the team later reverted were left out.",
    "Privacy checks withheld 1 code region or hunk.",
    "GitHub returned an incomplete list of thread replies.",
  ]);
  expect(gaps.filter(gap => gap.cause === "limit")).toMatchObject([
    { detail: expect.stringContaining("first 4 messages") },
    { detail: expect.stringMatching(/older run.*changed files.*comments.*reviews/u) },
  ]);
  expect(gaps.find(gap => gap.label === "Source availability")?.detail).toContain("thread replies");
  expect(gaps.filter(gap => gap.cause === "excluded").map(gap => gap.label)).toEqual(["Reverted changes", "Privacy"]);
  expect(gaps.filter(gap => gap.cause === "unverified").map(gap => gap.label)).toEqual(["Permissions"]);
});

it("clears resolved questions without rewriting the original outcome or flagging a partial report", () => {
  const base = mkdtempSync(join(tmpdir(), "mex-deep-decisions-"));
  const location = { home: join(base, ".mex"), isNetwork: () => false };
  const writer = openRecord({ ...location, projectPath: base, git: () => { throw new Error("No git"); } });
  try {
    const repo = writer.checkout(base)!.project_id;
    const job = randomUUID();
    const at = new Date().toISOString();
    const outcome = { sources: 5, learned: 2, keptAutomatically: 0, toConfirm: 2, dropped: 0 };
    writer.db.prepare(`INSERT INTO jobs(id,project_id,kind,state,created_at,updated_at,params,checkpoint)
      VALUES(?,?,?,'done',?,?,'{}',?)`).run(job, repo, LEARN_KIND, at, at, JSON.stringify({ outcome }));
    const save = writer.db.prepare("INSERT INTO settings VALUES(?,?,?)");
    save.run(repo, reviewRowsKey(job), JSON.stringify(["mx_example1", "mx_example2"].map(entryId =>
      ({ entryId, status: "proposed", claim: "Check the input" }))));
    const current = () => readDeepAnalysis(location, repo, job).run;
    expect(current()?.questions).toHaveLength(2);
    save.run(repo, learnedTrialKey("mx_example1"), "permanent");
    expect(current()?.questions.map(row => row.entryId)).toEqual(["mx_example2"]);
    save.run(repo, learnedRefusalKey("mx_example2"), "true");
    expect(current()).toMatchObject({ questions: [], rules: [], rulesIncomplete: false, outcome: { learned: 2 } });
  } finally {
    writer.close();
    rmSync(base, { recursive: true, force: true });
  }
});

it("shows why Deep analysis stopped before earlier coverage limits, without exposing a worker summary", () => {
  const base = mkdtempSync(join(tmpdir(), "mex-deep-gaps-"));
  const location = { home: join(base, ".mex"), isNetwork: () => false };
  const writer = openRecord({ ...location, projectPath: base, git: () => { throw new Error("No git"); } });
  try {
    const repo = writer.checkout(base)!.project_id;
    const job = randomUUID();
    const at = new Date().toISOString();
    const gaps = [
      "Analyses 1,625 of the 2,089 pull requests with comments from people (the newest); the rest would pass the run's limit.",
      "Privacy checks withheld 1 source text.",
    ];
    writer.db.prepare(`INSERT INTO jobs(id,project_id,kind,state,created_at,updated_at,params,checkpoint)
      VALUES(?,?,?,'done with gaps',?,?,'{}',?)`).run(job, repo, LEARN_KIND, at, at, JSON.stringify({ gaps }));
    const summary = writer.db.prepare("INSERT INTO job_results(job_id,batch,summary) VALUES(?,?,?)");
    const labels = () => readDeepAnalysis(location, repo, job).run?.gaps?.map(item => item.label);
    summary.run(job, 0, "Read 1,517 sources and kept 56 after sorting (20 dropped).");
    expect(labels()).toEqual(["Pull requests", "Privacy"]);
    summary.run(job, 1, "Source access changed. Run mex learn to start it again.");
    expect(labels()).toEqual(["Source access", "Pull requests", "Privacy"]);
    summary.run(job, 2, "The approved Git revision is no longer readable in this checkout.");
    expect(labels()).toEqual(["Repository changed", "Pull requests", "Privacy"]);
    summary.run(job, 3, "worker diagnostic: <private>source text</private>");
    expect(labels()).toEqual(["Pull requests", "Privacy"]);
    expect(JSON.stringify(readDeepAnalysis(location, repo, job))).not.toMatch(/worker diagnostic|source text/u);
    writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({ gaps, rawPurged: true }), job);
    expect(labels()).toEqual(["Interrupted run", "Pull requests", "Privacy"]);
  } finally {
    writer.close();
    rmSync(base, { recursive: true, force: true });
  }
});
