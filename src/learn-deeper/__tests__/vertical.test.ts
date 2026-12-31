import { isGatePrompt } from "./fixtures/gate.js";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { expect, it, vi } from "vitest";
import { literalPattern } from "../../file-index/classify.js";
import { buildIndex } from "../../file-index/build.js";
import { openIndex } from "../../file-index/read.js";
import { indexDirectory, writePatterns } from "../../file-index/store.js";
import { parseEntry, serializeEntry } from "../../knowledge/entry.js";
import { snapshotNotes } from "../../knowledge/personal-store.js";
import * as gateEngine from "../../knowledge/gate.js";
import * as proofEngine from "../prove.js";
import { propose } from "../../knowledge/gate.js";
import { prepareShare } from "../../knowledge/share-plan.js";
import { claimHash } from "../../knowledge/state.js";
import { runModel } from "../../model-runner/index.js";
import * as agents from "../../model-runner/agents.js";
import { CEILING_WAIT, recordedModelSpend } from "../../model-runner/consent.js";
import { cancelModelBatch, claimModelBatch, enqueueModelBatch, recoverModelBatches, withModelJob } from "../../model-runner/budget-queue.js";
import { ModelRunError, ModelWaitError } from "../../model-runner/index.js";
import { openRecord } from "../../record/index.js";
import { setSetting } from "../../settings/index.js";
import { enqueueJob, listJobs, ownerId, recoverInterruptedJobs, registerJobKind, requestJob, requeueReadyJobs, runOneBatch, type JobRow } from "../../record/jobs.js";
import { ZERO } from "../../record/usage.js";
import { runRepoStart } from "../../repo-start/command.js";
import { watchLearnDeeper } from "../../repo-start/deeper-steps.js";
import { Rich } from "../../repo-start/rich.js";
import { TerminalBlock } from "../../repo-start/select.js";
import { renderJobs } from "../../record/jobs-command.js";
import { backgroundStatus, queueJob, runBackground } from "../../record/background.js";
import { formatStatus, readStatus, runStatus } from "../../status.js";
import { approvedCoverage, coverageKey, noteKey, readTeamCoverage, type SourceRef } from "../coverage.js";
import { ForgeClient } from "../forge.js";
import { createLearnKind, writerModel } from "../job.js";
import { chooseAgent, offerLearning } from "../offer.js";
import { LEARN_KIND, Plan, reviewWindow } from "../plan.js";
import { CURSOR_KEY, initialState, reviewRows } from "../pipeline.js";
import { CHECKOUT_CHANGED } from "../screen-read.js";
import { sourceDigest } from "../source.js";
import { saveObservations } from "../observations.js";
import { candidate, observation } from "./fixtures/observations.js";
import { isNormPrompt } from "./fixtures/gate.js";
import { DAY_MS, nextWeeklyAt, queueDueWeekly, saveWeeklySchedule, SESSION_IDLE_MS, sessionStamp, sessionsActive, WEEKLY_KIND, WEEKLY_OFF, weeklySchedule, weeklyWakeDue } from "../weekly-schedule.js";

import {
  accept, advance, claim, commit, doc, docReply, due, fakeCli, fixture, fixtureModel, git, hook,
  jobRow, mockGithub, notes, only, openWeekly, original, paraphrase, path, quote, rawRows, reply, repo, sourceId, state,
  useLearningFixture,
} from "./fixtures/learning.js";

useLearningFixture();

const METADATA_URL = "https://api.github.com/repos/example/memory";

function expectMetadataOnly(fetch: { mock: { calls: Array<[unknown, RequestInit?]> } }, count: number) {
  expect(fetch.mock.calls).toHaveLength(count);
  for (const [input, init] of fetch.mock.calls) {
    expect(init?.method ?? "GET").toBe("GET");
    expect(String(input)).toBe(METADATA_URL);
    expect(init?.body).toBeUndefined();
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer forge-fixture-token");
  }
}

it("reopens the review source to check process rules after harvest has closed", async () => {
  const rule = "Open pull requests against the upstream development branch.";
  writeFileSync(join(repo, path), doc(rule));
  commit("Document the target branch");
  await accept();
  const fetch = mockGithub();
  const writer = openRecord();
  const batches: string[] = [];
  const opened: string[] = [];
  const requests: Array<{ phase: string; method: string; url: string }> = [];
  const model = vi.fn<typeof runModel>(async request => docReply(request, sourceId, rule, rule));
  registerJobKind(createLearnKind({
    model,
    client: async plan => {
      const phase = state(jobRow(writer)).v2?.phase ?? "harvest";
      opened.push(phase);
      const client = new ForgeClient(plan.origin, "forge-fixture-token", async (input, init) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const url = String(input);
        requests.push({ phase, method, url });
        const query = init?.body && JSON.parse(String(init.body)).query;
        if (query?.includes("PracticeCount")) return Response.json({ data: { search: { issueCount: 0 } } });
        if (query?.includes("PracticePage")) {
          batches.push("read:" + phase);
          return Response.json({ data: { search: { nodes: [], pageInfo: { hasNextPage: false } } } });
        }
        return fetch(input, init);
      });
      const close = client.close.bind(client);
      client.close = async () => { batches.push("close:" + phase); await close(); };
      return client;
    },
  }));
  try {
    const done = await advance(writer, jobRow(writer));
    expect(opened).toEqual(["harvest", "write", "finish"]);
    expect(batches).toEqual(["close:harvest", "close:write", "read:finish", "close:finish"]);
    expect(opened).toHaveLength(batches.filter(event => event.startsWith("close:")).length);
    expect(requests.filter(request => request.phase === "write")).toEqual([
      { phase: "write", method: "GET", url: METADATA_URL },
    ]);
    expect(requests.filter(request => request.phase === "finish" && request.method === "GET")).toEqual([
      { phase: "finish", method: "GET", url: METADATA_URL },
    ]);
    expect(requests.filter(request => request.phase !== "harvest" && /\/issues(?:\?|$)|\/pulls(?:\/|\?|$)/u.test(request.url))).toEqual([]);
    expect(requests.filter(request => request.phase === "finish").every(request =>
      request.method === "GET" && request.url === METADATA_URL
      || request.method === "POST" && request.url === "https://api.github.com/graphql")).toBe(true);
    expect(requests.some(request => request.phase === "finish" && request.method !== "GET" && request.method !== "POST")).toBe(false);
    expect(model).toHaveBeenCalledTimes(2);
    expect(done.state).toBe("done");
    expect(notes(writer, done)[0]?.mex.practice).toMatchObject({ verdict: "too-few", n: 0, form: "base-branch" });
  } finally { writer.close(); }
}, 60_000);

it("publishes the current repository name while preserving the old name in the cited guide", async () => {
  const old = "Example/old-memory";
  const oldQuote = "Fork `" + old + "` at https://github.com/" + old + " to contribute.";
  const rule = "Fork `" + old + "` and clone `git@github.com:" + old + ".git`.";
  writeFileSync(join(repo, path), doc(oldQuote));
  commit("Add the fork instructions");
  await accept();
  const fetch = mockGithub();
  const lookups: string[] = [];
  registerJobKind(createLearnKind({
    model: async request => docReply(request, sourceId, rule, oldQuote),
    client: async plan => new ForgeClient(plan.origin, "forge-fixture-token", async (input, init) => {
      const endpoint = new URL(String(input)).pathname;
      if (endpoint === "/repos/" + old) {
        lookups.push(endpoint);
        return new Response(null, { status: 301, headers: { location: "/repositories/123" } });
      }
      if (endpoint === "/repositories/123") return Response.json({ full_name: original.slug });
      return fetch(input, init);
    }),
  }));
  const writer = openRecord();
  try {
    const done = await advance(writer, jobRow(writer));
    expect(done, String(done.reason)).toMatchObject({ state: "done", results: 1 });
    const currentRule = rule.replaceAll(old, original.slug);
    expect(notes(writer, done)).toEqual([expect.objectContaining({ text: currentRule, mex: expect.objectContaining({
      one_line: currentRule,
      source: expect.objectContaining({ quote: oldQuote, label: expect.stringContaining("Repository name updated") }),
      checks: expect.arrayContaining([expect.objectContaining({ kind: "quote", target: expect.objectContaining({ exact: oldQuote }) })]),
    }) })]);
    expect(lookups).toEqual(["/repos/" + old]);
    expect(git("status", "--porcelain")).toBe("");
  } finally { writer.close(); }
}, 60_000);

