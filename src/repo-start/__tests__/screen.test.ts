import { describe, expect, it } from "vitest";
import { formatSeconds, LiveLine, progressLine, renderDone, renderFindings, renderScreen, renderNext, NOTE_EXAMPLE, screenMode, wrap, type ScreenModel } from "../screen.js";
import { resultFindings } from "../finish.js";
import { Rich } from "../rich.js";
import { stripVTControlCharacters } from "node:util";
import type { JobRow } from "../../record/jobs.js";
import { detectCaller, isAgentCaller } from "../caller.js";

const model: ScreenModel = {
  name: "novu", ms: 2412, costUsd: 0, hidden: true,
  findings: [
    { state: "ok", text: "Test and build commands for 12 packages (build @novu/dal first) · your agents get these from now on" },
    { state: "ok", text: "21 notes from your Claude and Codex memory" },
    { state: "background", text: "The file index: in the background (`mex jobs`)" },
  ],
  notes: ["Hooks: Claude Code and Codex, in your user settings."],
};
const ANSI = /\x1b\[/u;

describe("screen mode", () => {
  it.each([
    ["no terminal", { stdoutTTY: false, env: {} }, true],
    ["NO_COLOR", { stdoutTTY: true, columns: 120, env: { NO_COLOR: "1" } }, true],
    ["empty NO_COLOR is not set", { stdoutTTY: true, columns: 120, env: { NO_COLOR: "" } }, false],
    ["TERM=dumb", { stdoutTTY: true, columns: 120, env: { TERM: "dumb" } }, true],
    ["40 columns", { stdoutTTY: true, columns: 40, env: {} }, true],
    ["80 columns", { stdoutTTY: true, columns: 80, env: {} }, false],
  ] as const)("%s → plain %s", (_name, input, plain) => {
    expect(screenMode({ ...input, platform: "darwin" }).plain).toBe(plain);
  });

  it("uses ASCII marks in a legacy Windows console but keeps colour", () => {
    const legacy = screenMode({ stdoutTTY: true, columns: 120, env: {}, platform: "win32" });
    expect(legacy).toMatchObject({ plain: false, ascii: true, color: true });
    expect(screenMode({ stdoutTTY: true, columns: 120, env: { WT_SESSION: "x" }, platform: "win32" }).ascii).toBe(false);
  });
});

describe("the first screen", () => {
  it("renders the rich form at 120 columns", () => {
    const lines = renderScreen(model, screenMode({ stdoutTTY: true, columns: 120, env: {}, platform: "darwin" }));
    expect(lines.map(line => line.replace(/\x1b\[[0-9;]*m/gu, ""))).toEqual([
      "MEX · novu",
      "",
      "  ✓ Test and build commands for 12 packages (build @novu/dal first) · your agents get these from now on",
      "  ✓ 21 notes from your Claude and Codex memory",
      "  ◌ The file index: in the background (`mex jobs`)",
      "  Hooks: Claude Code and Codex, in your user settings.",
    ]);
    expect(lines.some(line => ANSI.test(line))).toBe(true);
  });

  it("renders plain ASCII lines with no colour when there is no terminal", () => {
    expect(renderScreen(model, screenMode({ stdoutTTY: false, env: {}, platform: "darwin" }))).toEqual([
      "MEX - novu",
      "ok Test and build commands for 12 packages (build @novu/dal first) · your agents get these from now on",
      "ok 21 notes from your Claude and Codex memory",
      ".. The file index: in the background (`mex jobs`)",
      "Hooks: Claude Code and Codex, in your user settings.",
    ]);
  });

  it.each([40, 59])("wraps to a %i-column window with a hanging indent and no colour", (columns) => {
    const lines = renderScreen(model, screenMode({ stdoutTTY: true, columns, env: {}, platform: "darwin" }));
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(columns);
      expect(ANSI.test(line)).toBe(false);
    }
    const first = lines.findIndex(line => line.startsWith("ok Test"));
    expect(lines[first + 1]!.startsWith("   ")).toBe(true);
  });

  it("breaks the header only between its parts and indents what runs on, like notes", () => {
    const lines = renderScreen(model, screenMode({ stdoutTTY: true, columns: 40, env: {}, platform: "darwin" }));
    expect(lines[0]).toBe("MEX - novu");
    const note = lines.findIndex(line => line.startsWith("Hooks:"));
    expect(lines.slice(note)).toEqual(["Hooks: Claude Code and Codex, in your", "    user settings."]);
    const long = renderScreen({ ...model, name: "n".repeat(60) }, screenMode({ stdoutTTY: true, columns: 40, env: {}, platform: "darwin" }));
    for (const line of long) expect(line.length).toBeLessThanOrEqual(40);
    expect(long[0]).toBe("MEX");
    expect(long[1]!.startsWith("    n")).toBe(true);
  });

  it("wraps the rich form too and never exceeds the width with NO_COLOR at 80 columns", () => {
    const narrow = { ...model, findings: [{ state: "ok" as const, text: "x".repeat(200) }] };
    for (const line of renderScreen(narrow, screenMode({ stdoutTTY: true, columns: 80, env: { NO_COLOR: "1" }, platform: "darwin" }))) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
  });

  it("names the repo when the block isn't in place either", () => {
    const [header] = renderScreen({ ...model, hidden: false }, screenMode({ stdoutTTY: false, env: {} }));
    expect(header).toBe("MEX - novu");
  });

  it("draws a live progress line with a bar that never wraps, ASCII in a legacy console", () => {
    const rich = screenMode({ stdoutTTY: true, columns: 80, env: {}, platform: "darwin" });
    const plainText = (text: string) => text.replace(/\x1b\[[0-9;]*m/gu, "");
    expect(plainText(progressLine("Indexing files", "4,210 of 12,306 files", 4210 / 12306, 0, rich)))
      .toBe("  ⠋ Indexing files  ━━━━━━━─────────────  4,210 of 12,306 files");
    const legacy = screenMode({ stdoutTTY: true, columns: 80, env: {}, platform: "win32" });
    expect(plainText(progressLine("Indexing files", undefined, 0.5, 1, legacy))).toBe("  / Indexing files  ##########----------");
    const narrow = screenMode({ stdoutTTY: true, columns: 60, env: {}, platform: "darwin" });
    expect(plainText(progressLine("Reading git history", "a very long detail ".repeat(5), 0.2, 3, narrow)).length).toBeLessThan(60);
    const written: string[] = [];
    const line = new LiveLine(rich, text => written.push(text));
    line.start("Indexing files"); line.update("1 of 2 files", 0.5); line.stop();
    expect(written.every(text => text.startsWith("\r\x1b[2K"))).toBe(true);
    expect(written.at(-1)).toBe("\r\x1b[2K");
    expect(renderDone(8_400, screenMode({ stdoutTTY: false, env: {} }))).toEqual(["Done in 8.4 s - $0"]);
  });

  it("says what the finished work found, or why it didn't finish", () => {
    const row = (kind: string, state: string, results = 0, reason: string | null = null) => ({ kind, state, results, reason }) as unknown as JobRow;
    const facts = { version: 1 as const, built_at: "", head: "a", commits_read: 1200, skipped: null, layer_rules: [{ from: "a", to: "b", imports: 3 }], generated: [],
      change_together: [{ a: "x.ts", b: "y.ts", confidence: 1, support: 4, kind: "related" as const }, { a: "y.ts", b: "x.ts", confidence: 1, support: 4, kind: "related" as const }] };
    expect(resultFindings([row("file-index", "done", 11582), row("code-facts", "done")], facts)).toEqual([
      { state: "ok", text: "Indexed 11,582 files" },
      { state: "ok", text: "Git history (1,200 commits): 1 file pair changes together, 1 layer rule" },
    ]);
    expect(resultFindings([row("file-index", "failed", 0, "disk full")], undefined)).toEqual([
      { state: "attention", text: "The file index didn't finish: disk full (`mex jobs`)" },
    ]);
    expect(resultFindings([row("graph-build", "failed", 0, "The graph worker did not become ready before its startup deadline.")], undefined)).toEqual([
      { state: "attention", text: "The code map didn't finish: The graph worker did not become ready before its startup deadline. (`mex jobs`)" },
    ]);
    expect(resultFindings([row("code-facts", "done")], { ...facts, skipped: "no commits", change_together: [], layer_rules: [] })).toEqual([
      { state: "ok", text: "Git history: no commits yet" },
    ]);
    const indexed = { ...row("file-index", "done", 11863), id: "idx" };
    expect(resultFindings([indexed], facts, new Map([
      ["idx", "11863 of 12603 files indexed in 4.0 s (11000 parsed, 740 not indexed: 500 ignored, 240 binary)"],
    ]))).toEqual([
      { state: "ok", text: "Indexed 11,863 of 12,603 files; 740 left out (500 ignored, 240 binary)" },
    ]);
    expect(resultFindings([row("code-facts", "done")], { ...facts, commits_read: 2000, commits_total: 23299 })).toEqual([
      { state: "ok", text: "Git history (the newest 2,000 of 23,299 commits): 1 file pair changes together, 1 layer rule" },
    ]);
    expect(resultFindings([row("file-index", "done", 0)], undefined, new Map(), { folder: true })).toEqual([
      { state: "ok", text: "No code in this folder yet. MEX's own marker is not your code." },
    ]);
  });

  it("shows grouped counts and test data left out in both setup screens", () => {
    const row = { id: "idx", kind: "file-index", state: "done", results: 12000 } as JobRow;
    const details = "12,000 of 14,000 files; 2,000 left out (2,000 ignored); test data skipped (12,000 files)";
    for (const summary of [
      "12000 of 26000 files indexed in 4.0 s (11000 parsed, 14000 not indexed: 12000 test data files, 2000 ignored)",
      "12,000 of 26,000 files indexed in 4.0 s (11,000 parsed, 14,000 not indexed: 12,000 test data files, 2,000 ignored)",
    ]) {
      const findings = resultFindings([row], undefined, new Map([[row.id, summary]]));
      expect(renderFindings(findings, screenMode({ stdoutTTY: false, env: {} }))).toEqual([`ok Indexed ${details}`]);
      expect(new Rich({}, 120).rows(findings).map(stripVTControlCharacters)).toEqual([expect.stringMatching(
        /^   ✓ Your code\s+12,000 of 14,000 files; 2,000 left out \(2,000 ignored\); test data skipped \(12,000 files\)$/u,
      )]);
    }
  });

  it("names skipped test data on its own when nothing else was left out", () => {
    const row = { id: "idx", kind: "file-index", state: "done", results: 5799 } as JobRow;
    const summary = "5,799 of 69,705 files indexed in 3.2 s (5,799 parsed, 63,906 not indexed: 63,906 test data files)";
    const findings = resultFindings([row], undefined, new Map([[row.id, summary]]));
    expect(renderFindings(findings, screenMode({ stdoutTTY: false, env: {} }))).toEqual(["ok Indexed 5,799 files; test data skipped (63,906 files)"]);
    expect(new Rich({}, 120).rows(findings).map(stripVTControlCharacters)).toEqual([expect.stringMatching(
      /^   ✓ Your code\s+5,799 files indexed · test data skipped \(63,906 files\)$/u,
    )]);
  });

  it("keeps the home refusal on word boundaries at 120 columns", () => {
    const text = "MEX doesn't turn on in your home folder or above it (C:\\work\\home); its hooks would cover every session below. Run `mex` inside a project folder.";
    const lines = wrap(text, 120, 0);
    expect(text.length).toBeGreaterThan(120);
    expect(lines.every(line => line.length <= 120)).toBe(true);
    expect(lines.some(line => line.includes("every"))).toBe(true);
  });

  it("formats measured time", () => {
    expect(formatSeconds(80)).toBe("0.1 s");
    expect(formatSeconds(9_940)).toBe("9.9 s");
    expect(formatSeconds(9_990)).toBe("10.0 s");
    expect(formatSeconds(9_999)).toBe("10.0 s");
    expect(formatSeconds(10_000)).toBe("10 s");
    expect(formatSeconds(10_400)).toBe("10 s");
    expect(formatSeconds(10_500)).toBe("11 s");
    expect(formatSeconds(12_600)).toBe("13 s");
    expect(wrap("short", undefined, 2)).toEqual(["short"]);
  });
});

describe("caller", () => {
  it("tells an agent from a script from a person", () => {
    expect(detectCaller({ env: { CLAUDECODE: "1" }, stdinTTY: true, stdoutTTY: true })).toBe("agent");
    expect(detectCaller({ env: { CODEX_THREAD_ID: "t" }, stdinTTY: false, stdoutTTY: false })).toBe("agent");
    expect(detectCaller({ env: {}, stdinTTY: false, stdoutTTY: true })).toBe("script");
    expect(detectCaller({ env: { CI: "true" }, stdinTTY: true, stdoutTTY: true })).toBe("script");
    expect(detectCaller({ env: { TERM: "dumb" }, stdinTTY: true, stdoutTTY: true })).toBe("person");
    expect(detectCaller({ env: { TERM: "dumb" }, stdinTTY: false, stdoutTTY: true })).toBe("script");
    expect(screenMode({ env: { TERM: "dumb" }, stdoutTTY: true, columns: 100 }).plain).toBe(true);
    expect(detectCaller({ env: {}, stdinTTY: true, stdoutTTY: true })).toBe("person");
    expect(isAgentCaller({ CLAUDECODE: "0" })).toBe(false);
  });
});

describe("what happens next", () => {
  const plain = screenMode({ stdoutTTY: false, env: {} });
  it("keeps agent and piped output short", () => {
    expect(renderNext({ short: true }, plain)).toEqual(['Saved notes reach new sessions; mex note "<fact>" adds one.']);
  });
  it("defaults learning to off and explains how to turn it on and how to undo", () => {
    const text = renderNext({ short: false }, plain).join("\n");
    expect(text).toContain("It's off now. Turn it on with mex config set learning.statements on");
    expect(text).toContain("To undo: mex off turns MEX off in this repo - mex uninstall removes MEX from this computer.");
    expect(renderNext({ short: false, learning: "off" }, plain).join("\n")).toBe(text);
  });
  it.each(["on", "off"])("names the background model without usage figures when learning is %s", learning => {
    const text = renderNext({ short: false, learning }, plain).join("\n");
    expect(text).toContain("It uses your agent's smallest model.");
    expect(text).not.toMatch(/\d+%|\b\d+ tokens\b/u);
    expect(text).toContain(`mex config set learning.statements ${learning === "on" ? "off" : "on"}`);
  });
  it.each([40, 80])("wraps instructions and inline details at %i columns", columns => {
    const mode = screenMode({ stdoutTTY: true, columns, env: {}, platform: "darwin" });
    const lines = [...renderScreen({ ...model, findings: [{ state: "attention", text: "4 lines need review", details: ["CLAUDE.md:14  Names a command the repo doesn't define.", "… and 1 more: mex rules"] }] }, mode), ...renderNext({ short: false }, mode)];
    for (const line of lines) expect(line.replace(/\x1b\[[0-9;]*m/gu, "").length).toBeLessThanOrEqual(columns);
  });
  it("uses the closing summary when no agent is installed, and names a folder as a folder", () => {
    const plain = screenMode({ stdoutTTY: false, env: {} });
    const next = renderNext({ short: false, agentsUnavailable: true, summary: ["Read this repo."] }, plain).join("\n");
    expect(next).toContain("Read this repo.");
    expect(next.match(/To undo/gu)).toHaveLength(1);
    expect(next).not.toContain("Claude Code");
    expect(next).not.toContain("You're set");
    const slow = renderNext({ short: false, hooksSlow: true }, plain).join("\n");
    expect(slow).toContain("still starting");
    expect(slow).not.toContain("Reinstall");
    const folder = renderNext({ short: false, folder: true }, plain).join("\n");
    expect(folder).toContain("this folder");
    expect(folder).not.toContain("this repo");
  });
  it("suggests the person's own fact, not one setup already gave the agents", () => {
    const text = renderNext({ short: false }, screenMode({ stdoutTTY: false, columns: 120, env: {}, platform: "linux" })).join("\n");
    expect(text).toContain(NOTE_EXAMPLE);
    expect(NOTE_EXAMPLE).toBe('mex note "<something your agents keep getting wrong here, and why>"');
    expect(text).not.toMatch(/Run the tests with/u);
  });
});
