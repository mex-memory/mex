import { ModelWaitError, type ModelWaitReason } from "../model-runner/budget-queue.js";
import { ModelRunError } from "../model-runner/errors.js";

/**
 * `soon` clears by itself: a backoff, a lock, or a lease. `blocked` needs the
 * person or the environment. The helper reads this code, never the sentence.
 * A missing code is stored as blocked, so a new wait cannot pin the process.
 * A `soon` wait also names the time it clears (`waitUntil`, epoch ms). Without
 * that time it is stored as blocked. Past that time plus the idle window, the
 * helper may stop.
 */
export type WaitHold = "soon" | "blocked";

/** A session or a queue has no clock of its own. This retry is the time it clears by. */
export const SOON_RETRY_MS = 60_000;

export function holdForModelWait(reason: ModelWaitReason): WaitHold {
  switch (reason) {
    case "queue":
    case "usage-window":
      return "soon";
    case "cap":
    case "fallback":
    case "off":
    case "storage":
    case "pricing":
      return "blocked";
  }
}

/** A usage limit carries a reset. Launch, sign-in, and the other failures do not. */
export function holdForModelRun(error: ModelRunError): WaitHold {
  return error.category === "usage_limit" ? "soon" : "blocked";
}

/** Epoch ms the usage limit clears. An unreadable reset is retried; a reset already past is ready now. */
export function usageResetAt(error: ModelRunError, now = Date.now()): number {
  const parsed = error.resetTime?.includes("T") ? Date.parse(error.resetTime) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : now + SOON_RETRY_MS;
}

export function modelWaitFields(error: ModelWaitError | ModelRunError, now = Date.now()): { wait: string; hold: WaitHold; until?: number } {
  if (error instanceof ModelWaitError) {
    const until = typeof error.until === "number" && Number.isFinite(error.until) ? error.until : undefined;
    return { wait: error.message, hold: holdForModelWait(error.reason), ...(until !== undefined ? { until } : {}) };
  }
  if (error.category === "usage_limit") {
    const until = usageResetAt(error, now);
    return { wait: error.message, hold: "soon", until };
  }
  return { wait: error.message, hold: holdForModelRun(error) };
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The time a stored wait clears, preferring the stamp written with the wait. */
export function clearByMs(checkpoint: unknown): number | undefined {
  if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)) return undefined;
  const body = checkpoint as Record<string, unknown>;
  const stamped = finite(body.waitUntil);
  if (stamped !== undefined) return stamped;
  const usage = body.usageLimit as { resetsAt?: unknown } | undefined;
  const launch = body.launchRetry as { retryAt?: unknown } | undefined;
  const times = [finite(body.retryAt), finite(body.usageLimitResetsAt), finite(usage?.resetsAt), finite(launch?.retryAt)]
    .filter((value): value is number => value !== undefined);
  return times.length ? Math.min(...times) : undefined;
}

export function waitClearsAt(checkpoint: string | null): number | undefined {
  if (!checkpoint) return undefined;
  try { return clearByMs(JSON.parse(checkpoint)); }
  catch { return undefined; }
}

/** The reset a filter usage-limit wait stored. Absent when the wait is not that kind. */
export function usageLimitResetsAt(checkpoint: string | null): number | undefined {
  if (!checkpoint) return undefined;
  try { return finite((JSON.parse(checkpoint) as { usageLimitResetsAt?: unknown }).usageLimitResetsAt); }
  catch { return undefined; }
}

/** True while a `soon` wait still has a clear-by time inside the idle window. No time is not waiting. */
export function soonStillWaits(checkpoint: string | null, now: number, idleMs: number): boolean {
  const until = waitClearsAt(checkpoint);
  if (until === undefined) return false;
  const window = Number.isFinite(idleMs) && idleMs > 0 ? idleMs : 0;
  return now < until + window;
}

/** Remember the clear-by time on the kind's checkpoint. A non-object checkpoint becomes one field. */
export function withWaitUntil(checkpoint: unknown, until: number): unknown {
  const body = checkpoint && typeof checkpoint === "object" && !Array.isArray(checkpoint)
    ? { ...(checkpoint as Record<string, unknown>) }
    : {};
  body.waitUntil = until;
  return body;
}

/** Host problems that pass. `login`, and anything not listed, need a person. */
export function holdForSourceProblem(problem: string): WaitHold {
  switch (problem) {
    case "offline":
    case "rate-limit":
    case "timeout":
    case "temporary":
    case "limit":
      return "soon";
    default:
      return "blocked";
  }
}

/** Another window already holds the review read. Every other short read needs a person. */
export function holdForReviewRead(kind: string): WaitHold {
  return kind === "shared" ? "soon" : "blocked";
}