it("confirms the plan before any model call, accounts for doc writing and evidence, and saves a private process rule", async () => {
  const model = vi.fn<typeof runModel>(async request => runModel({ ...request, __internal: { spawn: (_file, _args, options) => {
    expect(options.env?.GH_TOKEN).toBeUndefined();
    return spawn(process.execPath, ["-e", `process.stdin.resume(); process.stdin.on("end", () => {
      console.log(JSON.stringify({type: "thread.started", thread_id: "fixture"}));
      console.log(JSON.stringify({type: "item.completed", item: {type: "agent_message", text: process.argv[1]}}));
      console.log(JSON.stringify({type: "turn.completed", usage: {input_tokens: 1000, cached_input_tokens: 100, output_tokens: 200}}));
    });`, docReply(request, sourceId, paraphrase).text], options);
  } } }));
  registerJobKind(createLearnKind({ model }));
  const confirm = vi.fn(async (lines: readonly string[], details: readonly string[] = []) => {
    expect(details.join("\n")).not.toMatch(/Usage:|ceiling|% of your recorded|Time:|estimate|tokens?/iu);
    expect(lines.join("\n")).toContain("private repo");
    expect(model).not.toHaveBeenCalled();
    return true;
  });
  const { result } = await accept(confirm);
  expect(confirm).toHaveBeenCalledTimes(1);
  const writer = openRecord();
  try {
    const job = jobRow(writer), plan = Plan.parse(JSON.parse(job.params));
    expect(job.project_id).toBe(result.projectId);
    expect(plan).toMatchObject({ ceiling: "unlimited", harvest: { mode: "backfill", budget: "unlimited" } });
    expect(Plan.safeParse({ ...plan, ceiling: null }).success).toBe(false);
    expect(Plan.safeParse({ ...plan, harvest: { ...plan.harvest, mode: "weekly" } }).success).toBe(false);
    const done = await advance(writer, job);
    expect(done, String(done.reason)).toMatchObject({ state: "done", results: 1, tokens_used: 2400 });
    expect(state(done).v2.counts).toMatchObject({ "tokens.docs": 1200, "tokens.gate": 1200, saved: 1 });
    expect(model.mock.calls.map(([request]) => request.consented?.ceiling)).toEqual(["unlimited", "unlimited"]);
    expect(writer.db.prepare("SELECT count(*) n FROM model_batches WHERE job_id=? AND state='done'").get(job.id)?.n).toBe(2);
    const schedule = JSON.parse(weeklySchedule(writer, job.project_id!)!);
    expect(schedule.due).toBeGreaterThanOrEqual(Date.parse(plan.until) + 7 * DAY_MS);
    expect(weeklyWakeDue(writer.location.home, schedule.due - 1_000)).toBe(false);
    expect(weeklyWakeDue(writer.location.home, schedule.due + 1_000)).toBe(true);
    expect(notes(writer, job)).toHaveLength(1);
    const entry = notes(writer, job)[0]!;
    expect(entry.mex.source).toMatchObject({ producer: "learn-deeper", quote });
    expect(entry.mex.checks).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "quote", role: "complete" })]));
    expect(hook("SessionStart", "new", { source: "startup" })).not.toContain(claim);
    expect(existsSync(join(repo, ".mex", "learned"))).toBe(false);
    expect(git("status", "--porcelain", "--untracked-files=all")).toBe("");
  } finally { writer.close(); }
}, 60_000);

it("continues a full run beyond the former allowance while accounting for an interrupted batch", async () => {
  await accept();
  const writer = openRecord();
  try {
    const job = jobRow(writer);
    const plan = Plan.parse(JSON.parse(job.params));
    const interrupted = enqueueModelBatch(writer, {
      agent: "codex", model: "gpt-6.1-sol", projectPath: repo,
      consented: { estimate: { ...ZERO, input: 2_000_000 }, ceiling: plan.ceiling },
      job: { jobId: job.id, projectId: job.project_id, batch: job.batch, stage: "call.previous" },
    });
    expect(claimModelBatch(writer, interrupted)).toBeUndefined();
    recoverModelBatches(writer, Date.now(), () => false);
    expect(recordedModelSpend(writer, job.id)).toBe(2_000_000);
    const model = vi.fn<typeof runModel>(async request => docReply(request, sourceId, paraphrase));
    registerJobKind(createLearnKind({ model }));
    const done = await advance(writer, job);
    expect(done, String(done.reason)).toMatchObject({ state: "done", results: 1 });
    expect(model.mock.calls.map(([request]) => request.consented?.ceiling)).toEqual(["unlimited", "unlimited"]);
    expect(state(done).gaps).not.toContain("The last batch exceeded the approved limit.");
  } finally { writer.close(); }
}, 60_000);

it("prints the terminal command for a script without fetching or queuing model work", async () => {
  const fetch = mockGithub();
  vi.stubGlobal("fetch", fetch);
  const lines: string[] = [], ask = vi.fn(async () => true);
  await runRepoStart({ cwd: repo, write: line => lines.push(line), caller: "script", ask, install: false, wait: false });
  expect(lines.join("\n")).toContain("run `mex learn` in a terminal");
  expect(ask).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  const writer = openRecord();
  try { expect(jobRow(writer)).toBeUndefined(); }
  finally { writer.close(); }
});

it("joins the unfinished job and keeps its pinned docs across a branch switch", async () => {
  const { ask } = await accept();
  expect((await accept(ask)).lines.join("\n")).toContain("Deep analysis");
  expect(ask).toHaveBeenCalledTimes(1);
  git("switch", "-qc", "other");
  writeFileSync(join(repo, path), doc("This is the other branch."));
  commit("Change the guide on the other branch");
  const model = vi.fn<typeof runModel>(async request => {
    if (request.prompt.startsWith("You read the contributor")) expect(request.prompt).toContain(quote);
    expect(request.prompt).not.toContain("This is the other branch");
    return docReply(request);
  });
  registerJobKind(createLearnKind({ model }));
  const writer = openRecord();
  try {
    const done = await advance(writer, jobRow(writer));
    // The saved GitHub review read does not depend on the branch, so the job uses it and keeps the pinned docs.
    expect(done).toMatchObject({ state: "done", results: 1 });
    expect(state(done).gaps).not.toContain(CHECKOUT_CHANGED);
    expect(model.mock.calls.map(([request]) => request.purpose)).toEqual([LEARN_KIND, LEARN_KIND]);
    expect(git("status", "--porcelain")).toBe("");
  } finally { writer.close(); }
}, 60_000);

it.each(["offline", "expired login"] as const)("waits and resumes the same harvest after %s", async problem => {
  const fetch = mockGithub();
  vi.stubGlobal("fetch", fetch);
  await accept();
  let available = false, now = Date.now();
  const model = fixtureModel();
  registerJobKind(createLearnKind({ model, now: () => now, client: async plan => new ForgeClient(plan.origin, "forge-fixture-token", async (input, init) => {
    if (available) return fetch(input, init);
    if (problem === "expired login") return new Response(null, { status: 401 });
    throw new TypeError("fetch failed", { cause: { code: "ENETUNREACH" } });
  }, 0) }));
  const writer = openRecord();
  try {
    const job = jobRow(writer);
    const waiting = await advance(writer, job);
    expect(waiting).toMatchObject({ state: "waiting", batch: 0, failures: 0 });
    expect(waiting.reason).toMatch(problem === "offline" ? /could not be reached/u : /sign in/iu);
    expect(model).not.toHaveBeenCalled();
    expect(requeueReadyJobs(writer)).toBe(0);
    available = true;
    now += 61_000;
    expect(requeueReadyJobs(writer)).toBe(1);
    const done = await advance(writer, job);
    expect(done, String(done.reason)).toMatchObject({ state: "done", results: 1 });
    expect(state(done).v2.counts).toMatchObject({ "harvested.doc": 1, saved: 1 });
    expect(model).toHaveBeenCalledTimes(2);
  } finally { writer.close(); }
}, 60_000);

