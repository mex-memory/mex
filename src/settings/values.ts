import type { RecordReader, RecordWriter } from "../record/index.js";
import { DEFAULT_CAP_BASIS_POINTS } from "../model-runner/budget-policy.js";

type Reader = Pick<RecordReader, "setting">;

export const UI_KEY = "ui";
export const MODEL_CAP_KEY = "model.capPercent";
export type Ui = "browser" | "terminal";

export function parseUi(value: unknown): Ui {
  if (value === "browser" || value === "terminal") return value;
  throw new Error("Choose browser or terminal.");
}

export function uiPreference(record?: Pick<RecordReader, "setting">): Ui {
  return record?.setting("global", UI_KEY) === "terminal" ? "terminal" : "browser";
}

const CAP_OPTIONS = [1, 3, 5, 10] as const;
function capOption(value: unknown): number | undefined {
  return CAP_OPTIONS.find(percent => value === percent || value === String(percent));
}

function parseModelCap(value: unknown): number {
  const percent = capOption(value);
  if (percent !== undefined) return percent;
  throw new Error("Choose 1, 3, 5 or 10 percent.");
}

export function modelCapPercent(record?: Reader): number {
  return capOption(record?.setting("global", MODEL_CAP_KEY)) ?? DEFAULT_CAP_BASIS_POINTS / 100;
}

export const settings = {
  [UI_KEY]: {
    project: false, usage: "browser|terminal",
    parse: parseUi, read: uiPreference,
  },
  [MODEL_CAP_KEY]: {
    project: false, usage: "1|3|5|10",
    parse: parseModelCap, read: modelCapPercent,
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
