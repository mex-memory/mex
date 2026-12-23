import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { behaviorHookBinary } from "../../hooks/__tests__/fixtures/behavior-hook.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEntry, serializeEntry } from "../../knowledge/entry.js";
import { propose, type Proposal } from "../../knowledge/gate.js";
import { openRecord, type RecordWriter } from "../../record/index.js";
import { enqueueJob } from "../../record/jobs.js";
import { learnedTrialKey, reviewRowsKey, type ReviewRow } from "../../learn-deeper/pipeline.js";
import { LEARNED_TRIAL_LABEL } from "../../learn-deeper/trial-outcomes.js";
import { parseEdits } from "../../learn-deeper/would-fire.js";
import { parseVerify, VERIFY_TIMEOUT_MS } from "../../learn-deeper/verify.js";
import { learnedQuestionsKey, learnedRefusalKey, learnedReviewedKey, learnedWaitingKey } from "../../knowledge/mutations.js";
import { ZERO } from "../../record/usage.js";
import { listLearnedRules, reviewLearned } from "../review-list.js";
import { settleLearned } from "../rule-questions.js";

let suite: string, binary: string, base: string, root: string, home: string, project: string, writer: RecordWriter;
const options = () => ({ home, projectPath: root, isNetwork: () => false });
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
const notePath = (id: string) => join(home, "projects", project, "notes", `${id}.md`);

beforeAll(async () => {
  suite = realpathSync(mkdtempSync(join(tmpdir(), "mex-review-list-")));
  binary = await behaviorHookBinary(suite);
}, 300_000);
afterAll(() => rmSync(suite, { recursive: true, force: true }));
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(suite, "case-"))); root = join(base, "repo"); home = join(base, ".mex");
  mkdirSync(join(root, "src"), { recursive: true });
  git("init", "-q", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(root, "package.json"), '{"scripts":{"test":"vitest"}}\n');
  writeFileSync(join(root, "src", "api.ts"), "export const ok = 1;\n");
  git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  vi.stubEnv("MEX_HOOK_BINARY", binary); vi.stubEnv("MEX_HOME", base);
  writer = openRecord(options()); project = writer.checkout(root)!.project_id;
});
afterEach(() => { vi.unstubAllEnvs(); writer.close(); rmSync(base, { recursive: true, force: true }); });

const learned = (key: string, claim: string, pattern: string, status: "active" | "proposed"): Proposal => ({
  producer: "learn-deeper", key, kind: "rule", text: `${claim} The reviewers asked for it.`, oneLine: claim, evidenceClass: "review",
  source: { type: "review", ref: "https://github.com/acme/app/pull/1" }, model: { id: "fixture", version: "fixture-1" },
  anchors: { scope: ["src/**"], when: [{ type: "anti", match: "literal", pattern }] },
  checks: [{ kind: "source", role: "supporting", target: { file: "package.json" } }], status, label: "Learned from 2 PRs, 1 maintainer",
});

async function finishedRun(rows: Array<{ id: string; claim: string; status: "active" | "proposed" } & Partial<ReviewRow>>): Promise<string> {
  await import("../../learn-deeper/job.js");
  const { job } = enqueueJob(writer, { kind: "learn-deeper", projectId: project, params: {} });
  writer.db.prepare("UPDATE jobs SET state='done', finished_at=? WHERE id=?").run(new Date().toISOString(), job.id);
  const review: ReviewRow[] = rows.map(({ id, ...row }) => ({ entryId: id, label: "Learned from 2 PRs, 1 maintainer", support: 2, reviewers: 1,
    proven: true, route: "code-rule", signal: "strong", link: "https://github.com/acme/app/pull/1", ...row }));
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(project, reviewRowsKey(job.id), JSON.stringify(review));
  return job.id;
}

it("reads past commits' added lines with their line numbers", () => {
  const edits = parseEdits(["\u0000commit abc", "diff --git a/src/x.ts b/src/x.ts", "--- a/src/x.ts", "+++ b/src/x.ts", "@@ -3,0 +4,2 @@",
    "+console.log(a)", "+keep()", "\u0000commit def", "diff --git a/old.ts b/old.ts", "+++ /dev/null"].join("\n"));
  expect(edits).toEqual([{ commit: "abc", path: "src/x.ts", added: "console.log(a)\nkeep()\n", removed: "", addedLines: [{ line: 4, text: "console.log(a)" }, { line: 5, text: "keep()" }] }]);
  expect(parseEdits(["\u0000commit abc", "+++ b/src\\api.ts", "@@ -0,0 +1,1 @@", "+x"].join("\n"))[0]?.path).toBe("src/api.ts");
});

