import { openRecord, openRecordReadOnly, type RecordReader } from "../record/index.js";
import type { LocationOptions } from "../record/location.js";
import { publishWeeklyWake } from "../learn-deeper/weekly-schedule.js";
import { settings, UI_KEY, WEEKLY_REFRESH_KEY, writeSetting, type SettingDefinition, type SettingsKey, type SettingValue } from "./values.js";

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

function scopePath(key: SettingsKey, options: SettingsOptions): string | undefined {
  const definition: SettingDefinition = settings[key];
  const project = definition.scope === "project";
  if (project && options.projectPath === undefined) throw new Error("Choose a repository for this setting. In a terminal, use --project.");
  if (!project && options.projectPath !== undefined) throw new Error("This setting applies to the whole computer. Omit --project.");
  return options.projectPath;
}

/** Read the effective preference without creating a record or registering a checkout. */
export function getSetting<K extends SettingsKey>(key: K, options?: SettingsOptions): SettingValue<K>;
export function getSetting(key: SettingsKey, options: SettingsOptions = {}): SettingValue<SettingsKey> {
  const directory = scopePath(key, options);
  const reader = openRecordReadOnly(options);
  try {
    if (reader?.diagnostic) throw new Error(reader.diagnostic);
    const read: (reader?: Pick<RecordReader, "setting">, scope?: string) => SettingValue<SettingsKey> = settings[key].read;
    return read(reader, directory === undefined ? settings[key].scope : projectScope(reader, directory));
  } finally { reader?.close(); }
}

export function getUi(options?: Omit<SettingsOptions, "projectPath">): SettingValue<typeof UI_KEY> {
  return getSetting(UI_KEY, options);
}

/** Validate before opening a writer and return the saved value. */
export function setSetting<K extends SettingsKey>(key: K, value: unknown, options?: SettingsOptions): SettingValue<K>;
export function setSetting(key: SettingsKey, value: unknown, options: SettingsOptions = {}): SettingValue<SettingsKey> {
  const directory = scopePath(key, options);
  const parsed = settings[key].parse(value);
  if (directory !== undefined) getSetting(key, options);
  const writer = openRecord({ ...options, projectPath: undefined, existingOnly: directory !== undefined });
  try {
    const definition: SettingDefinition = settings[key];
    const scope = directory === undefined ? definition.scope : projectScope(writer, directory);
    writeSetting(writer.db, scope, definition.storage?.key ?? key, definition.storage?.encode(parsed) ?? String(parsed));
    if (key === WEEKLY_REFRESH_KEY) publishWeeklyWake(writer);
    return parsed;
  } finally { writer.close(); }
}