it.each([
  { agent: "claude", name: "Claude Code", limit: "weekly" },
  { agent: "codex", name: "Codex", limit: "session" },
] as const)("shows the $name $limit pause and resumes saved work the next time mex runs", async ({ agent, name, limit }) => {
  const fetch = mockGithub();
  vi.stubGlobal("fetch", fetch);
  await accept();
  let now = Date.now();
  const reset = now + 120_000;
  const model = vi.fn<typeof runModel>(async request => {
    if (isGatePrompt(request.prompt) && now < reset) throw new ModelRunError("usage_limit", agent, new Date(reset).toISOString(), limit);
    return docReply(request);
  });
  registerJobKind(createLearnKind({ model, now: () => now }));
  const writer = openRecord();
  try {
    const job = jobRow(writer);
    const waiting = await advance(writer, job);
    expect(waiting).toMatchObject({ state: "waiting", failures: 0 });
    expect(state(waiting)).toMatchObject({ retryAt: reset, usageLimit: { agent, kind: limit, resetsAt: reset } });
    expect(state(waiting).v2.phase).toBe("write");
    expect(model.mock.calls.map(([request]) => isGatePrompt(request.prompt))).toEqual([false, true]);
    expect(requeueReadyJobs(writer)).toBe(0);
    expect(fetch).toHaveBeenCalled();
    fetch.mockClear();
    const rich = new Rich();
    const jobs = listJobs({ all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never });
    const status = readStatus({ cwd: repo });
    for (const styled of [false, true]) {
      const options = styled ? { rich } : { ascii: true };
      const live: string[] = [], setup: string[] = [];
      const mode = { plain: !styled, ascii: !styled, color: styled, width: 100 };
      const input = Object.assign(new PassThrough(), { isTTY: true });
      const watched = await watchLearnDeeper({
        root: repo, projectId: job.project_id!, location: writer.location, mode, interactive: true,
        env: process.env, write: line => live.push(line), ...(styled ? { rich } : {}),
      }, job.id, { input: input as unknown as NodeJS.ReadStream, capMs: 0, pollMs: 1,
        ...(styled ? { block: new TerminalBlock(line => live.push(line)) } : {}) });
      expect(watched?.state).toBe("waiting");
      await runRepoStart({ cwd: repo, caller: "person", write: line => setup.push(line), install: false, forceRich: styled });
      for (const screen of [live.join("\n"), setup.join("\n"), renderJobs(jobs, undefined, options).join("\n"), formatStatus(status, options)]) {
        const plain = stripVTControlCharacters(screen).replace(/\s+/gu, " ");
        expect(plain).toContain(`${name} reached its ${limit} limit.`);
        const local = new Date(reset).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
        expect(plain).toContain(`Resets ${local.replace(/\s+/gu, " ")}.`);
        expect(plain).toContain("Your work is saved. Run mex again after it resets and deep analysis continues where it paused.");
        expect(plain).not.toContain("resumes on its own");
        if (styled) {
          expect(screen).toContain(rich.paint("warn", "!"));
          expect(screen).toContain(rich.cmd("mex"));
        } else {
          expect(plain).toContain("!!");
          expect(screen).not.toContain("\x1b");
        }
      }
    }
    expect(model).toHaveBeenCalledTimes(2);
    now = reset + 1;
    await runRepoStart({ cwd: repo, caller: "person", write: () => {}, install: false });
    expect(jobRow(writer)).toMatchObject({ id: job.id, state: "done", results: 1 });
    expect(model.mock.calls.map(([request]) => isGatePrompt(request.prompt))).toEqual([false, true, true]);
    expectMetadataOnly(fetch, 2);
    expect(rawRows(writer, job)).toEqual([]);
  } finally { writer.close(); }
}, 60_000);

it("resumes an old usage-window hold at 84% of the weekly window after revalidating repository metadata", async () => {
  const fetch = mockGithub();
  vi.stubGlobal("fetch", fetch);
  const writer = openRecord();
  try {
    writer.db.prepare("INSERT INTO usage_windows VALUES('codex','secondary',?,84,?,'allowed_warning')")
      .run(new Date().toISOString(), new Date(Date.now() + DAY_MS).toISOString());
    const { ask } = await accept();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![0].join("\n")).not.toContain("usage window needs to reset");
    const job = jobRow(writer);
    const model = fixtureModel();
    const oldModel = vi.fn<typeof runModel>(async request => {
      if (!isGatePrompt(request.prompt)) return model(request);
      const held = enqueueModelBatch(writer, { agent: "codex", model: "gpt-6.1-sol", projectPath: repo, consented: request.consented });
      cancelModelBatch(writer, held, "usage-window");
      throw new ModelWaitError("usage-window");
    });
    registerJobKind(createLearnKind({ model: oldModel }));
    const waiting = await advance(writer, job);
    expect(waiting).toMatchObject({ state: "waiting", reason: new ModelWaitError("usage-window").message });
    expect(state(waiting).v2.phase).toBe("write");
    fetch.mockClear();
    registerJobKind(createLearnKind({ model }));
    await runRepoStart({ cwd: repo, caller: "person", write: () => {}, install: false });
    expect(jobRow(writer)).toMatchObject({ state: "done", results: 1 });
    expect(model.mock.calls.map(([request]) => isGatePrompt(request.prompt))).toEqual([false, true]);
    expectMetadataOnly(fetch, 2);
  } finally { writer.close(); }
}, 60_000);

it("keeps a background worker available and resumes at the actual reset without a command", async () => {
  const fetch = mockGithub();
  vi.stubGlobal("fetch", fetch);
  await accept();
  let now = Date.now();
  const reset = now + 120_000;
  const model = vi.fn<typeof runModel>(async request => {
    if (isGatePrompt(request.prompt) && now < reset) throw new ModelRunError("usage_limit", "codex", new Date(reset).toISOString(), "session");
    return docReply(request);
  });
  registerJobKind(createLearnKind({ model, now: () => now }));
  const writer = openRecord();
  let worker: ReturnType<typeof runBackground> | undefined;
  try {
    const job = jobRow(writer);
    expect(await advance(writer, job)).toMatchObject({ state: "waiting" });
    fetch.mockClear();
    vi.stubEnv("MEX_BACKGROUND", "1");
    worker = runBackground({ home: writer.location.home, settings: { idleMs: 1, pollMs: 10 }, memory: () => 0 });
    await vi.waitFor(() => {
      const background = backgroundStatus(writer);
      expect(background.running).toBe(true);
      const jobs = listJobs({ all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never }, 50, { projectId: job.project_id! });
      const paused = jobs.find(item => item.id === job.id);
      expect(paused?.state).toBe("waiting");
      expect(renderJobs([paused!], background).join("\n")).toContain("resumes on its own");
    }, { timeout: 10_000 });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(repo);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runStatus();
      expect(output.mock.calls.flat().join("\n")).toContain("resumes on its own");
    } finally {
      cwd.mockRestore();
      output.mockRestore();
    }
    expect(model).toHaveBeenCalledTimes(2);
    now = reset;
    await vi.waitFor(() => expect(jobRow(writer)).toMatchObject({ id: job.id, state: "done", results: 1 }), { timeout: 20_000 });
    expect(model.mock.calls.map(([request]) => isGatePrompt(request.prompt))).toEqual([false, true, true]);
    expectMetadataOnly(fetch, 2);
  } finally {
    vi.stubEnv("MEX_BACKGROUND", "0");
    await worker;
    writer.close();
  }
}, 60_000);

it("conserves unknown timed-out or killed usage and blocks an unaffordable approved retry", async () => {
  await accept();
  let writer = openRecord();
  try {
    const job = jobRow(writer), plan = Plan.parse(JSON.parse(job.params));
    const context = { jobId: job.id, batch: job.batch, projectId: job.project_id, recordHome: writer.location.home };
    const consented = { estimate: { ...ZERO, input: 100, output: 20 }, ceiling: 240 };
    const request = { agent: "codex" as const, projectRoot: plan.checkout, purpose: LEARN_KIND, prompt: "Fixture prompt", consented, timeoutMs: 75 };
    const newCall = () => enqueueModelBatch(writer, { agent: "codex", model: "gpt-6.1-sol", projectPath: repo, consented, job: context });
    await expect(withModelJob(context, () => runModel({ ...request, __internal: { spawn: (_file, _args, options) =>
      spawn(process.execPath, ["-e", "process.stdin.resume(); setInterval(() => {}, 1000)"], options) } })))
      .rejects.toMatchObject({ category: "timeout" });
    expect(recordedModelSpend(writer, job.id)).toBe(120);
    const killed = newCall();
    expect(claimModelBatch(writer, killed)).toBeUndefined();
    writer.close(); writer = openRecord();
    recoverModelBatches(writer, Date.now(), () => false);
    expect(recordedModelSpend(writer, job.id)).toBe(240);
    expect(claimModelBatch(writer, newCall())).toBe("cap");
    await expect(withModelJob(context, () => runModel({ ...request, __internal: { spawn: () => { throw new Error("unexpected launch"); } } })))
      .rejects.toHaveProperty("message", CEILING_WAIT);
    const jobs = listJobs({ all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never });
    expect(jobs.find(item => item.id === job.id)?.tokens.used).toBe(240);
    expect(enqueueJob(writer, { kind: LEARN_KIND, projectId: job.project_id }).existing).toBe(true);
  } finally { writer.close(); }
});