it("lists learned rules, shows what would have stopped the person's own commits, and applies ticks", async () => {
  const [a, b] = await propose([{ ...learned("a", "Log through apiLogger, not console.log.", "console.log(", "active"),
    label: LEARNED_TRIAL_LABEL + "Fixture" },
    learned("b", "Read config through loadConfig, not process.env.", "process.env.", "proposed")], options());
  if (a?.status !== "accepted" || b?.status !== "accepted") throw new Error(JSON.stringify([a, b]));
  writeFileSync(join(root, "src", "api.ts"), "export const ok = 1;\nconsole.log(ok);\n");
  git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-qm", "debug");
  await finishedRun([{ id: a.entryId, claim: "Log through apiLogger, not console.log.", status: "active" },
    { id: b.entryId, claim: "Read config through loadConfig, not process.env.", status: "proposed" }]);
  const lines: string[] = [];
  const keys = ["1", "2", "enter"];
  const result = await reviewLearned({ root, projectId: project, write: line => lines.push(line), mode: { color: false, ascii: true } as never,
    interactive: true, env: process.env, home, keys: async () => keys.shift()! });
  expect(result).toEqual({ kept: 2, trials: 0, waiting: 0, dropped: 0 });
  const text = lines.join("\n");
  expect(text).toContain("Scoped trials");
  expect(text).toContain("1. [ ] Log through apiLogger");
  expect(text).toContain("2. [ ] Read config");
  expect(text.replace(/\s+/gu, " ")).toMatch(/Would have stopped an edit at [0-9a-f]{7} src\/api\.ts:2\. On trial\./u);
  expect(text).toContain(a.entryId);
  expect(text).toContain("mex rules --learned");
  expect(writer.setting(project, learnedTrialKey(a.entryId))).toBe("permanent");
  expect(parseEntry(readFileSync(notePath(a.entryId), "utf8")).mex.source.label).not.toContain(LEARNED_TRIAL_LABEL);
  expect(parseEntry(readFileSync(notePath(b.entryId), "utf8")).mex.status).toBe("active");
  // Reviewed once: the next `mex` says nothing more, and `mex learn --review` still opens the list.
  const after: string[] = [];
  expect(await settleLearned({ root, projectId: project, write: line => after.push(line), mode: { color: false, ascii: true } as never, interactive: true, env: process.env, home, keys: async () => "enter" })).toBeUndefined();
  expect(after).toEqual([]);
  expect(await reviewLearned({ root, projectId: project, write: () => {}, mode: { color: false, ascii: true } as never, interactive: true, env: process.env, home, keys: async () => "q" })).toBeUndefined();
});

it("includes matching live trials in setup replay data with no open questions", async () => {
  const [hit, miss] = await propose([
    { ...learned("replay-hit", "Use the request logger.", "console.log(", "active"), label: LEARNED_TRIAL_LABEL + "Fixture" },
    { ...learned("replay-miss", "Use the pooled client.", "new Client(", "active"), label: LEARNED_TRIAL_LABEL + "Fixture" },
  ], options());
  if (hit?.status !== "accepted" || miss?.status !== "accepted") throw new Error(JSON.stringify([hit, miss]));
  writeFileSync(join(root, "src", "api.ts"), "console.log('request');\n");
  git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-qm", "log request");
  await finishedRun([hit, miss].map(({ entryId }) => ({ id: entryId, status: "active", claim: "" })));
  const lines: string[] = [];
  const result = await settleLearned({ root, projectId: project, write: line => lines.push(line),
    mode: { plain: true, color: false, ascii: true, width: 110 }, interactive: true, env: process.env, home,
    keys: async () => { throw new Error("Matching live trials should not ask a question"); } });
  expect(result?.replay).toEqual([{ entryId: hit.entryId, commit: git("rev-parse", "HEAD"),
    path: "src/api.ts", kind: "stop", line: 1, trial: true, hypothetical: true }]);
  expect(lines.join(" ")).toContain("On trial.");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await listLearnedRules(root, true);
    expect(JSON.parse(log.mock.lastCall![0]).replay).toEqual(result?.replay);
  } finally { log.mockRestore(); }
});

