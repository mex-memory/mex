import { healPersonalRules, maintainLauncher } from "../cli-upkeep.js";
import { checkCommandHooks } from "../install/hook-command-check.js";
import { backgroundUninstalled } from "../record/background-stop.js";
import { openRecordReadOnly } from "../record/index.js";
import { uiPreference } from "../settings/values.js";
import type { DashboardArgs } from "./dashboard-args.js";
import { frontDoor, launchPermissionMessage, outsideSandboxLine } from "./front-door.js";
import { runMachineHub } from "./machine/command.js";

/**
 * Only the ordinary local launch bypasses Commander. Hand setup, remote connections,
 * reinstalls and unreadable preferences back before doing any work. Agents and scripts
 * always enter through the command program, which owns their setup and output rules.
 */
export async function runLocalDashboard(run: DashboardArgs, args: readonly string[]): Promise<boolean> {
  const door = frontDoor();
  if (door.caller !== "person" || door.connection !== "local") return false;
  try {
    const reader = openRecordReadOnly({});
    try {
      if (reader && (reader.diagnostic || backgroundUninstalled(reader))) return false;
      if (!run.hub && uiPreference(reader ?? undefined) !== "browser") return false;
    } finally { reader?.close(); }
  } catch { return false; }

  // Persist the current agent settings paths before the helper can watch them.
  // A moved personal rule must also be hidden from Git before serving the repo.
  await Promise.all([
    checkCommandHooks(args, "command", { dashboardWillStart: !run.foreground }),
    healPersonalRules(),
  ]);
  try {
    process.exitCode = await runMachineHub({ door, openBrowser: run.open, foreground: run.foreground });
  } catch (error) {
    const permission = launchPermissionMessage(error);
    console.error(permission ?? (error instanceof Error ? error.message : String(error)));
    if (permission) console.error(outsideSandboxLine());
    process.exitCode = 1;
  } finally {
    await maintainLauncher();
  }
  return true;
}
