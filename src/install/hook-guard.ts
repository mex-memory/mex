import { createHash } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { z } from "zod";
import { openRecord, openRecordReadOnly, type RecordWriter } from "../record/index.js";
import { backgroundUninstalled } from "../record/background-stop.js";
import { HOOK_DAY_MS, HOOK_ERROR_CODES, hookErrorEscalations, readHookErrors } from "../record/hook-errors.js";
import { withContainedArtifactLock } from "../team/artifacts/filesystem.js";
import { assertUntracked, samePath, snapshotBytes, type Snapshot } from "./files.js";
import { configuredHookPath, diagnoseAgentHooks, GUARDED_AGENTS, GUARD_NAMES, inspectAgentHooks, inspectionProblem, LAST_HOOK_INSTALL,
  type HookCause, type HookDiagnosis, type HookDiagnosisOptions, type HookInspection, type HookInstallEvidence } from "./hook-diagnosis.js";
import { readPowerShellPolicy, type GuardAgent } from "./hook-policy.js";
import { editSettingsDocument } from "./settings-document.js";
import { object } from "./settings.js";
import { replaceHookSettings } from "./settings-write.js";
import { checkHookSilence, HOOK_SESSION_GRACE_MS } from "./hook-silence.js";

export const HOOK_GUARD_PERIOD_MS = 3 * 60_000;
const SCOPE = "hook-guard";
const agentName = z.enum(GUARDED_AGENTS);
const activity = z.object({
  id: z.string(), agent: agentName, at: z.string(), kind: z.literal("hooks-restored"), cause: z.literal("settings-rewritten"),
  events: z.array(z.string()).max(12), message: z.string(),
});
const need = z.object({
  id: z.string(), agent: agentName, at: z.string(), code: z.string(), message: z.string(), path: z.string().optional(),
  line: z.number().int().positive().optional(), errorCode: z.string().optional(),
  actions: z.array(z.enum(["put-back", "leave-off", "repair", "copy-bug-report"])).max(2),
});
const intent = z.object({ at: z.number(), digest: z.string(), events: z.array(z.string()).max(12) });
const stateSchema = z.object({
  version: z.literal(1), installId: z.number(), configuredPath: z.string().optional(), lastRestore: z.number().optional(),
  pending: intent.optional(), leftOff: z.boolean().optional(), hold: z.boolean().optional(), blocked: z.string().optional(),
  activity: z.array(activity).max(32), needsYou: z.array(need).max(16),
  checkedSessionsAt: z.number().optional(), scannedThrough: z.number().optional(), pendingActivityAt: z.number().optional(), silentSince: z.number().optional(),
  powershell: z.object({ at: z.number(), value: z.object({
    script: z.string().max(4096).optional(), policy: z.string().max(64).optional(), signature: z.string().max(64).optional(),
    remote: z.boolean().optional(), managed: z.boolean().optional(),
  }).optional() }).optional(),
});
type GuardState = z.infer<typeof stateSchema>;
export type HookGuardActivity = z.infer<typeof activity>;
export type HookGuardNeed = z.infer<typeof need>;
export interface HookGuardRecords { activity: HookGuardActivity[]; needsYou: HookGuardNeed[]; }
export interface HookGuardOptions extends HookDiagnosisOptions {
  now?: number;
  trigger?: "command" | "dashboard" | "background";
  /** Set for a pre-action check before a command that may turn MEX off. */
  observeOnly?: boolean;
}

function saved(value: string | undefined): GuardState | undefined {
  if (!value) return;
  if (value.length > 128 * 1024) throw new Error("The hook guard record exceeds its bound.");
  return stateSchema.parse(JSON.parse(value));
}

type GuardRecord = Pick<RecordWriter, "setting">;
function disabled(record: GuardRecord, options: HookGuardOptions): boolean {
  return (options.env ?? process.env).MEX_OFF === "1" || record.setting("global", "enabled") === "false" || backgroundUninstalled(record);
}

function lastInstall(writer: RecordWriter, agent: GuardAgent): HookInstallEvidence | undefined {
  return writer.db.prepare(LAST_HOOK_INSTALL).get(agent) as HookInstallEvidence | undefined;
}

function evidenceDigest(snapshot: Snapshot): string {
  return createHash("sha256").update(snapshot.data ?? "absent").digest("hex");
}

function makeNeed(agent: GuardAgent, state: GuardState, now: number, fields: Omit<HookGuardNeed, "agent" | "id" | "at">): HookGuardNeed {
  const previous = state.needsYou.find(item => item.code === fields.code && item.path === fields.path && item.errorCode === fields.errorCode);
  return { id: previous?.id ?? `${agent}:${fields.errorCode ?? fields.code}:${now}`, agent,
    at: previous?.at ?? new Date(now).toISOString(), ...fields };
}

