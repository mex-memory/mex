import { existsSync } from "node:fs";
import { join } from "node:path";
import { mexHomeDir } from "./global-config.js";

export async function healPersonalRules(): Promise<void> {
  // A personal rule that moved is hidden again before the command. The CLI skips
  // this on a dry run, which writes nothing. The check reads files only; Git runs
  // when a recorded file is gone.
  try {
    const { commandNeedsPersonalExcludeHeal } = await import("./knowledge/personal-exclude-fast.js");
    if (commandNeedsPersonalExcludeHeal(process.cwd())) {
      const { healPersonalRulesIn } = await import("./knowledge/personal-exclude.js");
      for (const note of healPersonalRulesIn(process.cwd())) console.error(note);
    }
  } catch { /* the command still runs */ }
}

export async function maintainLauncher({ savedSetting = false, skipRestart = false } = {}): Promise<void> {
  // Keep the hook shim's launcher pointing at this CLI.
  try {
    const { writeLauncher } = await import("./hooks/shim/launcher.js");
    writeLauncher(mexHomeDir());
  } catch { /* never affects the command */ }
  // Restart the background process when jobs are waiting. The marker check opens no database.
  try {
    if (!skipRestart && (savedSetting || existsSync(join(mexHomeDir(), "jobs-pending")))) {
      const { restartIfPending } = await import("./record/background.js");
      restartIfPending();
    }
  } catch { /* never affects the command */ }
}
