import type { RecordReader, RecordWriter } from "../record/index.js";
import { DEFAULT_CAP_BASIS_POINTS } from "../model-runner/budget-policy.js";

type Reader = Pick<RecordReader, "setting">;

export const UI_KEY = "ui";
export const MODEL_CAP_KEY = "model.capPercent";
export const BACKGROUND_KEY = "background.enabled";
export const WEEKLY_REFRESH_KEY = "learning.weekly";
export const HINT_EXPIRY_KEY = "knowledge.hint_expiry_months";
export const DEFAULT_HINT_EXPIRY_MONTHS = 6;
/** Whether MEX reads Claude Code's and Codex's own memory files into hints. */
export const AGENT_MEMORY_KEY = "knowledge.agent_memory";
export type Ui = "browser" | "terminal";
// Bare `mex` opens the dashboard unless the person chose the terminal (`mex config set ui terminal`).
const DEFAULT_UI: Ui = "browser";

export function parseUi(value: unknown): Ui {
  if (value === "browser" || value === "terminal") return value;
  throw new Error("Choose browser or terminal.");
}

export function uiPreference(record?: Reader): Ui {
  const value = record?.setting("global", UI_KEY);
  return value === "browser" || value === "terminal" ? value : DEFAULT_UI;
}

export const CAP_OPTIONS = [1, 3, 5, 10] as const;
function capOption(value: unknown): number | undefined {
  return CAP_OPTIONS.find(percent => value === percent || value === String(percent));
}

export function parseModelCap(value: unknown): number {
  const percent = capOption(value);
  if (percent !== undefined) return percent;
  throw new Error("Choose 1, 3, 5 or 10 percent.");
}

export function modelCapPercent(record?: Reader): number {
  return capOption(record?.setting("global", MODEL_CAP_KEY)) ?? DEFAULT_CAP_BASIS_POINTS / 100;
}

type Switch = "on" | "off";
function parseSwitch(value: unknown): Switch {
  if (value === "on" || value === "off") return value;
  throw new Error("Choose on or off.");
}

export function backgroundPreference(record?: Reader): Switch {
  return record?.setting("background", "enabled") === "false" ? "off" : "on";
}

export function weeklyRefreshPreference(record?: Reader, project?: string): Switch {
  return project !== undefined && record?.setting(project, WEEKLY_REFRESH_KEY) === "off" ? "off" : "on";
}

export function agentMemoryPreference(record?: Reader): Switch {
  return record?.setting("global", AGENT_MEMORY_KEY) === "off" ? "off" : "on";
}

export function parseHintExpiryMonths(value: unknown): number {
  const months = typeof value === "string" && /^\d{1,3}$/u.test(value) ? Number(value) : value;
  if (typeof months === "number" && Number.isInteger(months) && months >= 1 && months <= 120) return months;
  throw new Error("Choose a whole number between 1 and 120 months.");
}

/** Older hints refresh commands saved a repository lifetime. Keep it until a machine choice is saved. */
export function hintExpiryMonths(record?: Reader, project?: string): number {
  const raw = record?.setting("global", HINT_EXPIRY_KEY)
    ?? (project === undefined ? undefined : record?.setting(project, HINT_EXPIRY_KEY));
  return raw === undefined ? DEFAULT_HINT_EXPIRY_MONTHS : parseHintExpiryMonths(raw);
}

export interface SettingDefinition {
  scope: "global" | "background" | "project";
  usage: string;
  parse(value: unknown): Ui | Switch | number;
  read(reader?: Reader, scope?: string): Ui | Switch | number;
  storage?: { key: string; encode(value: string | number): string };
}

export const settings = {
  [UI_KEY]: {
    scope: "global", usage: "browser|terminal",
    parse: parseUi, read: uiPreference,
  },
  [MODEL_CAP_KEY]: {
    scope: "global", usage: "1|3|5|10",
    parse: parseModelCap, read: modelCapPercent,
  },
  [BACKGROUND_KEY]: {
    scope: "background", usage: "on|off",
    parse: parseSwitch, read: backgroundPreference,
    storage: { key: "enabled", encode: value => String(value === "on") },
  },
  [WEEKLY_REFRESH_KEY]: {
    scope: "project", usage: "on|off",
    parse: parseSwitch, read: weeklyRefreshPreference,
  },
  [HINT_EXPIRY_KEY]: {
    scope: "global", usage: "1–120 months (enter a number)",
    parse: parseHintExpiryMonths, read: hintExpiryMonths,
  },
  [AGENT_MEMORY_KEY]: {
    scope: "global", usage: "on|off",
    parse: parseSwitch, read: agentMemoryPreference,
  },
} satisfies Record<string, SettingDefinition>;

export type SettingsKey = keyof typeof settings;
export type SettingValue<K extends SettingsKey> = ReturnType<(typeof settings)[K]["parse"]>;

export function isSettingsKey(key: string): key is SettingsKey {
  return Object.hasOwn(settings, key);
}

export function settingsHelp(): string {
  return Object.entries<SettingDefinition>(settings).map(([key, { usage, scope }]) =>
    `  ${key} ${usage}${scope === "project" ? " --project" : ""}`).join("\n");
}

/** A single SQLite statement leaves every other settings row intact. */
export function writeSetting(db: RecordWriter["db"], scope: string, key: string, value: string): void {
  db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
    .run(scope, key, value);
}
