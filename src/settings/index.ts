import { openRecord, openRecordReadOnly, type RecordReader } from "../record/index.js";
import type { LocationOptions } from "../record/location.js";
import { publishWeeklyWake } from "../learn-deeper/weekly-schedule.js";
import { isSettingsKey, settings, UI_KEY, WEEKLY_REFRESH_KEY, writeSetting, type SettingDefinition, type SettingsKey, type SettingValue } from "./values.js";

export { isSettingsKey, type SettingsKey, type SettingValue } from "./values.js";
export interface SettingsOptions extends Omit<LocationOptions, "create"> {
  /** The registered checkout selected for a repository setting. */
  projectPath?: string;
}

function projectScope(record: Pick<RecordReader, "checkout"> | undefined, directory: string): string {
  const checkout = record?.checkout(directory);
  if (!checkout) throw new Error("Run mex in this repository before changing its settings.");
  return checkout.project_id;
}

function definitionFor(key: SettingsKey): SettingDefinition {
  if (!isSettingsKey(key)) throw new Error(`Unknown setting "${key}".`);
  return settings[key];
}

function scopePath(scope: SettingDefinition["scope"], options: SettingsOptions): string | undefined {
  const project = scope === "project";
  if (project && options.projectPath === undefined) throw new Error("Choose a repository for this setting. In a terminal, use --project.");
  if (!project && options.projectPath !== undefined) throw new Error("This setting applies to the whole computer. Omit --project.");
  return options.projectPath;
}

/**
 * Read the saved preference or its default without creating a record or registering a checkout.
 * For live updates, poll `PRAGMA data_version` on one persistent read-only record
 * connection and re-read settings when the version changes. Reopen when the record is replaced.
 */
export function getSetting<K extends SettingsKey>(key: K, options?: SettingsOptions): SettingValue<K>;
export function getSetting(key: SettingsKey, options: SettingsOptions = {}): SettingValue<SettingsKey> {
  const definition = definitionFor(key);
  const directory = scopePath(definition.scope, options);
  const reader = openRecordReadOnly(options);
  try {
    if (reader?.diagnostic) throw new Error(reader.diagnostic);
    return definition.read(reader, directory === undefined ? undefined : projectScope(reader, directory));
  } finally { reader?.close(); }
}

export function getUi(options?: Omit<SettingsOptions, "projectPath">): SettingValue<typeof UI_KEY> {
  return getSetting(UI_KEY, options);
}

/** Validate before opening a writer and return the saved value. */
export function setSetting<K extends SettingsKey>(key: K, value: unknown, options?: SettingsOptions): SettingValue<K>;
export function setSetting(key: SettingsKey, value: unknown, options: SettingsOptions = {}): SettingValue<SettingsKey> {
  const definition = definitionFor(key);
  const directory = scopePath(definition.scope, options);
  const parsed = definition.parse(value);
  if (directory !== undefined) getSetting(key, options);
  const writer = openRecord({ ...options, projectPath: undefined, existingOnly: directory !== undefined });
  try {
    const storageKey = definition.storage?.key ?? key;
    const storedValue = definition.storage?.encode(parsed) ?? String(parsed);
    if (directory === undefined) {
      writeSetting(writer.db, definition.scope, storageKey, storedValue);
    } else {
      // A provisional checkout can be promoted to a new project ID by another writer.
      writer.db.exec("BEGIN IMMEDIATE");
      try {
        writeSetting(writer.db, projectScope(writer, directory), storageKey, storedValue);
        writer.db.exec("COMMIT");
      } catch (error) {
        writer.db.exec("ROLLBACK");
        throw error;
      }
    }
    if (key === WEEKLY_REFRESH_KEY) {
      try { publishWeeklyWake(writer); } catch { /* The saved preference is authoritative. */ }
    }
    return parsed;
  } finally { writer.close(); }
}
