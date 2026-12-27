import type { ChildProcess } from "node:child_process";

export function trackChildClose(child: ChildProcess): ChildProcess;
export function waitForChildClose(
  child: ChildProcess | null | undefined,
  timeoutMs?: number,
): Promise<void>;
export function removeFixtureRoot(
  root: string,
  options?: { attempts?: number; delayMs?: number },
): Promise<void>;
