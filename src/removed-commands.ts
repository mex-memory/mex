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

/** Retired `graph scope --wiki`; live `graph scope` stays available. */
export const REMOVED_GRAPH_SCOPE_WIKI = "The mex graph scope --wiki option was removed in 0.9; run mex graph scope \"<task>\".";

/** Root options that may sit in front of a command, including `mex --terminal wiki`. */
export const GLOBAL_CLI_BOOLEAN_OPTIONS: ReadonlySet<string> = new Set([
  "--folder", "--no-wait", "--wait", "--terminal", "--no-open", "--open",
]);
export const GLOBAL_CLI_VALUE_OPTIONS: ReadonlySet<string> = new Set(["--port"]);
/** Parent options accepted by `mex setup`, including interposed `mex setup --terminal next`. */
export const SETUP_CLI_BOOLEAN_OPTIONS: ReadonlySet<string> = new Set([
  "--folder", "--no-wait", "--wait", "--terminal",
]);
/** Parent options accepted by `mex graph` before a subcommand. */
export const GRAPH_CLI_BOOLEAN_OPTIONS: ReadonlySet<string> = new Set(["--force", "--json"]);
export const GRAPH_CLI_VALUE_OPTIONS: ReadonlySet<string> = new Set(["--root"]);
/** `mex graph scope` options that take a value, so `--wiki` is not treated as that value. */
export const GRAPH_SCOPE_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--detail", "--max-nodes", "--max-files", "--max-output-tokens", "--max-source-lines",
]);
export const GRAPH_SCOPE_BOOLEAN_OPTIONS: ReadonlySet<string> = new Set(["--fingerprint"]);
export const REVIEW_CLI_BOOLEAN_OPTIONS: ReadonlySet<string> = new Set(["--json"]);

function optionName(arg: string): string {
  const eq = arg.indexOf("=");
  return (eq === -1 ? arg : arg.slice(0, eq)).toLowerCase();
}

/** Drop leading global options so retired-command detection sees the command word. */
export function cliCommandArgv(argv: readonly string[]): string[] {
  let index = 0;
  while (index < argv.length) {
    const arg = argv[index]!;
    if (arg === "--") return argv.slice(index + 1);
    if (!arg.startsWith("-") || arg === "-") break;
    const name = optionName(arg);
    if (GLOBAL_CLI_VALUE_OPTIONS.has(name)) {
      index += arg.includes("=") ? 1 : 2;
      continue;
    }
    if (GLOBAL_CLI_BOOLEAN_OPTIONS.has(name) || GLOBAL_CLI_BOOLEAN_OPTIONS.has(arg)) {
      index += 1;
      continue;
    }
    break;
  }
  return argv.slice(index);
}

function firstAction(args: readonly string[], start: number): string | undefined {
  for (let index = start; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") return args[index + 1];
    if (arg.startsWith("-") && arg !== "-") {
      const next = args[index + 1];
      if (!arg.includes("=") && next !== undefined && !next.startsWith("-") && !/^[A-Za-z]/u.test(next)) index++;
      continue;
    }
    return arg;
  }
  return undefined;
}

function resolvedArgv(argv: readonly string[]): { help: boolean; args: string[] } {
  const stripped = cliCommandArgv(argv);
  if (stripped[0] === "help") return { help: true, args: cliCommandArgv(stripped.slice(1)) };
  return { help: false, args: stripped };
}

function parentOptionSets(command: string): { booleans: ReadonlySet<string>; values: ReadonlySet<string> } {
  if (command === "setup") return { booleans: SETUP_CLI_BOOLEAN_OPTIONS, values: GLOBAL_CLI_VALUE_OPTIONS };
  if (command === "graph") return { booleans: GRAPH_CLI_BOOLEAN_OPTIONS, values: GRAPH_CLI_VALUE_OPTIONS };
  if (command === "review") return { booleans: REVIEW_CLI_BOOLEAN_OPTIONS, values: GLOBAL_CLI_VALUE_OPTIONS };
  return { booleans: GLOBAL_CLI_BOOLEAN_OPTIONS, values: GLOBAL_CLI_VALUE_OPTIONS };
}

/** Skip supported parent and global options; `--` ends option parsing and keeps the next word. */
function skipArgvOptions(
  argv: readonly string[],
  start: number,
  booleans: ReadonlySet<string>,
  values: ReadonlySet<string>,
): number {
  let index = start;
  while (index < argv.length) {
    const arg = argv[index]!;
    if (arg === "--") return index + 1;
    if (!arg.startsWith("-") || arg === "-") return index;
    const name = optionName(arg);
    if (values.has(name) || GLOBAL_CLI_VALUE_OPTIONS.has(name)) {
      index += arg.includes("=") ? 1 : 2;
      continue;
    }
    if (booleans.has(name) || GLOBAL_CLI_BOOLEAN_OPTIONS.has(name) || GLOBAL_CLI_BOOLEAN_OPTIONS.has(arg)) {
      index += 1;
      continue;
    }
    break;
  }
  return index;
}

function argvHasWikiOption(argv: readonly string[], start: number): boolean {
  for (let index = start; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") return false;
    if (!arg.startsWith("-") || arg === "-") continue;
    const name = optionName(arg);
    if (name === "--wiki") return true;
    if ((GRAPH_SCOPE_VALUE_OPTIONS.has(name) || GRAPH_CLI_VALUE_OPTIONS.has(name) || GLOBAL_CLI_VALUE_OPTIONS.has(name))
      && !arg.includes("=")) {
      index += 1;
    }
  }
  return false;
}

export function removedCommandMessage(argv: readonly string[]): string | null {
  const { args } = resolvedArgv(argv);
  const name = args[0];
  if (!name) return null;
  if (Object.hasOwn(REMOVED_COMMANDS, name)) return REMOVED_COMMANDS[name]!;
  const parent = parentOptionSets(name);
  const actionIndex = skipArgvOptions(args, 1, parent.booleans, parent.values);
  const action = args[actionIndex];
  const key = `${name} ${action}`;
  if (Object.hasOwn(REMOVED_SUBCOMMANDS, key)) return REMOVED_SUBCOMMANDS[key]!;
  if (name === "graph" && action === "scope" && argvHasWikiOption(args, actionIndex + 1)) {
    return REMOVED_GRAPH_SCOPE_WIKI;
  }
  return null;
}

// These removed commands are still named by the 0.8 managed instructions and skills.
const LEGACY_AGENT_COMMANDS = new Set(["logging", "timeline", "inbox", "spec", "workstream"]);
// Agents read this; the upgrade changes the repo, so it stays the person's call.
const LEGACY_AGENT_NOTICE = "MEX 0.9 no longer uses this command, so there is nothing to do. The person can run mex upgrade later to remove the old MEX 0.8 instructions.";

export function runRemovedCommand(argv: readonly string[]): boolean {
  const pointer = removedCommandMessage(argv);
  if (pointer === null) return false;
  const { help, args } = resolvedArgv(argv);
  const name = args[0];
  const oldWikiQuery = !help && name === "wiki" && firstAction(args, 1) === "query";
  if (!help && (oldWikiQuery || LEGACY_AGENT_COMMANDS.has(name ?? "")) && isAgentCaller()) {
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