it("names the model with the most usage, or unknown, never the requested alias", () => {
  const usage = { ...ZERO, model: "mixed", estimated: false };
  expect(writerModel({ selectedModel: "best", usage: { ...usage, byModel: [
    { ...ZERO, input: 10, model: "small-2026", estimated: false }, { ...ZERO, input: 900, output: 50, model: "large-2026", estimated: false },
  ] } })).toEqual({ id: "best", version: "large-2026" });
  expect(writerModel({ selectedModel: "best", usage: { ...usage, model: "large-2026" } })).toEqual({ id: "best", version: "large-2026" });
  expect(writerModel({ selectedModel: "best", usage })).toEqual({ id: "best", version: "unknown" });
  expect(writerModel({ selectedModel: "best", usage: { ...usage, model: "unknown" } })).toEqual({ id: "best", version: "unknown" });
});

it("picks the runner by use on this computer in the last 7 days", () => {
  fakeCli("claude");
  const writer = openRecord({ projectPath: repo });
  const project = writer.checkout(repo)!.project_id;
  const hooks = new DatabaseSync(join(writer.location.directory, "hooks.db"));
  try {
    const schema = resolve("native/record/schema/hooks");
    for (const file of readdirSync(schema).filter(name => name.endsWith(".sql")).sort()) hooks.exec(readFileSync(join(schema, file), "utf8"));
    const at = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
    const add = (id: string, agent: string, projectId: string, days: number) =>
      hooks.prepare("INSERT INTO sessions VALUES(?,?,?,?,?,?,0)").run(id, agent, projectId, repo, at(days), at(days));
    // Codex was used more, but only before the window.
    for (const id of ["c1", "c2", "c3"]) add(id, "codex", project, 20);
    add("k1", "claude-code", project, 2);
    expect(chooseAgent(project)).toBe("claude");
    // With no recent use here, recent use anywhere on the machine decides.
    hooks.exec("DELETE FROM sessions");
    add("o1", "codex", "g-other", 1);
    expect(chooseAgent(project)).toBe("codex");
  } finally { hooks.close(); writer.close(); }
});


it("two due machines converge on one rule id and offer one team publication", async () => {
  const old = git("rev-parse", "HEAD");
  writeFileSync(join(repo, path), doc(quote + " Keep the report with the release."));
  writeFileSync(join(repo, "fixture.js"), "export const snapshots = [];\n");
  const head = commit("Update the contributor guide"), now = Date.now() + 2_000, fetches: string[] = [];
  const fetch = mockGithub({ head: () => head, fetches });
  const model = vi.fn<typeof runModel>(async request => {
    expect(request.automatic?.measuredUsageOnly).toBe(true);
    expect(request.consented).toBeUndefined();
    expect(request.prompt).toContain(quote);
    return docReply(request);
  });
  registerJobKind(createLearnKind({ client: async () => new ForgeClient(original, "forge-fixture-token", fetch), model, now: () => now,
    next: time => nextWeeklyAt(time, () => 0.5) }, true));
  const machines = [openWeekly(join(fixture, "machine-a")), openWeekly(join(fixture, "machine-b"))];
  try {
    const project = machines[0]!.checkout(repo)!.project_id;
    const pattern = literalPattern("snapshots");
    writePatterns(indexDirectory(machines[0]!.location.directory, project), [pattern]);
    const jobs = machines.map(writer => due(writer, old, now));
    const learned = await Promise.all(machines.map(async (writer, i) => {
      const job = jobs[i]!;
      const done = await advance(writer, job);
      expect(done, String(done.reason)).toMatchObject({ state: "done", results: 1 });
      expect(state(done).weeklyPlan.harvest.mode).toBe("weekly");
      expect(JSON.parse(weeklySchedule(writer, project)!).due).toBe(now + 10.5 * DAY_MS);
      expect(JSON.parse(writer.setting(project, CURSOR_KEY)!).sources.doc.newest.id).toBe(path);
      expect(notes(writer, job)).toHaveLength(1);
      return [...snapshotNotes(writer, project).files][0]!;
    }));
    expect(fetches.filter(value => value.endsWith("/branches/main"))).toHaveLength(2);
    expect(model).toHaveBeenCalledTimes(4);
    expect(learned[0]![0]).toBe(learned[1]![0]);
    const [id, raw] = learned[0]!;
    const coverage = approvedCoverage(parseEntry(raw), raw, machines[0]!.setting(project, noteKey(id)), original);
    expect(coverage.sources).toEqual([{ id: sourceId, hash: sourceDigest(quote + " Keep the report with the release."),
      link: `https://github.com/example/memory/blob/${head}/${path}#development` }]);
    const recount = machines[0]!.db.prepare("SELECT * FROM jobs WHERE kind='file-index'").get() as unknown as JobRow;
    expect(JSON.parse(recount.params)).toEqual({ checkout: machines[0]!.checkout(repo)!.path, full: true });
    await runOneBatch(machines[0]!, ownerId("foreground"), only(recount));
    const index = openIndex({ recordDirectory: machines[0]!.location.directory, projectId: project, checkout: repo });
    try { expect(index?.patternCounts("fixture.js", [pattern.id])).toEqual({ [pattern.id]: 1 }); }
    finally { index?.close(); }
    expect(git("status", "--porcelain")).toBe("");

    const entry = parseEntry(raw);
    const { quote: _personalQuote, ...sharedSource } = entry.mex.source;
    mkdirSync(join(repo, ".mex", "learned"), { recursive: true });
    writeFileSync(join(repo, ".mex", "learned", `${id}.md`), serializeEntry({ ...entry, mex: { ...entry.mex, source: sharedSource } }));
    writeFileSync(join(repo, ".mex", "sources.json"), JSON.stringify({ version: 1, rule_files: [], learn_deeper: [coverage] }));
    git("add", "-f", ".mex");
    git("-c", "commit.gpgsign=false", "commit", "-qm", "Publish the reviewed rule");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const plan = prepareShare({ projectPath: repo, home: machines[1]!.location.home });
    expect(plan.share).toEqual([]);
    expect(plan.skipped).toContainEqual({ id, reason: "already shared on origin/main" });
    expect(git("ls-tree", "-r", "--name-only", "HEAD", "--", ".mex/learned").split("\n")).toHaveLength(1);
  } finally { machines.forEach(writer => writer.close()); }
}, 75_000);

it("uses shared full receipts before triage and respects a deleted legacy rule", async () => {
  const now = Date.now() + 2_000, old = git("rev-parse", "HEAD");
  const legacy = parseEntry(serializeEntry({ mex: { id: "mx_legacy001", kind: "rule", scope: ["**"], source: { type: "docs", ref: path },
    evidence: "docs", one_line: claim, checks: [], status: "active", created: new Date(now).toISOString().slice(0, 10) }, text: claim }));
  const relative = `.mex/learned/${legacy.mex.id}.md`;
  mkdirSync(join(repo, ".mex", "learned"), { recursive: true });
  writeFileSync(join(repo, relative), serializeEntry(legacy));
  git("add", "-f", relative);
  git("-c", "commit.gpgsign=false", "commit", "-qm", "Publish an old team rule");
  git("rm", relative);
  const shared = doc(quote + " Save the report with the build.");
  const fresh = doc();
  const other = "ARCHITECTURE.md", otherId = "doc:ARCHITECTURE.md#development";
  writeFileSync(join(repo, path), shared);
  writeFileSync(join(repo, other), fresh);
  const docHead = commit("Remove the old rule and amend the guides");
  const coverage = (file: string, body: string, extent: "full" | "partial"): SourceRef =>
    ({ id: `doc:${file}`, hash: sourceDigest(body), link: `https://github.com/example/memory/blob/${docHead}/${file}`, coverage: extent });
  const full = coverage(path, shared, "full"), partial = coverage(other, fresh, "partial");
  mkdirSync(join(repo, ".mex"), { recursive: true });
  writeFileSync(join(repo, ".mex", "sources.json"), JSON.stringify({ version: 1, rule_files: [], learn_deeper: [
    { id: "mx_sharereceipt", claim: claimHash("A different shared claim."), sources: [full, partial] },
  ] }));
  git("add", "-f", ".mex/sources.json");
  const head = commit("Record the team reads");
  const team = await readTeamCoverage(repo, head, new Date(now - DAY_MS).toISOString());
  expect(team.retired.has(claimHash(legacy.text))).toBe(true);
  expect(team.read.has(coverageKey(full))).toBe(true);
  expect(team.read.has(coverageKey(partial))).toBe(true);
  expect(team.read.has(coverageKey({ ...partial, coverage: "full" }))).toBe(false);
  const fetch = mockGithub({ head: () => head });
  const model = vi.fn<typeof runModel>(async request => {
    expect(request.prompt).not.toContain(sourceId);
    if (request.prompt.startsWith("You read the contributor")) {
      expect(request.prompt).toContain("=== FILE " + other);
      expect(request.prompt).not.toContain("=== FILE " + path);
    }
    return docReply(request, otherId);
  });
  registerJobKind(createLearnKind({ client: async () => new ForgeClient(original, "forge-fixture-token", fetch), model, now: () => now }, true));
  const writer = openWeekly();
  try {
    const project = writer.checkout(repo)!.project_id;
    await buildIndex({ root: repo, projectId: project, recordDirectory: writer.location.directory, workers: 0 });
    const [seeded] = await propose([{ producer: "learn-deeper", key: "local-copy",
      kind: "rule", text: claim, oneLine: claim, source: { type: "docs", ref: path, quote, text: quote }, evidenceClass: "docs",
      anchors: { scope: [path] }, checks: [{ kind: "scope", role: "complete", target: { glob: path } }], model: { id: "fixture", version: "fixture-1" } }],
    { home: writer.location.home, projectPath: repo });
    expect(seeded).toMatchObject({ status: "accepted" });
    if (seeded?.status !== "accepted") throw Error("Could not seed the local copy");
    writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(project, noteKey(seeded.entryId), "{}");
    const job = due(writer, old, now);
    const done = await advance(writer, job);
    expect(done, String(done.reason)).toMatchObject({ state: "done", results: 0 });
    // A full receipt skips the old source and the earlier retirement blocks publication before the model gate.
    expect(model.mock.calls.map(([request]) => request.purpose)).toEqual([LEARN_KIND]);
    expect(notes(writer, job).map(entry => entry.mex.status)).toEqual(["retired"]);
    expect(writer.setting(project, noteKey(seeded.entryId))).toBeUndefined();
    expect(state(done).v2.counts).toMatchObject({ "covered-sources": 1, "producer-dropped.forgotten": 1 });
  } finally { writer.close(); }
}, 75_000);

