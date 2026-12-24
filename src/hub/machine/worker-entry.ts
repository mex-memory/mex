import { once } from "node:events";
import * as modules from "node:module";
import { parentPort, workerData } from "node:worker_threads";

/**
 * Load the server while the background helper loads its jobs. A worker has its own
 * compile cache. Only the lease holder can give an early worker permission to bind.
 */
const data = workerData as { home?: string; cache?: string; waitForStart?: boolean };
modules.enableCompileCache?.();
const { startMachineHub }: typeof import("../../record/background-runtime.js") =
  await import(new URL("./background-runtime.js", import.meta.url).href);
if (data.waitForStart && parentPort) {
  parentPort.postMessage({ type: "loaded" });
  const [request] = await once(parentPort, "message");
  if (request?.type !== "start") process.exit(0);
}

try {
  const hub = await startMachineHub({ home: data.home, cache: data.cache, mode: "background" });
  parentPort?.on("message", async (request: { type?: string; reason?: "updated" } | null) => {
    if (request?.type !== "stop") return;
    try { await hub.close(request.reason); } finally { process.exit(0); }
  });
  parentPort?.postMessage({ type: "ready", port: hub.port });
} catch (error) {
  parentPort?.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
  process.exit(1);
}
