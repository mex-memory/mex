import { existsSync } from "node:fs";
import { join } from "node:path";
import { mexHomeDir } from "../global-config.js";
import { cliEntryPath } from "../hooks/shim/launcher.js";

/** A hook guard check must not delay fresh installations or interfere with command stdout. */
export async function checkCommandHooks(
  args: readonly string[], trigger: "command" | "dashboard" = "command",
  { afterInstall, dashboardWillStart }: { afterInstall?: boolean; dashboardWillStart?: boolean } = {},
): Promise<void> {
  if (process.env.MEX_OFF === "1" || process.env.MEX_BACKGROUND === "1") return;
  const home = mexHomeDir();
  if (!existsSync(join(home, "install-recovery.json"))) return;
  const command = args.find(value => !value.startsWith("-"));
  if (command?.startsWith("__")) return;
  const observeOnly = args.includes("--dry-run") || (!afterInstall && ["off", "uninstall", "pause", "install"].includes(command ?? ""));
  try {
    const { checkHookGuard } = await import("./hook-guard.js");
    const watching = await checkHookGuard({ home, entry: cliEntryPath(), observeOnly, trigger });
    // The dashboard launcher requests the helper itself after setting hub_until.
    if (watching && !dashboardWillStart && !observeOnly && !args.some(value => ["--help", "-h", "--version", "-V"].includes(value))) {
      const { ensureBackground } = await import("../record/background.js");
      ensureBackground({ home, force: true });
    }
  } catch { /* A busy or uninstalled record never stops the user's command. */ }
}