it("parks queued weekly work and preserves its schedule while refresh is off", async () => {
  const now = Date.now();
  const client = vi.fn(async () => new ForgeClient(original));
  registerJobKind(createLearnKind({ client, now: () => now }, true));
  const writer = openWeekly();
  try {
    const options = { home: writer.location.home, projectPath: repo };
    const job = due(writer, git("rev-parse", "HEAD"), now);
    const schedule = weeklySchedule(writer, job.project_id!);
    setSetting("learning.weekly", "off", options);
    expect(weeklyWakeDue(options.home, now + DAY_MS)).toBe(false);
    expect(await advance(writer, job)).toMatchObject({ state: "waiting", reason: WEEKLY_OFF });
    expect(requeueReadyJobs(writer)).toBe(0);
    expect(client).not.toHaveBeenCalled();
    expect(weeklySchedule(writer, job.project_id!)).toBe(schedule);

    setSetting("learning.weekly", "on", options);
    expect(weeklyWakeDue(options.home, now + 1000)).toBe(true);
    expect(requeueReadyJobs(writer)).toBe(1);
    expect(jobRow(writer, WEEKLY_KIND).state).toBe("queued");
  } finally { writer.close(); }
});

it("waits for an active agent and requires a forge login before any weekly fetch", async () => {
  // Captured before the hook. The hook stamps the session with the wall clock, which is later.
  let now = Date.now();
  const fetch = vi.fn(async () => { throw new Error("Unexpected anonymous fetch"); });
  const model = vi.fn<typeof runModel>();
  registerJobKind(createLearnKind({ client: async () => new ForgeClient(original, undefined, fetch), model, now: () => now }, true));
  const writer = openWeekly();
  try {
    const project = writer.checkout(repo)!.project_id;
    const job = due(writer, git("rev-parse", "HEAD"), now);
    // A slow run opens this gap between the sample and the stamp. One second of slack used to miss it.
    await new Promise(resolve => setTimeout(resolve, 1_500));
    hook("SessionStart", "active-session", { source: "startup" });
    const stamped = sessionStamp(writer.location.home);
    expect(stamped).toBeGreaterThan(now + 1_000);
    now = stamped!;
    expect(sessionsActive(writer, now)).toBe(true);
    expect(await advance(writer, job)).toMatchObject({ state: "waiting", reason: "Waiting for agent sessions to go idle" });
    expect(requeueReadyJobs(writer)).toBe(0);
    // Past the one-minute retry, still inside the idle window: the job must stay waiting and must not fetch.
    now += 60_000;
    expect(sessionsActive(writer, now)).toBe(true);
    expect(requeueReadyJobs(writer)).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    now += SESSION_IDLE_MS + 1_000 - 60_000;
    expect(sessionsActive(writer, now)).toBe(false);
    expect(requeueReadyJobs(writer)).toBe(1);
    expect(await advance(writer, job)).toMatchObject({ state: "done with gaps", results: 0 });
    expect(fetch).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
    expect(JSON.parse(weeklySchedule(writer, project)!).due).toBe(now + DAY_MS);
  } finally { writer.close(); }
});

