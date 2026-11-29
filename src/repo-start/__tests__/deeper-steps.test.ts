import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { presentAnalysisOffer, renderAnalysisActivity, renderReviewProgress, type AnalysisAgentRow, type AnalysisPick } from "../analysis-screen.js";
import { PAID_KEY_GUARD_MS } from "../keys.js";
import { questionsStep, terminalAsker } from "../deeper-steps.js";
import { agentHookLines } from "../command.js";
import type { AgentStatus } from "../../model-runner/agents.js";
import { recordLocation } from "../../record/location.js";
import type { CodeFactsFile } from "../history/job.js";
import { readAnswers } from "../questions/answers.js";
import { Rich } from "../rich.js";
import { TerminalBlock } from "../select.js";

const ROWS: AnalysisAgentRow[] = [
  { id: "claude-code", name: "Claude Code", note: "uses your Claude plan · you use it most", cost: "uses your Claude plan" },
  { id: "codex", name: "Codex", note: "uses your ChatGPT plan", cost: "uses your ChatGPT plan" },
];
const LATER = "Deep analysis with Cursor, Antigravity, Gemini CLI, Copilot CLI, OpenCode, Kiro and Devin is coming soon. It isn't in this beta yet.";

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
    expect(lines.join("\n").replace(/\s+/g, " ")).toContain("Start deep analysis with Codex? It uses your ChatGPT plan and runs in the background.");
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
    expect(text).toContain("nothing is sent to an agent yet");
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
    const gitlab = renderReviewProgress({ done: 1, total: 20 }, { rich: new Rich(), host: "gitlab.com" }).map(stripVTControlCharacters).join("\n");
    expect(gitlab).toContain("review history on GitLab");
    expect(gitlab).not.toContain("GitHub");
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
    expect(text).toMatch(/DEEP ANALYSIS.*repo.*Claude Code.*6m 00s · 212k tokens/u);
    expect(text).toMatch(/Sort sources\s+▰+▱+\s+412 of 880$/mu);
    expect(text).toContain("Claude Code is working on PR #4951 compress  23s");
    expect(text).toContain("PR #2 → 2 lessons");
    expect(text).not.toContain("PR #3 →");
    expect(text).toContain("mex cancel: stop it");
    expect(renderAnalysisActivity("repo", activity, { now })).toEqual([
      "Deep analysis · repo · Claude Code · 6m 00s · 212k tokens",
      "  Read sources · 863 PRs · 2 reverts · 15 docs",
      "Sort sources 412 of 880",
      "Claude Code is working on PR #4951 compress (23s)",
      "  PR #0 → 2 lessons", "  PR #1 → 2 lessons", "  PR #2 → 2 lessons",
    ]);
  });

  it("keeps deep-analysis limits off the Agents row and leaves hook status", () => {
    const runner = { ok: true as const, best: null, cheap: null, usage: "reported" as const, models: "unused" };
    const agents: AgentStatus[] = [
      { id: "cursor", name: "Cursor", installed: true, cli: "agent", hooks: "none", sessions7d: 0, runner: { ok: false, reason: "can't be limited to reading yet: its hooks can still run commands" } },
      { id: "antigravity", name: "Antigravity", installed: true, cli: "agy", hooks: "none", sessions7d: 0, runner: { ok: false, reason: "its print mode loses output when run in the background (an open Antigravity bug)" } },
      { id: "codex", name: "Codex", installed: true, cli: "codex", hooks: "supported", sessions7d: 1, runner },
      { id: "claude-code", name: "Claude Code", installed: true, cli: "claude", hooks: "supported", sessions7d: 1, runner },
    ];
    expect(agentHookLines(agents, ["claude-code"])).toEqual(["Codex · deep analysis only · run mex install to add hooks"]);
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
    expect(lines.join("\n")).toContain(REST_HINT);
    expect(lines.join("")).not.toContain("\x1b");
  });
});