it("leaves unticked rules waiting, and asks nothing without a terminal", async () => {
  const [a] = await propose([learned("c", "Use the pooled client in src.", "new Client(", "proposed")], options());
  if (a?.status !== "accepted") throw new Error(JSON.stringify(a));
  await finishedRun([{ id: a.entryId, claim: "Use the pooled client in src.", status: "proposed" }]);
  const quiet: string[] = [];
  expect(await reviewLearned({ root, projectId: project, write: line => quiet.push(line), mode: { color: false, ascii: true } as never, interactive: false, env: process.env, home })).toBeUndefined();
  expect(quiet.join("\n")).toContain("needs a person at a terminal: run `mex learn --review` there");
  expect(parseEntry(readFileSync(notePath(a.entryId), "utf8")).mex.status).toBe("proposed");
  const result = await reviewLearned({ root, projectId: project, write: () => {}, mode: { color: false, ascii: true } as never, interactive: true, env: process.env, home, keys: async () => "enter" });
  // Enter alone never retires a rule: an unticked one keeps waiting, and `mex rules --learned` still lists it.
  expect(result).toEqual({ kept: 0, trials: 0, waiting: 1, dropped: 0 });
  expect(writer.setting(project, `knowledge.retired.${a.entryId}`)).toBeUndefined();
  expect(parseEntry(readFileSync(notePath(a.entryId), "utf8")).mex.status).toBe("proposed");
});

it("drops only unticked trials when the bulk choice is saved", async () => {
  const trial = (key: string, claim: string, pattern: string) => ({
    ...learned(key, claim, pattern, "active"), label: LEARNED_TRIAL_LABEL + "Fixture",
  });
  const [kept, dropped, waiting] = await propose([
    trial("keep-trial", "Use the checked loader.", "bareLoad("),
    { ...trial("drop-trial", "Publish from the signed release lane.", "barePublish("), anchors: { scope: ["**"] } },
    learned("waiting", "Use the pooled client.", "new Client(", "proposed"),
  ], options());
  if (kept?.status !== "accepted" || dropped?.status !== "accepted" || waiting?.status !== "accepted") {
    throw new Error(JSON.stringify([kept, dropped, waiting]));
  }
  const job = await finishedRun([kept, dropped, waiting].map((result, i) => ({
    id: result.entryId, claim: "", status: i < 2 ? "active" : "proposed",
  })));
  const lines: string[] = [];
  const review = (keys: string[]) => reviewLearned({ root, projectId: project, write: line => lines.push(line),
    mode: { plain: true, color: false, ascii: true, width: 80 }, interactive: true, env: process.env, home,
    keys: async () => keys.shift() ?? "quit" });

  expect(await review(["d", "q"])).toBeUndefined();
  expect(writer.setting(project, learnedReviewedKey(job))).toBeUndefined();
  expect(parseEntry(readFileSync(notePath(dropped.entryId), "utf8")).mex.status).toBe("active");
  expect(await review(["1", "d", "enter"])).toEqual({ kept: 1, trials: 0, waiting: 1, dropped: 1 });
  expect(lines).toContain("Repo-wide trials");
  expect(lines).toContain("Enter drops unticked trials. Press d to undo.");
  expect(writer.setting(project, learnedTrialKey(kept.entryId))).toBe("permanent");
  expect(parseEntry(readFileSync(notePath(dropped.entryId), "utf8")).mex.status).toBe("retired");
  expect(writer.setting(project, learnedRefusalKey(dropped.entryId))).toBeTruthy();
  expect(parseEntry(readFileSync(notePath(waiting.entryId), "utf8")).mex.status).toBe("proposed");
});

it("keeps a repo-wide process rule in the repo-wide group", async () => {
  const handIn = { type: "hand-in" as const, match: "structural" as const, pattern: "hand-in" };
  const trial = (key: string, claim: string, scope: string[]) => ({
    ...learned(key, claim, "commit", "active"), label: LEARNED_TRIAL_LABEL + "Fixture",
    anchors: { scope, when: [handIn] },
  });
  const [wide, file] = await propose([
    trial("wide-hand-in", "Commit messages start with a conventional prefix.", ["**"]),
    trial("file-hand-in", "Update the changelog fragment in src/api.ts.", ["src/api.ts"]),
  ], options());
  if (wide?.status !== "accepted" || file?.status !== "accepted") throw new Error(JSON.stringify([wide, file]));
  await finishedRun([wide, file].map(result => ({ id: result.entryId, claim: "", status: "active" as const })));
  const lines: string[] = [];
  expect(await reviewLearned({ root, projectId: project, write: line => lines.push(line),
    mode: { plain: true, color: false, ascii: true, width: 80 }, interactive: true, env: process.env, home,
    keys: async () => "q" })).toBeUndefined();
  expect(lines).toContain("Repo-wide trials");
  expect(lines).toContain("Scoped trials");
});

