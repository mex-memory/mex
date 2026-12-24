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
/** An all-repos search ranks at most this many repos; matches in the others follow in recall's plain order. */
export const SEARCH_REPOS = 32;

interface Request { location: LocationOptions; repoIds: string[]; query: string; now: number; env?: NodeJS.ProcessEnv }
/** One `mex recall` result: its id and, from the native ranker, its score. */
export interface RecallHit { id: string; score?: number }
/** Each ranked repo's hits, in `mex recall`'s order. A repo recall could not rank is left out. */
export type RecallRanking = ReadonlyMap<string, readonly RecallHit[]>;

/**
 * What `mex recall` returns for a person in each repo, in its order. The
 * dashboard's search shows these first, so both rank the same way.
 */
function recallHits({ location, repoIds, query, now, env }: Request): Array<[string, RecallHit[]]> {
  // The page is for a person, even when an agent's shell started MEX.
  const person = { ...process.env, ...env };
  for (const name of AGENT_VARIABLES) delete person[name];
  const ranked: Array<[string, RecallHit[]]> = [];
  for (const repoId of repoIds) {
    try {
      const target = readStore(openRecordReadOnly, location, reader => knowledgeTarget(reader, location, repoId, now, person));
      if (!target.checkout) continue;
      const { entries } = recall(query, { ...target, projectPath: target.checkout, env: person }, KNOWLEDGE_LIMITS.results);
      ranked.push([repoId, entries.map(({ id, score }) => score === undefined ? { id } : { id, score })]);
    } catch { /* This repo falls back to recall's plain order. */ }
  }
  return ranked;
}

if (workerData?.mexKnowledgeSearch && parentPort) {
  let hits: Array<[string, RecallHit[]]> | undefined;
  try { hits = recallHits(workerData.mexKnowledgeSearch as Request); } catch { hits = undefined; }
  parentPort.postMessage(hits ?? null);
}

function inWorker(request: Request, signal: AbortSignal): Promise<RecallRanking | undefined> {
  if (import.meta.url.endsWith(".ts")) {
    try { return Promise.resolve(new Map(recallHits(request))); } catch { return Promise.resolve(undefined); }
  }
  return new Promise(resolve => {
    const worker = new Worker(new URL("./knowledge-search.js", import.meta.url), { workerData: { mexKnowledgeSearch: request }, execArgv: [] });
    let ids: RecallRanking | undefined;
    const stop = () => { void worker.terminate(); };
    const timeout = setTimeout(stop, TIMEOUT_MS);
    signal.addEventListener("abort", stop, { once: true });
    worker.once("message", (value: Array<[string, RecallHit[]]> | null) => { ids = value ? new Map(value) : undefined; });
    worker.once("error", () => { /* A failed ranking falls back to recall's plain order. */ });
    worker.once("exit", () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      resolve(ids);
    });
  });
}

/** Recall's ranking per set of repos and search, kept until the knowledge changes. One worker ranks them all. */
export class KnowledgeSearch {
  #cache = new Map<string, Promise<RecallRanking | undefined>>();
  #stop = new AbortController();

  constructor(private readonly location: LocationOptions, private readonly now: () => number, private readonly env?: NodeJS.ProcessEnv) {}

  ranked(generation: string, repoIds: readonly string[], query: string): Promise<RecallRanking | undefined> {
    const repos = [...new Set(repoIds)].sort().slice(0, SEARCH_REPOS);
    if (!repos.length) return Promise.resolve(undefined);
    const key = JSON.stringify([generation, repos, query]);
    let found = this.#cache.get(key);
    if (found) {
      this.#cache.delete(key);
    } else {
      found = this.#stop.signal.aborted ? Promise.resolve(undefined)
        : inWorker({ location: this.location, repoIds: repos, query, now: this.now(), env: this.env }, this.#stop.signal);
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
