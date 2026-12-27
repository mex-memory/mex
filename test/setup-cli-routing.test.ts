import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mocks = vi.hoisted(() => ({ hub: vi.fn(), entry: vi.fn(), capture: vi.fn(), repoStart: vi.fn() }));
vi.mock("../src/repo-start/command.js", () => ({ runRepoStart: mocks.repoStart }));
vi.mock("../src/hub/machine/command.js", () => ({ runMachineHub: mocks.hub }));
vi.mock("../src/setup/entry.js", () => ({ resolveDefaultEntry: mocks.entry, findSetupProjectRoot: () => "/project" }));
vi.mock("../src/telemetry/index.js", async (original) => ({
  ...await original<typeof import("../src/telemetry/index.js")>(), captureEvent: mocks.capture, flush: async () => {},
}));

beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); vi.stubEnv("MEX_TELEMETRY", "0");
  mocks.entry.mockResolvedValue("setup");
  mocks.repoStart.mockResolvedValue({ exitCode: 0, place: "git" });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); process.exitCode = 0; });

describe("setup entry points", () => {
  it.each([["setup", "next"], ["setup", "next", "--start"]])("points `mex %s` to plain `mex` without setting anything up", async (...args) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { program } = await import("../src/cli.js");
    await program.parseAsync([...args], { from: "user" });
    expect(error).toHaveBeenCalledExactlyOnceWith("mex setup next was removed in 0.9; run mex in a repo. The page opens for the person.");
    expect(process.exitCode).toBe(1);
    expect(mocks.repoStart).not.toHaveBeenCalled();
    expect(mocks.hub).not.toHaveBeenCalled();
  });

  it("does not list `next` under `mex setup --help`", async () => {
    const { program } = await import("../src/cli.js");
    const command = program.commands.find(command => command.name() === "setup")!;
    let help = "";
    command.configureOutput({ writeOut: (text) => { help += text; } });
    command.outputHelp();
    expect(help).not.toMatch(/\bnext\b/u);
  });

  it.each([
    [["hub", "--no-open"], { openBrowser: false }],
    [["hub", "--no-open", "--foreground"], { openBrowser: false, foreground: true }],
  ] as const)("opens the dashboard for the hidden alias %j", async (args, options) => {
    const { program } = await import("../src/cli.js");
    await program.parseAsync([...args], { from: "user" });
    expect(mocks.hub).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(options));
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.entry).not.toHaveBeenCalled();
  });

  it.each([
    [["setup", "--legacy"], "--legacy"], [["setup", "--cli"], "--cli"], [["setup", "--browser"], "--browser"],
    [["setup", "--dry-run"], "--dry-run"], [["setup", "--mode", "agent-memory"], "--mode"], [["setup", "--tool", "codex"], "--tool"],
    [["setup", "--yes"], "--yes"], [["setup", "--force"], "--force"],
  ] as const)("refuses the removed 0.8 setup flag in %j", async (args, flag) => {
    const { program } = await import("../src/cli.js");
    const target = program.commands.find(command => command.name() === "setup")!;
    let stderr = "";
    target.exitOverride().configureOutput({ writeErr: (text) => { stderr += text; } });
    await expect(program.parseAsync([...args], { from: "user" })).rejects.toMatchObject({ code: "commander.unknownOption" });
    expect(stderr).toContain(flag);
    expect(mocks.repoStart).not.toHaveBeenCalled();
    expect(mocks.hub).not.toHaveBeenCalled();
  });

  it.each([[[]], [["setup"]], [["--no-open", "--port", "48123"]]] as const)("turns the repo on for %j without the 0.8 setup or the Hub", async (args) => {
    mocks.repoStart.mockResolvedValue({ exitCode: 1, place: "refused" });
    const { program } = await import("../src/cli.js");
    await program.parseAsync([...args], { from: "user" });
    expect(mocks.repoStart).toHaveBeenCalledExactlyOnceWith({});
    expect(process.exitCode).toBe(1);
    expect(mocks.hub).not.toHaveBeenCalled();
    expect(mocks.entry).not.toHaveBeenCalled();
  });

  describe("when an agent sets up MEX", () => {
    beforeEach(() => {
      vi.stubEnv("CLAUDECODE", "1");
      // A home away from the checkout, so the checkout is a place MEX may set up.
      const home = mkdtempSync(join(tmpdir(), "mex-routing-"));
      for (const name of ["MEX_HOME", "HOME", "USERPROFILE"]) vi.stubEnv(name, home);
      mocks.repoStart.mockResolvedValue({ exitCode: 0, place: "git", turnedOn: true, projectId: "p1" });
      mocks.hub.mockResolvedValue(0);
    });
    // The agent's plain `mex setup` is `mex`: free setup, then the page opens for the person.
    it.each([[[]], [["setup"]], [["setup", "--no-wait"]]] as const)("%j runs the free setup and opens the page", async (args) => {
      const { program } = await import("../src/cli.js");
      await program.parseAsync([...args], { from: "user" });
      expect(mocks.repoStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ interactive: false, freeOnly: true }));
      expect(mocks.hub).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ openBrowser: true, noTerminalServer: true }));
    });

    // An explicit --terminal stays what it says; the agent is told how to open the page.
    it("still sets up in the terminal for an explicit --terminal, without opening the page", async () => {
      const { program } = await import("../src/cli.js");
      await program.parseAsync(["setup", "--terminal", "--no-wait"], { from: "user" });
      expect(mocks.repoStart).toHaveBeenCalledExactlyOnceWith({ wait: false });
      expect(mocks.hub).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ openBrowser: false, terminalSetup: true }));
    });
  });

  it("describes setup as the alias of `mex` with no 0.8 flags in --help", async () => {
    const { program } = await import("../src/cli.js");
    const command = program.commands.find(command => command.name() === "setup")!;
    let help = "";
    command.configureOutput({ writeOut: (text) => { help += text; } });
    command.outputHelp();
    expect(help).toContain("Turn MEX on for this repo (the same as `mex`)");
    expect(help).not.toContain("--browser");
    expect(help).not.toContain("--no-open");
    for (const hidden of ["--legacy", "--cli", "--tool", "--yes", "--force", "--dry-run", "--mode"]) expect(help).not.toContain(hidden);
  });

  it("reports a failed bare command without opening the dashboard", async () => {
    const { program } = await import("../src/cli.js");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.repoStart.mockRejectedValue(new Error("Could not inspect the project."));
    await program.parseAsync([], { from: "user" });
    expect(process.exitCode).toBe(1);
    expect(error).toHaveBeenCalledWith("Could not inspect the project.");
    expect(mocks.hub).not.toHaveBeenCalled();
  });

});
