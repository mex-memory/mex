import { abortableDelay, SourceError, Stopped } from "./forge.js";

/** Authenticated GitHub reads kept in flight at once. Anonymous reads stay one at a time. */
export const AUTHENTICATED_READS = 4;
/**
 * GraphQL pages are the slow ones. Two at a time keeps a search beside one change query.
 * More than that made GitHub stop answering on a busy repository.
 */
export const HEAVY_READS = 2;
const RATE_LIMIT_TRIES = 3;
const RECOVERY_READS = 12;

/**
 * Bound how many source reads run at once, and wait out a rate limit before trying again.
 * GitHub's secondary limits punish a burst, so a 403 or 429 pauses every queued read, not
 * only the one that was told to wait. A heavy read (GraphQL) also stays within `heavyLimit`.
 * `sleep` and `now` are injectable for tests.
 */
export function requestPace(limit: number, sleep?: (ms: number) => Promise<void>, now = () => Date.now(), heavyLimit = limit,
  onLimit?: (until: number) => boolean, adaptHeavy = false) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("Read pace needs a positive limit.");
  if (!Number.isInteger(heavyLimit) || heavyLimit < 1 || heavyLimit > limit) throw new Error("Heavy reads need a positive limit within the pace.");
  let active = 0;
  let heavyActive = 0;
  const heavyCeiling = heavyLimit;
  let heavySuccesses = 0;
  const waiting: Array<() => void> = [];
  let blockedUntil = 0;

  function roomFor(heavy: boolean): boolean {
    return active < limit && (!heavy || heavyActive < heavyLimit);
  }

  async function acquire(signal?: AbortSignal, heavy = false): Promise<void> {
    for (;;) {
      if (signal?.aborted) throw new Stopped();
      const hold = blockedUntil - now();
      if (hold > 0) {
        if (onLimit && !onLimit(blockedUntil)) throw new SourceError("rate-limit", blockedUntil);
        await abortableDelay(hold, signal, sleep);
        continue;
      }
      if (roomFor(heavy)) {
        active++;
        if (heavy) heavyActive++;
        return;
      }
      // A queued read has to leave the queue when the person stops, or the read never settles.
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const wake = () => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          const index = waiting.indexOf(wake);
          if (index >= 0) waiting.splice(index, 1);
          reject(new Stopped());
        };
        waiting.push(wake);
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  function release(heavy: boolean): void {
    active = Math.max(0, active - 1);
    if (heavy) heavyActive = Math.max(0, heavyActive - 1);
    // A freed slot may fit a light read and not a heavy one, so every waiter looks again.
    const queued = waiting.splice(0, waiting.length);
    for (const wake of queued) wake();
  }

  async function run<T>(task: () => Promise<T>, signal?: AbortSignal, heavy = false): Promise<T> {
    await acquire(signal, heavy);
    const startedAtLimit = heavyLimit;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const result = await task();
          if (adaptHeavy && heavy && heavyLimit < heavyCeiling && ++heavySuccesses === RECOVERY_READS) {
            heavyLimit++;
            heavySuccesses = 0;
          }
          return result;
        }
        catch (error) {
          if (signal?.aborted) throw error instanceof Stopped ? error : new Stopped();
          // Several requests in the same wave can fail together. Lower the cap once for that wave.
          if (adaptHeavy && heavy && error instanceof SourceError && error.problem === "limit" && startedAtLimit === heavyLimit) {
            heavyLimit = Math.max(1, Math.floor(heavyLimit / 2));
            heavySuccesses = 0;
          }
          if (!(error instanceof SourceError) || error.problem !== "rate-limit") throw error;
          const until = error.retryAt ?? now() + 60_000;
          blockedUntil = Math.max(blockedUntil, until);
          if (onLimit && !onLimit(blockedUntil) || attempt + 1 >= RATE_LIMIT_TRIES) throw error;
          await abortableDelay(blockedUntil - now(), signal, sleep);
        }
      }
    } finally { release(heavy); }
  }

  return { run, inFlight: () => active, heavyInFlight: () => heavyActive };
}

/** Anonymous clients stay serial. A token uses the authenticated bound, with at most two GraphQL reads. */
export function readPace(anonymous: boolean, sleep?: (ms: number) => Promise<void>, now?: () => number) {
  return requestPace(anonymous ? 1 : AUTHENTICATED_READS, sleep, now, anonymous ? 1 : HEAVY_READS);
}
