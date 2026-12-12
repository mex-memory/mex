import { lstatSync, opendirSync } from "node:fs";
import { dirname, join } from "node:path";
import { openHooksReadOnly, type RecordReader } from "../record/index.js";
import type { LocationOptions, RecordLocation } from "../record/location.js";
import { HOOK_DAY_MS } from "../record/hook-errors.js";
import { installPath, samePath } from "./files.js";
import { errorCode, type GuardAgent } from "./hook-policy.js";

export const HOOK_SESSION_GRACE_MS = 45_000;
const MAX_ENTRIES = 4096;
const MAX_RECENT_SESSIONS = 256;
const UUID = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const CLAUDE_LOG = new RegExp(`^(${UUID})\\.jsonl$`, "iu");
const CODEX_LOG = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${UUID})\\.jsonl$`, "iu");

function metadata(path: string) {
  try { return lstatSync(path); }
  catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
}

/** No transcript reads. Sample the session filenames and modification times for this agent home. */
function changedSessions(agent: GuardAgent, settingsPath: string, from: number, now: number): Map<string, number> {
  const root = join(dirname(settingsPath), agent === "claude-code" ? "projects" : "sessions");
  const changed = new Map<string, number>();
  let remaining = MAX_ENTRIES;
  const deadline = performance.now() + 100;
  const matcher = agent === "claude-code" ? CLAUDE_LOG : CODEX_LOG;
  const scan = (directory: string, scanProjects = false) => {
    const stat = metadata(directory);
    if (!stat || !stat.isDirectory()) return;
    if (!samePath(installPath(join(directory, "placeholder")), join(directory, "placeholder"))) throw new Error("Redirected agent session folder.");
    const dir = opendirSync(directory);
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (remaining-- === 0 || performance.now() > deadline) throw new Error("Agent session inspection reached its work limit.");
        const path = join(directory, entry.name);
        if (scanProjects && entry.isDirectory()) scan(path);
        if (!entry.isFile()) continue;
        const session = matcher.exec(entry.name)?.[1];
        if (!session) continue;
        const info = metadata(path);
        if (info?.isFile() && info.mtimeMs > from && info.mtimeMs <= now) {
          changed.set(session, Math.max(changed.get(session) ?? 0, info.mtimeMs));
          if (changed.size > MAX_RECENT_SESSIONS) throw new Error("Too many recently changed sessions.");
        }
      }
    } finally { dir.closeSync(); }
  };
  scan(root, agent === "claude-code");
  if (agent === "codex") {
    // Rollouts are partitioned by date. Include the adjacent day for timezone differences.
    const folders = new Set<string>();
    for (let at = Math.max(from, now - HOOK_DAY_MS) - HOOK_DAY_MS; at <= now + HOOK_DAY_MS; at += HOOK_DAY_MS) {
      const date = new Date(at);
      const iso = date.toISOString().slice(0, 10);
      const local = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, "0")).join("-");
      for (const day of [iso, local]) folders.add(join(root, ...day.split("-")));
    }
    for (const directory of folders) scan(directory);
  }
  return changed;
}

export type HookSilence = { state: "healthy" | "quiet" | "unknown" } | { state: "stopped" | "pending"; at: number };

/** A heartbeat in either native store suffices. Incomplete reads cannot prove silence. */
export function checkHookSilence(location: RecordLocation, options: LocationOptions, agent: GuardAgent, settingsPath: string,
  from: number, now: number, pendingAt?: number): HookSilence {
  let reader: RecordReader | undefined;
  try {
    const sessions = changedSessions(agent, settingsPath, from, now);
    if (!sessions.size) return { state: "quiet" };
    const folder = join(location.home, "heartbeats", agent);
    let lastEligible = 0;
    let lastActivity = 0;
    if (!samePath(installPath(join(folder, "placeholder")), join(folder, "placeholder"))) return { state: "unknown" };
    const hooks = metadata(location.hooks);
    if (hooks && (!hooks.isFile() || hooks.nlink !== 1)) return { state: "unknown" };
    reader = hooks ? openHooksReadOnly({ ...options, home: location.home }) : undefined;
    if (hooks && (!reader || reader.diagnostic)) return { state: "unknown" };
    for (const [session, modifiedAt] of sessions) {
      const beat = metadata(join(folder, session));
      if (beat && !beat.isFile()) return { state: "unknown" };
      const row = reader?.get<{ last_seen_at: string }>("SELECT last_seen_at FROM sessions WHERE session_id=? AND agent=?", session, agent);
      const times = [beat?.mtimeMs ?? 0, Date.parse(row?.last_seen_at ?? "")];
      if (times.some(at => at > from && at <= now)) return { state: "healthy" };
      lastActivity = Math.max(lastActivity, modifiedAt);
      if (modifiedAt <= now - HOOK_SESSION_GRACE_MS) lastEligible = Math.max(lastEligible, modifiedAt);
    }
    if (lastEligible) return { state: "stopped", at: lastEligible };
    // An ongoing session can update its mtime ahead of the grace cutoff on
    // every scan. The previous observation already gave it time to fire a hook.
    if (pendingAt !== undefined && pendingAt <= now - HOOK_SESSION_GRACE_MS) return { state: "stopped", at: pendingAt };
    return { state: "pending", at: lastActivity };
  } catch { return { state: "unknown" }; }
  finally { reader?.close(); }
}
