import { beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { presentAnalysisOffer, renderAnalysisActivity, renderReviewProgress, type AnalysisAgentRow, type AnalysisPick } from "../analysis-screen.js";
import { PAID_KEY_GUARD_MS } from "../keys.js";
import { SetupStopped, questionsStep, terminalAsker, watchLearnDeeper } from "../deeper-steps.js";
import { activityKey, readActivity, type DeepActivity } from "../../learn-deeper/activity.js";
import { agentHookLines, agentInstallNote } from "../command.js";
import type { AgentStatus } from "../../model-runner/agents.js";
import { recordLocation } from "../../record/location.js";
import { MEMORY_HOLD_REASON } from "../../record/memory-restart.js";
import type { CodeFactsFile } from "../history/job.js";
import { readAnswers } from "../questions/answers.js";
import { Rich, visible } from "../rich.js";
import { TerminalBlock } from "../select.js";

const ROWS: AnalysisAgentRow[] = [
  { id: "claude-code", name: "Claude Code", note: "uses your Claude Code account · you use it most", cost: "uses your Claude Code account" },
  { id: "codex", name: "Codex", note: "uses your Codex account", cost: "uses your Codex account" },
];
const LATER = "Deep analysis runs with Claude Code and Codex.";

describe("deep analysis screens", () => {
  it("opens details on the list and Escape closes without a decision", async () => {
    const lines: string[] = [];
    const block = new TerminalBlock(text => lines.push(text), () => 100);
    const keys = ["d", "d", "quit"];
    const approved = await presentAnalysisOffer({
      rich: new Rich(), block, write: line => lines.push(line), read: async () => keys.shift()!,
      introduction: "MEX read the repo's history.", rows: ROWS, comingSoon: LATER,
      details: () => [["Time", "about 4 min (estimated) · in the background"], ["What it found", "team decisions in pull request discussions"]],
    });
    expect(approved).toEqual({ choice: "closed" });
    const text = stripVTControlCharacters(lines.join("\n"));
    const flat = text.replace(/\s+/g, " ");
    expect(text).toContain("[Enter] start (recommended)   [d] details   [s] skip");
    expect(text).not.toContain("[h] hide");
    expect(text).not.toContain("Source gap");
    expect(text).toContain("Time");
    expect(text).toContain("about 4 min (estimated)");
    expect(text).toContain("team decisions in pull request discussions");
    expect(flat).toContain(LATER);
    expect(lines.join("")).toContain(new Rich().dim("(recommended)"));
    expect(lines.join("")).toContain("\x1b[0J");
  });

  it("gives the same list and confirm to a plain terminal", async () => {
    const lines: string[] = [];
    const keys = ["down", "d", "enter", "enter"];
    expect(await presentAnalysisOffer({
      write: line => lines.push(line), read: async () => keys.shift()!,
      introduction: "MEX read the repo's history.", rows: ROWS, comingSoon: LATER,
      details: () => [["Stop it", "`mex cancel` at any time"]],
    })).toEqual({ choice: "start", index: 1 });
    expect(lines).toContain("[Enter] start (recommended)   [d] details   [s] skip");
    expect(lines).toContain("Stop it: `mex cancel` at any time");
    expect(lines.join("\n").replace(/\s+/g, " ")).toContain("Start deep analysis with Codex? It uses your Codex account and runs in the background. Subscription or usage billing depends on the client and is unknown.");
    expect(lines.join("\n")).not.toMatch(/uses your ChatGPT plan|uses your Claude plan/u);
    expect(lines).toContain("[Enter] start   [b] go back");
    expect(lines.join("")).not.toContain("\x1b");
    expect(keys).toEqual([]);
  });

  it("starts only from the confirm, and skip or close on the list saves no choice", async () => {
    const offer = (read: () => Promise<string>) => presentAnalysisOffer({
      write: () => undefined, read, introduction: "MEX read the repo's history.", rows: ROWS, comingSoon: LATER,
      details: () => [["Time", "about 4 min (estimated)"]],
    });
    expect(await offer(async () => "s")).toEqual({ choice: "skip" });
    expect(await offer(async () => "S")).toEqual({ choice: "skip" });
    expect(await offer(async () => "quit")).toEqual({ choice: "closed" });
    const started = ["enter", "x", "s", "d", "enter"];
    expect(await offer(async () => started.shift()!)).toEqual({ choice: "start", index: 0 });
    expect(started).toEqual([]);
    const back = ["down", "enter", "b", "up", "enter", "quit", "quit"];
    expect(await offer(async () => back.shift()!)).toEqual({ choice: "closed" });
    expect(back).toEqual([]);
  });

  it("draws the review read with a bar and keeps plain mode to one line", () => {
    const rich = renderReviewProgress({ done: 1200, total: 4790, reading: "reviews" }, { rich: new Rich(), now: 0 });
    const text = rich.map(stripVTControlCharacters).join("\n").replace(/\s+/g, " ");
    expect(text).toContain("DEEP ANALYSIS");
    expect(text).not.toContain("This step is free");
    expect(text).toContain("review history on GitHub");
    expect(text).toContain("1,200 of 4,790 pull requests");
    expect(text).toContain("reviews");
    expect(text).toContain("▰");
    expect(text).toContain("▱");
    expect(text).not.toContain("[s]");
    expect(renderReviewProgress(undefined, {})).toEqual(["Deep analysis: reading review history"]);
    const early = renderReviewProgress({ done: 1, total: 4790 }, { rich: new Rich(), now: 0 }).map(stripVTControlCharacters).join("");
    expect(early).toMatch(/[▏▎▍▌▋▊▉▰]/u);
    expect(early).toContain("1 of 4,790 pull requests");
    const untouched = renderReviewProgress({ done: 0, total: 4790 }, { rich: new Rich(), now: 0 }).map(stripVTControlCharacters).join("");
    expect(untouched).not.toMatch(/[▏▎▍▌▋▊▉▰]/u);
    expect(untouched).toContain("▱");
    const almost = renderReviewProgress({ done: 4789, total: 4790 }, { rich: new Rich(), now: 0 }).map(stripVTControlCharacters).at(-1);
    expect(almost).toContain("▰▰▰▰▰▰▰▰▰▰▰▉");
    const complete = renderReviewProgress({ done: 4790, total: 4790 }, { rich: new Rich(), now: 0 }).map(stripVTControlCharacters).at(-1);
    expect(complete).toContain("▰▰▰▰▰▰▰▰▰▰▰▰");
    const gitlab = renderReviewProgress({ done: 1, total: 20 }, { rich: new Rich(), host: "gitlab.com" }).map(stripVTControlCharacters).join("\n");
    expect(gitlab).toContain("review history on GitLab");
    expect(gitlab).toContain("merge requests");
    expect(gitlab).not.toContain("pull request");
    expect(gitlab).not.toContain("GitHub");
    const parent = renderReviewProgress({
      done: 576, total: 588, access: { source: { host: "github.com", slug: "honojs/hono" } },
    }, { rich: new Rich(), now: 0 }).map(stripVTControlCharacters).join("\n");
    expect(parent).toContain("honojs/hono's review history on GitHub");
    expect(parent).not.toContain("this repo");
    const progress = {
      listed: 100, done: 20, total: 40,
      access: { source: { host: "github.com", slug: "example/repo" } },
    };
    const frame = renderReviewProgress(progress, { rich: new Rich(), now: 0 }).map(stripVTControlCharacters);
    expect(frame.at(-1)?.trim()).toMatchInlineSnapshot(`"⠋ ▰▰▰▰▰▰▱▱▱▱▱▱  Read 20 of 40 pull requests with comments or descriptions from people."`);
    expect(renderReviewProgress(progress)).toEqual([
      "Deep analysis: reading example/repo's review history · Read 20 of 40 pull requests with comments or descriptions from people.",
    ]);
    expect(renderReviewProgress({ listed: 100, total: 0 })).toEqual([
      "Deep analysis: reading review history · No pull requests with comments or descriptions from people.",
    ]);
  });

  it("says another MEX is setting up, without the lock name or the process id", () => {
    const held = new Error("Artifact lock .install.lock is held by live process 27148.");
    expect(agentInstallNote(held)).toBe("Agents: another MEX is still setting up this repo. Wait for it to finish, then run `mex` again.");
    expect(agentInstallNote(held)).not.toMatch(/\.install\.lock|27148/u);
    expect(agentInstallNote(new Error("disk full"))).toContain("hooks weren't installed");
  });

  it("draws live stages, the active call and three recent results", () => {
    const activity = {
      agent: "Claude Code", stage: 1, done: 412, total: 880, unit: "sources",
      finished: ["863 PRs · 2 reverts · 15 docs"], tokens: 212_000,
      startedAt: "2026-01-01T00:00:00Z", current: { subject: "PR #4951", title: "compress", startedAt: "2026-01-01T00:05:37Z" },
      recent: Array.from({ length: 4 }, (_, i) => ({ subject: `PR #${i}`, result: "2 lessons" })),
    };
    const now = Date.parse("2026-01-01T00:06:00Z");
    const text = renderAnalysisActivity("repo", activity, { rich: new Rich(), now }).map(stripVTControlCharacters).join("\n");
    expect(text).toMatch(/DEEP ANALYSIS.*repo.*Claude Code.*6m 00s$/mu);
    expect(text).not.toMatch(/tokens/u);
    expect(text).toMatch(/Sort sources\s+▰{5}▋▱{6}\s+412 of 880$/mu);
    expect(text).toContain("Claude Code is working on PR #4951 compress  23s");
    expect(text).toContain("PR #2 → 2 lessons");
    expect(text).not.toContain("PR #3 →");
    expect(text).toContain("mex cancel: stop it");
    expect(renderAnalysisActivity("repo", activity, { now })).toEqual([
      "Deep analysis · repo · Claude Code · 6m 00s",
      "  Read sources · 863 PRs · 2 reverts · 15 docs",
      "Sort sources 412 of 880",
      "Claude Code is working on PR #4951 compress (23s)",
      "  PR #0 → 2 lessons", "  PR #1 → 2 lessons", "  PR #2 → 2 lessons",
    ]);
  });

  it.each([80, 120].flatMap(width => ["rich", "plain"].map(mode => ({ width, mode }))))(
    "shows review progress and elapsed time, concurrent reading, and recent results at $width columns in $mode",
    ({ width, mode }) => {
      const start = Date.parse("2026-01-01T00:00:00Z");
      const rich = mode === "rich" ? new Rich({}, width) : undefined;
      const activity: DeepActivity = {
        agent: "Claude Code", startedAt: new Date(start).toISOString(), stage: 1, tokens: 1234,
        reading: { done: 412, total: 1014, unit: "pull requests" }, done: 0, unit: "batches", finished: [],
        recent: ["2 rules checked", "3 rules drafted", "25 observations kept", "2 rules checked"].map(result => ({
          subject: "PR #13589", title: "改善 the integration options for the guided setup flow ".repeat(4), result,
        })),
      };
      const render = (value: DeepActivity, offset: number) => {
        const lines = renderAnalysisActivity("example", value, { rich, width, now: start + offset }).map(stripVTControlCharacters);
        for (const line of lines) expect(visible(line)).toBeLessThanOrEqual(width);
        return lines;
      };
      const review = (done: number) => ({ ...activity, stage: 0, review: { listed: 1203, done, total: 899 } });
      const first = render(review(701), 97_000);
      const next = render(review(869), 98_250);
      expect(first.join("\n")).toContain("Read 701 of 899 pull requests.");
      expect(next.join("\n")).toContain("Read 869 of 899 pull requests.");
      const bar = (line: string) => line.match(/[▰▏▎▍▌▋▊▉▱]{12}|\[[#-]{12}\]/u)?.[0];
      expect(bar(first.find(line => line.includes("Read 701"))!)).toBeTruthy();
      expect(bar(first.find(line => line.includes("Read 701"))!)).not.toBe(bar(next.find(line => line.includes("Read 869"))!));
      if (rich) expect(render(review(701), 97_250).find(line => line.includes("Read 701")))
        .not.toBe(first.find(line => line.includes("Read 701")));

      const sorting = render(activity, 131_000);
      expect(sorting[0]).toContain("2m 11s");
      const reading = sorting.find(line => line.includes("Read sources"))!;
      expect(reading).toMatch(rich ? /^\s+\p{Script=Braille} Read sources/u : /^Read sources…/u);
      expect(reading).toContain("412 of 1,014 pull requests");
      expect(bar(reading)).toBeTruthy();
      expect(sorting.join("\n")).toContain("Sort sources");
      expect(sorting.join("\n")).not.toContain("0 batches");
      const after = render({ ...activity, reading: undefined, finished: ["1,014 pull requests read"] }, 140_000);
      expect(after.find(line => line.includes("Read sources"))).toContain("1,014 pull requests read");
      const written = render({ ...activity, reading: undefined, stage: 2, done: undefined, unit: undefined,
        finishedAt: new Date(start + 180_000).toISOString() }, 500_000);
      expect(written[0]).toContain("3m 00s");
      expect(written.join("\n").match(/PR #13589/gu)).toHaveLength(1);
      expect(written.join("\n")).toContain("PR #13589 → 2 rules checked · 3 rules drafted · 25 observations kept");
      expect(written.join("\n").match(/2 rules checked/gu)).toHaveLength(1);
    });

  it("keeps deep-analysis limits off the Agents row and leaves hook status", () => {
    const runner = { ok: true as const, best: null, cheap: null, usage: "reported" as const, models: "unused" };
    const agents: AgentStatus[] = [
      { id: "cursor", name: "Cursor", installed: true, cli: "agent", hooks: "none", sessions7d: 0, runner: { ok: false, reason: "can't be limited to reading yet: its hooks can still run commands" } },
      { id: "antigravity", name: "Antigravity", installed: true, cli: "agy", hooks: "none", sessions7d: 0, runner: { ok: false, reason: "its print mode loses output when run in the background (an open Antigravity bug)" } },
      { id: "codex", name: "Codex", installed: true, cli: "codex", hooks: "supported", sessions7d: 1, runner },
      { id: "claude-code", name: "Claude Code", installed: true, cli: "claude", hooks: "supported", sessions7d: 1, runner },
    ];
    expect(agentHookLines(agents, ["claude-code"], {})).toEqual([
      "Cursor and Antigravity found · not supported",
      "Codex found · run mex install to add hooks",
    ]);
    expect(agentHookLines(agents.map(agent => ({ ...agent, installed: agent.hooks === "supported" })), ["claude-code", "codex"], {})).toEqual([]);
  });
});

function keyTerminal() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; return this; },
  }) as PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode: (raw: boolean) => unknown };
  return {
    input: input as unknown as NodeJS.ReadStream,
    write: () => undefined,
    async press(key: string) {
      await new Promise<void>(resolve => setImmediate(resolve));
      input.write(key);
    },
    end() { input.end(); },
  };
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe("typed-ahead keys on the confirm", () => {
  async function offer(press: (key: string) => Promise<void>, input: NodeJS.ReadStream) {
    let choice: AnalysisPick | undefined;
    const pending = presentAnalysisOffer({
      write: () => undefined, input, introduction: "MEX read the repo's history.", rows: ROWS, comingSoon: LATER,
      details: () => [["Time", "about 4 min (estimated)"]],
    }).then(value => { choice = value; return value; });
    return { pending, chosen: () => choice, press };
  }

  it.each(["\r\r", "\r\n\r\n"])("does not start the job when Enter arrives twice in one chunk (%j)", async (chunk) => {
    const tty = keyTerminal();
    const { pending, chosen } = await offer(tty.press.bind(tty), tty.input);
    try {
      await tty.press(chunk);
      await wait(PAID_KEY_GUARD_MS + 40);
      expect(chosen()).toBeUndefined();
      await tty.press("\r");
      await expect(pending).resolves.toEqual({ choice: "start", index: 0 });
    } finally {
      tty.end();
      await Promise.race([pending, wait(500)]);
    }
  });

  it("does not start the job when the second Enter is 50 ms later, and a later Enter does", async () => {
    const tty = keyTerminal();
    const { pending, chosen } = await offer(tty.press.bind(tty), tty.input);
    try {
      await tty.press("\x1b[B\x1b[A\x1b[B");
      await tty.press("\r");
      await wait(50);
      await tty.press("\r");
      await wait(PAID_KEY_GUARD_MS + 40);
      expect(chosen()).toBeUndefined();
      await tty.press("\r");
      await expect(pending).resolves.toEqual({ choice: "start", index: 1 });
    } finally {
      tty.end();
      await Promise.race([pending, wait(500)]);
    }
  });
});

const QUESTION_HINT = "↑↓ choose · Enter confirm · s skip";
const REST_HINT = `${QUESTION_HINT} · S skip the rest`;

describe("setup question keys", () => {
  const facts = (paths: string[]): CodeFactsFile => ({
    version: 1, built_at: "", head: null, commits_read: 1, skipped: null, change_together: [], layer_rules: [],
    generated: paths.map(path => ({ path, signal: "marker" })), hand_edited: paths.map(path => ({ path, commits: 2 })),
  });

  async function ask(keys: string[], paths: string[], rich: boolean) {
    const home = mkdtempSync(join(tmpdir(), "mex-question-keys-"));
    const location = recordLocation({ home });
    const projectId = `g-${"a".repeat(24)}`;
    const lines: string[] = [];
    let reads = 0;
    try {
      await questionsStep({
        root: home, projectId, location, write: line => lines.push(line), mode: { plain: !rich, ascii: !rich, color: rich, width: 80 },
        interactive: true, env: {}, learning: false, facts: facts(paths), ...(rich ? { rich: new Rich({}) } : {}),
        read: async () => {
          const key = keys[reads++];
          if (key === undefined) throw new Error("no key left");
          return key;
        },
      });
      const text = stripVTControlCharacters(lines.join("\n"));
      const answers = Object.values(readAnswers(location, projectId).answers).map(answer => answer.choice);
      return { text, reads, answers };
    } finally { rmSync(home, { recursive: true, force: true }); }
  }

  it.each([false, true])("s skips one question and S skips the rest (rich %s)", async rich => {
    const skippedOne = await ask(["s", "enter"], ["src/a.ts", "src/b.ts"], rich);
    expect(skippedOne.reads).toBe(2);
    expect(skippedOne.answers).toEqual(["skip", "1"]);
    expect(skippedOne.text).toContain(REST_HINT);
    expect(skippedOne.text).toContain("Skip this question");
    expect(skippedOne.text).toContain("Skip the rest");
    expect(skippedOne.text).toContain("src/b.ts");
    const skippedAll = await ask(["S"], ["src/a.ts", "src/b.ts"], rich);
    expect(skippedAll.reads).toBe(1);
    expect(skippedAll.answers).toEqual(["skip", "skip"]);
    expect(skippedAll.text).toContain("skipped the rest");
    expect(skippedAll.text).not.toContain("src/b.ts");
    const last = await ask(["S"], ["src/a.ts"], rich);
    expect(last.reads).toBe(1);
    expect(last.answers).toEqual(["skip"]);
    expect(last.text).toContain(QUESTION_HINT);
    expect(last.text).not.toContain("S skip the rest");
    expect(last.text).not.toContain("skipped the rest");
    const chosen = await ask(["enter"], ["src/a.ts"], rich);
    expect(chosen.answers).toEqual(["1"]);
    expect(chosen.text).toContain("suggested");
  });

  it("keeps Enter on the suggested row when the question is asked directly", async () => {
    const lines: string[] = [];
    const asker = terminalAsker({
      write: line => lines.push(line), mode: { plain: true, ascii: true, color: false, width: 80 },
      read: async () => "enter",
    });
    const gap = {
      id: "q", type: "hand-edited" as const, subject: "src/gen.ts", title: "A generated file was edited by hand",
      question: "Should changes go through its generator?", details: ["`src/gen.ts` has a generated header"],
      choices: [{ key: "1", label: "Yes — change the generator" }, { key: "2", label: "No — hand edits are fine" }],
      suggested: "1", resolve: () => ({ subject: "src/gen.ts", proposals: [] }),
    };
    expect(await asker(gap, 0, 2)).toBe("1");
    const quit = terminalAsker({
      write: () => undefined, mode: { plain: true, ascii: true, color: false, width: 80 },
      read: async () => "quit",
    });
    await expect(quit(gap, 0, 1)).rejects.toThrow(SetupStopped);
    expect(lines.join("\n")).toContain(REST_HINT);
    expect(lines.join("")).not.toContain("\x1b");
  });
});

const LIVE_ACTIVITY: DeepActivity = {
  agent: "Claude Code", stage: 1, done: 2, total: 4, unit: "batches",
  finished: ["3 sources read"], tokens: 1_200, startedAt: "2026-01-01T00:00:00.000Z",
  current: { subject: "PR #12", title: "compress", startedAt: "2026-01-01T00:05:00.000Z" }, recent: [],
};

describe("the live view while a job is queued", () => {
  beforeAll(async () => { await import("../../record/job-kinds.js"); }, 30_000);

  async function openLive() {
    const home = mkdtempSync(join(tmpdir(), "mex-live-view-"));
    const { openRecord } = await import("../../record/index.js");
    const { enqueueJob } = await import("../../record/jobs.js");
    const writer = openRecord({ home, isNetwork: () => false });
    const location = recordLocation({ home });
    const projectId = `g-${"c".repeat(24)}`;
    const now = new Date().toISOString();
    writer.db.prepare("INSERT INTO projects(id,root_path,kind,shared,created_at) VALUES (?,?,?,?,?)").run(projectId, home, "git", 0, now);
    const learn = enqueueJob(writer, { kind: "learn-deeper", projectId, params: { checkout: home } }).job;
    const setJob = (id: string, state: string, fields: { progress?: string | null; checkpoint?: string | null; tokens?: number; owner?: string | null } = {}) => {
      writer.db.prepare("UPDATE jobs SET state=?, progress=?, checkpoint=?, tokens_used=?, owner=? WHERE id=?").run(
        state, fields.progress ?? null, fields.checkpoint ?? null, fields.tokens ?? 0, fields.owner ?? null, id);
    };
    return {
      home, writer, location, projectId, learnId: learn.id, setJob, enqueueJob,
      close() { writer.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); },
    };
  }

  async function watch(live: Awaited<ReturnType<typeof openLive>>, options: {
    rich?: boolean; stopOnFirst?: boolean; activity?: (location: ReturnType<typeof recordLocation>, id: string) => DeepActivity | null;
  } = {}) {
    const lines: string[] = [];
    const draws: string[] = [];
    const tty = keyTerminal();
    const rich = options.rich ? new Rich({}) : undefined;
    let stopped = false;
    const stop = () => {
      if (stopped || !options.stopOnFirst) return;
      stopped = true;
      live.setJob(live.learnId, "done");
    };
    const block = rich ? new TerminalBlock(text => { draws.push(stripVTControlCharacters(text)); stop(); }, () => 120) : undefined;
    try {
      await watchLearnDeeper({
        root: live.home, projectId: live.projectId, location: live.location,
        write: line => { lines.push(line); if (!rich) stop(); },
        mode: { plain: !rich, ascii: !rich, color: Boolean(rich), width: 120 },
        interactive: true, env: {}, ...(rich ? { rich } : {}),
      }, live.learnId, {
        pollMs: 0, capMs: 2_000, input: tty.input, ...(block ? { block } : {}),
        ...(options.activity ? { activity: options.activity } : {}),
      });
    } finally { tty.end(); }
    return { lines, text: lines.join("\n"), draws: draws.map(text => text.trim()).filter(Boolean) };
  }

  function saveActivity(live: Awaited<ReturnType<typeof openLive>>) {
    live.writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(live.projectId, activityKey(live.learnId), JSON.stringify(LIVE_ACTIVITY));
  }

  it("prints new review progress in the plain watcher before the live stages take over", async () => {
    const live = await openLive();
    try {
      live.setJob(live.learnId, "running", { progress: "Reading review history on GitHub", owner: "test:1" });
      const at = "2026-01-01T00:00:00.000Z", finishedAt = "2026-01-01T00:02:11.000Z";
      live.writer.db.prepare("UPDATE jobs SET created_at=?,finished_at=? WHERE id=?").run(at, finishedAt, live.learnId);
      let polls = 0;
      const view = await watch(live, { activity: () => {
        polls++;
        if (polls === 3) live.setJob(live.learnId, "done");
        return { ...LIVE_ACTIVITY, startedAt: at, stage: 0, review: { done: 50 * polls, total: 200 } };
      } });
      expect(view.text).toContain("[###---------] Read 50 of 200 pull requests.");
      expect(view.text).toContain("[######------] Read 100 of 200 pull requests.");
      expect(view.text).toContain("done · 2m 11s");
    } finally { live.close(); }
  });

  it.each([
    ["a checkpoint", { checkpoint: "{\"gaps\":[]}" }, "Deep analysis · running"],
    ["tokens", { tokens: 40 }, "Deep analysis · running"],
    ["progress", { progress: "Sorting review history" }, "Deep analysis · Sorting review history"],
  ] as const)("a queued job that already has %s does not wait on setup", async (_name, fields, line) => {
    const live = await openLive();
    try {
      live.setJob(live.learnId, "queued", fields);
      const seen = await watch(live, { stopOnFirst: true });
      expect(seen.lines).toContain(line);
      expect(seen.text).not.toContain("starts after the code map");
      expect(seen.text).not.toContain("starting…");
    } finally { live.close(); }
  });

  it("keeps the activity view for a queued job that has activity and no other start signal", async () => {
    const live = await openLive();
    try {
      saveActivity(live);
      const seen = await watch(live, { stopOnFirst: true });
      expect(seen.text).toContain("Sort sources");
      expect(seen.text).not.toContain("starts after the code map");
      expect(seen.text).not.toContain("starting…");
    } finally { live.close(); }
  });

  it("prints no queued line when a started job goes back to queued between batches", async () => {
    const live = await openLive();
    try {
      saveActivity(live);
      live.setJob(live.learnId, "running", { progress: "Sorting review history", checkpoint: "{\"gaps\":[]}", tokens: 40, owner: "test:1" });
      let calls = 0;
      const seen = await watch(live, { activity: (location, id) => {
        const value = readActivity(location, id);
        calls += 1;
        live.setJob(live.learnId, calls === 1 ? "queued" : "done", { progress: "Sorting review history", checkpoint: "{\"gaps\":[]}", tokens: 40 });
        return value;
      } });
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(seen.text).toContain("Sort sources");
      expect(seen.lines.filter(line => line.includes("Deep analysis ·"))).toHaveLength(1);
      expect(seen.text).not.toContain("queued");
      expect(seen.text).not.toContain("starts after the code map");
    } finally { live.close(); }
  });

  it("keeps the rich activity view when a started job goes back to queued between batches", async () => {
    const live = await openLive();
    try {
      saveActivity(live);
      live.setJob(live.learnId, "running", { progress: "Sorting review history", checkpoint: "{\"gaps\":[]}", tokens: 40, owner: "test:1" });
      let calls = 0;
      const seen = await watch(live, { rich: true, activity: (location, id) => {
        const value = readActivity(location, id);
        calls += 1;
        live.setJob(live.learnId, calls === 1 ? "queued" : "done", { progress: "Sorting review history", checkpoint: "{\"gaps\":[]}", tokens: 40 });
        return value;
      } });
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(seen.draws.length).toBeGreaterThanOrEqual(2);
      for (const frame of seen.draws) {
        expect(frame).toContain("Sort sources");
        expect(frame).not.toContain("starts after the code map");
        expect(frame).not.toContain("starting…");
      }
    } finally { live.close(); }
  });

  it("says an unstarted job waits when the code map is running", async () => {
    const live = await openLive();
    try {
      const graph = live.enqueueJob(live.writer, { kind: "graph-build", projectId: live.projectId, params: { checkout: live.home } }).job;
      live.setJob(graph.id, "running", { owner: "test:1" });
      const seen = await watch(live, { stopOnFirst: true });
      expect(seen.text).toContain("starts after the code map and other setup work");
      expect(seen.text).not.toContain("starting…");
    } finally { live.close(); }
  });

  it("says an unstarted job waits when the file index is queued", async () => {
    const live = await openLive();
    try {
      live.enqueueJob(live.writer, { kind: "file-index", projectId: live.projectId, params: { checkout: live.home } });
      const seen = await watch(live, { stopOnFirst: true });
      expect(seen.text).toContain("starts after the code map and other setup work");
    } finally { live.close(); }
  });

  it("says an unstarted job is starting when setup work is finished or paused", async () => {
    const live = await openLive();
    try {
      const graph = live.enqueueJob(live.writer, { kind: "graph-build", projectId: live.projectId, params: { checkout: live.home } }).job;
      live.setJob(graph.id, "done");
      const finished = await watch(live, { stopOnFirst: true });
      expect(finished.text).toContain("starting…");
      expect(finished.text).not.toContain("starts after the code map");
      live.setJob(live.learnId, "queued");
      live.setJob(graph.id, "paused");
      const paused = await watch(live, { stopOnFirst: true });
      expect(paused.text).toContain("starting…");
      expect(paused.text).not.toContain("starts after the code map");
    } finally { live.close(); }
  });

  it("says why a job stays queued when memory restarts stop", async () => {
    const live = await openLive();
    try {
      saveActivity(live);
      live.setJob(live.learnId, "queued", { progress: "Sorting review history", checkpoint: "{\"gaps\":[]}", tokens: 40 });
      live.writer.db.prepare("UPDATE jobs SET reason=? WHERE id=?").run(MEMORY_HOLD_REASON, live.learnId);
      const seen = await watch(live, { stopOnFirst: true });
      expect(seen.text).toContain("Out of memory, and restarting did not help.");
      expect(seen.text).toContain("mex jobs run");
      expect(seen.text).not.toContain("Sort sources");
    } finally { live.close(); }
  });
});
