export type ModelFailure = "launch" | "arguments" | "authentication" | "usage_limit" | "failed" | "protocol" | "cancelled" | "timeout" | "prompt" | "output";
export type UsageLimitKind = "session" | "weekly";

/** No raw child text, private prompt, account detail or local path in failures. */
export class ModelRunError extends Error {
  constructor(readonly category: ModelFailure, readonly tool?: string, readonly resetTime?: string, readonly limitKind?: UsageLimitKind) {
    super({ launch: "The model command could not start.", arguments: "The model command rejected its arguments.",
      authentication: "Sign in to the selected agent CLI before retrying.", usage_limit: "The selected agent reached its usage limit.",
      failed: "The model command failed.", protocol: "The model command did not return a complete result.",
      cancelled: "The model command was cancelled.", timeout: "The model command reached its time limit.",
      prompt: "The model prompt exceeds its limit.", output: "The model result exceeds its limit." }[category]);
    this.name = "ModelRunError";
  }
}

export class BackgroundAgentsDisabledError extends ModelRunError {
  constructor(tool: string) {
    super("launch", tool);
    this.message = "Background agent commands are off.";
  }
}

export function isModelLaunchError(error: unknown): error is ModelRunError & { category: "launch" } {
  return error instanceof ModelRunError && error.category === "launch";
}

export interface LaunchRetry { failures: number; retryAt: number; }

/** Keep failed launches out of the worker's ordinary poll loop. */
export function nextLaunchRetry(previous: LaunchRetry | undefined, now: number): LaunchRetry {
  const failures = Math.min((previous?.failures ?? 0) + 1, 6);
  return { failures, retryAt: now + Math.min(30_000 * 2 ** (failures - 1), 15 * 60_000) };
}

export function launchRetryPending(checkpoint: string | null, now: number): boolean {
  const retry = checkpoint && (JSON.parse(checkpoint) as { launchRetry?: LaunchRetry } | null)?.launchRetry;
  return !!retry && retry.retryAt > now;
}

export class ModelToolLimitError extends Error {
  readonly category = "tool_limit";

  constructor() {
    super("The model command reached its tool-call limit.");
    this.name = "ModelToolLimitError";
  }
}
