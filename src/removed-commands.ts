import { Command } from "commander";
import { isAgentCaller } from "./repo-start/caller.js";

/** Compatibility pointers only; these commands never load project state. */
export const REMOVED_COMMANDS: Readonly<Record<string, string>> = {
  wiki: "The 0.8 wiki commands have retired. Run mex recall <words> for current notes or mex upgrade to import a 0.8 scaffold.",
  member: "The 0.8 member commands have retired. Existing team files are unchanged. Run mex --help for current commands.",
  activity: "The 0.8 activity commands have retired. Existing team files are unchanged. Run mex --help for current commands.",
  relay: "The 0.8 relay commands have retired. Use mex handoff for branch context.",
  capabilities: "The 0.8 capability manifest has retired. Run mex doctor or mex --help.",
  inbox: "mex inbox was removed in 0.9. Save a personal note with mex note.",
  share: "mex share is unavailable in 0.9. Existing files and branches are unchanged. Use mex note for personal notes.",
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
  export: "mex export was removed in 0.9. Read a note with mex expand <id>.",
  commands: "mex commands was removed in 0.9; use mex --help.",
  skills: "mex skills sync was removed in 0.9; no replacement in 0.9. mex install manages agent hooks.",
};

/** Removed subcommands of a command that still exists; the pointer says what to run instead. */
export const REMOVED_SUBCOMMANDS: Readonly<Record<string, string>> = {
  "review share": "mex review share is unavailable in 0.9. Existing files are unchanged. Use mex review keep <card> to keep a rule personal.",
  "setup next": "mex setup next was removed in 0.9; run mex in a repo. The page opens for the person.",
};

export function removedCommandMessage(argv: readonly string[]): string | null {
  const [name, action] = argv[0] === "help" ? argv.slice(1) : argv;
  if (!name) return null;
  if (Object.hasOwn(REMOVED_COMMANDS, name)) return REMOVED_COMMANDS[name]!;
  const key = `${name} ${action}`;
  return Object.hasOwn(REMOVED_SUBCOMMANDS, key) ? REMOVED_SUBCOMMANDS[key]! : null;
}

// These removed commands are still named by the 0.8 managed instructions and skills.
const LEGACY_AGENT_COMMANDS = new Set(["logging", "timeline", "inbox", "spec", "workstream"]);
// Agents read this; the upgrade changes the repo, so it stays the person's call.
const LEGACY_AGENT_NOTICE = "MEX 0.9 no longer uses this command, so there is nothing to do. The person can run mex upgrade later to remove the old MEX 0.8 instructions.";

export function runRemovedCommand(argv: readonly string[]): boolean {
  const pointer = removedCommandMessage(argv);
  if (pointer === null) return false;
  const oldWikiQuery = argv[0] === "wiki" && argv[1] === "query";
  if ((oldWikiQuery || LEGACY_AGENT_COMMANDS.has(argv[0] ?? "")) && isAgentCaller()) {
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
