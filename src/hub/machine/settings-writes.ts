import { setCaptureEnabled, setCheckoutEnabled, setGlobalEnabled, setLearningSharing } from "../../controls/index.js";
import { rebuildNative } from "../../knowledge/native.js";
import { openRecord, type CheckoutRow, type RecordWriter } from "../../record/index.js";
import { recordLocation, type LocationOptions } from "../../record/location.js";
import { waitForRecordWriter } from "../../record/writer-wait.js";
import { changeTelemetryPreference } from "../../telemetry/preference.js";
import { machinePath } from "./machine-projects.js";
import { HubRequestError } from "./security.js";
import { cliTelemetryHome } from "./settings-snapshot.js";
import { setPolicy } from "../../controls/index.js";
import { saveLearningAgent } from "../../learn-deeper/queue.js";
import { ensureBackground, queueJob } from "../../record/background.js";
import { setSetting } from "../../settings/index.js";
import { AGENT_MEMORY_KEY, BACKGROUND_KEY, HINT_EXPIRY_KEY, MODEL_CAP_KEY, parseHintExpiryMonths, parseModelCap, WEEKLY_REFRESH_KEY } from "../../settings/values.js";
import {
  alwaysOnSetting, captureSetting, checkoutExists, checkoutPower, deepAgentSetting, deliveryPower, generalSettings, privacySettings, repoPower,
  sharingSetting, telemetrySetting, weeklyRefreshSetting, type MachineSettings, type SettingsApply,
} from "./settings-values.js";

type RecordChange = Exclude<SettingsApply["change"], { type: "telemetry" }>;

function changed(): HubRequestError {
  return new HubRequestError(409, "REVISION_CONFLICT", "The setting changed", "Refresh Settings and review your change again.");
}

export function checkSetting(expected: string, current: { revision?: string; disabledReason?: string }) {
  if (current.revision !== expected) throw changed();
  if (current.disabledReason) throw new HubRequestError(409, "REVISION_CONFLICT", "This setting can’t be changed", current.disabledReason);
}

function projectCheckout(writer: RecordWriter, repo: string): string {
  if (!/^[gf]-[a-f0-9]{24}$/u.test(repo) || !writer.project(repo)) throw changed();
  const paths = writer.db.prepare("SELECT path FROM checkouts WHERE project_id=? ORDER BY path LIMIT 64").all(repo);
  const path = paths.map(row => String(row.path)).find(path => machinePath(path) && checkoutExists(path));
  if (!path) throw changed();
  return path;
}

function exactCheckout(writer: RecordWriter, path: string): CheckoutRow {
  if (!machinePath(path) || !checkoutExists(path)) throw changed();
  const row = writer.checkout(path);
  if (row?.path !== path) throw changed();
  return row;
}

/** Callers schedule the CLI’s best-effort rule file refresh outside the request. */
export function refreshCheckoutRules(location: LocationOptions, path: string): void {
  try { rebuildNative({ ...location, projectPath: path }, { force: true }); }
  catch { /* The next rebuild catches up, as after a terminal switch. */ }
}

/** A wrong value gets the same plain words as `mex config set`, and nothing is saved. */
function invalid(parse: () => unknown): void {
  try { parse(); }
  catch (error) { throw new HubRequestError(400, "INVALID_VALUE", "That value can’t be saved", (error as Error).message); }
}

const noSent: MachineSettings["privacy"]["sent"] = { github: [], agents: [], reports: 0 };

/** Changes saved through `setSetting`, the same function `mex config set` calls. */
async function applyKnownSetting(location: LocationOptions, change: RecordChange, expected: string): Promise<string[] | undefined> {
  const read = <T>(use: (reader: RecordWriter) => T) => waitForRecordWriter(location).then(writer => { try { return use(writer); } finally { writer.close(); } });
  const options = { home: location.home, cache: location.cache, isNetwork: location.isNetwork };
  switch (change.type) {
    case "aiLimit":
      invalid(() => parseModelCap(change.percent));
      await read(writer => checkSetting(expected, generalSettings(writer).aiLimit));
      setSetting(MODEL_CAP_KEY, String(change.percent), options);
      return [];
    case "background":
      await read(writer => checkSetting(expected, generalSettings(writer).background));
      setSetting(BACKGROUND_KEY, change.enabled ? "on" : "off", options);
      return [];
    case "agentMemory":
      await read(writer => checkSetting(expected, privacySettings(writer, noSent).agentMemory));
      setSetting(AGENT_MEMORY_KEY, change.enabled ? "on" : "off", options);
      return [];
    case "hintExpiry":
      invalid(() => parseHintExpiryMonths(change.months));
      await read(writer => checkSetting(expected, privacySettings(writer, noSent).hintExpiry));
      setSetting(HINT_EXPIRY_KEY, String(change.months), options);
      return [];
    case "weeklyRefresh": {
      const path = await read(writer => {
        const path = projectCheckout(writer, change.repoId);
        checkSetting(expected, weeklyRefreshSetting(writer, change.repoId, true));
        return path;
      });
      setSetting(WEEKLY_REFRESH_KEY, change.enabled ? "on" : "off", { ...options, projectPath: path });
      return [];
    }
  }
  return undefined;
}

