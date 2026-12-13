import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { mexHomeDir } from "../../global-config.js";
import { AGENT_NAMES } from "../../install/index.js";
import { recordedHintCounts, recordedHintExpiry } from "../../knowledge/hints.js";
import { WeeklySchedule, WEEKLY_SCHEDULE_KEY } from "../../learn-deeper/weekly-schedule.js";
import { readModelUse } from "../../model-runner/model-use.js";
import { openRecordReadOnly, type RecordReader } from "../../record/index.js";
import { backgroundSettings, leaseLive } from "../../record/background.js";
import { recordLocation, type LocationOptions } from "../../record/location.js";
import { sentReports } from "../../telemetry/store.js";
import { machineProjects, machineTime, type MachineProject } from "./machine-projects.js";
import { storageSnapshot } from "./machine-storage.js";
import { boundedSetting } from "./read.js";
import { detectAgents } from "../../model-runner/agents.js";
import {
  alwaysOnSetting, captureSetting, checkoutExists, checkoutPower, deepAgentSetting, deliveryPower, generalSettings, privacySettings, repoPower,
  sharingSetting, telemetrySetting, weeklyRefreshSetting, type MachineSettings,
} from "./settings-values.js";

export interface MachineSettingsOptions extends LocationOptions {
  mode: MachineSettings["about"]["hubMode"];
  version: string;
  env?: NodeJS.ProcessEnv;
  now: () => number;
}

export function cliTelemetryHome(location: LocationOptions): boolean {
  return recordLocation({ ...location, create: false }).home === recordLocation({ home: mexHomeDir(), create: false }).home;
}

function weekly(reader: RecordReader | undefined, id: string) {
  const raw = reader && boundedSetting(reader, id, WEEKLY_SCHEDULE_KEY, 64 << 10);
  if (!raw) return { weekly: null, weeklyUnavailable: !!reader?.get("SELECT 1 FROM settings WHERE scope=? AND key=?", id, WEEKLY_SCHEDULE_KEY) };
  try {
    const nextRunAt = machineTime(WeeklySchedule.parse(JSON.parse(raw)).due);
    if (nextRunAt) return { weekly: { nextRunAt } };
  } catch { /* Rows from an unreadable schedule are not treated as off. */ }
  return { weekly: null, weeklyUnavailable: true };
}

function readOutbound(reader: RecordReader | undefined): MachineSettings["outbound"] {
  if (!reader) return { telemetry: [], modelCalls: [] };
  const telemetry = sentReports(reader).reverse().map(report => ({
    id: report.uuid, at: report.timestamp, event: report.event, fields: Object.keys(report.properties).sort(),
  }));
  const modelCalls = reader.all<{ id: number; ts: string; purpose: string; agent: string; tokens: number; estimated: number }>(`
    SELECT id,ts,substr(purpose,1,512) purpose,substr(agent,1,512) agent, input+cache_read+cache_write+output tokens,estimated
    FROM model_calls WHERE kind='headless' ORDER BY ts DESC,id DESC LIMIT 100`).flatMap(row => {
    const at = machineTime(row.ts);
    if (!at || !Number.isSafeInteger(row.tokens) || row.tokens < 0) return [];
    const agent = Object.hasOwn(AGENT_NAMES, row.agent) ? AGENT_NAMES[row.agent as keyof typeof AGENT_NAMES] : row.agent;
    return [{ id: String(row.id), at, agent: agent || "Unknown", purpose: row.purpose || "Model run", tokens: row.tokens, estimated: row.estimated === 1 }];
  });
  return { telemetry, modelCalls };
}

function readHints(reader: RecordReader | undefined, projects: MachineProject[], partial: boolean): MachineSettings["hints"] {
  const counts = partial ? { active: null, confirmed: null } : recordedHintCounts(reader, projects.map(({ id }) => id));
  const repos: NonNullable<MachineSettings["hints"]["repos"]> = [];
  let invalid = false;
  for (const { id, name } of projects) {
    try { repos.push({ id, name, expiryMonths: recordedHintExpiry(reader, id).months }); }
    catch { invalid = true; }
  }
  const global = (() => { try { return recordedHintExpiry(reader); } catch { return undefined; } })();
  const expiryMonths = invalid ? null : !repos.length ? global?.months ?? null
    : repos.every(repo => repo.expiryMonths === repos[0].expiryMonths) ? repos[0].expiryMonths : null;
  return { ...counts, expiryMonths, source: repos.some(repo => repo.expiryMonths !== global?.months) ? "repo" : global?.source ?? "policy", repos };
}