it("lists a review row from a weekly run that failed", async () => {
  const [a] = await propose([learned("w", "Use the pooled client in src.", "new Client(", "proposed")], options());
  if (a?.status !== "accepted") throw new Error(JSON.stringify(a));
  const id = await finishedRun([{ id: a.entryId, claim: "Use the pooled client in src.", status: "proposed" }]);
  writer.db.prepare("UPDATE jobs SET kind='learn-deeper-weekly', state='failed', reason='the run stopped' WHERE id=?").run(id);
  const lines: string[] = [];
  expect(await reviewLearned({ root, projectId: project, write: line => lines.push(line), mode: { color: false, ascii: true } as never,
    interactive: true, env: process.env, home, keys: async () => "q" })).toBeUndefined();
  expect(lines.join("\n")).toContain("Use the pooled client");
});

it("leaves everything as it is when the person decides later", async () => {
  const [a] = await propose([learned("d", "Use the pooled client in src.", "new Client(", "proposed")], options());
  if (a?.status !== "accepted") throw new Error(JSON.stringify(a));
  await finishedRun([{ id: a.entryId, claim: "Use the pooled client in src.", status: "proposed" }]);
  expect(await reviewLearned({ root, projectId: project, write: () => {}, mode: { color: false, ascii: true } as never, interactive: true, env: process.env, home, keys: async () => "q" })).toBeUndefined();
  expect(parseEntry(readFileSync(notePath(a.entryId), "utf8")).mex.status).toBe("proposed");
});

it("checks a waiting rule from pinned evidence only after consent and stages the answer until save", async () => {
  const [a] = await propose([learned("e", "Use the pooled client in src.", "new Client(", "proposed")], options());
  if (a?.status !== "accepted") throw new Error(JSON.stringify(a));
  await finishedRun([{ id: a.entryId, claim: "Use the pooled client in src.", status: "proposed" }]);
  vi.spyOn(await import("../../learn-deeper/offer.js"), "chooseAgent").mockReturnValue("claude");
  const model = vi.fn(async (request: Parameters<typeof import("../../model-runner/index.js").runModel>[0]) => {
    expect(request.readOnlyTools).toBeUndefined();
    expect(request.executionDirectory).toBeUndefined();
    expect(request.projectRoot).toBe(root);
    expect(request.timeoutMs).toBe(VERIFY_TIMEOUT_MS);
    expect(request.prompt).toContain("export const ok = 1;");
    return { text: JSON.stringify({ verdict: "keep", evidence: ["src/api.ts:1"] }), selectedModel: "fixture", usage: { ...ZERO, model: "fixture", estimated: false } };
  });
  const keys = ["v", "1", "n", "v", "1", "enter", "enter"], lines: string[] = [];
  const result = await reviewLearned({ root, projectId: project, write: line => lines.push(line), mode: { color: false, ascii: true } as never,
    interactive: true, env: process.env, home, keys: async () => {
      if (keys.length === 4) expect(model).not.toHaveBeenCalled();
      if (keys.length === 1) expect(parseEntry(readFileSync(notePath(a.entryId), "utf8")).mex.status).toBe("proposed");
      return keys.shift()!;
    }, model: model as never });
  const screen = lines.join(" ").replace(/ +/gu, " ");
  expect(screen).toContain("It uses your plan.");
  expect(screen).not.toMatch(/tokens/u);
  expect(model).toHaveBeenCalledTimes(1);
  expect(result).toEqual({ kept: 1, trials: 0, waiting: 0, dropped: 0 });
  expect(parseEntry(readFileSync(notePath(a.entryId), "utf8")).mex.status).toBe("active");
});

