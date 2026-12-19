import { Worker, parentPort, workerData } from "node:worker_threads";
import type { LocationOptions } from "../../record/location.js";
import { KnowledgeConflict, KnowledgeWrites, knowledgeWriteProblem } from "./knowledge-writes.js";
import { HubRequestError, type HubProblem } from "./security.js";

interface Request {
  action: "create" | "edit" | "forget" | "wrong" | "permanent" | "check" | "restore";
  key: string;
  body: unknown;
  location: LocationOptions;
  now: number;
  env?: NodeJS.ProcessEnv;
}

type Reply<T> =
  | { changed: string[]; value: T }
  | { changed: string[]; error: { status: number; code: HubProblem; title: string; detail: string }; conflict?: Pick<KnowledgeConflict, "current" | "attempted"> };

if (workerData?.mexKnowledgeWrite && parentPort) {
  const { action, key, body, location, now, env } = workerData.mexKnowledgeWrite as Request;
  const changed: string[] = [];
  const writes = new KnowledgeWrites(location, () => now, env, async project => { changed.push(project); }, true);
  void (async () => {
    try {
      const value = action === "create" ? await writes.create(body) : await writes[action](key, body);
      parentPort!.postMessage({ value, changed });
    } catch (cause) {
      const error = knowledgeWriteProblem(cause);
      const conflict = error instanceof KnowledgeConflict ? { current: error.current, attempted: error.attempted } : undefined;
      parentPort!.postMessage({
        changed, conflict,
        error: error instanceof HubRequestError ? { status: error.status, code: error.code, title: error.title, detail: error.message }
          : { status: 500, code: "RECORD_UNAVAILABLE", title: "mex couldn’t finish", detail: "Open the item again and check whether your change was saved." },
      });
    }
  })();
}

export async function runKnowledgeWrite<T>(request: Request, signal: AbortSignal, changed: (repoId: string) => Promise<void>): Promise<T> {
  signal.throwIfAborted();
  const reply = await new Promise<Reply<T>>((resolve, reject) => {
    const worker = new Worker(new URL("./knowledge-write-worker.js", import.meta.url), { workerData: { mexKnowledgeWrite: request }, execArgv: [] });
    let reply: Reply<T> | undefined;
    const stop = () => { void worker.terminate(); };
    const timeout = setTimeout(stop, request.action === "check" ? 130_000 : 90_000);
    signal.addEventListener("abort", stop, { once: true });
    worker.on("message", (message: Reply<T>) => { reply = message; });
    worker.once("error", () => { /* Report a safe error after exit. */ });
    worker.once("exit", () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      if (reply) resolve(reply);
      else reject(new HubRequestError(503, "RECORD_UNAVAILABLE", "mex couldn’t finish", "Open the item again and check whether your change was saved."));
    });
  });

  for (const id of reply.changed) await changed(id);
  if ("value" in reply) return reply.value;
  const { status, code, title, detail } = reply.error;
  if (reply.conflict) throw new KnowledgeConflict(code === "STALE_PREVIEW" ? code : "REVISION_CONFLICT", reply.conflict.current, reply.conflict.attempted);
  throw new HubRequestError(status, code, title, detail);
}