it("writes past the project observation cache in resumable pages and trims on completion", async () => {
  await accept();
  const model = vi.fn<typeof runModel>(async request => isNormPrompt(request.prompt) ? reply({ norms: [] }) : docReply(request));
  registerJobKind(createLearnKind({ model }));
  const writer = openRecord();
  try {
    const job = jobRow(writer), project = job.project_id!, prefix = "learning.deep.v2." + job.id + ".";
    const writing = await advance(writer, job, row => row.state !== "queued" || state(row).v2?.phase === "write");
    expect(writing.state).toBe("queued");
    const checkpoint = state(writing);
    const at = new Date(Date.now() - 60_000).toISOString();
    const oldest = observation(12345, { at });
    const count = () => writer.db.prepare("SELECT count(*) n FROM learning_observations WHERE project_id=?").get(project)?.n;
    // Fill an entire page with newer, already handled observations.
    writer.db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
      INSERT INTO learning_observations(project_id,id,at,payload,forgotten)
      SELECT ?,printf('sha256:%064x',i),?,json_set(?,'$.id',printf('sha256:%064x',i)),1 FROM n`)
      .run(project, new Date().toISOString(), JSON.stringify(observation(1)));
    saveObservations(writer.db, project, [oldest], at, job.id);
    expect(count()).toBe(10001);
    const put = writer.db.prepare("INSERT INTO settings VALUES(?,?,?)");
    put.run(project, prefix + "observations." + checkpoint.v2.triaged++, JSON.stringify([oldest.id]));
    put.run(project, prefix + "cand." + checkpoint.v2.chunks++, JSON.stringify([candidate(12345, undefined, { at })]));
    writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify(checkpoint), job.id);

    const first = await advance(writer, job, row => row.state !== "queued" || state(row).v2?.written === 1);
    expect(first).toMatchObject({ state: "queued", results: 1 });
    expect(state(first).v2.phase).toBe("write");
    expect(model).toHaveBeenCalledTimes(2); // Document and gate, processed just once.
    writer.db.prepare("UPDATE jobs SET state='running',owner=? WHERE id=?").run(ownerId("background", 989898), job.id);
    expect(recoverInterruptedJobs(writer, ownerId("background"), () => false, true)).toBe(1);
    // A newer observation during the interruption must not shift the next page.
    saveObservations(writer.db, project, [observation(98765, { at: new Date().toISOString() })], at);
    expect(count()).toBe(10002);
    const done = await advance(writer, job);
    expect(done, String(done.reason)).toMatchObject({ state: "done", results: 1 });
    expect(state(done).v2.written).toBe(2);
    expect(model).toHaveBeenCalledTimes(3);
    expect(model.mock.calls[2]![0].prompt).toContain(oldest.norm);
    expect(rawRows(writer, job)).toEqual([]);
    expect(count()).toBe(10000);
  } finally { writer.close(); }
}, 90_000);

it("finishes a published full run without repeating model calls or publication on background startup", async () => {
  await accept();
  const model = fixtureModel(), kind = createLearnKind({ model });
  const publish = vi.spyOn(gateEngine, "propose");
  registerJobKind(kind);
  let writer = openRecord();
  try {
    const job = jobRow(writer);
    const writing = await advance(writer, job, row => row.state !== "queued" || state(row).v2?.phase === "write");
    expect(writing.state).toBe("queued");
    const dead = ownerId("background", 989898);
    writer.db.prepare("UPDATE jobs SET state='running',owner=? WHERE id=?").run(dead, job.id);
    const claimed = jobRow(writer);
    const scratch = join(writer.location.home, "learn-checks", job.id, "batch-ABC123");
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, "abandoned.txt"), "abandoned fixture");
    await kind.runBatch({ writer, job: claimed, params: JSON.parse(job.params), checkpoint: state(claimed) });
    expect(existsSync(scratch)).toBe(false);
    expect(jobRow(writer)).toMatchObject({ state: "running", batch: writing.batch, results: 0 });
    expect(notes(writer, job)).toHaveLength(1);
    writer.close();
    writer = openRecord();
    expect(recoverInterruptedJobs(writer, ownerId("background"), () => false, true)).toBe(1);
    expect(jobRow(writer).progress).toBe("Finishing the saved batch after interruption");
    expect(rawRows(writer, job).length).toBeGreaterThan(0);
    expect(await advance(writer, job)).toMatchObject({ state: "done", results: 1 });
    const completed = listJobs({ all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never },
      50, { terminal: true }).find(item => item.id === job.id);
    expect(completed?.summary).toContain("1 rule learned");
    expect(model).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(reviewRows(writer, job.project_id!, job.id)).toHaveLength(1);
    expect(notes(writer, job)).toHaveLength(1);
    expect(rawRows(writer, job)).toEqual([]);
  } finally { writer.close(); }
}, 75_000);

it.each(["harvest", "write", "finish"])("resumes after the %s runner dies before committing its checkpoint", async phase => {
  await accept();
  const model = fixtureModel(), kind = createLearnKind({ model });
  registerJobKind(kind);
  const writer = openRecord();
  try {
    const job = jobRow(writer);
    const at = await advance(writer, job, row => row.state !== "queued" || (state(row).v2?.phase ?? "harvest") === phase);
    expect(at.state).toBe("queued");
    writer.db.prepare("UPDATE jobs SET state='running',owner=? WHERE id=?").run(ownerId("background", 989898), job.id);
    const claimed = jobRow(writer);
    await kind.runBatch({ writer, job: claimed, params: JSON.parse(job.params), checkpoint: state(claimed) });
    expect(jobRow(writer).batch).toBe(at.batch);
    expect(recoverInterruptedJobs(writer, ownerId("background"), () => false)).toBe(1);
    const done = await advance(writer, job);
    expect(done, String(done.reason)).toMatchObject({ state: "done", results: 1 });
    expect(model.mock.calls.map(([request]) => request.purpose)).toEqual([LEARN_KIND, LEARN_KIND]);
    expect(state(done).v2.counts).toMatchObject({ "harvested.doc": 1, "doc-rules": 1, saved: 1 });
    expect(rawRows(writer, job)).toEqual([]);
  } finally { writer.close(); }
}, 60_000);

it.each(["cancelled", "failed"])("clears source text and model replies when the run is %s", async terminal => {
  await accept();
  const model = vi.fn<typeof runModel>(async request => {
    if (request.purpose === LEARN_KIND) throw new Error("Fixture writer stopped");
    return docReply(request);
  });
  registerJobKind(createLearnKind({ model }));
  const writer = openRecord();
  try {
    const job = jobRow(writer);
    const at = await advance(writer, job, row => row.state !== "queued" || state(row).v2?.phase === "write");
    expect(at.state).toBe("queued");
    expect(JSON.stringify(rawRows(writer, job))).toContain(quote);
    if (terminal === "cancelled") requestJob(writer, job.id, "cancel");
    else await advance(writer, job);
    expect(jobRow(writer).state).toBe(terminal);
    expect(rawRows(writer, job)).toEqual([]);
    expect(writer.setting(job.project_id!, CURSOR_KEY)).toBeUndefined();
    expect(notes(writer, job)).toEqual([]);
  } finally { writer.close(); }
}, 60_000);

it("does not publish or save a model reply after it loses the job owner", async () => {
  await accept();
  const writer = openRecord();
  try {
    const job = jobRow(writer);
    const model = vi.fn<typeof runModel>(async request => {
      if (request.purpose === LEARN_KIND) writer.db.prepare("UPDATE jobs SET owner=? WHERE id=?").run(ownerId("background", 989898), job.id);
      return docReply(request);
    });
    registerJobKind(createLearnKind({ model }));
    await advance(writer, job);
    expect(model).toHaveBeenCalledTimes(1);
    expect(notes(writer, job)).toEqual([]);
    expect(rawRows(writer, job).map(row => row.key)).not.toContain(`learning.deep.v2.${job.id}.reply.docs.0`);
    expect(reviewRows(writer, job.project_id!, job.id)).toEqual([]);
    expect(writer.db.prepare("SELECT key FROM settings WHERE key LIKE 'knowledge.gate.%'").all()).toEqual([]);
  } finally { writer.close(); }
}, 60_000);

it.each([false, true])("does not save a doc draft the guide cannot support (cap=%s)", async capped => {
  await accept();
  const writer = openRecord();
  try {
    const job = jobRow(writer);
    const ceiling = 100_000;
    if (capped) {
      const plan = Plan.parse(JSON.parse(job.params));
      writer.db.prepare("UPDATE jobs SET params=? WHERE id=?").run(JSON.stringify({
        ...plan, ceiling, harvest: { ...plan.harvest, budget: 80_000 },
      }), job.id);
    }
    const model = vi.fn<typeof runModel>(async request => {
      if (capped) {
        expect(request.consented?.ceiling).toBe(ceiling);
        const reserved = { ...ZERO, input: ceiling - 1 };
        const spend = enqueueModelBatch(writer, { agent: "codex", model: "gpt-6.1-sol", projectPath: repo,
          consented: { estimate: reserved, ceiling }, job: { jobId: job.id, batch: jobRow(writer).batch,
            projectId: job.project_id, recordHome: writer.location.home } });
        expect(claimModelBatch(writer, spend)).toBeUndefined();
        recoverModelBatches(writer, Date.now(), () => false);
      }
      return docReply(request, sourceId, claim, "This sentence is absent from the guide.");
    });
    registerJobKind(createLearnKind({ model }));
    const done = await advance(writer, job);
    expect(done, String(done.reason)).toMatchObject({ state: "done", results: 0 });
    expect(model).toHaveBeenCalledTimes(1);
    expect(state(done).v2.counts).toMatchObject({ "doc-dropped.quote-not-found": 1 });
    expect(notes(writer, job)).toEqual([]);
  } finally { writer.close(); }
}, 60_000);

it("keeps past-session learning disabled without fetching or queuing a job", async () => {
  const fetch = mockGithub(), lines: string[] = [];
  vi.stubGlobal("fetch", fetch);
  const registered = await runRepoStart({ cwd: repo, write: () => {}, caller: "script", install: false, wait: false });
  const active = openWeekly();
  active.close();
  await offerLearning({ root: repo, projectId: registered.projectId!, write: line => lines.push(line), interactive: true, explicit: true, sessions: true, confirm: async () => false });
  expect(lines.join("\n")).toMatch(/past.session learning.*available/iu);
  expect(fetch).not.toHaveBeenCalled();
  const writer = openRecord();
  try { expect(jobRow(writer)).toBeUndefined(); }
  finally { writer.close(); }
});


it.each(["proof", "publication"] as const)("reuses paid replies if interrupted during %s", async phase => {
  await accept();
  const proves = vi.spyOn(proofEngine, "proveEntry");
  const gate = vi.spyOn(gateEngine, "propose");
  const model = fixtureModel();
  const kind = createLearnKind({ model });
  registerJobKind(kind);
  const writer = openRecord();
  try {
    const job = jobRow(writer);
    const at = await advance(writer, job, row => row.state !== "queued" || state(row).v2?.phase === "write");
    expect(at.state).toBe("queued");
    if (phase === "proof") proves.mockRejectedValueOnce(new Error("Fixture interruption after the writer reply"));
    else gate.mockRejectedValueOnce(new Error("Fixture interruption after the gate reply"));
    writer.db.prepare("UPDATE jobs SET state='running',owner=? WHERE id=?").run(ownerId("background", 989898), job.id);
    const claimed = jobRow(writer);
    await expect(kind.runBatch({ writer, job: claimed, params: JSON.parse(job.params), checkpoint: state(claimed) }))
      .rejects.toThrow("Fixture interruption");
    expect(recoverInterruptedJobs(writer, ownerId("background"), () => false)).toBe(1);
    expect(await advance(writer, job)).toMatchObject({ state: "done", results: 1 });
    expect(model).toHaveBeenCalledTimes(2);
    expect(rawRows(writer, job)).toEqual([]);
  } finally { writer.close(); }
}, 60_000);

it("withholds private and historical docs and applies pinned duplicate checks", async () => {
  const duplicate = "Keep the release verification report beside the renderer snapshots.";
  const filler = Array.from({ length: 1600 }, (_, i) => `- Fixture guidance line ${i} keeps this rule file above the old staging bound.`).join("\n");
  writeFileSync(join(repo, "AGENTS.md"), `# Development\n\n${filler}\n- ${duplicate}\n`);
  expect(Buffer.byteLength(readFileSync(join(repo, "AGENTS.md")))).toBeGreaterThan(112 << 10);
  mkdirSync(join(repo, ".claude", "rules"), { recursive: true });
  writeFileSync(join(repo, ".claude", "rules", "large.md"), "# Large\n" + "x".repeat(1 << 20) + "\n");
  mkdirSync(join(repo, "docs"));
  // A contributor guide (only those are read under docs/) that marks itself historical.
  writeFileSync(join(repo, "docs", "historical.md"), "# Historical development guide\n\nThis document is historical.\n\nNEVER_USE_OLD_RENDERER.\n");
  writeFileSync(join(repo, "docs", "private.md"), "# Development\n\n<private>WITHHOLD_THIS_TEXT</private>\n");
  writeFileSync(join(repo, path), doc(quote + "\n" + duplicate));
  commit("Pin the rules and contributor guides");
  await accept();
  const model = vi.fn<typeof runModel>(async request => {
    expect(request.prompt).not.toMatch(/WITHHOLD_THIS_TEXT|NEVER_USE_OLD_RENDERER/u);
    return docReply(request, sourceId, duplicate, duplicate);
  });
  registerJobKind(createLearnKind({ model }));
  const writer = openRecord();
  try {
    const job = jobRow(writer), done = await advance(writer, job);
    expect(done, String(done.reason)).toMatchObject({ state: "done with gaps", results: 0 });
    expect(model).toHaveBeenCalledTimes(2);
    expect(state(done).v2.counts).toMatchObject({ "historical-docs": 1, "producer-dropped.duplicate-rule-line": 1 });
    expect(state(done).gaps).toContain("Some rule files could not be read for duplicate checks.");
    expect(rawRows(writer, job)).toEqual([]);
    expect(notes(writer, job)).toEqual([]);
  } finally { writer.close(); }
}, 60_000);


it("keeps the weekly gate inside automatic admission and preserves the schedule when refused", async () => {
  const now = Date.now() + 2_000, head = git("rev-parse", "HEAD");
  const fetch = mockGithub({ head: () => head });
  const model = vi.fn<typeof runModel>(async request => {
    expect(request.automatic?.measuredUsageOnly).toBe(true);
    expect(request.consented).toBeUndefined();
    if (isGatePrompt(request.prompt)) throw new ModelWaitError("cap");
    return docReply(request);
  });
  registerJobKind(createLearnKind({ client: async () => new ForgeClient(original, "forge-fixture-token", fetch), model, now: () => now }, true));
  const writer = openWeekly();
  try {
    const job = due(writer, head, now);
    const done = await advance(writer, job);
    expect(done, String(done.reason)).toMatchObject({ state: "done with gaps", results: 0 });
    expect(model).toHaveBeenCalledTimes(2);
    expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id)?.summary).toContain("3% allowance");
    expect(JSON.parse(weeklySchedule(writer, job.project_id!)!).due).toBe(now + DAY_MS);
    expect(notes(writer, job)).toEqual([]);
  } finally { writer.close(); }
}, 60_000);