it("requires a verify answer to cite a file and lines shown in the evidence", () => {
  const files = [{ path: "src/api.ts", lines: [{ line: 1, text: "export const ok = 1;" }] }];
  const parse = (site: string) => parseVerify(JSON.stringify({ verdict: "drop", evidence: [site] }), files);
  for (const site of ["src/missing.ts:3", "src/api.ts", "src:1", "src/api.ts:99", "src/api.ts:1-99", "C:\\src\\api.ts:1", "../src/api.ts:1"]) {
    expect(parse(site)).toBeUndefined();
  }
  expect(parse("src\\api.ts:1")).toEqual({ verdict: "drop", evidence: ["src/api.ts:1"] });
  expect(parseVerify("not json", files)).toBeUndefined();
});

it("keeps all older review rows accessible and applies the choices only on Enter", async () => {
  const proposals = Array.from({ length: 12 }, (_, i) =>
    learned(`page-${i}`, `Use adapter ${i + 1} when serving its endpoint.`, `specificAdapter${i + 1}(`, "active"));
  const rows = (await propose(proposals, options())).map((result, i) => {
    if (result.status !== "accepted") throw new Error(JSON.stringify(result));
    return { id: result.entryId, claim: proposals[i]!.oneLine!, status: "active" as const };
  });
  const job = await finishedRun(rows);
  const lines: string[] = [];
  const review = (keys: string[]) => reviewLearned({ root, projectId: project, write: line => lines.push(line),
    mode: { plain: true, color: false, ascii: true, width: 80 }, interactive: true, env: process.env, home,
    keys: async () => keys.shift() ?? "quit" });

  expect(await review(["1", "12", "q"])).toBeUndefined();
  expect(writer.setting(project, learnedReviewedKey(job))).toBeUndefined();
  expect(writer.setting(project, learnedRefusalKey(rows[0]!.id))).toBeUndefined();
  expect(rows.every(({ id }) => parseEntry(readFileSync(notePath(id), "utf8")).mex.status === "active")).toBe(true);

  expect(await review(["1", "12", "enter"])).toEqual({ kept: 10, trials: 0, waiting: 2, dropped: 0 });
  expect(lines.join("\n")).toContain("12 learned - 12 to confirm");
  expect(lines.join("\n")).toContain("12. [ ] Use adapter 12 when serving its endpoint.");
  expect(writer.setting(project, learnedReviewedKey(job))).toBeTruthy();
  for (const row of [rows[0]!, rows[11]!]) {
    expect(parseEntry(readFileSync(notePath(row.id), "utf8")).mex.status).toBe("proposed");
    expect(writer.setting(project, `knowledge.retired.${row.id}`)).toBeUndefined();
  }
});

it("renders the entry rationale, short fix and source safely at 80 columns", async () => {
  const [result] = await propose([learned("details", "Use the checked decoder.", "bareDecode(", "proposed")], options());
  if (result?.status !== "accepted") throw new Error(JSON.stringify(result));
  const raw = readFileSync(notePath(result.entryId), "utf8");
  const entry = parseEntry(raw);
  entry.text = "Use the checked decoder. It handles caf\u00e9 records and \x1b[31mrecovers\x1b[0m safely. " + "More context. ".repeat(8);
  entry.mex.fix = { snippet: "return checkedDecode(record);", path: "src/api.ts", commit: git("rev-parse", "HEAD"), lines: "1-1" };
  entry.mex.practice = { verdict: "followed", form: "pr-title", check: { form: "pr-title", pattern: "." },
    n: 10, follows: 9, newest: 10, prs: [10, 9, 8, 7, 6, 5, 4, 3, 2, 1], until: "2026-05-01T00:00:00.000Z" };
  writeFileSync(notePath(result.entryId), serializeEntry(entry));
  await finishedRun([{ id: result.entryId, claim: "Old receipt claim", status: "proposed" }]);
  const lines: string[] = [];
  await reviewLearned({ root, projectId: project, write: line => lines.push(line), mode: { plain: true, color: false, ascii: true, width: 80 },
    interactive: true, env: process.env, home, keys: async () => "q" });
  expect(lines).toContain("1. [ ] Use the checked decoder.");
  expect(lines.join(" ")).toContain("Why: It handles cafe records and recovers safely.");
  expect(lines.join(" ")).toContain("Followed in 9 of the team's last 10 matching pull requests.");
  expect(lines).toContain("   Fix: return checkedDecode(record);");
  expect(lines.join(" ")).toContain("Source: PR #1 - https://github.com/acme/app/pull/1");
  expect(lines.every(line => line.length <= 80 && /^[ -~]*$/u.test(line))).toBe(true);
  expect(lines.join(" ")).not.toContain("Old receipt claim");
});

