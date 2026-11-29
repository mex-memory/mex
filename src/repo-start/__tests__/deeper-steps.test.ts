import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { confirmAnalysis, renderAnalysisActivity } from "../analysis-screen.js";
import { questionsStep, terminalAsker } from "../deeper-steps.js";
import { pickAnalysisAgent } from "../../learn-deeper/offer.js";
import type { AgentStatus } from "../../model-runner/agents.js";
import { recordLocation } from "../../record/location.js";
import type { CodeFactsFile } from "../history/job.js";
import { readAnswers } from "../questions/answers.js";
import { Rich } from "../rich.js";
import { TerminalBlock } from "../select.js";

describe("deep analysis screens", () => {
  it("opens and hides the rich quote in place, and Escape closes without a decision", async () => {
    const lines: string[] = [];
    const block = new TerminalBlock(text => lines.push(text), () => 80);
    const keys = ["d", "h", "quit"];
    const approved = await confirmAnalysis({
      rich: new Rich(), block, write: line => lines.push(line), read: async () => keys.shift()!,
      introduction: "MEX can read the repo's history.", details: [["Time", "about 4 min (estimated) · in the background"]],
    });
    expect(approved).toBe("closed");
    expect(stripVTControlCharacters(lines.join("\n"))).toMatch(/\[Enter\] start \(recommended\) {3}\[s\] skip {3}\[d\] details[\s\S]+Time\s+about 4 min \(estimated\)[\s\S]+\[Enter\] start \(recommended\) {3}\[s\] skip {3}\[h\] hide details/u);
    expect(lines.join("")).toContain(new Rich().dim("(recommended)"));
    expect(stripVTControlCharacters(lines.join("\n"))).toContain("recommended");
    expect(lines.join("")).toContain("\x1b[0J");
  });

  it("gives the same detail and consent to a plain terminal", async () => {
    const lines: string[] = [];
    const keys = ["d", "enter"];
    expect(await confirmAnalysis({
      write: line => lines.push(line), read: async () => keys.shift()!,
      details: [["Stop it", "`mex cancel` at any time"]],
    })).toBe("start");
    expect(lines).toContain("[Enter] start (recommended)   [s] skip   [d] details");
    expect(lines).toContain("Stop it: `mex cancel` at any time");
    expect(lines).toContain("[Enter] start (recommended)   [s] skip   [h] hide details");
    expect(lines.join("\n")).toContain("recommended");
    expect(lines.join("")).not.toContain("\x1b");
  });

  it("skips on s or S, and no other key starts the job", async () => {
    const offer = (read: () => Promise<string>) => confirmAnalysis({
      write: () => undefined, read, details: [["Time", "about 4 min (estimated) · in the background"]],
    });
    expect(await offer(async () => "s")).toBe("skip");
    expect(await offer(async () => "S")).toBe("skip");
    const keys = ["x", "space", "enter"];
    expect(await offer(async () => keys.shift()!)).toBe("start");
    expect(keys).toEqual([]);
    const ignored = ["x", " ", "quit"];
    expect(await offer(async () => ignored.shift()!)).toBe("closed");
    expect(ignored).toEqual([]);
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

  it("ranks runnable agents, shows disabled reasons and names the missing agents", async () => {
    const runner = { ok: true, best: null, cheap: null, usage: "reported", models: "Writer and checker" } as const;
    const agents: AgentStatus[] = [
      { id: "claude-code", name: "Claude Code", installed: true, cli: "claude", hooks: "supported", runner, sessions7d: 2 },
      { id: "codex", name: "Codex", installed: true, cli: "codex", hooks: "supported", runner, sessions7d: 5 },
      { id: "gemini", name: "Gemini CLI", installed: true, cli: "gemini", hooks: "none", runner: { ok: false, reason: "unavailable in this build" }, sessions7d: 0 },
      { id: "kiro", name: "Kiro", installed: false, cli: null, hooks: "none", runner: { ok: false, reason: "CLI absent" }, sessions7d: 0 },
    ];
    const lines: string[] = [];
    expect(await pickAnalysisAgent(agents, { write: line => lines.push(line), read: async () => "enter" })).toBe(agents[1]);
    expect(lines.join("\n")).toMatch(/1\. Codex.*you use it most[\s\S]+2\. Claude Code[\s\S]+Gemini CLI.*unavailable in this build[\s\S]+supports 1 more agent: Kiro[\s\S]+\[s\] skip/u);
  });

  it("skips the agent list from the visible skip key", async () => {
    const runner = { ok: true, best: null, cheap: null, usage: "reported", models: "Writer and checker" } as const;
    const agents: AgentStatus[] = [
      { id: "codex", name: "Codex", installed: true, cli: "codex", hooks: "supported", runner, sessions7d: 1 },
    ];
    const lines: string[] = [];
    expect(await pickAnalysisAgent(agents, { write: line => lines.push(line), read: async () => "S" })).toBe("skip");
    expect(lines.join("\n")).toContain("[s] skip");
    expect(lines.join("\n")).not.toContain("Which agent should run it? Codex");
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
