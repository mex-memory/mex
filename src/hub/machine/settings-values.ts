import type { MachineSettingsApplyRequestSchema, MachineSettingsSchema } from "@mex/hub-contracts/machine";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import type { z } from "zod";
import { checkoutOn } from "../../controls/index.js";
import { readGlobalConfig, readTelemetryPreference } from "../../global-config.js";
import type { CheckoutRow, RecordReader } from "../../record/index.js";
import { TELEMETRY_NOTICE_VERSION, telemetryEnabled } from "../../telemetry/policy.js";
import { AGENT_MEMORY_KEY, agentMemoryPreference, backgroundPreference, DEFAULT_HINT_EXPIRY_MONTHS, HINT_EXPIRY_KEY, hintExpiryMonths,
  MODEL_CAP_KEY, modelCapPercent, WEEKLY_REFRESH_KEY, weeklyRefreshPreference } from "../../settings/values.js";
import { machineTime } from "./machine-projects.js";

export type MachineSettings = z.infer<typeof MachineSettingsSchema>;
export type SettingsApply = z.infer<typeof MachineSettingsApplyRequestSchema>;
type Source = Pick<RecordReader, "setting"> | undefined;

function revision(...fields: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function deliveryPower(reader: Source, env: NodeJS.ProcessEnv): MachineSettings["everywhere"] {
  const raw = reader?.setting("global", "enabled");
  if (env.MEX_OFF === "1") return { enabled: false, source: "environment", disabledReason: "MEX_OFF=1 turns off MEX in the terminal that started it. Open MEX from a terminal without MEX_OFF to turn it back on." };
  return { enabled: raw !== "false", source: raw === undefined ? "default" : "global", revision: revision("everywhere", raw) };
}

export function checkoutExists(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false; }
  catch { return false; }
}

export function checkoutPower(reader: Source, checkout: CheckoutRow, now: number, env: NodeJS.ProcessEnv): MachineSettings["repos"][number]["checkouts"][number] {
  const { path, project_id, state, off_until } = checkout;
  const until = machineTime(off_until);
  const power = checkoutOn(checkout, now) ? { state: "on" as const }
    : state === "off until" && until ? { state: "offUntil" as const, until } : { state: "off" as const };
  const global = deliveryPower(reader, env);
  const disabledReason = !checkoutExists(path) ? "This checkout’s folder couldn’t be found."
    : global.disabledReason ?? (!global.enabled ? "MEX is off everywhere. Turn it on to change this checkout." : undefined);
  return { path, power, source: "checkout", disabledReason,
    revision: revision("checkout", path, project_id, state, off_until, global.revision) };
}

export function captureSetting(reader: Source, repoId?: string, hasCheckout = true): MachineSettings["capture"] {
  const global = reader?.setting("global", "capture.enabled");
  const local = repoId ? reader?.setting(repoId, "capture.enabled") : undefined;
  const effective = global !== "false" && local !== "false";
  const disabledReason = repoId && !hasCheckout ? "This repo needs an existing checkout."
    : repoId && global === "false" ? "Capture is off everywhere. Turn it on to change this repo." : undefined;
  return { enabled: effective, source: (repoId && global !== "false" && local !== undefined) ? "repo" : global !== undefined ? "global" : "default",
    disabledReason, revision: revision("capture", repoId, global, local) };
}

export function sharingSetting(reader: Source, repoId: string, hasCheckout: boolean): MachineSettings["repos"][number]["sharing"] {
  const raw = reader?.setting(repoId, "learning.sharing");
  return { mode: raw === "manual" ? "manual" : "automatic", source: raw === undefined ? "default" : "repo",
    disabledReason: !hasCheckout ? "This repo needs an existing checkout." : undefined, revision: revision("sharing", repoId, raw) };
}

