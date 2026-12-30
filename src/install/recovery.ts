import { isAbsolute, join } from "node:path";
import { statSync } from "node:fs";
import { withContainedArtifactLock } from "../team/artifacts/filesystem.js";
import { equalSnapshot, MAX_SETTINGS_BYTES, readSnapshot, samePath, snapshotBytes, type Recorded, type Snapshot } from "./files.js";
import { replaceHookSettings } from "./settings-write.js";
import { object, undoSettings } from "./settings.js";

export interface RecoveryRow { path: string; old_value: string; new_value: string; }

const RECOVERY_SETTINGS_KEY = "file-v1:settings";
const RECOVERY_AGENTS = new Set(["claude-code", "codex", "copilot"]);
const MAX_RECOVERY_BYTES = 8 << 20;
const MAX_RECOVERY_ROWS = 512;
const UNRECOGNIZED_RECOVERY = "Unrecognized installation recovery journal.";

/** Shown when install data is newer, unreadable, or otherwise unsafe to rewrite. */
export const INCOMPATIBLE_INSTALL_GUIDANCE = "Current agent hooks were left intact. Use the same or a newer compatible mex version that wrote this data. Run mex uninstall --dry-run, then mex uninstall, before removing the package.";

export function incompatibleInstallData(detail: string): Error {
  return new Error(`${detail} ${INCOMPATIBLE_INSTALL_GUIDANCE}`);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function decodeSnapshot(value: string): Snapshot {
  const result: unknown = JSON.parse(value);
  if (!object(result) || !exactKeys(result, ["data", "mode"]) || (result.data !== null && typeof result.data !== "string")
    || !Number.isInteger(result.mode) || Number(result.mode) < 0 || Number(result.mode) > 0o777) {
    throw new Error("Invalid installation snapshot.");
  }
  if (typeof result.data === "string" && Buffer.from(result.data, "base64").toString("base64") !== result.data) {
    throw new Error("Invalid installation snapshot.");
  }
  return { data: result.data as string | null, mode: Number(result.mode) };
}

/** A runtime journal value: a full snapshot (older records, unknown files) or a content hash. */
export function decodeRecorded(value: string): Recorded {
  const result: unknown = JSON.parse(value);
  if (object(result) && !("data" in result)) {
    if (!exactKeys(result, ["sha256", "size", "mode"]) || typeof result.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(result.sha256)
      || !Number.isSafeInteger(result.size) || Number(result.size) < 0
      || !Number.isInteger(result.mode) || Number(result.mode) < 0 || Number(result.mode) > 0o777) {
      throw new Error("Invalid installation snapshot.");
    }
    return { sha256: result.sha256, size: Number(result.size), mode: Number(result.mode) };
  }
  return decodeSnapshot(value);
}

function boundedSettingsSnapshot(value: string): Snapshot {
  const snapshot = decodeSnapshot(value);
  if ((snapshot.data?.length ?? 0) > MAX_SETTINGS_BYTES * 1.4) throw new Error("Settings snapshot exceeds its bound.");
  return snapshot;
}

/** Validate a version-1 recovery journal against the live home before any restore or rewrite. */
export function decodeRecoveryJournal(value: unknown, home: string): RecoveryRow[] {
  if (!object(value) || value.version !== 1 || typeof value.home !== "string" || !isAbsolute(value.home) || !samePath(value.home, home)
    || !Array.isArray(value.rows) || value.rows.length > MAX_RECOVERY_ROWS) {
    throw new Error(UNRECOGNIZED_RECOVERY);
  }
  const rows: RecoveryRow[] = [];
  for (const row of value.rows) {
    if (!object(row) || row.key !== RECOVERY_SETTINGS_KEY || typeof row.agent !== "string" || !RECOVERY_AGENTS.has(row.agent)
      || typeof row.path !== "string" || !isAbsolute(row.path)
      || typeof row.old_value !== "string" || typeof row.new_value !== "string") {
      throw new Error(UNRECOGNIZED_RECOVERY);
    }
    try { boundedSettingsSnapshot(row.old_value); boundedSettingsSnapshot(row.new_value); }
    catch { throw new Error(UNRECOGNIZED_RECOVERY); }
    rows.push({ path: row.path, old_value: row.old_value, new_value: row.new_value });
  }
  return rows;
}

/** Missing journals are ignored. Present journals must match this home and the current settings-row shape. */
export function readRecoveryJournal(home: string): RecoveryRow[] | undefined {
  const bytes = snapshotBytes(readSnapshot(join(home, "install-recovery.json"), MAX_RECOVERY_BYTES));
  if (bytes === null) return undefined;
  return decodeRecoveryJournal(JSON.parse(bytes.toString("utf8")), home);
}

/** Pure projection used to check a restore against the live file, including intervening edits. */
export function settingsRestorePlan(current: Snapshot, before: Snapshot, after: Snapshot): Snapshot {
  if (equalSnapshot(current, before)) return current;
  if (equalSnapshot(current, after)) return before;
  if (current.data === null || after.data === null) throw new Error("Changed settings were kept.");
  return { data: undoSettings(snapshotBytes(current)!, snapshotBytes(before), snapshotBytes(after)!).toString("base64"), mode: current.mode };
}

/** No database, Git, repository commands or package imports on this path. */
export function restoreSettings(home: string, row: RecoveryRow): void {
  if (!isAbsolute(row.path)) throw new Error("Invalid installation path.");
  const before = decodeSnapshot(row.old_value);
  const after = decodeSnapshot(row.new_value);
  if ((before.data?.length ?? 0) > MAX_SETTINGS_BYTES * 1.4 || (after.data?.length ?? 0) > MAX_SETTINGS_BYTES * 1.4) throw new Error("Settings snapshot exceeds its bound.");
  const current = readSnapshot(row.path, MAX_SETTINGS_BYTES);
  if (equalSnapshot(current, before)) return;
  replaceHookSettings(home, row.path, current, settingsRestorePlan(current, before, after));
}

/** Only a valid launcher naming a definitely absent CLI authorizes cleanup. */
export function cliMissing(home: string): boolean {
  try {
    const bytes = snapshotBytes(readSnapshot(join(home, "bin", "launcher.json"), 4096));
    if (bytes === null) return false;
    const launcher = JSON.parse(bytes.toString("utf8"));
    if (!object(launcher) || launcher.version !== 1 || typeof launcher.entry !== "string" || !isAbsolute(launcher.entry)) return false;
    try { statSync(launcher.entry); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  } catch { return false; }
}

/** Cooperate with install/uninstall and recheck authority after obtaining their lock. */
export async function applyOrphanRecovery(home: string): Promise<boolean> {
  try {
    return await withContainedArtifactLock(home, "install", ".install.lock", () => {
    if (!cliMissing(home)) return false;
    let rows: RecoveryRow[];
    try {
      const journal = readRecoveryJournal(home);
      if (!journal) return false;
      rows = journal;
    } catch { return false; }
    const blocked = new Set<string>();
    for (const row of rows) {
      if (blocked.has(row.path)) continue;
      try { restoreSettings(home, row); } catch { blocked.add(row.path); }
    }
    return blocked.size === 0;
    });
  } catch { return false; }
}
