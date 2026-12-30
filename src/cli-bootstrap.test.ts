import { afterEach, expect, it, vi } from "vitest";
import { checkCommandHooks } from "./install/hook-command-check.js";
import { runCli } from "./cli.js";
import { runCliBootstrap } from "./cli-bootstrap.js";
import { REMOVED_COMMANDS } from "./removed-commands.js";

vi.mock("./install/hook-command-check.js", () => ({ checkCommandHooks: vi.fn(async () => undefined) }));
vi.mock("./cli.js", () => ({ runCli: vi.fn() }));

const originalArgv = process.argv;
const originalExit = process.exitCode;
const originalClaude = process.env.CLAUDECODE;

afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExit;
  if (originalClaude === undefined) delete process.env.CLAUDECODE;
  else process.env.CLAUDECODE = originalClaude;
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

async function bootstrap(args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ stdout: string; stderr: string }> {
  process.argv = [process.execPath, "mex", ...args];
  if (env.CLAUDECODE) process.env.CLAUDECODE = env.CLAUDECODE;
  else delete process.env.CLAUDECODE;
  let stdout = "";
  let stderr = "";
  vi.spyOn(console, "log").mockImplementation(value => { stdout += `${String(value)}\n`; });
  vi.spyOn(console, "error").mockImplementation(value => { stderr += `${String(value)}\n`; });
  await runCliBootstrap();
  return { stdout, stderr };
}

it("finishes retired help, skipped wiki query, guidance and writes before hooks or the command program", async () => {
  const retired = [
    { args: ["wiki", "--help"], agent: false, status: 1 },
    { args: ["help", "wiki"], agent: false, status: 1 },
    { args: ["--terminal", "wiki"], agent: false, status: 1 },
    { args: ["wiki", "query", "release", "--json"], agent: true, status: 0 },
    { args: ["--terminal", "wiki", "query", "release", "--json"], agent: true, status: 0 },
    { args: ["wiki", "apply", "--json"], agent: true, status: 1 },
    { args: ["wiki", "unknown-action"], agent: false, status: 1 },
    { args: ["logging"], agent: false, status: 1 },
  ];
  for (const sample of retired) {
    vi.clearAllMocks();
    process.exitCode = 0;
    const output = await bootstrap(sample.args, sample.agent ? { CLAUDECODE: "1" } : {});
    expect(checkCommandHooks, sample.args.join(" ")).not.toHaveBeenCalled();
    expect(runCli, sample.args.join(" ")).not.toHaveBeenCalled();
    expect(process.exitCode, sample.args.join(" ")).toBe(sample.status);
    if (sample.status === 0) {
      expect(JSON.parse(output.stdout)).toEqual({
        ok: true, skipped: true, message: expect.stringContaining("mex upgrade"),
      });
      expect(output.stderr).toBe("");
    } else {
      expect(output.stdout).toBe("");
      expect(output.stderr).toBe(`${REMOVED_COMMANDS[sample.args.includes("logging") ? "logging" : "wiki"]}\n`);
    }
  }
});

it("still checks hooks for a live command after a missing retired-command intercept", async () => {
  process.exitCode = 0;
  await bootstrap(["doctor"]);
  expect(checkCommandHooks).toHaveBeenCalledWith(["doctor"]);
  expect(runCli).toHaveBeenCalledTimes(1);

  vi.clearAllMocks();
  await bootstrap(["--terminal", "graph", "scope", "login"]);
  expect(checkCommandHooks).toHaveBeenCalledWith(["--terminal", "graph", "scope", "login"]);
  expect(runCli).toHaveBeenCalledTimes(1);
});