function readBackground(reader: RecordReader | undefined, now: number): Pick<MachineSettings["about"], "background" | "backgroundUnavailable"> {
  const lease = reader?.get<Parameters<typeof leaseLive>[0]>("SELECT owner,pid,version,started_at,heartbeat_at,request,hub_until FROM background WHERE id=1");
  if (!lease || !leaseLive(lease, backgroundSettings(reader), now)) return { background: null };
  const startedAt = machineTime(lease.started_at);
  return startedAt && lease.version ? { background: { startedAt, version: lease.version } } : { background: null, backgroundUnavailable: true };
}

const WEEK_MS = 7 * 86_400_000;

/** What left this computer in the last 7 days, by destination, from MEX's own records. */
function readSent(reader: RecordReader | undefined, now: number): MachineSettings["privacy"]["sent"] {
  if (!reader) return { github: [], agents: [], reports: 0 };
  const since = new Date(now - WEEK_MS).toISOString();
  const name = (path: string | null) => (path ? path.replace(/[\\/]+$/u, "").split(/[\\/]/u).at(-1) : "") || "a repo";
  const calls = reader.all<{ agent: string; purpose: string; root: string | null }>(`
    SELECT substr(m.agent,1,64) agent, substr(m.purpose,1,200) purpose, p.root_path root FROM model_calls m LEFT JOIN projects p ON p.id=m.project_id
    WHERE m.kind='headless' AND m.ts>=? ORDER BY m.ts DESC LIMIT 500`, since);
  const agents = new Map<string, { purposes: Set<string>; repos: Set<string> }>();
  for (const call of calls) {
    const label = Object.hasOwn(AGENT_NAMES, call.agent) ? AGENT_NAMES[call.agent as keyof typeof AGENT_NAMES] : call.agent || "Your agent";
    const entry = agents.get(label) ?? { purposes: new Set(), repos: new Set() };
    if (entry.purposes.size < 8 && call.purpose) entry.purposes.add(call.purpose);
    if (entry.repos.size < 8 && call.root) entry.repos.add(name(call.root));
    agents.set(label, entry);
  }
  const github = reader.all<{ root: string | null }>(`SELECT DISTINCT p.root_path root FROM jobs j JOIN projects p ON p.id=j.project_id
    WHERE j.kind IN ('learn-deeper','learn-deeper-weekly') AND coalesce(j.finished_at,j.updated_at,j.created_at)>=? LIMIT 32`, since)
    .map(row => ({ repo: name(row.root) }));
  const reports = sentReports(reader).filter(report => report.timestamp >= since).length;
  return { github, reports, agents: [...agents].slice(0, 8).map(([agent, { purposes, repos }]) => ({ agent, purposes: [...purposes], repos: [...repos] })) };
}

/** Repos whose deep analysis is queued or running, which a delete or uninstall stops first. */
export function deepAnalysisRepos(reader: Pick<RecordReader, "all"> | undefined): Set<string> {
  return new Set(reader?.all<{ id: string }>(`SELECT DISTINCT project_id id FROM jobs WHERE kind IN ('learn-deeper','learn-deeper-weekly')
    AND state IN ('queued','running','waiting') AND project_id IS NOT NULL LIMIT 256`).map(row => row.id) ?? []);
}

function deepAgentChoices(env: NodeJS.ProcessEnv): MachineSettings["deepAgents"] {
  let found: ReturnType<typeof detectAgents> = [];
  try { found = detectAgents({ env, includeSessions: false }); } catch { /* Unknown agents show as not installed. */ }
  return (["claude-code", "codex"] as const).map(id => {
    const name = id === "codex" ? "Codex" : "Claude Code";
    return found.find(agent => agent.id === id)?.cli ? { id, name } : { id, name, reason: `Install ${name} to use it here.` };
  });
}

