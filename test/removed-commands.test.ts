import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_VARIABLES } from "../src/repo-start/caller.js";
import { cliCommandArgv, REMOVED_COMMANDS, REMOVED_GRAPH_SCOPE_WIKI, REMOVED_SUBCOMMANDS, removedCommandMessage, runRemovedCommand } from "../src/removed-commands.js";

const cli = resolve("dist/cli.js");
const removed = Object.keys(REMOVED_COMMANDS);

function run(args: string[], agent: NodeJS.ProcessEnv = {}) {
  const env = { ...process.env, MEX_TELEMETRY: "0" };
  for (const key of AGENT_VARIABLES) delete (env as NodeJS.ProcessEnv)[key];
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...env, ...agent },
    timeout: 15_000,
  });
}

describe("removed command pointers", () => {
  for (const name of removed) {
    it.each([[], ["--help"], ["sync", "--json", "--unknown", "value"]].map((suffix) => ({ suffix })))(
      `${name} prints one pointer for $suffix`, ({ suffix }) => {
        const result = run([name, ...suffix]);
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe(`${REMOVED_COMMANDS[name]}\n`);
      },
    );
  }

  it("points the removed `mex setup next` to plain `mex`, also for an agent", () => {
    for (const env of [{}, { CLAUDECODE: "1" }, { CODEX_THREAD_ID: "fixture" }]) {
      const result = run(["setup", "next", "--start"], env);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(`${REMOVED_SUBCOMMANDS["setup next"]}\n`);
    }
  });

  it.each([
    ["wiki", "query", "release"],
    ["logging"],
    ["timeline", "--query", "release", "--limit", "10"],
    ["inbox", "contract", "--action", "draft.save"],
    ["spec", "list"],
    ["workstream", "show", "current"],
  ])("turns %s from old agent instructions into a successful no-op", (...args) => {
    const result = run([...args, "--json"], { CLAUDECODE: "1" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    const skipped = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(skipped).toMatchObject({ ok: true, skipped: true, message: expect.stringContaining("mex upgrade") });
    expect(Object.keys(skipped).sort()).toEqual(["message", "ok", "skipped"]);
    expect(skipped).not.toHaveProperty("results");
    expect(skipped).not.toHaveProperty("hits");
    expect(skipped).not.toHaveProperty("matches");
    expect(skipped).not.toHaveProperty("entities");
    const plain = run(args, { CODEX_THREAD_ID: "fixture" });
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout.trim().split("\n")).toEqual([expect.stringContaining("mex upgrade")]);
  });

  it("keeps the 0.8 commit hook silent: its check answers with the score the hook stays quiet on", () => {
    const result = run(["check", "--quiet"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    // The hook echoes the output unless it contains 100/100; an empty answer printed a blank line on every commit.
    expect(result.stdout).toBe("100/100\n");
  });

  it("keeps unrelated removed commands as errors inside agents", () => {
    const result = run(["watch", "--json"], { CODEX_THREAD_ID: "fixture" });
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(REMOVED_COMMANDS.watch);
  });

  it.each(["apply", "reground", "migrate"])("never reports a successful wiki %s write to an agent", (action) => {
    const result = run(["wiki", action, "--apply", "--json"], { CLAUDECODE: "1" });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe(REMOVED_COMMANDS.wiki);
  });

  it.each(removed)("help %s prints its pointer", (name) => {
    const result = run(["help", name]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`${REMOVED_COMMANDS[name]}\n`);
  });

  it.each([["--help"], ["setup", "--help"], ["graph", "--help"]])(
    "omits removed names from %j", (...args) => {
      const result = run(args);
      expect(result.status).toBe(0);
      // `mex graph status` is the graph's own subcommand, not the removed top-level `mex status`.
      const own = args[0] === "graph" ? ["status"] : [];
      for (const name of removed.filter(name => !own.includes(name))) {
        expect(result.stdout).not.toMatch(new RegExp(`^\\s+${name}(?:\\s|\\[|<|$)`, "mu"));
      }
    },
  );

  it.each([
    ["--terminal", "wiki"],
    ["--folder", "wiki", "query", "release"],
    ["--port", "3000", "help", "wiki"],
    ["--no-wait", "wiki", "--help"],
    ["--terminal", "setup", "next"],
    ["--", "wiki", "unknown-action"],
  ])("treats global option prefix %j as the retired command", (...args) => {
    const result = run(args);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    const command = args.includes("setup") ? REMOVED_SUBCOMMANDS["setup next"] : REMOVED_COMMANDS.wiki;
    expect(result.stderr).toBe(`${command}\n`);
  });

  it.each(["unknown-action", "rebuild-index", "validate"])("rejects unknown wiki action %s without search results", (action) => {
    const human = run(["wiki", action, "--json"]);
    expect(human.status).toBe(1);
    expect(human.stdout).toBe("");
    expect(human.stderr.trim()).toBe(REMOVED_COMMANDS.wiki);
    const agent = run(["--terminal", "wiki", action, "--json"], { CLAUDECODE: "1" });
    expect(agent.status).toBe(1);
    expect(agent.stdout).toBe("");
    expect(agent.stderr.trim()).toBe(REMOVED_COMMANDS.wiki);
  });

  it("lets an old agent wiki query succeed as skipped after a global option prefix", () => {
    const result = run(["--terminal", "wiki", "query", "release", "--json"], { CLAUDECODE: "1" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true, skipped: true, message: expect.stringContaining("mex upgrade"),
    });
  });

  it("keeps live graph scope available after a global option prefix", () => {
    const result = run(["--terminal", "graph", "--help"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("scope");
    expect(result.stderr).not.toContain(REMOVED_COMMANDS.wiki);
  });

  it.each([
    ["setup", "--terminal", "next"],
    ["setup", "--folder", "--no-wait", "next"],
    ["--terminal", "setup", "--folder", "next"],
    ["--port=3000", "setup", "--terminal", "next"],
    ["help", "setup", "--terminal", "next"],
  ])("points interposed setup next %j before maintenance", (...args) => {
    const result = run(args);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`${REMOVED_SUBCOMMANDS["setup next"]}\n`);
    const agent = run(args, { CLAUDECODE: "1" });
    expect(agent.status).toBe(1);
    expect(agent.stdout).toBe("");
    expect(agent.stderr).toBe(`${REMOVED_SUBCOMMANDS["setup next"]}\n`);
  });

  it.each([
    ["graph", "scope", "task", "--wiki"],
    ["graph", "scope", "--wiki", "task"],
    ["graph", "--json", "scope", "task", "--wiki"],
    ["graph", "--root", ".", "scope", "--detail", "source", "task", "--wiki"],
    ["--port=3000", "graph", "scope", "task", "--wiki"],
    ["help", "graph", "--json", "scope", "task", "--wiki"],
  ])("points retired graph scope --wiki for %j", (...args) => {
    const result = run(args);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`${REMOVED_GRAPH_SCOPE_WIKI}\n`);
  });

  it("lets an old agent wiki query succeed as skipped after --port=3000", () => {
    const result = run(["--port=3000", "wiki", "query", "release", "--json"], { CLAUDECODE: "1" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true, skipped: true, message: expect.stringContaining("mex upgrade"),
    });
  });

  it.each([
    ["setup", "--help"],
    ["setup", "--terminal", "--help"],
    ["graph", "scope", "--help"],
    ["--terminal", "graph", "scope", "--help"],
  ])("keeps live route %j available", (...args) => {
    const result = run(args);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain(REMOVED_SUBCOMMANDS["setup next"]);
    expect(result.stderr).not.toContain(REMOVED_GRAPH_SCOPE_WIKI);
  });
});

describe("retired command argv", () => {
  const exit = process.exitCode;
  afterEach(() => {
    process.exitCode = exit;
    vi.restoreAllMocks();
  });

  it("skips valid global option prefixes and keeps the command words", () => {
    expect(cliCommandArgv(["--terminal", "wiki", "query"])).toEqual(["wiki", "query"]);
    expect(cliCommandArgv(["--port", "3000", "--folder", "help", "wiki"])).toEqual(["help", "wiki"]);
    expect(cliCommandArgv(["--", "wiki"])).toEqual(["wiki"]);
    expect(removedCommandMessage(["--terminal", "wiki", "--help"])).toBe(REMOVED_COMMANDS.wiki);
    expect(removedCommandMessage(["graph", "scope", "login"])).toBeNull();
    expect(removedCommandMessage(["setup", "--terminal"])).toBeNull();
    expect(removedCommandMessage(["setup", "--terminal", "next"])).toBe(REMOVED_SUBCOMMANDS["setup next"]);
    expect(removedCommandMessage(["--port=3000", "setup", "--folder", "next"])).toBe(REMOVED_SUBCOMMANDS["setup next"]);
    expect(removedCommandMessage(["help", "setup", "--terminal", "next"])).toBe(REMOVED_SUBCOMMANDS["setup next"]);
    expect(removedCommandMessage(["graph", "scope", "task", "--wiki"])).toBe(REMOVED_GRAPH_SCOPE_WIKI);
    expect(removedCommandMessage(["graph", "--json", "--root", "src", "scope", "--detail", "source", "task", "--wiki"])).toBe(REMOVED_GRAPH_SCOPE_WIKI);
    expect(removedCommandMessage(["graph", "scope", "check --wiki flag"])).toBeNull();
    expect(removedCommandMessage(["graph", "scope", "--", "--wiki"])).toBeNull();
    expect(removedCommandMessage(["--port=3000", "wiki", "query", "old"])).toBe(REMOVED_COMMANDS.wiki);
  });

  it("prints a skipped JSON object for an old agent wiki query and never search hits", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const previous = process.env.CLAUDECODE;
    process.env.CLAUDECODE = "1";
    try {
      expect(runRemovedCommand(["wiki", "--json", "query", "release"])).toBe(true);
      expect(process.exitCode).toBe(0);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
        ok: true, skipped: true, message: expect.stringContaining("nothing to do"),
      });
    } finally {
      if (previous === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = previous;
    }
  });
});
