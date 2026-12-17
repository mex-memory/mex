import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { setLearningTrial } from "../trial-settings.js";
import { buildIndex } from "../../file-index/build.js";
import { queuePendingJudgements } from "../../judge/pending.js";
import { runCheck } from "../../knowledge/check.js";
import { buildKnowledgeCommands } from "../../knowledge/cli.js";
import { tickLearned } from "../../knowledge/mutations.js";
import { snapshotNotes } from "../../knowledge/personal-store.js";
import { acquireModelAdmission } from "../../model-runner/budget-queue.js";
import { recordedModelSpend } from "../../model-runner/consent.js";
import { ModelRunError } from "../../model-runner/errors.js";
import type { runModel } from "../../model-runner/index.js";
import { enqueueJob, JobPermanentError, ownerId, registerJobKind, requestJob, runOneBatch } from "../../record/jobs.js";
import { openRecordReadOnly } from "../../record/index.js";
import { clearLearningRows, learningRunPrefix, UNPARSED_REPLY } from "../../record/learning-rows.js";
import { ZERO } from "../../record/usage.js";
import { PinnedTree } from "../git.js";
import { noteKey } from "../coverage.js";
import { networkProofKey, readNetworkGroups } from "../network-proof.js";
import { planHarvest } from "../harvest/index.js";
import { createLearnKind } from "../job.js";
import { initialState, runPipelineBatch } from "../pipeline.js";
import { publicationDropsKey, readPublicationDrops } from "../publication-drops.js";
import { LEARN_KIND, reviewWindow } from "../plan.js";
import { RECENT_SETTING, type RecentPull } from "../recent-decisions.js";
import { sourceDigest } from "../source.js";
import { WEEKLY_KIND } from "../weekly-schedule.js";
import { gateReply, isGatePrompt, isNormPrompt } from "./fixtures/gate.js";
import { commit, hook, notes, openWeekly, original, reply, repo, useLearningFixture } from "./fixtures/learning.js";

useLearningFixture();

