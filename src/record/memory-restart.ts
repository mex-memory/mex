/**
 * A worker that stops because it is using too much memory can start the next one.
 * Restarts that happen at once, or that finish no batch, are counted so a tight
 * loop cannot keep replacing itself.
 */

export const MEMORY_RESTART_LIMIT = 3;
export const MEMORY_RESTART_SOON_MS = 60_000;
export const MEMORY_RESTART_WINDOW_MS = 10 * 60_000;
export const MEMORY_RESTART_KEY = "memory_restarts";
/** Queued jobs and the live view use this sentence. `mex jobs` adds a short prefix. */
export const MEMORY_HOLD_REASON = "Out of memory, and restarting did not help. Work stays queued. Run `mex jobs run` to continue.";

export interface MemoryRestartState {
  count: number;
  since: number;
  hold: boolean;
}

export function encodeMemoryRestart(state: MemoryRestartState): string {
  return JSON.stringify({
    count: state.count,
    since: new Date(state.since).toISOString(),
    ...(state.hold ? { hold: true } : {}),
  });
}

export function decodeMemoryRestart(raw: string | undefined, now: number): MemoryRestartState {
  let parsed: { count?: unknown; since?: unknown; hold?: unknown } | undefined;
  try { parsed = raw ? JSON.parse(raw) as { count?: unknown; since?: unknown; hold?: unknown } : undefined; }
  catch { parsed = undefined; }
  const since = typeof parsed?.since === "string" ? Date.parse(parsed.since) : NaN;
  const count = typeof parsed?.count === "number" && Number.isInteger(parsed.count) && parsed.count >= 0 && parsed.count <= 100
    ? parsed.count : 0;
  if (!parsed || !Number.isFinite(since)) return { count: 0, since: now, hold: false };
  const expired = now - since > MEMORY_RESTART_WINDOW_MS;
  return { count: expired ? 0 : count, since: expired ? now : since, hold: parsed.hold === true };
}

export interface MemoryRestartInput {
  now: number;
  startedAt: number;
  progressed: boolean;
  pending: boolean;
}

/**
 * `spawn` starts the next worker. `held` means this stop is the one that gives up.
 * A run that finished a batch and lived past the short window is not one of the
 * counted restarts: it made progress, so the next process should take the job.
 */
export function nextMemoryRestart(previous: MemoryRestartState, input: MemoryRestartInput): { state: MemoryRestartState; spawn: boolean; held: boolean } {
  if (!input.pending) return { state: previous, spawn: false, held: false };
  let count = previous.count;
  let since = previous.since;
  if (input.now - since > MEMORY_RESTART_WINDOW_MS) { count = 0; since = input.now; }
  const soon = input.now - input.startedAt < MEMORY_RESTART_SOON_MS;
  const rapid = soon || !input.progressed;
  if (!rapid) return { state: { count: 0, since: input.now, hold: false }, spawn: true, held: false };
  if (count >= MEMORY_RESTART_LIMIT) return { state: { count, since, hold: true }, spawn: false, held: true };
  return { state: { count: count + 1, since, hold: false }, spawn: true, held: false };
}
