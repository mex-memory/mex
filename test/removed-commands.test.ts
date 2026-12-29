import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_VARIABLES } from "../src/repo-start/caller.js";
import { REMOVED_COMMANDS, REMOVED_SUBCOMMANDS } from "../src/removed-commands.js";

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
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, skipped: true, message: expect.stringContaining("mex upgrade") });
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
});