it("publishes the exact checked decision, retires a missing one, and honors mex wrong on re-learning", async () => {
  const path = "renderer.ts", quote = "Keep filter changes in the upstream renderer.";
  writeFileSync(join(repo, path), "export const renderer = true;\n");
  const head = commit("Add renderer");
  const tree = (await PinnedTree.open(repo, head))!;
  const writer = openWeekly();
  const project = writer.checkout(repo)!.project_id;
  const window = reviewWindow();
  const at = new Date(Date.parse(window.until) - 60_000).toISOString();
  const link = "https://github.com/example/memory/pull/47";
  const pulls: RecentPull[] = [{ source: "closed", point: { id: "47", at }, title: "Change display filters",
    paths: [path], texts: [{ at, cite: true, writeVerified: true, text: quote, link, node: "team_node", hash: sourceDigest(quote) }] }];
  let keep = true;
  const model = vi.fn<typeof runModel>(async request => {
    expect(request.prompt).toContain("Find up to 8 things this team decided");
    expect(request.prompt).toContain(quote);
    if (request.consented) {
      const admission = await acquireModelAdmission({ agent: request.agent, model: "fixture",
        projectPath: request.projectRoot, consented: request.consented });
      expect(admission).toBeDefined();
      try { admission!.finish({ ...ZERO, input: 600, output: 100, estimated: false, model: "fixture" }, true); }
      finally { admission!.close(); }
    }
    return reply({ findings: keep ? [{ headline: "Display filters live upstream", for_agent: quote,
      why: "The team maintains the display filters upstream.", kind: "decided", evidence: [{ source: "s2", quote }] }] : [] });
  });
  try {
    const run = async (weekly: boolean) => {
      const agent = "codex" as const;
      const harvest = await planHarvest({ checkout: repo, head, source: original, agent, ...window,
        mode: weekly ? "weekly" : "backfill", recentDecisions: true }, { tree });
      const plan = { checkout: repo, head, origin: original, source: original, visibility: "private" as const,
        agent, setup: "mixed" as const, preferred: [], pulls: [], docs: [], sessions: [], refresh: false, gaps: [],
        ...window, estimate: harvest.estimate, ceiling: harvest.ceiling, harvest: { ...harvest } };
      const { job } = enqueueJob(writer, { kind: weekly ? WEEKLY_KIND : LEARN_KIND, projectId: project });
      const claimed = { ...job, state: "running" as const, owner: ownerId("foreground") };
      writer.db.prepare("UPDATE jobs SET state='running',owner=? WHERE id=?").run(claimed.owner, job.id);
      writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(project, learningRunPrefix(job.id) + "recent.pulls", JSON.stringify(pulls));
      const out = await runPipelineBatch({ context: { writer, job: claimed, params: {}, checkpoint: undefined }, plan,
        state: { ...initialState(), phase: "write", harvestDone: true }, weekly, gaps: new Set(),
        deps: { model, tree, now: () => Date.parse(window.until) } });
      writer.db.prepare("UPDATE jobs SET state='done' WHERE id=?").run(job.id);
      return { job, out };
    };
    const initial = await run(false);
    expect(initial.out.results).toBe(1);
    expect(model).toHaveBeenCalledTimes(1);
    expect(recordedModelSpend(writer, initial.job.id)).toBe(700);
    expect(initial.out.state.counts["tokens.recent"]).toBe(700);
    const [entry] = notes(writer, initial.job);
    expect(entry?.mex).toMatchObject({ kind: "decision", status: "active", scope: [path], one_line: quote,
      source: { ref: link, quote } });
    const id = entry!.mex.id;
    const checked = JSON.parse(writer.setting(project, RECENT_SETTING)!).targets[0];
    tickLearned(id, { projectPath: repo });
    expect(notes(writer, initial.job)[0]?.mex.source.label).toBe("Recent decision. Display filters live upstream");
    expect(checked.confirmed).toBe(sourceDigest(snapshotNotes(writer, project).files.get(id)!));

    keep = false;
    const weekly = await run(true);
    expect(weekly.out.results).toBe(0);
    expect(notes(writer, weekly.job)[0]?.mex).toMatchObject({ id, status: "retired",
      retired: { reason: "No longer supported by recent sources." } });
    expect(JSON.parse(writer.setting(project, RECENT_SETTING)!).targets).toEqual([]);

    keep = true;
    expect((await run(true)).out.results).toBe(1);
    const cwd = process.cwd();
    process.chdir(repo);
    try {
      const wrong = buildKnowledgeCommands().find(command => command.name() === "wrong")!;
      await wrong.parseAsync([id, "The team adopted a different direction.", "--json"], { from: "user" });
    } finally { process.chdir(cwd); }
    expect(writer.setting(project, "knowledge.retired." + id)).toBeDefined();
    expect((await run(true)).out.results).toBe(0);
    expect(JSON.parse(writer.setting(project, RECENT_SETTING)!).targets).toEqual([]);
    expect(hook("SessionStart", "after-wrong", { source: "startup" })).not.toContain(quote);
  } finally { writer.close(); }
});

const teamQuote = "Keep filter changes in the upstream renderer.";
const kept = (result: { writer: { setting(scope: string, key: string): string | undefined }; project: string; job: { id: string } }) =>
  result.writer.setting(result.project, learningRunPrefix(result.job.id) + UNPARSED_REPLY);
let recentCase = 0;