it.each(["keep", "drop"] as const)("leaves a verify recommendation to %s unapplied on quit", async verdict => {
  const [entry] = await propose([learned("verify-quit", "Use the checked loader.", "bareLoad(", "proposed")], options());
  if (entry?.status !== "accepted") throw new Error(JSON.stringify(entry));
  const job = await finishedRun([{ id: entry.entryId, claim: "Use the checked loader.", status: "proposed" }]);
  const choose = vi.spyOn(await import("../../learn-deeper/offer.js"), "chooseAgent").mockReturnValue("codex");
  const model: NonNullable<Parameters<typeof reviewLearned>[0]["model"]> = async () => ({
    text: JSON.stringify({ verdict, evidence: ["src/api.ts:1"] }), selectedModel: "fixture", usage: { ...ZERO, model: "fixture", estimated: false },
  });
  const keys = ["v", "1", "enter", "q"];
  try {
    expect(await reviewLearned({ root, projectId: project, write: () => {}, mode: { plain: true, color: false, ascii: true, width: 80 },
      interactive: true, env: process.env, home, model, keys: async () => keys.shift() ?? "quit" })).toBeUndefined();
  } finally { choose.mockRestore(); }
  expect(parseEntry(readFileSync(notePath(entry.entryId), "utf8")).mex.status).toBe("proposed");
  expect(writer.setting(project, `knowledge.retired.${entry.entryId}`)).toBeUndefined();
  expect(writer.setting(project, learnedReviewedKey(job))).toBeUndefined();
});

it("leaves the whole review pending if an entry changes before saving", async () => {
  const rows = (await propose([learned("stale1", "Use client A for mail.", "new MailClient(", "proposed"),
    learned("stale2", "Use client B for photos.", "new PhotoClient(", "proposed")], options())).map(result => {
    if (result.status !== "accepted") throw new Error(JSON.stringify(result));
    return { id: result.entryId, claim: "", status: "proposed" as const };
  });
  const job = await finishedRun(rows);
  const lines: string[] = [];
  const keys = ["1", "2", "enter"];
  expect(await reviewLearned({ root, projectId: project, write: line => lines.push(line), mode: { plain: true, ascii: true, color: false, width: 80 },
    interactive: true, env: process.env, home, keys: async () => {
      const key = keys.shift() ?? "quit";
      if (key === "enter") {
        const file = notePath(rows[1]!.id);
        const entry = parseEntry(readFileSync(file, "utf8"));
        writeFileSync(file, serializeEntry({ ...entry, text: entry.text + " A teammate added context." }));
      }
      return key;
    } })).toBeUndefined();
  expect(lines).toContain("Could not save the review. Run `mex learn --review` to open it again.");
  expect(writer.setting(project, learnedReviewedKey(job))).toBeUndefined();
  expect(rows.every(({ id }) => parseEntry(readFileSync(notePath(id), "utf8")).mex.status === "proposed")).toBe(true);
});