function configNeed(agent: GuardAgent, state: GuardState, now: number, cause: HookCause): HookGuardNeed {
  const actions: HookGuardNeed["actions"] = ["not-installed", "settings-home-moved", "command-unavailable", "hooks-edited"].includes(cause.code)
    ? ["repair"] : [];
  return makeNeed(agent, state, now, { ...cause, actions });
}

function commitActivity(agent: GuardAgent, state: GuardState, completed: NonNullable<GuardState["pending"]>): void {
  state.lastRestore = completed.at;
  delete state.silentSince;
  delete state.checkedSessionsAt;
  delete state.pendingActivityAt;
  const id = `${agent}:restore:${completed.at}`;
  const restored: HookGuardActivity = {
    id, at: new Date(completed.at).toISOString(), agent, kind: "hooks-restored", cause: "settings-rewritten",
    events: completed.events, message: `MEX put back ${GUARD_NAMES[agent]}'s hooks after its settings changed.`,
  };
  if (!state.activity.some(item => item.id === id)) state.activity = [...state.activity, restored].slice(-32);
  delete state.pending;
}

/** A daemon keeps the most recently observed CLI/dashboard config path across watch and poll passes. */
function effectiveOptions(agent: GuardAgent, options: HookGuardOptions, state: GuardState): HookGuardOptions {
  if (options.trigger !== "background" || !state.configuredPath || !isAbsolute(state.configuredPath)) return options;
  return { ...options, env: { ...(options.env ?? process.env),
    [agent === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]: dirname(state.configuredPath) } };
}

function restore(writer: RecordWriter, agent: GuardAgent, options: HookGuardOptions, state: GuardState,
  observation: HookInspection, store: () => void): HookGuardNeed | undefined {
  const { diagnosis, settings, snapshot, missingGroups } = observation;
  const path = diagnosis.settingsPath;
  if (!snapshot || !settings || !missingGroups.length) return;
  let published = false;
  try {
    assertUntracked(path);
    const hooks = object(settings.hooks) ? settings.hooks : {};
    settings.hooks = hooks;
    for (const { event, definition } of missingGroups) {
      const existing = Array.isArray(hooks[event]) ? hooks[event] as unknown[] : [];
      hooks[event] = [...existing, definition];
    }
    const after = { ...snapshot, data: editSettingsDocument(snapshotBytes(snapshot), settings).toString("base64") };
    const pending = { at: options.now ?? Date.now(), digest: evidenceDigest(after), events: missingGroups.map(group => group.event) };
    state.pending = pending;
    store();
    // Serialize against the global off switch. Install/uninstall share the outer file lock.
    writer.db.exec("BEGIN IMMEDIATE");
    try {
      if (!disabled(writer, options)) {
        replaceHookSettings(writer.location.home, path, snapshot, after);
        published = true;
        commitActivity(agent, state, pending);
        delete state.hold;
        delete state.blocked;
      }
      delete state.pending;
      store();
      writer.db.exec("COMMIT");
    } catch (error) {
      writer.db.exec("ROLLBACK");
      throw error;
    }
  } catch (error) {
    // If the write went through but the receipt failed, leave its durable pending
    // intent for the next check to settle using the settings digest.
    if (published) throw error;
    delete state.pending;
    state.blocked = evidenceDigest(snapshot);
    return configNeed(agent, state, options.now ?? Date.now(), inspectionProblem(error, path));
  }
}