async function runRecent(model: ReturnType<typeof vi.fn<typeof runModel>>, prepare?: (pull: RecentPull, pulls: RecentPull[]) => void) {
  recentCase++;
  const path = "renderer-" + recentCase + ".ts";
  writeFileSync(join(repo, path), "export const renderer = " + recentCase + ";\n");
  const writer = openWeekly();
  try {
    const project = writer.checkout(repo)!.project_id;
    const window = reviewWindow();
    const at = new Date(Date.parse(window.until) - 60_000).toISOString();
    const pulls: RecentPull[] = [{ source: "closed", point: { id: "47", at }, title: "Change display filters",
      paths: [path], texts: [{ at, cite: true, writeVerified: true, text: teamQuote, link: "https://github.com/example/memory/pull/47", node: "team_node" }] }];
    prepare?.(pulls[0]!, pulls);
    for (const item of pulls) for (const source of item.texts) source.hash ??= sourceDigest(source.text);
    const head = commit("Add " + path);
    const tree = (await PinnedTree.open(repo, head))!;
    const agent = "codex" as const;
    const harvest = await planHarvest({ checkout: repo, head, source: original, agent, ...window,
      mode: "backfill", recentDecisions: true }, { tree });
    const plan = { checkout: repo, head, origin: original, source: original, visibility: "private" as const,
      agent, setup: "mixed" as const, preferred: [], pulls: [], docs: [], sessions: [], refresh: false, gaps: [],
      ...window, estimate: harvest.estimate, ceiling: harvest.ceiling, harvest: { ...harvest } };
    const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId: project });
    const claimed = { ...job, state: "running" as const, owner: ownerId("foreground") };
    writer.db.prepare("UPDATE jobs SET state='running',owner=? WHERE id=?").run(claimed.owner, job.id);
    writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(project, learningRunPrefix(job.id) + "recent.pulls", JSON.stringify(pulls));
    const gaps = new Set<string>();
    let out: Awaited<ReturnType<typeof runPipelineBatch>> | undefined, error: unknown;
    try {
      out = await runPipelineBatch({ context: { writer, job: claimed, params: {}, checkpoint: undefined }, plan,
        state: { ...initialState(), phase: "write", harvestDone: true }, weekly: false, gaps,
        deps: { model, tree, now: () => Date.parse(window.until) } });
    } catch (caught) { error = caught; }
    writer.db.prepare("UPDATE jobs SET state='done' WHERE id=?").run(job.id);
    // The same run again while its job is still open, as after an interruption.
    const again = async (next: ReturnType<typeof vi.fn<typeof runModel>>) => {
      writer.db.prepare("UPDATE jobs SET state='running',owner=? WHERE id=?").run(claimed.owner, job.id);
      return runPipelineBatch({ context: { writer, job: claimed, params: {}, checkpoint: undefined }, plan,
        state: { ...initialState(), phase: "write", harvestDone: true }, weekly: false, gaps: new Set<string>(),
        deps: { model: next, tree, now: () => Date.parse(window.until) } });
    };
    return { writer, project, job, gaps, out, error, again };
  } catch (error) {
    writer.close();
    throw error;
  }
}

it("keeps all review checks when a repeated decision exceeds the portable proof limit", async () => {
  const numbers = Array.from({ length: 10 }, (_, i) => 47 + i);
  const model = vi.fn<typeof runModel>(async () => reply({ findings: [{
    headline: "Display filters live upstream", for_agent: teamQuote, why: "The renderer owns display filters.",
    kind: "decided", evidence: numbers.map((_, i) => ({ source: "s" + (numbers.length + i + 1), quote: teamQuote })),
  }] }));
  const { writer, project, job, error, again } = await runRecent(model, (pull, pulls) => {
    pulls.length = 0;
    for (const number of numbers) pulls.push({ ...pull, point: { ...pull.point, id: String(number) },
      texts: [{ ...pull.texts[0]!, node: "comment_" + number, where: "thread",
        link: `https://github.com/example/memory/pull/${number}#discussion_r${number}` }] });
  });
  try {
    expect(error).toBeUndefined();
    const [entry] = notes(writer, job);
    expect(entry?.mex.one_line).toBe(teamQuote);
    const id = entry!.mex.id;
    const refs = JSON.parse(writer.setting(project, noteKey(id))!).sources as { id: string }[];
    expect(new Set(refs.map(source => source.id)).size).toBe(8);
    expect(refs.every(source => /^github:discussion_r:\d+$/u.test(source.id))).toBe(true);
    const groups = () => readNetworkGroups(writer.setting(project, networkProofKey(id))!);
    const before = groups();
    expect(before.flatMap(group => group.nodes).sort()).toEqual(numbers.map(number => "comment_" + number));
    await again(model);
    expect(model).toHaveBeenCalledTimes(1);
    expect(groups()).toEqual(before);
  } finally { writer.close(); }
});

