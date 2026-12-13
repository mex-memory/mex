import { Worker, parentPort, workerData } from "node:worker_threads";
import { KNOWLEDGE_LIMITS } from "../../knowledge/entry.js";
import { recall } from "../../knowledge/store.js";
import { AGENT_VARIABLES } from "../../repo-start/caller.js";
import { openRecordReadOnly } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";
import { knowledgeTarget } from "./knowledge-detail.js";
import { readStore } from "./read.js";

const CACHE = 16;
const TIMEOUT_MS = 10_000;

interface Request { location: LocationOptions; repoId: string; query: string; now: number; env?: NodeJS.ProcessEnv }

/**
 * The ids `mex recall` returns for a person, in its order. The dashboard's
 * search shows these first, so both rank the same way.
 */
function recallIds({ location, repoId, query, now, env }: Request): string[] {
  // The page is for a person, even when an agent's shell started MEX.
  const person = { ...process.env, ...env };
  for (const name of AGENT_VARIABLES) delete person[name];
  const target = readStore(openRecordReadOnly, location, reader => knowledgeTarget(reader, location, repoId, now, person));
  if (!target.checkout) return [];
  return recall(query, { ...target, projectPath: target.checkout, env: person }, KNOWLEDGE_LIMITS.results).entries.map(({ id }) => id);
}

if (workerData?.mexKnowledgeSearch && parentPort) {
  let ids: string[] | undefined;
  try { ids = recallIds(workerData.mexKnowledgeSearch as Request); } catch { ids = undefined; }
  parentPort.postMessage(ids ?? null);
}

function inWorker(request: Request, signal: AbortSignal): Promise<string[] | undefined> {
  if (import.meta.url.endsWith(".ts")) {
    try { return Promise.resolve(recallIds(request)); } catch { return Promise.resolve(undefined); }
  }
  return new Promise(resolve => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { mexKnowledgeSearch: request }, execArgv: [] });
    let ids: string[] | undefined;
    const stop = () => { void worker.terminate(); };
    const timeout = setTimeout(stop, TIMEOUT_MS);
    signal.addEventListener("abort", stop, { once: true });
    worker.once("message", (value: string[] | null) => { ids = value ?? undefined; });
    worker.once("error", () => { /* A failed ranking falls back to recall's plain order. */ });
    worker.once("exit", () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      resolve(ids);
    });
  });
}

/** Recall's ranking per repo and search, kept until the knowledge changes. */
export class KnowledgeSearch {
  #cache = new Map<string, Promise<string[] | undefined>>();
  #stop = new AbortController();

  constructor(private readonly location: LocationOptions, private readonly now: () => number, private readonly env?: NodeJS.ProcessEnv) {}

  ranked(generation: string, repoId: string, query: string): Promise<string[] | undefined> {
    const key = JSON.stringify([generation, repoId, query]);
    let found = this.#cache.get(key);
    if (found) {
      this.#cache.delete(key);
    } else {
      found = this.#stop.signal.aborted ? Promise.resolve(undefined)
        : inWorker({ location: this.location, repoId, query, now: this.now(), env: this.env }, this.#stop.signal);
      while (this.#cache.size >= CACHE) this.#cache.delete(this.#cache.keys().next().value!);
    }
    this.#cache.set(key, found);
    return found;
  }

  close() {
    this.#stop.abort();
    this.#cache.clear();
  }
}
