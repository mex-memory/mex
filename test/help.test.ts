import { expect, it, vi } from "vitest";
import { closestCommand, program } from "../src/cli.js";
import { PUBLIC_COMMAND_ORDER } from "../src/cli-tools.js";
import { REMOVED_COMMANDS } from "../src/removed-commands.js";

it("shows the 0.9 manual in command order", () => {
  program.configureHelp({ ...program.configureHelp(), helpWidth: 80 });
  expect(program.helpInformation()).toMatchSnapshot();
  expect(program.createHelp().visibleCommands(program).map(command => command.name()).filter(name => name !== "help")).toEqual([...PUBLIC_COMMAND_ORDER]);
});

it("keeps compatibility commands runnable but out of top-level help", () => {
  const help = program.helpInformation();
  for (const name of ["hub", "wiki", "graph", "impact", "index", "member", "activity", "relay", "capabilities", "completion"]) {
    expect(program.commands.some(command => command.name() === name)).toBe(true);
    expect(help).not.toMatch(new RegExp(`^  ${name}(?:\\s|\\[|<|$)`, "mu"));
  }
  const sync = program.commands.find(command => command.name() === "sync")!;
  expect(sync.helpInformation()).not.toContain("--deep");
  expect(sync.options.find(option => option.long === "--deep")?.hidden).toBe(true);
  const setup = program.commands.find(command => command.name() === "setup")!;
  expect(setup.description()).toBe("Turn MEX on for this repo (the same as `mex`)");
  for (const flag of ["--legacy", "--cli", "--browser", "--mode", "--dry-run", "--port", "--no-open", "--tool", "--yes", "--force"]) expect(setup.options.find(option => option.long === flag)).toBeUndefined();
  expect(setup.options.map(option => option.long)).toEqual(["--folder", "--no-wait", "--terminal"]);
  expect(program.description()).toBe("Project memory for your agents. To set up MEX in a repo or open it, run mex; an agent runs it the same way");
  // --terminal is described as a person's choice, never as the way to set up a repo.
  for (const command of [program, setup]) {
    expect(command.options.find(option => option.long === "--terminal")?.description)
      .toBe("Set up in the terminal instead of the browser (for a person who wants that; to set up MEX, run mex)");
  }
  expect(program.description()).not.toContain("--terminal");
  expect(help).not.toMatch(/mex hub|mex status/u);
});

it("lists the project learning trials in config set help", () => {
  const config = program.commands.find(command => command.name() === "config")!;
  const set = config.commands.find(command => command.name() === "set")!;
  let help = "";
  const output = { ...set.configureOutput() };
  try {
    set.configureOutput({ getOutHelpWidth: () => 80, writeOut: text => { help += text; } }).outputHelp();
  } finally { set.configureOutput(output); }
  expect(help).toMatchSnapshot();
});

it("explains the learning review list, refresh, preview and project trials", () => {
  const learn = program.commands.find(command => command.name() === "learn")!;
  let help = "";
  const output = { ...learn.configureOutput() };
  try {
    learn.configureOutput({ getOutHelpWidth: () => 80, writeOut: text => { help += text; } }).outputHelp();
  } finally { learn.configureOutput(output); }
  expect(help).not.toContain("--sessions");
  expect(learn.options.find(option => option.long === "--sessions")?.hidden).toBe(true);
  expect(help).toMatchSnapshot();
});

it("answers help and an unknown command in one line", async () => {
  expect(closestCommand("instal")).toBe("install");
  expect(closestCommand("notte")).toBe("note");
  const output = program.configureOutput();
  const logs: string[] = [];
  const errors: string[] = [];
  const stderr = vi.spyOn(console, "error").mockImplementation(message => { errors.push(String(message)); });
  program.configureOutput({ writeOut: text => { logs.push(text); }, writeErr: text => { errors.push(text); } });
  const exit = process.exitCode;
  try {
    await program.parseAsync(["help"], { from: "user" });
    expect(logs.join("")).toContain("Usage");
    expect(errors.join("")).not.toContain("too many arguments");
    logs.length = 0; errors.length = 0;
    process.exitCode = 0;
    await program.parseAsync(["instal"], { from: "user" });
    expect(errors.join("")).toBe('Unknown command "instal". The closest is `install`.');
    expect(logs.join("")).not.toContain("Usage");
    expect(process.exitCode).toBe(1);
    logs.length = 0; errors.length = 0;
    const halt = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("halt"); }) as () => never);
    await expect(program.parseAsync(["install", "leftover"], { from: "user" })).rejects.toThrow(/halt/u);
    expect(errors.join("")).toContain("too many arguments");
    halt.mockRestore();
  } finally {
    stderr.mockRestore();
    program.configureOutput(output);
    process.exitCode = exit;
  }
});

it("keeps personal review actions discoverable without publishing commands", () => {
  const review = program.commands.find(command => command.name() === "review")!;
  const names = review.createHelp().visibleCommands(review).map(command => command.name());
  expect(names).toEqual(expect.arrayContaining(["keep", "edit", "use", "restore", "verify"]));
  expect(names).not.toContain("share");
  expect(PUBLIC_COMMAND_ORDER).not.toContain("share");
});

it("names a replacement for each removed command", () => {
  for (const message of Object.values(REMOVED_COMMANDS)) expect(message).toMatch(/[;.] .*(?:mex |no replacement in 0\.9)/u);
  expect(REMOVED_COMMANDS.tui).toContain("run mex to open the dashboard");
  expect(REMOVED_COMMANDS.status).toContain("mex doctor");
  for (const message of Object.values(REMOVED_COMMANDS)) expect(message).not.toMatch(/(?:see|use) mex status/u);
});
