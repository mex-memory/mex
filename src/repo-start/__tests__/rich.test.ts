import { describe, expect, it } from "vitest";
import { labelled, Rich } from "../rich.js";

const plain = (lines: string[]) => lines.map(line => line.replace(/\x1b\[[0-9;]*m/gu, "").trimEnd());

describe("the rich first screen", () => {
  it("puts each finding in plain words under a short label", () => {
    expect(labelled("Test and build commands for 7 packages (build @a/core first); 2 CI steps need secrets or services · your agents get these from now on"))
      .toEqual({ label: "Commands", text: "test and build for 7 packages · build @a/core first · 2 CI steps need secrets or services" });
    expect(labelled("5 lines in your rule files are out of date")).toEqual({ label: "Out of date", text: "5 lines in your rule files" });
    expect(labelled("1 rule file read (CLAUDE.md); they agree")).toEqual({ label: "Rule files", text: "1 read · CLAUDE.md" });
    expect(labelled("Indexed 507 files")).toEqual({ label: "Your code", text: "507 files indexed" });
    expect(labelled("Indexed 11,863 of 12,603 files; 740 left out (500 ignored, 240 binary)")).toEqual({ label: "Your code", text: "11,863 of 12,603 files; 740 left out (500 ignored, 240 binary)" });
    expect(labelled("Git history (the newest 2,000 of 23,299 commits): 1 layer rule").text).toBe("the newest 2,000 of 23,299 commits read");
    expect(labelled("Git history finishes in the background (`mex jobs` shows it)")).toEqual({ label: "Git history", text: "finishes in the background · mex jobs" });
    expect(labelled("The code map finishes in the background (`mex jobs` shows it)").label).toBe("Code map");
    expect(labelled("Code map: nothing to map yet")).toEqual({ label: "Code map", text: "nothing to map yet" });
    expect(labelled("No code in this folder yet. MEX's own marker is not your code.").label).toBe("Folder");
    expect(labelled("Git history (52 commits): no files change together often enough yet, 8 layer rules")).toEqual({ label: "Git history", text: "52 commits read" });
    expect(labelled("Agents: Claude Code and Codex · hooks installed in your user settings")).toEqual({ label: "Agents", text: "Claude Code and Codex · hooks installed in your user settings" });
    expect(labelled("Team rules: 28 learned from hono's reviews, live for your agents")).toEqual({ label: "Team rules", text: "28 learned from hono's reviews, live for your agents" });
    expect(labelled("No test or build commands found in config")).toEqual({ label: "Commands", text: "none found in package files" });
    expect(labelled("Git history and the file index: in the background (`mex jobs`)").label).toBe("Your code");
    expect(labelled("MEX is off everywhere, so nothing was read or queued. `mex on --all` turns it back on.").label).toBe("MEX");
    expect(labelled("Something new")).toEqual({ label: "Note", text: "Something new" });
  });

  it("names the file once and lists the stale lines under it, after the rule files row", () => {
    const rich = new Rich({}, 100);
    const lines = plain(rich.rows([
      { state: "attention", text: "2 lines in your rule files are out of date", details: [
        "docs/CLAUDE.md:19  `.mex/mex.db`: file not found", "docs/CLAUDE.md:81  `engine/contract.ts`: file not found", "… and 3 more: mex rules"] },
      { state: "ok", text: "1 rule file read (docs/CLAUDE.md)" },
    ]));
    expect(lines[0]).toMatch(/✓ Rule files\s+1 read · docs\/CLAUDE\.md$/u);
    expect(lines[1]).toMatch(/! Out of date\s+2 lines in docs\/CLAUDE\.md$/u);
    expect(lines[2]).toMatch(/^\s+19 {2}\.mex\/mex\.db {9}file not found$/u);
    expect(lines[3]).toMatch(/^\s+81 {2}engine\/contract\.ts {2}file not found$/u);
    expect(lines[4]).toMatch(/\+ 3 more · mex rules$/u);
  });

  it("wraps new lines to the current width", () => {
    let width = 120;
    const rich = new Rich({}, 120);
    rich.columns = () => width;
    const sentence = "MEX doesn't turn on in your home folder or above it; its hooks would cover every session below.";
    width = 40;
    const lines = plain(rich.text([sentence]));
    expect(lines.every(line => line.length <= 40)).toBe(true);
    expect(lines.some(line => line.includes("every"))).toBe(true);
  });

  it("ends with the mascot saying what the run found", () => {
    const rich = new Rich({}, 100);
    const end = plain(rich.end(rich.summary({ name: "shop", ms: 6400, commandsSaved: true, findings: [{ state: "attention", text: "5 lines in your rule files are out of date" }] })));
    const text = end.join("\n");
    expect(text).toContain("Read shop in 6.4 s.");
    expect(text).toContain("Your agents now get its test and build commands.");
    expect(text).toContain("One thing left: 5 lines in your rule files are out of date");
    expect(text).toContain("To undo: mex off turns MEX off in this repo · mex uninstall removes MEX from this computer.");
    expect(rich.mascot()).toHaveLength(6);
    expect(plain(rich.mascot()).every(line => line.length <= 16)).toBe(true);
    const calm = plain(rich.end(rich.summary({ name: "shop", ms: 900, commandsSaved: false, findings: [] }))).join("\n");
    expect(calm).toContain("Nothing needs your attention. You're set.");
    expect(calm).not.toContain("Deep analysis skipped");
    const skipped = plain(rich.summary({ name: "shop", ms: 900, commandsSaved: false, findings: [], analysisSkipped: true })).join("\n");
    expect(skipped).toContain("Deep analysis skipped. mex learn starts it any time.");
    const off = plain(rich.end(rich.summary({ name: "shop", ms: 900, commandsSaved: false, findings: [{ state: "attention", text: "MEX is off everywhere, so nothing was read or queued." }] }))).join("\n");
    expect(off).toContain("MEX is off everywhere, so I read nothing.");
    expect(off).not.toContain("Read shop");
  });

  it("uses 256 colours unless the terminal says it has truecolor", () => {
    expect(new Rich({}).fg("orange")).toBe("\x1b[38;5;173m");
    expect(new Rich({ COLORTERM: "truecolor" }).fg("orange")).toBe("\x1b[38;2;232;132;92m");
    expect(new Rich({ WT_SESSION: "1" }).fg("orange")).toBe("\x1b[38;2;232;132;92m");
  });
});

describe("setup v2 on the rich screen", () => {
  const rich = new Rich({}, 100);
  it("labels the code map and learn deeper like every other step", () => {
    expect(labelled("Code map: queued. Background work is off. Run `mex jobs run` to build it."))
      .toEqual({ label: "Code map", text: "queued. Background work is off. Run `mex jobs run` to build it." });
    expect(labelled("Code map built: 640 files, 4,210 definitions; 12 notes now checked by code fingerprint"))
      .toEqual({ label: "Code map", text: "640 files, 4,210 definitions · 12 notes now checked by code fingerprint" });
    expect(labelled("Code map: doesn't cover Go yet. Agents use search there."))
      .toEqual({ label: "Code map", text: "doesn't cover Go yet. Agents use search there." });
    expect(labelled("Code map: doesn't cover Java yet. Agents use search there.").label).toBe("Code map");
    expect(labelled("Code map: doesn't cover Ruby yet. Agents use search there.").text).toBe("doesn't cover Ruby yet. Agents use search there.");
    expect(labelled("Code map: doesn't cover PHP yet. Agents use search there.").text).not.toContain("built");
    expect(labelled("Code map built: 2 files, 10 definitions. It doesn't cover Go yet. Agents use search there."))
      .toEqual({ label: "Code map", text: "2 files, 10 definitions. It doesn't cover Go yet. Agents use search there." });
    expect(labelled("The code map was already current")).toEqual({ label: "Code map", text: "already current" });
    expect(labelled("The code map was already current. It doesn't cover Go yet. Agents use search there."))
      .toEqual({ label: "Code map", text: "already current. It doesn't cover Go yet. Agents use search there." });
    expect(labelled("Code map: building in the background (`mex jobs`)")).toEqual({ label: "Code map", text: "building in the background · mex jobs" });
    expect(labelled("The code map didn't finish: out of memory (`mex jobs`)")).toEqual({
      label: "Code map", text: "didn't finish: out of memory (`mex jobs`)",
    });
    expect(labelled("The code map didn't finish: The graph worker did not become ready before its startup deadline. (`mex jobs`)")).toEqual({
      label: "Code map", text: "didn't finish: The graph worker did not become ready before its startup deadline. (`mex jobs`)",
    });
    expect(labelled("Deep analysis queued. See `mex jobs` for progress.")).toEqual({ label: "Deep analysis", text: "queued. See `mex jobs` for progress." });
    expect(labelled("Deep analysis: nothing to analyse in this repo yet").label).toBe("Deep analysis");
  });

  it("names the agents in use and shows saved answers and learned rules", () => {
    expect(plain(rich.next({ agents: ["Claude Code", "Codex", "Gemini CLI"] })).join("\n"))
      .toContain("Notes you save reach every new Claude Code, Codex and Gemini CLI session.");
    const summary = plain(rich.summary({ name: "repo", ms: 1200, commandsSaved: true, findings: [], answers: 2, learned: 3 }));
    expect(summary).toContain('Your 2 answers reach them as "you said".');
    expect(summary).toContain("Read repo and learned 3 team rules.");
  });

  it("never promises delivery when the hooks are the Node fallback, which delivers nothing", () => {
    const next = plain(rich.next({ agents: ["Claude Code"], hooksOff: true })).join("\n");
    expect(next.replace(/\s+/gu, " ")).toContain("Nothing reaches your agents yet: MEX's native hook is missing. Run npm install -g --include=optional mex-agent, then mex install.");
    expect(next).not.toContain("Notes you save reach");
    const summary = plain(rich.summary({ name: "repo", ms: 1200, commandsSaved: true, findings: [], answers: 2, hooksOff: true }));
    expect(summary).toContain("Your agents get nothing yet: MEX's native hook is missing.");
    expect(summary.join("\n")).not.toMatch(/get its test and build commands|you said/u);
    expect(labelled("Agents: Claude Code and Codex · MEX's native hook is missing, so nothing reaches them yet."))
      .toEqual({ label: "Agents", text: "Claude Code and Codex · MEX's native hook is missing, so nothing reaches them yet." });
  });

  it("tints code, calls and paths and falls back to plain link labels", () => {
    const text = rich.codeTint("Use `pnpm test` in src/worker.ts and call `load()`.");
    expect(text).toContain(rich.fg("code") + "pnpm test");
    expect(text).toContain(rich.fg("path") + "src/worker.ts");
    expect(text).toContain(rich.fg("fn") + "load()");
    expect(rich.link("PR #5", "https://example.invalid/pull/5")).toBe("PR #5");
  });
});
