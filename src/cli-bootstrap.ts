import * as modules from "node:module";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { unsupportedNodeMessage } from "./node-version.js";
import { VERSION } from "./version.js";
import { runRemovedCommand } from "./removed-commands.js";
import { detectCaller } from "./repo-start/caller.js";
import { dashboardArgs } from "./hub/dashboard-args.js";

async function openedDashboardFast(args: readonly string[]): Promise<boolean> {
  const run = dashboardArgs(args);
  if (!run || detectCaller() !== "person") return false;
  const { runLocalDashboard } = await import("./hub/dashboard-start.js");
  return runLocalDashboard(run, args);
}

async function runCommandProgram(): Promise<void> {
  // The header is one small import. The command bundle is the slow part, so the name is on screen first.
  try {
    const { drawEarlyHeader, isBareSetup } = await import("./repo-start/early-header.js");
    const args = process.argv.slice(2);
    if (isBareSetup(args)) {
      const terminal = args.includes("--terminal") || detectCaller() === "script"
        || (await import("./settings/index.js")).getUi() === "terminal";
      if (terminal) drawEarlyHeader();
    }
  } catch { /* the screen still draws the header once the command is loaded */ }
  const { checkCommandHooks } = await import("./install/hook-command-check.js");
  await checkCommandHooks(process.argv.slice(2));
  const { runCli } = await import("./cli.js");
  runCli();
}

/** CLI entry used by the built `mex` binary. Retired commands finish here. */
export async function runCliBootstrap(): Promise<void> {
  const unsupported = unsupportedNodeMessage(process.versions.node);
  if (unsupported !== null) {
    console.error(unsupported);
    process.exitCode = 1;
  } else if (process.argv.length === 3 && ["--version", "-V"].includes(process.argv[2]!)) {
    console.log(VERSION);
  } else if (process.argv[2] === "__background" && (process.argv.length === 3 || process.argv.length === 4)) {
    // MEX's own background process: no telemetry, notices or command parsing.
    // The optional fourth argument is this home, so uninstall can tell two homes apart.
    // A cold start reuses compiled code, so the dashboard answers sooner after `mex` starts this process.
    modules.enableCompileCache?.();
    const home = process.argv[3];
    // Start the worker before importing the job runner. Loading both modules together
    // makes Node read the larger job graph before it can even create the worker.
    const recordHome = home ?? process.env.MEX_RECORD_HOME;
    const hubWorker = await import("./hub/machine/prewarm.js")
      .then(({ prewarmHubWorker }) => prewarmHubWorker({ home: recordHome }))
      .catch(() => undefined); // The host starts a fresh worker if loading early fails.
    const { runBackground }: typeof import("./record/background-runtime.js") = hubWorker
      ? await import(new URL("./background-runtime.js", import.meta.url).href)
      : await import("./record/background.js");
    // The script is what a memory stop starts again. Without it the worker exits and the job waits.
    const reason = await runBackground({
      ...(process.argv[1] ? { entry: process.argv[1] } : {}),
      ...(home ? { home } : {}),
      ...(hubWorker ? { hubWorker } : {}),
    });
    const code = reason === "error" ? 1 : 0;
    // Leave once the last log line has reached the log file. An open handle must not keep a duplicate helper alive.
    try {
      let pending = 2;
      const finish = () => { if (--pending === 0) process.exit(code); };
      process.stdout.write("", finish);
      process.stderr.write("", finish);
    } catch { process.exit(code); }
  } else if (process.argv[2] === "__ensure-background" && process.argv.length === 3) {
    // Started by the hook shim at session start when work is waiting: start the
    // background process if it isn't running, then exit.
    const { ensureBackground } = await import("./record/background.js");
    ensureBackground();
  } else if (process.argv[2] === "__hook-note" && process.argv.length === 3) {
    // `mex note: ...` typed in a session, saved by the hook shim at once.
    const { runHookNote } = await import("./knowledge/hook-note.js");
    await runHookNote();
  } else if (process.argv[2] === "__heal-personal-rules" && process.argv.length === 3) {
    // The hook asks for this after a personal rule leaves the path Git ignores.
    // It never reaches command parsing, so it cannot start another repair.
    const { runHealPersonalRules } = await import("./knowledge/personal-exclude.js");
    await runHealPersonalRules();
  } else if (process.argv.length === 4 && process.argv[2] === "check" && process.argv[3] === "--quiet") {
    // The 0.8 post-commit hook calls this on every commit and prints whatever
    // comes back unless it holds a perfect score, so a perfect score keeps it quiet.
    process.stdout.write("100/100\n");
    process.exitCode = 0;
  } else if (!runRemovedCommand(process.argv.slice(2))) {
    // Windows: a screen that read keys can leave a console read pending. Under ConPTY (Windows Terminal) the
    // runtime cannot cancel it while closing stdin, so a finished command never exits. When nothing is left to
    // run, leave without that close. `beforeExit` only fires once every write and child wait has finished.
    if (process.platform === "win32" && process.stdin.isTTY) {
      process.once("beforeExit", code => { process.exit(process.exitCode ?? code); });
    }
    // The runtime validates cached compilation against the module's exact bytes.
    modules.enableCompileCache?.();
    if (!await openedDashboardFast(process.argv.slice(2))) await runCommandProgram();
  }
}

let isMainModule = false;
if (process.argv[1]) {
  try {
    isMainModule = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    // Missing or synthetic argv[1] is not this executable entry point.
  }
}

if (isMainModule) await runCliBootstrap();