function healthNeeds(writer: RecordWriter, agent: GuardAgent, options: HookGuardOptions, now: number,
  state: GuardState, install: HookInstallEvidence, observation: HookInspection): HookGuardNeed[] {
  if (options.trigger === "command" || options.observeOnly) return state.needsYou.filter(item => item.code === "hooks-stopped" || item.code === "hook-error");
  const { diagnosis } = observation;
  if (diagnosis.inPlace && !diagnosis.cause && now - (state.checkedSessionsAt ?? -Infinity) >= HOOK_GUARD_PERIOD_MS) {
    const unresolved = state.silentSince ?? state.pendingActivityAt;
    const from = Math.max(now - HOOK_DAY_MS, Date.parse(install.ts) || 0, state.lastRestore ?? 0,
      unresolved !== undefined ? unresolved - 1 : state.scannedThrough ?? 0);
    const signal = checkHookSilence(writer.location, options, agent, diagnosis.settingsPath, from, now, state.pendingActivityAt);
    state.checkedSessionsAt = now;
    if (signal.state !== "unknown") {
      state.scannedThrough = now - HOOK_SESSION_GRACE_MS;
      if (signal.state === "pending") state.pendingActivityAt ??= signal.at;
      else delete state.pendingActivityAt;
    }
    if (signal.state === "healthy") delete state.silentSince;
    if (signal.state === "stopped") state.silentSince ??= signal.at;
  }
  const escalations = hookErrorEscalations(readHookErrors(writer.location.directory), agent, now);
  const notices = escalations.map(({ code }) => makeNeed(agent, state, now, {
    code: "hook-error", errorCode: code, message: HOOK_ERROR_CODES.find(([key]) => key === code)?.[1] ?? "A hook problem keeps recurring.",
    actions: ["repair", "copy-bug-report"],
  }));
  if (state.silentSince !== undefined && diagnosis.inPlace && !diagnosis.cause) notices.push(makeNeed(agent, state, now, {
    code: "hooks-stopped", message: `${GUARD_NAMES[agent]} recorded session activity without a MEX hook heartbeat.`, actions: ["repair", "copy-bug-report"],
  }));
  return notices;
}

function checkAgent(writer: RecordWriter, agent: GuardAgent, options: HookGuardOptions, choice?: { id: string; action: "put-back" | "leave-off" }): boolean {
  const install = lastInstall(writer, agent);
  if (!install || disabled(writer, options)) return false;
  const now = options.now ?? Date.now();
  const input = writer.setting(SCOPE, agent);
  const previous = saved(input);
  const state: GuardState = previous?.installId === install.id ? previous
    : { version: 1, installId: install.id, activity: previous?.activity ?? [], needsYou: [] };
  const store = () => {
    const value = JSON.stringify(state);
    if (value !== input) writer.db.prepare(`INSERT INTO settings(scope,key,value) VALUES(?,?,?)
      ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`).run(SCOPE, agent, value);
  };
  const opts: HookGuardOptions = { ...effectiveOptions(agent, options, state), home: writer.location.home, now };
  // The PowerShell probe starts a process on Windows. Commands reuse a recent answer;
  // the background process and the dashboard ask again each guard period.
  const probe = options.powershell ?? readPowerShellPolicy;
  opts.powershell = (program, env) => {
    const cached = state.powershell;
    if (options.trigger === "command" && cached && now >= cached.at && now - cached.at < HOOK_DAY_MS) return cached.value;
    const value = probe(program, env);
    state.powershell = { at: now, ...(value ? { value } : {}) };
    return value;
  };
  const observation = inspectAgentHooks(agent, opts, install);
  const { diagnosis, snapshot } = observation;
  if (options.trigger !== "background" && diagnosis.settingsPath) state.configuredPath = diagnosis.settingsPath;
  const cause = diagnosis.cause;
  if (state.pending) {
    if (snapshot && evidenceDigest(snapshot) === state.pending.digest) {
      commitActivity(agent, state, state.pending);
      delete state.hold;
      delete state.blocked;
    } else if (cause?.code === "settings-rewritten") {
      // An interrupted restore may already have run. Ask before another write.
      state.hold = true;
      delete state.pending;
    }
  }
  const removedAt = observation.modifiedAt !== undefined && observation.modifiedAt >= (state.lastRestore ?? 0)
    ? Math.min(observation.modifiedAt, now) : now;
  const recentRestore = state.lastRestore !== undefined && removedAt - state.lastRestore < HOOK_DAY_MS;
  let question: HookGuardNeed | undefined;
  const asked = state.needsYou.find(item => item.code === "removed-again");
  if (choice && (!asked || choice.id !== asked.id || cause?.code !== "settings-rewritten" || state.leftOff)) return false;
  if (diagnosis.inPlace) delete state.blocked;
  if (cause?.code === "settings-rewritten" && !state.leftOff) {
    if (choice?.action === "leave-off") state.leftOff = true;
    else if (choice?.action === "put-back" && !options.observeOnly) question = restore(writer, agent, opts, state, observation, store);
    else if (state.hold || recentRestore) {
      state.hold = true;
      question = makeNeed(agent, state, now, { code: "removed-again", path: diagnosis.settingsPath,
        message: `${GUARD_NAMES[agent]}'s MEX hooks disappeared again. Put them back or leave them off?`, actions: ["put-back", "leave-off"] });
    } else if (snapshot && state.blocked === evidenceDigest(snapshot)) {
      question = state.needsYou.find(item => item.code === "settings-protected" || item.code === "settings-permission");
      if (!question && !options.observeOnly) question = restore(writer, agent, opts, state, observation, store);
    } else if (!options.observeOnly) question = restore(writer, agent, opts, state, observation, store);
  } else if (cause && !state.leftOff) {
    question = configNeed(agent, state, now, cause);
  }
  const health = state.leftOff ? [] : healthNeeds(writer, agent, opts, now, state, install, observation);
  state.needsYou = [...(question ? [question] : []), ...health];
  store();
  return !choice || question === undefined;
}

