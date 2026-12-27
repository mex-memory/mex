import { Worker, parentPort, workerData } from "node:worker_threads";
import type { LocationOptions } from "../../record/location.js";
import { takeKnowledgeSnapshot, type KnowledgeSnapshot } from "./knowledge-snapshot.js";

interface Request {
  location: LocationOptions;
  previous?: KnowledgeSnapshot;
  now: number;
  env?: NodeJS.ProcessEnv;
  only?: ReadonlySet<string>;
}

if (workerData?.mexKnowledgeRead && parentPort) {
  const { location, previous, now, env, only } = workerData.mexKnowledgeRead as Request;
  void takeKnowledgeSnapshot(location, previous, () => now, AbortSignal.timeout(15_000), env, only)
    .then(value => parentPort!.postMessage(value), () => { /* The caller keeps its last successful snapshot. */ });
}

export function readKnowledgeSnapshot(request: Request, signal: AbortSignal): Promise<KnowledgeSnapshot> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./knowledge-read-worker.js", import.meta.url), { workerData: { mexKnowledgeRead: request }, execArgv: [] });
    let snapshot: KnowledgeSnapshot | undefined;
    const stop = () => { void worker.terminate(); };
    const timeout = setTimeout(stop, 16_000);
    signal.addEventListener("abort", stop, { once: true });
    worker.once("message", (value: KnowledgeSnapshot) => { snapshot = value; });
    worker.once("error", () => { /* Keep the previous snapshot on failure. */ });
    worker.once("exit", () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      if (snapshot) resolve(snapshot);
      else reject(new Error("Knowledge couldn’t be read. Try refreshing."));
    });
  });
}