function savedPlan(checkout: string, head: string, harvest?: Record<string, unknown>) {
  return Plan.parse({
    checkout, head, origin: original, source: original, visibility: "private",
    agent: "codex", setup: "mixed", since: "2025-01-01T00:00:00.000Z", until: "2026-11-01T00:00:00.000Z",
    preferred: [], pulls: [], docs: [], gaps: [], estimate: 100, ceiling: 150,
    ...(harvest ? { harvest } : {}),
  });
}

async function finishSaved(writer: ReturnType<typeof openWeekly>, params: unknown, checkpoint?: unknown) {
  const project = writer.checkout(repo)!.project_id;
  const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId: project, params });
  if (checkpoint !== undefined) writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify(checkpoint), job.id);
  expect(await runOneBatch(writer, ownerId("foreground"), only(job)), job.id).toBe("ran");
  const row = writer.db.prepare("SELECT state,reason FROM jobs WHERE id=?").get(job.id) as { state: string; reason: string | null };
  const stored = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary: string } | undefined;
  const listed = listJobs({ all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never }, 20, { terminal: true, details: true })
    .find(item => item.id === job.id);
  return { state: row.state, reason: row.reason, stored: stored?.summary, summary: listed?.summary, details: listed?.details };
}

it("stops an outdated run without calling it a quote", async () => {
  const restart = "This run can't continue. Run mex learn to start it again.";
  const model = vi.fn<typeof runModel>(async () => { throw new Error("no model"); });
  registerJobKind(createLearnKind({ model, client: async plan => new ForgeClient(plan.origin, "forge-fixture-token", async () => {
    throw new Error("The fixture should not call the forge.");
  }) }));
  const writer = openWeekly();
  try {
    const checkout = writer.checkout(repo)!;
    const head = git("rev-parse", "HEAD");
    const missing = await finishSaved(writer, savedPlan(checkout.path, head));
    const unread = await finishSaved(writer, savedPlan(checkout.path, head, { ceiling: 1 }), { gaps: [], v2: { version: 1 } });
    for (const done of [missing, unread]) {
      expect(done.state, String(done.reason)).toBe("done with gaps");
      expect(done.stored).toBe(restart);
      expect(done.summary).toBe(restart);
    }
    expect(restart).not.toMatch(/\bquote\b/iu);
    expect(model).not.toHaveBeenCalled();
  } finally { writer.close(); }
});

it("stops when source access changes, without calling it a quote", async () => {
  const changed = "Source access changed. Run mex learn to start it again.";
  const model = vi.fn<typeof runModel>(async () => { throw new Error("no model"); });
  registerJobKind(createLearnKind({ model, client: async plan => new ForgeClient(plan.origin, "forge-fixture-token", async input => {
    const url = new URL(String(input));
    if (url.pathname === `/repos/${plan.origin.slug}`) return Response.json({ full_name: plan.origin.slug, private: false });
    throw new Error("The fixture should not call the forge.");
  }) }));
  const writer = openWeekly();
  try {
    const checkout = writer.checkout(repo)!;
    const done = await finishSaved(writer, savedPlan(checkout.path, git("rev-parse", "HEAD"), { ceiling: 1 }),
      { gaps: [], v2: initialState() });
    expect(done.state, String(done.reason)).toBe("done with gaps");
    expect(done.stored).toBe(changed);
    expect(done.details).toEqual([changed]);
    expect(`${done.summary ?? ""}\n${(done.details ?? []).join("\n")}`).not.toMatch(/\bquote\b/iu);
    expect(model).not.toHaveBeenCalled();
  } finally { writer.close(); }
});

it("stops weekly learning when source access changes, without asking for a quote", async () => {
  const changed = "Source access changed. Run mex learn before weekly learning continues.";
  const head = git("rev-parse", "HEAD");
  const inner = mockGithub({ head: () => head });
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/repos/example/memory") {
      return Response.json({ full_name: "example/memory", default_branch: "main", private: false });
    }
    return inner(input, init);
  });
  const model = vi.fn<typeof runModel>(async () => { throw new Error("no model"); });
  registerJobKind(createLearnKind({
    model, now: () => Date.now(),
    client: async () => new ForgeClient(original, "forge-fixture-token", fetch),
  }, true));
  const writer = openWeekly();
  try {
    const job = due(writer, head, Date.now());
    const done = await advance(writer, job);
    expect(done.state, String(done.reason)).toBe("done with gaps");
    const stored = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary: string };
    expect(stored.summary).toBe(changed);
    const listed = listJobs({ all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never }, 20, { terminal: true, details: true })
      .find(item => item.id === job.id);
    expect(listed?.summary).toBe(changed);
    expect(changed).not.toMatch(/\bquote\b/iu);
    expect(model).not.toHaveBeenCalled();
  } finally { writer.close(); }
});

const forkOrigin = { host: "github.com" as const, slug: "example/fork" };
const parentSource = { host: "github.com" as const, slug: "example/parent" };

function dueFork(writer: ReturnType<typeof openWeekly>, head: string, now: number) {
  const checkout = writer.checkout(repo)!;
  saveWeeklySchedule(writer, checkout.project_id, {
    checkout: checkout.path, origin: forkOrigin, source: parentSource, visibility: "public",
    agent: "codex", setup: "best-only", preferred: [], head, since: new Date(now - DAY_MS * 8).toISOString(), due: now,
  });
  queueDueWeekly(writer, queueJob, now);
  return jobRow(writer, WEEKLY_KIND);
}