export function telemetrySetting(home: string, env: NodeJS.ProcessEnv, writable: boolean): MachineSettings["telemetry"] {
  const preference = readTelemetryPreference(home);
  const { enabled, reason } = telemetryEnabled({ home, env });
  const disabledReason = reason === "config_unavailable" || preference === "unavailable" ? "The telemetry preference couldn’t be read. Check mex telemetry status."
    : reason === "dev" ? "Telemetry is off in the MEX development checkout."
    : reason && reason !== "config" ? "Telemetry is off because " + reason + " is set."
    : !writable ? "Use mex telemetry on or mex telemetry off in the terminal for this MEX home." : undefined;
  const config = readGlobalConfig(home);
  const source = disabledReason && reason !== "config" ? reason === "dev" ? "policy" : ["DO_NOT_TRACK", "MEX_TELEMETRY", "MEX_OFFLINE"].includes(reason ?? "") ? "environment" : "global"
    : preference === "off" || config.telemetry === "on" ? "global" : "default";
  const explanation = enabled && config.telemetryNoticeVersion !== TELEMETRY_NOTICE_VERSION
    ? "Sending begins after MEX shows its telemetry notice in the terminal." : undefined;
  return { enabled, source, disabledReason, explanation, revision: revision("telemetry", preference) };
}

type Toggle = MachineSettings["capture"];
type Repo = MachineSettings["repos"][number];

/** MEX in a repo: on while any of its checkouts is on. The switch changes every checkout. */
export function repoPower(reader: Source, checkouts: Repo["checkouts"], env: NodeJS.ProcessEnv): Toggle {
  const global = deliveryPower(reader, env);
  const present = checkouts.filter(checkout => checkoutExists(checkout.path));
  const disabledReason = !present.length ? "This repo’s folder couldn’t be found." : global.disabledReason
    ?? (!global.enabled ? "MEX is off on this computer. Run mex on --all in a terminal to turn it back on." : undefined);
  return { enabled: global.enabled && checkouts.some(checkout => checkout.power.state === "on"), source: "checkout", disabledReason,
    revision: revision("repoPower", checkouts.map(checkout => [checkout.path, checkout.revision]).sort(), global.revision) };
}

export function alwaysOnSetting(reader: Source, repoId: string, hasCheckout: boolean): Toggle {
  const raw = reader?.setting(repoId, "learning.alwaysOn");
  return { enabled: raw === "true", source: raw === undefined ? "default" : "repo",
    disabledReason: hasCheckout ? undefined : "This repo needs an existing checkout.", revision: revision("alwaysOn", repoId, raw) };
}

export function weeklyRefreshSetting(reader: Source, repoId: string, hasCheckout: boolean): Toggle {
  const raw = reader?.setting(repoId, WEEKLY_REFRESH_KEY);
  return { enabled: weeklyRefreshPreference(reader, repoId) === "on", source: raw === undefined ? "default" : "repo",
    disabledReason: hasCheckout ? undefined : "This repo needs an existing checkout.", revision: revision("weekly", repoId, raw) };
}

export function deepAgentSetting(reader: Source, repoId: string, hasCheckout: boolean): Repo["deepAgent"] {
  const local = reader?.setting(repoId, "learning.agent"), global = reader?.setting("global", "learning.agent");
  const value = local ?? global;
  return { agent: value === "claude-code" || value === "codex" ? value : null, source: local !== undefined ? "repo" : global !== undefined ? "global" : "default",
    disabledReason: hasCheckout ? undefined : "This repo needs an existing checkout.", revision: revision("deepAgent", repoId, local, global) };
}

export function generalSettings(reader: Source): MachineSettings["general"] {
  const cap = reader?.setting("global", MODEL_CAP_KEY), background = reader?.setting("background", "enabled");
  const typing = reader?.setting("global", "learning.statements");
  return {
    aiLimit: { percent: modelCapPercent(reader) as 1 | 3 | 5 | 10, source: cap === undefined ? "default" : "global", revision: revision("aiLimit", cap) },
    background: { enabled: backgroundPreference(reader) === "on", source: background === undefined ? "default" : "global", revision: revision("background", background) },
    learnFromTyping: { enabled: typing === "on", source: typing === undefined ? "default" : "global", revision: revision("typing", typing) },
  };
}

export function privacySettings(reader: Source, sent: MachineSettings["privacy"]["sent"]): MachineSettings["privacy"] {
  const memory = reader?.setting("global", AGENT_MEMORY_KEY), expiry = reader?.setting("global", HINT_EXPIRY_KEY);
  let months = DEFAULT_HINT_EXPIRY_MONTHS;
  try { months = hintExpiryMonths(reader); } catch { /* A broken saved value shows the default; saving replaces it. */ }
  return {
    agentMemory: { enabled: agentMemoryPreference(reader) === "on", source: memory === undefined ? "default" : "global", revision: revision("memory", memory) },
    hintExpiry: { months, source: expiry === undefined ? "default" : "global", revision: revision("expiry", expiry) },
    sent,
  };
}
