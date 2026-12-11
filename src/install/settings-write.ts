import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { equalSnapshot, MAX_SETTINGS_BYTES, readSnapshot, replaceFile, snapshotBytes, type Snapshot } from "./files.js";
import { parseSettings } from "./settings.js";

/** Replacing a read-only file via a writable parent would otherwise succeed on Unix. */
export function assertSettingsWritable(path: string, snapshot: Snapshot): void {
  if (snapshot.data !== null) {
    if (!(snapshot.mode & 0o222)) throw Object.assign(new Error("Settings are read-only."), { code: "EACCES" });
    accessSync(path, constants.W_OK);
  }
  let parent = dirname(path);
  for (;;) {
    try {
      const stat = statSync(parent);
      if (!(stat.mode & 0o222)) throw Object.assign(new Error("The settings folder is read-only."), { code: "EACCES" });
      accessSync(parent, constants.W_OK | (process.platform === "win32" ? 0 : constants.X_OK));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === dirname(parent)) throw error;
      parent = dirname(parent);
    }
  }
}

export function hookSettingsBackupPath(home: string, path: string): string {
  const key = createHash("sha256").update(process.platform === "win32" ? path.toLowerCase() : path).digest("hex");
  return join(home, "hook-settings-backups", `${key}.json`);
}

const MAX_BACKUP_BYTES = MAX_SETTINGS_BYTES * 2;

/** Keep the immediately preceding snapshot privately, including absent files and their modes. */
export function replaceHookSettings(home: string, path: string, expected: Snapshot, desired: Snapshot): void {
  if (equalSnapshot(expected, desired)) return;
  const actual = readSnapshot(path, MAX_SETTINGS_BYTES);
  if (!equalSnapshot(actual, expected)) throw new Error(`File changed before installation could write it: ${path}`);
  parseSettings(snapshotBytes(actual));
  parseSettings(snapshotBytes(desired));
  if (Buffer.byteLength(desired.data ?? "", "base64") > MAX_SETTINGS_BYTES) throw new Error("Hook settings exceed their size bound.");
  assertSettingsWritable(path, actual);
  const backup = hookSettingsBackupPath(home, path);
  const previous = readSnapshot(backup, MAX_BACKUP_BYTES);
  if (previous.data !== null) {
    const recorded = JSON.parse(snapshotBytes(previous)!.toString("utf8")) as { version?: unknown; path?: unknown } | null;
    if (recorded?.version !== 1 || recorded.path !== path) throw new Error("Hook settings backup path is already occupied.");
  }
  const data = Buffer.from(JSON.stringify({ version: 1, path, ...actual }) + "\n").toString("base64");
  replaceFile(backup, previous, { data, mode: 0o600 });
  replaceFile(path, expected, desired);
}