describe("bare mex after a run: sure rules stay live, a few doubtful ones are asked", () => {
  const trialRule = (i: number): Proposal => ({
    ...learned(`trial-${i}`, `Use adapter ${i + 1} when serving its endpoint.`, `specificAdapter${i + 1}(`, "active"), label: LEARNED_TRIAL_LABEL + "Fixture",
  });
  const doubtRule = (i: number) => learned(`doubt-${i}`, `Call helper ${i + 1} before writing its table.`, `bareHelper${i + 1}(`, "proposed");
  /** A finished run; doubtful rule i has i + 1 reviewers, so the last ones listed have the most evidence. */
  async function run(trials: number, doubtful: number) {
    const proposals = [...Array.from({ length: trials }, (_, i) => trialRule(i)), ...Array.from({ length: doubtful }, (_, i) => doubtRule(i))];
    const ids = (await propose(proposals, options())).map(result => {
      if (result.status !== "accepted") throw new Error(JSON.stringify(result));
      return result.entryId;
    });
    const trialIds = ids.slice(0, trials), doubtIds = ids.slice(trials);
    const job = await finishedRun([...trialIds.map(id => ({ id, claim: "", status: "active" as const })),
      ...doubtIds.map((id, i) => ({ id, claim: "", status: "proposed" as const, reviewers: i + 1, support: 1, proven: false, signal: "weak" as const,
        link: `https://github.com/acme/app/pull/${4900 + i}` }))]);
    return { job, trialIds, doubtIds };
  }
  const status = (id: string) => parseEntry(readFileSync(notePath(id), "utf8")).mex.status;
  async function settle(keys: string[] | undefined, shown = 0, interactive = true) {
    const lines: string[] = [];
    const read = vi.fn(async () => keys?.shift() ?? "quit");
    const result = await settleLearned({ root, projectId: project, write: line => lines.push(line), mode: { plain: true, color: false, ascii: true, width: 80 },
      interactive, env: process.env, home, ...(keys ? { keys: read } : {}), shown });
    const text = lines.join("\n");
    return { result, lines, text, flat: text.replace(/\s+/gu, " "), read };
  }
  /** The doubtful rules asked, by their index in the run. */
  const titles = (text: string) => [...text.matchAll(/^\d of \d {2}Call helper (\d+) /gmu)].map(m => Number(m[1]) - 1);

  it("records 28 live trials with one row and no keys, and says nothing more next time", async () => {
    const { job, trialIds } = await run(28, 0);
    const first = await settle([]);
    expect(first.read).not.toHaveBeenCalled();
    expect(first.result).toEqual({ live: 28, kept: 0, dropped: 0, waiting: 0 });
    expect(first.flat).toBe("ok Team rules: 28 learned from repo's reviews, live for your agents mex learn --review lists them");
    expect(first.text).not.toMatch(/Tick|QUICK|quick question|tokens/u);
    expect(writer.setting(project, learnedReviewedKey(job))).toBeTruthy();
    expect(trialIds.every(id => status(id) === "active" && parseEntry(readFileSync(notePath(id), "utf8")).mex.source.label?.startsWith(LEARNED_TRIAL_LABEL))).toBe(true);
    const next = await settle([]);
    expect(next.result).toBeUndefined();
    expect(next.lines).toEqual([]);
  });

  it("asks about at most 5 of 7 doubtful rules, most evidence first, and never the other 2", async () => {
    const { job, doubtIds } = await run(1, 7);
    const first = await settle(["s", "s", "s", "s", "s"]);
    expect(first.flat).toContain("ok Team rules: 1 learned from repo's reviews, live for your agents - 5 need your answer - 2 left off mex learn --review lists them");
    expect(first.text).toContain("5 quick questions about rules MEX isn't sure of");
    expect(titles(first.text)).toEqual([6, 5, 4, 3, 2]);
    expect(first.text).toContain("No review comment says this in so many words.");
    expect(first.text).toContain("From 1 review: PR #4906");
    expect(first.text).toContain("Keep it - your agents get it");
    expect(first.text).not.toMatch(/suggested|tokens/u);
    expect(first.read).toHaveBeenCalledTimes(5);
    expect(writer.setting(project, learnedReviewedKey(job))).toBeTruthy();
    for (const id of [doubtIds[0]!, doubtIds[1]!]) {
      expect(status(id)).toBe("proposed");
      expect(writer.setting(project, learnedWaitingKey(id))).toBe("true");
    }
    const next = await settle(["1"]);
    expect(next.result).toBeUndefined();
    expect(next.read).not.toHaveBeenCalled();
  });

  it("shares five questions with setup: 2 shown leaves 3 now, the next mex asks the other 2, then never again", async () => {
    const { job } = await run(2, 7);
    const first = await settle(["s", "s", "s"], 2);
    expect(first.flat).toContain("Team rules: 2 learned from repo's reviews, live for your agents - 3 need your answer - 2 more at your next mex - 2 left off");
    expect(titles(first.text)).toEqual([6, 5, 4]);
    expect(first.result).toMatchObject({ live: 2, waiting: 2 });
    expect(writer.setting(project, learnedReviewedKey(job))).toBeUndefined();
    expect(JSON.parse(writer.setting(project, learnedQuestionsKey(job))!).asked).toHaveLength(3);
    const second = await settle(["s", "s"]);
    expect(titles(second.text)).toEqual([3, 2]);
    expect(second.text).toContain("2 quick questions");
    expect(writer.setting(project, learnedReviewedKey(job))).toBeTruthy();
    const third = await settle(["s"]);
    expect(third.result).toBeUndefined();
    expect(third.read).not.toHaveBeenCalled();
  });

  it("keeps like a tick, drops like the list, and skips or skips the rest without asking again", async () => {
    const { job, doubtIds } = await run(0, 5);
    // Most evidence first: doubtful 4, 3, 2, 1, 0. Plain mode picks a choice by its number.
    const first = await settle(["1", "2", "s", "S"]);
    expect(titles(first.text)).toEqual([4, 3, 2, 1]);
    expect(first.text).toContain("Kept - your agents get it");
    expect(first.text).toContain("Dropped");
    expect(first.text).toContain("Skipped - stays off, not asked again");
    expect(first.text).toContain("skipped the rest");
    expect(first.result).toEqual({ live: 1, kept: 1, dropped: 1, waiting: 0 });
    expect(status(doubtIds[4]!)).toBe("active");
    expect(writer.setting(project, learnedTrialKey(doubtIds[4]!))).toBe("permanent");
    expect(status(doubtIds[3]!)).toBe("retired");
    expect(writer.setting(project, learnedRefusalKey(doubtIds[3]!))).toBeTruthy();
    // `S` skips this one and every rule question left in this run: they stay off and are not asked again.
    for (const id of doubtIds.slice(0, 3)) {
      expect(status(id)).toBe("proposed");
      expect(writer.setting(project, learnedWaitingKey(id))).toBe("true");
    }
    expect(writer.setting(project, learnedReviewedKey(job))).toBeTruthy();
    expect((await settle(["1"])).result).toBeUndefined();
  });

  it("starts on Keep it, so Enter keeps a doubtful rule", async () => {
    const { doubtIds } = await run(0, 1);
    const first = await settle(["enter"]);
    expect(first.text).toContain("Kept - your agents get it");
    expect(status(doubtIds[0]!)).toBe("active");
    expect(writer.setting(project, learnedTrialKey(doubtIds[0]!))).toBe("permanent");
  });

  it("asks nothing of an agent or a script, records the sure rules, and says how many questions wait", async () => {
    const { job, trialIds } = await run(2, 3);
    const quiet = await settle(undefined, 0, false);
    expect(quiet.flat).toBe("ok Team rules: 2 learned from repo's reviews, live for your agents - 3 need your answer mex learn --review lists them");
    expect(quiet.result).toEqual({ live: 2, kept: 0, dropped: 0, waiting: 3, note: "3 rule questions wait for you: run `mex` in a terminal." });
    expect(JSON.parse(writer.setting(project, learnedQuestionsKey(job))!)).toMatchObject({ asked: [] });
    expect(writer.setting(project, learnedReviewedKey(job))).toBeUndefined();
    expect(trialIds.every(id => status(id) === "active")).toBe(true);
    const person = await settle(["s", "s", "s"]);
    expect(person.flat).toContain("Team rules: 2 learned from repo's reviews, live for your agents - 3 need your answer");
    expect(titles(person.text)).toEqual([2, 1, 0]);
    expect(writer.setting(project, learnedReviewedKey(job))).toBeTruthy();
  });

  it("records a run with only sure rules for an agent too, with no note", async () => {
    const { job } = await run(3, 0);
    const quiet = await settle(undefined, 0, false);
    expect(quiet.result).toEqual({ live: 3, kept: 0, dropped: 0, waiting: 0 });
    expect(writer.setting(project, learnedReviewedKey(job))).toBeTruthy();
  });

  it("still opens the full list with mex learn --review after the questions recorded the run", async () => {
    const { job, doubtIds } = await run(3, 1);
    await settle(["1"]);
    expect(writer.setting(project, learnedReviewedKey(job))).toBeTruthy();
    const lines: string[] = [];
    const keys = ["enter"];
    const result = await reviewLearned({ root, projectId: project, write: line => lines.push(line), mode: { plain: true, color: false, ascii: true, width: 80 },
      interactive: true, env: process.env, home, keys: async () => keys.shift() ?? "quit" });
    expect(lines).toContain("Scoped trials");
    expect(lines.join("\n")).toContain("[x] Call helper 1 before writing its table.");
    expect(result).toEqual({ kept: 1, trials: 3, waiting: 0, dropped: 0 });
    expect(status(doubtIds[0]!)).toBe("active");
  });
});
