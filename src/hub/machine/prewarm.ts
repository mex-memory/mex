import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { openRecordReadOnly } from "../../record/index.js";

/** Old-space cap for the Hub thread; it serves small pages and SQL counts, nothing more. */
export const HUB_WORKER_HEAP_MB = 192;

/** The built worker next to the CLI bundle; absent when running from source. */
export function workerScript(): string | undefined {
  try {
    const file = fileURLToPath(new URL("./hub-worker.js", import.meta.url));
    return existsSync(file) ? file : undefined;
  } catch {
    return undefined;
  }
}

/** A worker waiting for the background process to acquire its lease before binding. */
export interface PrewarmedHub {
  readonly worker: Worker;
  /** Set once the thread has exited, for example when its code failed to load. */
  readonly exited: boolean;
}

export function prewarmHubWorker(options: { home?: string; cache?: string; now?: number; workerScript?: string } = {}): PrewarmedHub | undefined {
  const script = options.workerScript ?? workerScript();
  if (!script || !hubWanted(options, options.now ?? Date.now())) return undefined;
  const worker = new Worker(script, {
    workerData: { home: options.home, cache: options.cache, waitForStart: true },
    resourceLimits: { maxOldGenerationSizeMb: HUB_WORKER_HEAP_MB },
  });
  worker.unref();
  const state = { worker, exited: false };
  worker.once("exit", () => { state.exited = true; });
  // A load error ends the thread; BackgroundHubHost then starts a fresh one.
  worker.on("error", () => { /* reported through `exited` */ });
  return state;
}

function hubWanted(options: { home?: string; cache?: string }, now: number): boolean {
  try {
    const reader = openRecordReadOnly({ home: options.home, cache: options.cache });
    if (!reader) return false;
    try {
      const until = reader.get<{ hub_until: string | null }>("SELECT hub_until FROM background WHERE id=1")?.hub_until;
      return !!until && Date.parse(until) > now;
    } finally { reader.close(); }
  } catch { return false; }
}