export function watchableHookPaths(writer: RecordWriter, options: HookGuardOptions): string[] {
  const paths: string[] = [];
  if (disabled(writer, options)) return paths;
  for (const agent of GUARDED_AGENTS) {
    try {
      const install = lastInstall(writer, agent);
      if (!install) continue;
      const previous = saved(writer.setting(SCOPE, agent));
      const opts = previous?.installId === install.id ? effectiveOptions(agent, options, previous) : options;
      paths.push(configuredHookPath(agent, opts));
    } catch { /* The check can still report the invalid configuration. */ }
  }
  return paths;
}

export async function runHookGuard(writer: RecordWriter, options: HookGuardOptions = {}): Promise<boolean> {
  if (disabled(writer, options) || !GUARDED_AGENTS.some(agent => lastInstall(writer, agent))) return false;
  await withContainedArtifactLock(writer.location.home, "install", ".install.lock", () => {
    for (const agent of GUARDED_AGENTS) checkAgent(writer, agent, options);
  });
  return true;
}

async function withGuardRecord<T>(options: HookGuardOptions, fallback: T, action: (writer: RecordWriter) => Promise<T>): Promise<T> {
  const reader = openRecordReadOnly(options);
  try {
    if (!reader || reader.diagnostic || disabled(reader, options)
      || !GUARDED_AGENTS.some(agent => reader.get(LAST_HOOK_INSTALL, agent))) return fallback;
  } finally { reader?.close(); }
  const writer = openRecord({ ...options, existingOnly: true });
  try { return await action(writer); }
  finally { writer.close(); }
}

/** Call on dashboard open, or from a mex command. An absent installation creates no record. */
export function checkHookGuard(options: HookGuardOptions = {}): Promise<boolean> {
  return withGuardRecord(options, false, writer => runHookGuard(writer, options));
}

/** Apply a choice only while the same repeated-removal question is current. */
export function resolveHookRestore(agent: GuardAgent, questionId: string, action: "put-back" | "leave-off",
  options: HookGuardOptions = {}): Promise<boolean> {
  return withGuardRecord(options, false, writer =>
    withContainedArtifactLock(writer.location.home, "install", ".install.lock", () =>
      checkAgent(writer, agent, options, { id: questionId, action })));
}

// A guard record can lag the user's edits by minutes. Never let yesterday's
// approval or switch warning override the check of the current profile.
const CODEX_PROFILE_WARNINGS = new Set(["codex-approval-required", "codex-hook-disabled", "codex-approval-unknown", "agent-hooks-disabled"]);

export function currentGuardRecords(options: HookDiagnosisOptions, codex?: HookDiagnosis | null) {
  const records = readHookGuardRecords(options);
  records.needsYou = records.needsYou.filter(need => {
    if (need.agent !== "codex" || !CODEX_PROFILE_WARNINGS.has(need.code)) return true;
    if (codex === undefined) {
      try { codex = diagnoseAgentHooks("codex", { ...options, powershell: () => undefined }); }
      catch { codex = null; }
    }
    return codex?.cause?.code === need.code;
  });
  return records;
}

/** Dashboard projection. Resolve choices with resolveHookRestore; ordinary reads stay read-only. */
export function readHookGuardRecords(options: HookGuardOptions = {}): HookGuardRecords {
  const reader = openRecordReadOnly(options);
  const records: HookGuardRecords = { activity: [], needsYou: [] };
  try {
    if (!reader || reader.diagnostic) return records;
    for (const agent of GUARDED_AGENTS) {
      const state = saved(reader.setting(SCOPE, agent));
      if (!state) continue;
      records.activity.push(...state.activity);
      const current = reader.get<HookInstallEvidence>(LAST_HOOK_INSTALL, agent);
      if (!disabled(reader, options) && current?.id === state.installId) records.needsYou.push(...state.needsYou);
    }
    records.activity.sort((a, b) => b.at.localeCompare(a.at));
    records.needsYou.sort((a, b) => b.at.localeCompare(a.at));
    return records;
  } finally { reader?.close(); }
}