export async function takeSettingsSnapshot(options: MachineSettingsOptions, signal: AbortSignal) {
  const location = recordLocation({ ...options, create: false });
  const env = options.env ?? process.env;
  const now = options.now();
  const reader = openRecordReadOnly(options);
  let readouts;
  let scope;
  try {
    if (reader?.diagnostic) throw new Error(reader.diagnostic);
    scope = machineProjects(reader);
    const repos: MachineSettings["repos"] = [];
    for (const { id, name, checkouts } of scope.projects) {
      await setImmediate(undefined, { signal });
      const hasCheckout = checkouts.some(({ path }) => checkoutExists(path));
      const powers = checkouts.map(checkout => checkoutPower(reader, checkout, now, env));
      repos.push({ id, name, checkouts: powers,
        capture: captureSetting(reader, id, hasCheckout), sharing: sharingSetting(reader, id, hasCheckout), ...weekly(reader, id),
        power: repoPower(reader, powers, env), alwaysOn: alwaysOnSetting(reader, id, hasCheckout),
        weeklyRefresh: weeklyRefreshSetting(reader, id, hasCheckout), deepAgent: deepAgentSetting(reader, id, hasCheckout) });
    }
    readouts = {
      repos, everywhere: deliveryPower(reader, env), capture: captureSetting(reader), ai: readModelUse(reader, now),
      outbound: readOutbound(reader), hints: readHints(reader, scope.projects, scope.partial), background: readBackground(reader, now),
      general: generalSettings(reader), privacy: privacySettings(reader, readSent(reader, now)),
      deepRunning: deepAnalysisRepos(reader),
    };
  } finally { reader?.close(); }
  const { background, deepRunning, ...values } = readouts;
  const settings: MachineSettings = {
    ...values,
    browser: {
      signOut: { source: "default" },
      signOutEverywhere: { source: "default" },
    },
    telemetry: telemetrySetting(location.home, env, cliTelemetryHome(options)),
    storage: await storageSnapshot(location, scope.projects, scope.partial, signal, deepRunning),
    deepAgents: deepAgentChoices(env),
    about: { homePath: location.home, hubMode: options.mode, version: options.version, ...background },
  };
  return { settings, issue: scope.partial ? "Some repos or checkouts were omitted because the reading limit was reached." : undefined };
}

const WATCHED_KEYS = ["enabled", "capture.enabled", "learning.sharing", "learning.weekly", "learning.alwaysOn", "learning.agent",
  "learning.statements", "model.capPercent", "knowledge.agent_memory", "knowledge.hint_expiry_months", "repo.removed"];

/**
 * One cheap read of everything Settings shows that a terminal command can change:
 * the settings rows, the checkout switches and the telemetry preference file.
 */
export function settingsFingerprint(location: LocationOptions): string {
  const hash = createHash("sha256");
  const reader = openRecordReadOnly(location);
  try {
    if (reader && !reader.diagnostic) {
      const marks = WATCHED_KEYS.map(() => "?").join(",");
      for (const row of reader.all<{ scope: string; key: string; value: string }>(
        `SELECT scope,key,substr(value,1,256) value FROM settings WHERE key IN (${marks}) ORDER BY scope,key LIMIT 4096`, ...WATCHED_KEYS)) {
        hash.update(row.scope + "\u001f" + row.key + "\u001f" + row.value + "\u001e");
      }
      for (const row of reader.all<{ path: string; state: string; off_until: string | null }>("SELECT path,state,off_until FROM checkouts ORDER BY path LIMIT 4096")) {
        hash.update(row.path + "\u001f" + row.state + "\u001f" + (row.off_until ?? "") + "\u001e");
      }
    }
  } finally { reader?.close(); }
  const config = lstatSync(join(recordLocation({ ...location, create: false }).home, "config.json"), { throwIfNoEntry: false });
  hash.update(config ? `${config.mtimeMs}:${config.size}` : "none");
  return hash.digest("hex");
}