function forkWeeklyFetch(head: string, counts: { parentLong: number }, queries: string[]) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.github.com");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer forge-fixture-token");
    if (url.pathname === "/repos/example/fork") {
      return Response.json({ full_name: "example/fork", default_branch: "main", private: false, fork: true,
        parent: { full_name: "example/parent" } });
    }
    if (url.pathname === "/repos/example/parent") {
      return Response.json({ full_name: "example/parent", default_branch: "main", private: false, fork: false });
    }
    if (url.pathname === "/repos/example/fork/branches/main") return Response.json({ commit: { sha: head } });
    if (url.pathname === "/graphql") {
      const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string> };
      if (query.includes("HarvestForkParent")) {
        queries.push(String(variables.q ?? query));
        const slug = /repo:([^\s]+)/u.exec(variables.q ?? "")?.[1] ?? "";
        const closed = /closed:([^ ]+)\.\.([^ ]+)$/u.exec(variables.q ?? "");
        const span = closed ? Date.parse(closed[2]!) - Date.parse(closed[1]!) : 0;
        const long = span > 60 * DAY_MS;
        const issueCount = slug === "example/parent" ? (long ? counts.parentLong : 2) : (long ? 5 : 0);
        return Response.json({ data: { search: { issueCount } } });
      }
      if (query.includes("HarvestSearch") || query.includes("PracticeCount")) {
        return Response.json({ data: Object.fromEntries(Object.keys(variables).filter(key => /^q\d+$/u.test(key))
          .map(key => [`s${key.slice(1)}`, { issueCount: 0, pageInfo: { hasNextPage: false }, nodes: [] }])) });
      }
      if (query.includes("PracticePage")) {
        return Response.json({ data: { search: { nodes: [], pageInfo: { hasNextPage: false } } } });
      }
    }
    throw new Error(`Unexpected fixture request ${url.pathname}`);
  });
}

it("keeps the approved parent on a later weekly batch when this week is quiet", async () => {
  git("remote", "set-url", "origin", "https://github.com/example/fork.git");
  const now = Date.now() + 2_000, head = git("rev-parse", "HEAD"), queries: string[] = [];
  const fetch = forkWeeklyFetch(head, { parentLong: 6 }, queries);
  registerJobKind(createLearnKind({
    model: fixtureModel(), now: () => now, client: async () => new ForgeClient(forkOrigin, "forge-fixture-token", fetch),
  }, true));
  const writer = openWeekly();
  try {
    const job = dueFork(writer, head, now);
    expect(await runOneBatch(writer, ownerId("foreground"), only(job))).toBe("ran");
    const planned = jobRow(writer, WEEKLY_KIND);
    const weeklyPlan = state(planned).weeklyPlan;
    expect(planned.state, String(planned.reason)).toBe("queued");
    expect(weeklyPlan.source.slug).toBe("example/parent");
    expect(weeklyPlan.selection).toEqual(reviewWindow(new Date(now)));
    expect(Date.parse(weeklyPlan.since)).toBeGreaterThan(Date.parse(weeklyPlan.selection.since));
    expect(weeklyPlan.harvest).toMatchObject({ mode: "weekly", since: weeklyPlan.since, until: weeklyPlan.until });
    queries.length = 0;
    expect(await runOneBatch(writer, ownerId("foreground"), only(job))).toBe("ran");
    const continued = jobRow(writer, WEEKLY_KIND);
    const stored = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary: string } | undefined;
    expect(stored?.summary ?? "").not.toBe("Source access changed. Run mex learn before weekly learning continues.");
    expect(continued.state, String(continued.reason ?? stored?.summary)).not.toBe("failed");
    expect(["queued", "done", "done with gaps"]).toContain(continued.state);
    expect(state(continued).weeklyPlan?.source.slug ?? weeklyPlan.source.slug).toBe("example/parent");
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) {
      const closed = /closed:([^ ]+)\.\.([^ ]+)$/u.exec(query);
      expect(closed).toBeTruthy();
      expect(Date.parse(closed![2]!) - Date.parse(closed![1]!)).toBeGreaterThan(60 * DAY_MS);
    }
  } finally { writer.close(); }
});

it("refuses a later weekly batch when the 18-month parent source actually changes", async () => {
  git("remote", "set-url", "origin", "https://github.com/example/fork.git");
  const changed = "Source access changed. Run mex learn before weekly learning continues.";
  const now = Date.now() + 2_000, head = git("rev-parse", "HEAD"), queries: string[] = [];
  const counts = { parentLong: 6 };
  const fetch = forkWeeklyFetch(head, counts, queries);
  const model = vi.fn<typeof runModel>(async () => { throw new Error("no model"); });
  registerJobKind(createLearnKind({
    model, now: () => now, client: async () => new ForgeClient(forkOrigin, "forge-fixture-token", fetch),
  }, true));
  const writer = openWeekly();
  try {
    const job = dueFork(writer, head, now);
    expect(await runOneBatch(writer, ownerId("foreground"), only(job))).toBe("ran");
    expect(jobRow(writer, WEEKLY_KIND).state).toBe("queued");
    expect(state(jobRow(writer, WEEKLY_KIND)).weeklyPlan.source.slug).toBe("example/parent");
    counts.parentLong = 4;
    expect(await runOneBatch(writer, ownerId("foreground"), only(job))).toBe("ran");
    const done = jobRow(writer, WEEKLY_KIND);
    expect(done.state, String(done.reason)).toBe("done with gaps");
    const stored = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary: string };
    expect(stored.summary).toBe(changed);
    expect(model).not.toHaveBeenCalled();
  } finally { writer.close(); }
});

it("stops a later weekly batch whose saved source no longer matches the schedule", async () => {
  git("remote", "set-url", "origin", "https://github.com/example/fork.git");
  const changed = "Source access changed. Run mex learn before weekly learning continues.";
  const now = Date.now() + 2_000, head = git("rev-parse", "HEAD"), queries: string[] = [];
  const fetch = forkWeeklyFetch(head, { parentLong: 6 }, queries);
  const model = vi.fn<typeof runModel>(async () => { throw new Error("no model"); });
  registerJobKind(createLearnKind({
    model, now: () => now, client: async () => new ForgeClient(forkOrigin, "forge-fixture-token", fetch),
  }, true));
  const writer = openWeekly();
  try {
    const job = dueFork(writer, head, now);
    expect(await runOneBatch(writer, ownerId("foreground"), only(job))).toBe("ran");
    const planned = jobRow(writer, WEEKLY_KIND);
    const weeklyPlan = state(planned).weeklyPlan;
    expect(planned.state, String(planned.reason)).toBe("queued");
    writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({
      ...state(planned), weeklyPlan: { ...weeklyPlan, source: { host: "github.com", slug: "example/other" } },
    }), planned.id);
    expect(await runOneBatch(writer, ownerId("foreground"), only(job))).toBe("ran");
    const done = jobRow(writer, WEEKLY_KIND);
    expect(done.state, String(done.reason)).toBe("done with gaps");
    const stored = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary: string };
    expect(stored.summary).toBe(changed);
    expect(model).not.toHaveBeenCalled();
  } finally { writer.close(); }
});

it("stops a later weekly batch whose harvest source no longer matches the saved plan", async () => {
  git("remote", "set-url", "origin", "https://github.com/example/fork.git");
  const restart = "This run can't continue. Run mex learn to start it again.";
  const now = Date.now() + 2_000, head = git("rev-parse", "HEAD"), queries: string[] = [];
  const fetch = forkWeeklyFetch(head, { parentLong: 6 }, queries);
  const model = vi.fn<typeof runModel>(async () => { throw new Error("no model"); });
  registerJobKind(createLearnKind({
    model, now: () => now, client: async () => new ForgeClient(forkOrigin, "forge-fixture-token", fetch),
  }, true));
  const writer = openWeekly();
  try {
    const job = dueFork(writer, head, now);
    expect(await runOneBatch(writer, ownerId("foreground"), only(job))).toBe("ran");
    const planned = jobRow(writer, WEEKLY_KIND);
    const weeklyPlan = state(planned).weeklyPlan;
    expect(planned.state, String(planned.reason)).toBe("queued");
    writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({
      ...state(planned),
      weeklyPlan: { ...weeklyPlan, harvest: { ...weeklyPlan.harvest, source: { host: "github.com", slug: "example/fork" } } },
    }), planned.id);
    expect(await runOneBatch(writer, ownerId("foreground"), only(job))).toBe("ran");
    const done = jobRow(writer, WEEKLY_KIND);
    expect(done.state, String(done.reason)).toBe("done with gaps");
    const stored = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary: string };
    expect(stored.summary).toBe(restart);
    expect(model).not.toHaveBeenCalled();
  } finally { writer.close(); }
});
