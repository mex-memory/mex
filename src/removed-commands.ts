import { Command } from "commander";
import { isAgentCaller } from "./repo-start/caller.js";

/** Compatibility pointers only; these commands never load project state. */
export const REMOVED_COMMANDS: Readonly<Record<string, string>> = {
  inbox: "mex inbox was removed in 0.9; save a note with mex note, or share notes with mex share.",
  workstream: "mex workstream was removed in 0.9; use mex handoff for branch context.",
  spec: "mex spec was removed in 0.9; no replacement in 0.9.",
  tui: "mex tui was removed in 0.9; run mex to open the dashboard.",
  watch: "mex watch was removed in 0.9; MEX now runs from your agent's hooks, see mex doctor.",
  status: "mex status was removed in 0.9; use mex doctor, or run mex to open the dashboard.",
  heartbeat: "mex heartbeat was removed in 0.9; use mex doctor.",
  logging: "mex logging was removed in 0.9; save a note with mex note.",
  timeline: "mex timeline was removed in 0.9; use mex recall <words>.",
  pattern: "mex pattern was removed in 0.9; save a rule with mex note.",
  init: "mex init was removed in 0.9; run mex in a repo.",
  export: "mex export was removed in 0.9; share notes through git with mex share.",
  commands: "mex commands was removed in 0.9; use mex --help.",
  skills: "mex skills sync was removed in 0.9; no replacement in 0.9. mex install manages agent hooks.",
};

/** Removed subcommands of a command that still exists; the pointer says what to run instead. */
export const REMOVED_SUBCOMMANDS: Readonly<Record<string, string>> = {
  "setup next": "mex setup next was removed in 0.9; run mex in a repo. The page opens for the person.",
};

export function removedCommandMessage(argv: readonly string[]): string | null {
  const name = argv[0] === "help" ? argv[1] : argv[0];
  return Object.hasOwn(REMOVED_COMMANDS, name ?? "")
    ? REMOVED_COMMANDS[name!]!
    : null;
}

// These removed commands are still named by the 0.8 managed instructions and skills.
const LEGACY_AGENT_COMMANDS = new Set(["logging", "timeline", "inbox", "spec", "workstream"]);
// Agents read this; the upgrade changes the repo, so it stays the person's call.
const LEGACY_AGENT_NOTICE = "MEX 0.9 no longer uses this command, so there is nothing to do. The person can run mex upgrade later to remove the old MEX 0.8 instructions.";

export function runRemovedCommand(argv: readonly string[]): boolean {
  const pointer = removedCommandMessage(argv);
  if (pointer === null) return false;
  if (LEGACY_AGENT_COMMANDS.has(argv[0] ?? "") && isAgentCaller()) {
    console.log(argv.includes("--json")
      ? JSON.stringify({ ok: true, skipped: true, message: LEGACY_AGENT_NOTICE })
      : LEGACY_AGENT_NOTICE);
    process.exitCode = 0;
  } else {
    console.error(pointer);
    process.exitCode = 1;
  }
  return true;
}

export function registerRemovedCommands(program: Command): void {
  for (const name of Object.keys(REMOVED_COMMANDS)) {
    program.addCommand(new Command(name)
      .argument("[args...]")
      .allowUnknownOption()
      .allowExcessArguments()
      .helpOption(false)
      .action((args: string[]) => { runRemovedCommand([name, ...args]); }), { hidden: true });
  }
}