it.each([false, true])("checks release expiry only with version limits enabled (%s)", async enabled => {
  if (enabled) {
    const settings = openWeekly();
    try { setLearningTrial(settings, "learning.versionLimits", "on", repo); }
    finally { settings.close(); }
  }
  const rule = "Keep display filters upstream until the root package reaches v5.";
  const manifest = join(repo, "package.json");
  const save = (version: string) => writeFileSync(manifest, JSON.stringify({ name: "fixture", version }));
  save("5.0.0-rc.1");
  const model = vi.fn<typeof runModel>(async () => reply({ findings: [{
    headline: "Keep display filters upstream", for_agent: rule, why: "The current renderer owns display filters.",
    kind: "decided", evidence: [{ source: "s2", quote: rule }],
  }] }));
  const result = await runRecent(model, pull => { pull.texts[0]!.text = rule; });
  const { writer, project, job } = result;
  try {
    expect(result.error).toBeUndefined();
    const [entry] = notes(writer, job);
    expect(entry).toBeDefined();
    if (!enabled) {
      expect(entry?.mex.checks?.some(check => check.kind === "until")).toBeFalsy();
      return;
    }
    expect(entry?.mex.checks).toContainEqual(expect.objectContaining({ kind: "until", role: "complete",
      target: { file: "package.json", pointer: "/version", version: "v5" } }));
    const index = () => buildIndex({ root: repo, projectId: project, recordDirectory: writer.location.directory, workers: 0 });
    const verdict = () => runCheck({ home: writer.location.home, projectPath: repo }).entries.find(item => item.id === entry!.mex.id)?.verdict;
    await index();
    expect(verdict()).toBe("held");
    const session = "version";
    hook("SessionStart", session, { source: "startup" });
    const change = { tool_name: "apply_patch", tool_input: { command:
      "*** Begin Patch\n*** Update File: package.json\n@@\n-5.0.0-rc.1\n+5.0.0\n*** End Patch" } };
    hook("PreToolUse", session, change);
    save("5.0.0");
    hook("PostToolUse", session, { ...change, tool_response: "Success. Updated the following files:\nM package.json\n" });
    hook("Stop", session);
    await index();
    expect(verdict()).toBe("broken");
    await expect.poll(() => queuePendingJudgements(writer, enqueueJob), { timeout: 2000 }).toBe(1);
  } finally { writer.close(); }
}, 60_000);

it("saves a recent decision with a complete source label and a mixed file scope", async () => {
  const model = vi.fn<typeof runModel>(async () => reply({ findings: [{
    headline: "Keep official framework support to JUnit 4 and 5",
    for_agent: teamQuote, why: "The upstream renderer owns filters.", kind: "decided", evidence: [{ source: "s2", quote: teamQuote }],
  }] }));
  const result = await runRecent(model, pull => {
    writeFileSync(join(repo, "snapshot.png"), Buffer.from([0, 1, 2]));
    writeFileSync(join(repo, "package-lock.json"), "{}");
    pull.paths.unshift("snapshot.png", "package-lock.json");
  });
  try {
    expect(result.error).toBeUndefined();
    expect(result.out?.results).toBe(1);
    const [entry] = notes(result.writer, result.job);
    expect(entry?.mex.scope).toEqual([expect.stringMatching(/^renderer-\d+\.ts$/u)]);
    expect(entry?.mex.checks).toEqual([
      expect.objectContaining({ kind: "scope", target: { glob: entry?.mex.scope[0] } }),
      expect.objectContaining({ kind: "source", role: "supporting", saw: { hash: sourceDigest(teamQuote) },
        target: { url: "https://github.com/example/memory/pull/47" } }),
    ]);
    expect(entry?.mex.source.label).toBe("Learned, trial. Recent decision. PR #47");
    expect(readPublicationDrops(result.writer.setting(result.project, publicationDropsKey(result.job.id)))).toEqual([]);
  } finally { result.writer.close(); }
});

