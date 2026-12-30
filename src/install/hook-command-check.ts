import { existsSync } from "node:fs";
import { join } from "node:path";
import { mexHomeDir } from "../global-config.js";
import { cliEntryPath } from "../hooks/shim/launcher.js";

/** Root command after global flags. `--port` takes the next token; `--` ends flag parsing. */
function commandFromArgs(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const value = args[i]!;
    if (value === "--") return args[i + 1];
    if (value === "--port") { i++; continue; }
    if (value.startsWith("-")) continue;
    return value;
  }
}

/** A hook guard check must not delay fresh installations or interfere with command stdout. */
export async function checkCommandHooks(
  args: readonly string[], trigger: "command" | "dashboard" = "command",
  { afterInstall, dashboardWillStart }: { afterInstall?: boolean; dashboardWillStart?: boolean } = {},
): Promise<void> {
  if (process.env.MEX_OFF === "1" || process.env.MEX_BACKGROUND === "1") return;
  // A dry run writes nothing. Even observe-only guard checks can open a
  // writer, take a lock, or persist settings and WAL sidecars.
  if (args.includes("--dry-run")) return;
  const home = mexHomeDir();
  if (!existsSync(join(home, "install-recovery.json"))) return;
  const command = commandFromArgs(args);
  if (command?.startsWith("__")) return;
  // Uninstall owns preflight and restores. Guard observation would open the
  // record before that check, create WAL sidecars, or write a compatible record.
  if (command === "uninstall") return;
  const observeOnly = !afterInstall && ["off", "pause", "install"].includes(command ?? "");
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
