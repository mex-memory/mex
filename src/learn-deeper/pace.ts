import { setTimeout as delay } from "node:timers/promises";
import { SourceError, Stopped } from "./forge.js";

/** Authenticated GitHub reads kept in flight at once. Anonymous reads stay one at a time. */
export const AUTHENTICATED_READS = 4;
const RATE_LIMIT_TRIES = 3;

/**
 * Bound how many source reads run at once, and wait out a rate limit before trying again.
 * GitHub's secondary limits punish a burst, so a 403 or 429 pauses every queued read, not
 * only the one that was told to wait. `sleep` and `now` are injectable for tests.
 */
export function requestPace(limit: number, sleep: (ms: number) => Promise<void> = ms => delay(ms), now = () => Date.now()) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("Read pace needs a positive limit.");
  let active = 0;
  const waiting: Array<() => void> = [];
  let blockedUntil = 0;

  async function pause(ms: number, signal?: AbortSignal): Promise<void> {
    if (!(ms > 0)) return;
    if (signal?.aborted) throw new Stopped();
    let rejectAbort: (error: Stopped) => void = () => {};
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const onAbort = () => rejectAbort(new Stopped());
    signal?.addEventListener("abort", onAbort, { once: true });
    try { await Promise.race([sleep(ms), aborted]); }
    finally { signal?.removeEventListener("abort", onAbort); }
  }

  async function acquire(signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted) throw new Stopped();
      const hold = blockedUntil - now();
      if (hold > 0) { await pause(hold, signal); continue; }
      if (active < limit) { active++; return; }
      await new Promise<void>(resolve => waiting.push(resolve));
    }
  }

  function release(): void {
    active = Math.max(0, active - 1);
    waiting.shift()?.();
  }

  async function run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await acquire(signal);
    try {
      for (let attempt = 0; ; attempt++) {
        try { return await task(); }
        catch (error) {
          if (signal?.aborted) throw error instanceof Stopped ? error : new Stopped();
          if (!(error instanceof SourceError) || error.problem !== "rate-limit" || attempt + 1 >= RATE_LIMIT_TRIES) throw error;
          const until = error.retryAt ?? now() + 60_000;
          blockedUntil = Math.max(blockedUntil, until);
          await pause(blockedUntil - now(), signal);
        }
      }
    } finally { release(); }
  }

  return { run, inFlight: () => active };
}

/** Anonymous clients stay serial. A token uses the authenticated bound. */
export function readPace(anonymous: boolean, sleep?: (ms: number) => Promise<void>, now?: () => number) {
  return requestPace(anonymous ? 1 : AUTHENTICATED_READS, sleep, now);
}
