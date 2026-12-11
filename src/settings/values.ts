import type { RecordReader, RecordWriter } from "../record/index.js";

type Reader = Pick<RecordReader, "setting">;

export const UI_KEY = "ui";
export type Ui = "browser" | "terminal";

export function parseUi(value: unknown): Ui {
  if (value === "browser" || value === "terminal") return value;
  throw new Error("Choose browser or terminal.");
}

export function uiPreference(record?: Pick<RecordReader, "setting">): Ui {
  return record?.setting("global", UI_KEY) === "terminal" ? "terminal" : "browser";
}

export const settings = {
  [UI_KEY]: {
    project: false, usage: "browser|terminal",
    parse: parseUi, read: uiPreference,
  },
} satisfies Record<string, {
  project: boolean; usage: string;
  parse(value: unknown): string | number;
  read(reader?: Reader, scope?: string): string | number;
}>;

export type SettingsKey = keyof typeof settings;
export type SettingValue<K extends SettingsKey> = ReturnType<(typeof settings)[K]["parse"]>;

export function isSettingsKey(key: string): key is SettingsKey {
  return Object.hasOwn(settings, key);
}

export function settingsHelp(): string {
  return Object.entries(settings).map(([key, { usage, project }]) =>
    `  ${key} ${usage}${project ? " --project" : ""}`).join("\n");
}

/** A single SQLite statement leaves every other settings row intact. */
export function writeSetting(db: RecordWriter["db"], scope: string, key: string, value: string): void {
  db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
    .run(scope, key, value);
}