it("keeps a private publish-drop reason when no scoped file can be checked", async () => {
  const model = vi.fn<typeof runModel>(async () => reply({ findings: [{
    headline: "Keep filters upstream", for_agent: teamQuote, why: "The upstream renderer owns filters.",
    kind: "decided", evidence: [{ source: "s2", quote: teamQuote }],
  }] }));
  const result = await runRecent(model, pull => {
    writeFileSync(join(repo, "private-snapshot.png"), Buffer.from([0, 1, 2]));
    pull.paths = ["private-snapshot.png"];
  });
  try {
    expect(result.error).toBeUndefined();
    expect(result.out?.results).toBe(0);
    expect(notes(result.writer, result.job)).toEqual([]);
    clearLearningRows(result.writer.db, result.project, result.job.id);
    const drops = readPublicationDrops(result.writer.setting(result.project, publicationDropsKey(result.job.id)));
    expect(drops).toEqual([{ entryId: expect.stringMatching(/^mx_deep/u), reason: "check-fails",
      detail: "A scoped file was missing from the check tree." }]);
    expect(JSON.stringify(drops)).not.toMatch(/private-snapshot|upstream renderer/u);
    const reader = openRecordReadOnly({ home: result.writer.location.home })!;
    try { expect(createLearnKind().details?.(result.job, reader)).toContain(drops[0]!.detail); }
    finally { reader.close(); }
  } finally { result.writer.close(); }
});

it("publishes a widened recent quote without cutting it back to 25 words", async () => {
  const passage = "Only use the upstream renderer when the cache is stale and the plugin version matches the renderer that produced the original snapshots during the last successful run.";
  const rule = "Use the upstream renderer only when the cache is stale and the plugin version matches.";
  const model = vi.fn<typeof runModel>(async () => reply({ findings: [{
    headline: "Use the upstream renderer", for_agent: rule, why: "Keep the renderer version consistent.",
    kind: "decided", evidence: [{ source: "s2", quote: "use the upstream renderer" }],
  }] }));
  const result = await runRecent(model, pull => { pull.texts[0]!.text = passage; });
  try {
    expect(result.error).toBeUndefined();
    expect(result.out?.results).toBe(1);
    expect(notes(result.writer, result.job)[0]?.mex.source.quote).toBe(passage);
  } finally { result.writer.close(); }
});

it("does not spend a recent decision call on unverified closed PR comments", async () => {
  const model = vi.fn<typeof runModel>(async () => reply({ findings: [] }));
  const result = await runRecent(model, pull => { delete pull.texts[0]!.writeVerified; });
  try {
    expect(result.error).toBeUndefined();
    expect(model).not.toHaveBeenCalled();
    expect(result.out?.results).toBe(0);
  } finally { result.writer.close(); }
});