export async function applyRecordSetting(
  location: LocationOptions, env: NodeJS.ProcessEnv, clock: () => number, change: RecordChange, expected: string,
): Promise<string[] | string | undefined> {
  const known = await applyKnownSetting(location, change, expected);
  if (known) return known;
  const writer = await waitForRecordWriter(location);
  const now = clock();
  try {
    switch (change.type) {
      case "repoPower": {
        const rows = writer.db.prepare("SELECT * FROM checkouts WHERE project_id=? ORDER BY path LIMIT 64").all(change.repoId) as unknown as CheckoutRow[];
        const paths = rows.map(row => String(row.path)).filter(path => machinePath(path) && checkoutExists(path));
        if (!paths.length) throw changed();
        checkSetting(expected, repoPower(writer, rows.map(row => checkoutPower(writer, row, now, env)), env));
        for (const path of paths) setCheckoutEnabled(writer, path, change.enabled);
        return paths;
      }
      case "alwaysOn": {
        projectCheckout(writer, change.repoId);
        setPolicy(writer, change.repoId, "learning.alwaysOn", change.enabled, () => checkSetting(expected, alwaysOnSetting(writer, change.repoId, true)));
        // As `mex config set learning.alwaysOn --project`: rewrite this repo's rule files in the background.
        for (const checkout of writer.db.prepare("SELECT path FROM checkouts WHERE project_id=?").all(change.repoId)) {
          queueJob(writer, { kind: "native-files", projectId: change.repoId, manual: true, params: { checkout: String(checkout.path), local: true } });
        }
        ensureBackground({ home: writer.location.home, env });
        return;
      }
      case "deepAgent": {
        projectCheckout(writer, change.repoId);
        writer.db.exec("BEGIN IMMEDIATE");
        try {
          checkSetting(expected, deepAgentSetting(writer, change.repoId, true));
          saveLearningAgent(writer.db, change.repoId, change.agent);
          writer.db.exec("COMMIT");
        } catch (error) { writer.db.exec("ROLLBACK"); throw error; }
        return;
      }
      case "learnFromTyping":
        setPolicy(writer, "global", "learning.statements", change.enabled ? "on" : "off",
          () => checkSetting(expected, generalSettings(writer).learnFromTyping));
        return;
      case "globalPower":
        setGlobalEnabled(writer, change.enabled, () => checkSetting(expected, deliveryPower(writer, env)));
        return;
      case "checkoutPower": {
        const { path, power } = change;
        exactCheckout(writer, path);
        const until = power.state === "offUntil" ? new Date(power.until).toISOString() : null;
        if (until && Date.parse(until) <= now) {
          throw new HubRequestError(400, "INVALID_REQUEST", "Choose a future time", "Set a future time to turn MEX back on.");
        }
        setCheckoutEnabled(writer, path, power.state === "on", until, current => {
          if (current.path !== path) throw changed();
          checkSetting(expected, checkoutPower(writer, current, now, env));
        });
        return path;
      }
      case "capture": {
        const path = change.repoId === undefined ? undefined : projectCheckout(writer, change.repoId);
        setCaptureEnabled(writer, change.enabled, path, scope => {
          if (scope !== (change.repoId ?? "global") || path && exactCheckout(writer, path).project_id !== scope) throw changed();
          checkSetting(expected, captureSetting(writer, change.repoId));
        });
        return;
      }
      case "sharing": {
        const path = projectCheckout(writer, change.repoId);
        setLearningSharing(writer, change.mode, path, scope => {
          if (scope !== change.repoId || exactCheckout(writer, path).project_id !== scope) throw changed();
          checkSetting(expected, sharingSetting(writer, scope, true));
        });
        return;
      }
    }
  } finally { writer.close(); }
}


export async function applyTelemetrySetting(location: LocationOptions, env: NodeJS.ProcessEnv, enabled: boolean, expected: string) {
  const { home } = recordLocation({ ...location, create: false });
  const writable = cliTelemetryHome(location);
  const check = () => checkSetting(expected, telemetrySetting(home, env, writable));
  check();
  (await waitForRecordWriter(location)).close();
  const { purged } = await changeTelemetryPreference(enabled, () => {
    check();
    // Fail on an already busy or newer record before changing the opt-out marker.
    const writer = openRecord({ ...location, create: false, busyTimeoutMs: 0 });
    writer.close();
  });
  return purged ? undefined : "Telemetry is off. The local queue couldn’t be cleared.";
}