it("shows a recent process finding at hand-in after the ordinary writer saves it unchecked", async () => {
  const rule = "Add a changelog fragment to every pull request.";
  const model = vi.fn<typeof runModel>(async ({ prompt }) => {
    if (isGatePrompt(prompt)) return reply(gateReply(prompt));
    if (isNormPrompt(prompt)) {
      const support = prompt.split("\n").filter(line => /^\{"id":"o\d+"/u.test(line))
        .map(line => JSON.parse(line).id as string);
      expect(support).toHaveLength(2);
      return reply({ norms: [{ text: rule, kind: "process", scope: "repo", patternable: false, support }] });
    }
    expect(prompt).toContain("Find up to 8 things this team decided");
    return reply({ findings: [{ headline: "Keep changelog fragments", for_agent: rule, why: "Keep change history.",
      kind: "process", evidence: ["s3", "s4"].map(source => ({ source, quote: rule })) }] });
  });
  const result = await runRecent(model, (pull, pulls) => {
    const link = "https://github.com/example/memory/pull/";
    const text = { ...pull.texts[0]!, text: rule, link: link + "47", hash: sourceDigest(rule) };
    pull.texts = [text];
    pulls.push({ ...pull, point: { ...pull.point, id: "48" },
      texts: [{ ...text, node: "team_other_node", link: link + "48" }] });
  });
  try {
    expect(result.error).toBeUndefined();
    expect(result.out?.results, JSON.stringify(result.out?.state.counts)).toBe(1);
    const [entry] = notes(result.writer, result.job);
    expect(entry?.mex).toMatchObject({ kind: "rule", status: "active", one_line: rule,
      when: [{ type: "hand-in" }], practice: { verdict: "unchecked" } });

    const session = "recent-process", path = "package.json";
    await buildIndex({ root: repo, projectId: result.project, recordDirectory: result.writer.location.directory, workers: 0 });
    hook("SessionStart", session, { source: "startup" });
    expect(runCheck({ projectPath: repo }).entries).toContainEqual(expect.objectContaining({ id: entry?.mex.id, verdict: "held" }));
    const commit = { tool_name: "Bash", tool_input: { command: "git commit -m save" } };
    expect(hook("PreToolUse", session, commit)).not.toContain(rule);
    hook("PostToolUse", session, {
      tool_name: "apply_patch", tool_response: "Success. Updated the following files:\nM " + path + "\n",
      tool_input: { command: "*** Begin Patch\n*** Update File: " + path + "\n@@\n+ \n*** End Patch" },
    });
    const reminder = hook("PreToolUse", session, commit);
    expect(reminder).toContain(rule);
    expect(reminder).not.toContain('"deny"');
  } finally { result.writer.close(); }
});

it("uses the writer tier for the recent decision call and its one JSON retry", async () => {
  const secret = "ghp_" + "a".repeat(24);
  let attempt = 0;
  const model = vi.fn<typeof runModel>(async request => {
    expect(request.role).toBe("best");
    expect(request.purpose).toBe(LEARN_KIND);
    expect(request.isolatedText).toBe(true);
    expect(request.consented?.estimate).toBeDefined();
    attempt++;
    if (attempt === 1) {
      expect(request.prompt.startsWith("The previous reply was not JSON")).toBe(false);
      return { ...reply({}), text: "Here is my reasoning.\n" + secret };
    }
    expect(request.prompt.startsWith("The previous reply was not JSON. Return only the JSON object, with no other text.\n\n")).toBe(true);
    expect(request.prompt).not.toContain(secret);
    return reply({ findings: [{ headline: "Display filters live upstream", for_agent: teamQuote,
      why: "The team maintains the display filters upstream.", kind: "decided", evidence: [{ source: "s2", quote: teamQuote }] }] });
  });
  const result = await runRecent(model);
  try {
    expect(result.error).toBeUndefined();
    expect(model).toHaveBeenCalledTimes(2);
    expect(result.out?.results).toBe(1);
    expect(result.gaps.has("Recent decisions could not be checked.")).toBe(false);
    expect(result.writer.setting(result.project, learningRunPrefix(result.job.id) + UNPARSED_REPLY)).toBeUndefined();
  } finally { result.writer.close(); }
});

it("keeps a failed recent reply without its secret only while the run's rows exist", async () => {
  const secret = "ghp_" + "a".repeat(24);
  const prose = "The reply was prose.\n" + secret + "\nand more";
  let attempt = 0;
  const model = vi.fn<typeof runModel>(async request => {
    attempt++;
    expect(request.role).toBe("best");
    if (attempt === 2) expect(request.prompt).not.toContain(secret);
    return { ...reply({}), text: prose };
  });
  const result = await runRecent(model);
  try {
    expect(result.error).toBeUndefined();
    expect(model).toHaveBeenCalledTimes(2);
    expect(result.gaps.has("Recent decisions could not be checked.")).toBe(true);
    const stored = kept(result);
    expect(stored).not.toContain(secret);
    expect(JSON.parse(stored!)).toBe("The reply was prose.\n");
    // Nothing else holds it: no setting outside the run's rows carries the text.
    expect(result.writer.db.prepare("SELECT key FROM settings WHERE value LIKE '%The reply was prose%' AND key NOT LIKE ?")
      .all(learningRunPrefix(result.job.id) + "%")).toEqual([]);
    clearLearningRows(result.writer.db, result.project, result.job.id);
    expect(kept(result)).toBeUndefined();
    expect(result.writer.db.prepare("SELECT key FROM settings WHERE value LIKE '%The reply was prose%'").all()).toEqual([]);
  } finally { result.writer.close(); }
});

const REPLY_TEXT = "Prose with no findings in it, kept for the reader of a run.";
const rawCopiesOf = (writer: { db: { prepare(sql: string): { all(...values: string[]): unknown[] } } }) =>
  writer.db.prepare("SELECT scope, key FROM settings WHERE value LIKE ?").all("%" + REPLY_TEXT + "%");

it("keeps an unreadable recent reply for a run that resumes, and for nobody else", async () => {
  const model = vi.fn<typeof runModel>(async () => ({ ...reply({}), text: REPLY_TEXT }));
  const result = await runRecent(model);
  try {
    expect(result.gaps.has("Recent decisions could not be checked.")).toBe(true);
    expect(JSON.parse(kept(result)!)).toBe(REPLY_TEXT);
    // Resuming while the job is open reuses the saved replies and asks nothing again.
    const again = vi.fn<typeof runModel>(async () => { throw new Error("a resumed run must not ask again"); });
    const resumed = await result.again(again);
    expect(again).not.toHaveBeenCalled();
    expect(resumed.results).toBe(0);
    expect(JSON.parse(kept(result)!)).toBe(REPLY_TEXT);
    // Every copy is a row of this run, so ending the run takes them all.
    expect(rawCopiesOf(result.writer).every(row => (row as { key: string }).key.startsWith(learningRunPrefix(result.job.id)))).toBe(true);
  } finally { result.writer.close(); }
});

it.each([
  ["done", () => ({ checkpoint: { gaps: [] }, done: true })],
  ["done with gaps", () => ({ checkpoint: { gaps: ["Recent decisions could not be checked."] }, done: true, gaps: true })],
  ["failed", () => { throw new JobPermanentError("The model stopped."); }],
  ["cancelled", undefined],
] as const)("leaves no copy of an unreadable recent reply once its job is %s", async (end, batch) => {
  const model = vi.fn<typeof runModel>(async () => ({ ...reply({}), text: REPLY_TEXT }));
  const result = await runRecent(model);
  const kind = createLearnKind();
  registerJobKind({ ...kind, async runBatch() { return batch!() as never; } });
  try {
    // An earlier build also saved this outside the run. An upgrade can finish its job.
    result.writer.db.prepare("INSERT INTO settings VALUES(?,?,?)")
      .run(result.project, "learning.deep.recent.unparsed." + result.job.id, JSON.stringify(REPLY_TEXT));
    expect(rawCopiesOf(result.writer)).not.toEqual([]);
    result.writer.db.prepare("UPDATE jobs SET state='queued',owner=NULL WHERE id=?").run(result.job.id);
    if (end === "cancelled") requestJob(result.writer, result.job.id, "cancel");
    else await runOneBatch(result.writer, ownerId("foreground"), { only: new Set([result.job.id]) });
    expect(result.writer.db.prepare("SELECT state FROM jobs WHERE id=?").get(result.job.id)).toEqual({ state: end });
    expect(rawCopiesOf(result.writer)).toEqual([]);
    expect(kept(result)).toBeUndefined();
  } finally { registerJobKind(kind); result.writer.close(); }
});

it("does not ask again when the reply is blank, empty, or JSON with nothing to read", async () => {
  const wrong = vi.fn<typeof runModel>(async () => reply({ note: "no findings" }));
  const wrongRun = await runRecent(wrong);
  try {
    expect(wrong).toHaveBeenCalledTimes(1);
    expect(wrongRun.gaps.has("Recent decisions could not be checked.")).toBe(true);
    expect(JSON.parse(wrongRun.writer.setting(wrongRun.project, learningRunPrefix(wrongRun.job.id) + UNPARSED_REPLY)!)).toContain("no findings");
  } finally { wrongRun.writer.close(); }

  const empty = vi.fn<typeof runModel>(async () => reply({ findings: [] }));
  const emptyRun = await runRecent(empty);
  try {
    expect(empty).toHaveBeenCalledTimes(1);
    expect(emptyRun.gaps.has("Recent decisions could not be checked.")).toBe(false);
    expect(emptyRun.writer.setting(emptyRun.project, learningRunPrefix(emptyRun.job.id) + UNPARSED_REPLY)).toBeUndefined();
  } finally { emptyRun.writer.close(); }

  const blank = vi.fn<typeof runModel>(async () => ({ ...reply({}), text: "   " }));
  const blankRun = await runRecent(blank);
  try {
    expect(blank).toHaveBeenCalledTimes(1);
    expect(blankRun.gaps.has("Recent decisions could not be checked.")).toBe(true);
    expect(blankRun.writer.setting(blankRun.project, learningRunPrefix(blankRun.job.id) + UNPARSED_REPLY)).toBeUndefined();
  } finally { blankRun.writer.close(); }

  let attempts = 0;
  const failing = vi.fn<typeof runModel>(async () => {
    attempts++;
    if (attempts === 1) return { ...reply({}), text: "not json" };
    throw new ModelRunError("failed");
  });
  const failed = await runRecent(failing);
  try {
    expect(failed.error).toBeUndefined();
    expect(failing).toHaveBeenCalledTimes(2);
    expect(failed.gaps.has("Recent decisions could not be checked.")).toBe(true);
    expect(JSON.parse(failed.writer.setting(failed.project, learningRunPrefix(failed.job.id) + UNPARSED_REPLY)!)).toBe("not json");
  } finally { failed.writer.close(); }
});

it("drops a recent decision that names an identifier the repository does not have", async () => {
  const quote = "Support the filter in the instrumentation.";
  const model = vi.fn<typeof runModel>(async () => reply({ findings: [{
    headline: "Support the url filter", for_agent: "Support `exclude_urls` in the instrumentation.",
    why: "URL handling should skip health checks.", kind: "decided", evidence: [{ source: "s2", quote }],
  }] }));
  const result = await runRecent(model, pull => {
    pull.texts[0]!.text = quote;
    writeFileSync(join(repo, "instrumentation.py"), "excluded_urls = []\n");
  });
  try {
    expect(result.error).toBeUndefined();
    expect(result.out?.results).toBe(0);
    expect(notes(result.writer, result.job)).toEqual([]);
    const drops = readPublicationDrops(result.writer.setting(result.project, publicationDropsKey(result.job.id)));
    expect(drops).toEqual([{ entryId: expect.stringMatching(/^mx_deep/u), reason: "unknown-name",
      detail: "This rule names exclude_urls, which is not in the repository or the cited text." }]);
    const reader = openRecordReadOnly({ home: result.writer.location.home })!;
    try { expect(createLearnKind().details?.(result.job, reader)).toContain("exclude_urls"); }
    finally { reader.close(); }
  } finally { result.writer.close(); }
});

it("keeps a recent decision whose identifier is in the repository", async () => {
  const quote = "Support the filter in the instrumentation.";
  const model = vi.fn<typeof runModel>(async () => reply({ findings: [{
    headline: "Support the url filter", for_agent: "Support `excluded_urls` in the instrumentation.",
    why: "URL handling should skip health checks.", kind: "decided", evidence: [{ source: "s2", quote }],
  }] }));
  const result = await runRecent(model, pull => {
    pull.texts[0]!.text = quote;
    writeFileSync(join(repo, "instrumentation.py"), "excluded_urls = []\n");
  });
  try {
    expect(result.error).toBeUndefined();
    expect(result.out?.results).toBe(1);
    expect(notes(result.writer, result.job)[0]?.mex.one_line).toContain("excluded_urls");
    expect(readPublicationDrops(result.writer.setting(result.project, publicationDropsKey(result.job.id)))).toEqual([]);
  } finally { result.writer.close(); }
});
