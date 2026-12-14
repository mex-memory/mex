import { execFileSync } from "node:child_process";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { classifyPlace, type Place } from "../../repo-start/place.js";

interface PlaceRequest { paths: string[]; home: string; expiresAt: number }
export type FolderPlaceReader = (paths: string[], home: string, signal: AbortSignal) => Promise<(Place | null)[]>;

// The CLI classifier uses synchronous Git and realpath. Run it off the server
// thread, and supply a read-only Git runner (the CLI can make a long-path junction).
// Use the dedicated build entry even when this caller is inside the background bundle.
if (!isMainThread && workerData?.mexFolderPlaces) {
  const { paths, home, expiresAt } = workerData.mexFolderPlaces as PlaceRequest;
  const places = paths.map((path) => {
    if (Date.now() >= expiresAt) return null;
    try {
      return classifyPlace(path, {
        home, attempts: 1,
        git: (directory, args, timeout = 1500) => execFileSync("git", [
          "-c", "core.longpaths=true", "-C", directory, ...args,
        ], {
          encoding: "utf8", maxBuffer: 128 << 10, windowsHide: true, killSignal: "SIGKILL",
          timeout: Math.max(1, Math.min(timeout, expiresAt - Date.now())), stdio: ["ignore", "pipe", "pipe"],
        }).trim(),
      });
    } catch { return null; } // A folder can disappear between listing and classification.
  });
  parentPort?.postMessage(places);
}

export const readFolderPlaces: FolderPlaceReader = async (paths, home, signal) => {
  signal.throwIfAborted();
  const { Worker } = await import("node:worker_threads");
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const request: PlaceRequest = { paths, home, expiresAt: Date.now() + 2800 };
    const worker = new Worker(new URL("./folders-place.js", import.meta.url), { workerData: { mexFolderPlaces: request }, execArgv: [] });
    let places: (Place | null)[] | undefined;
    let failure: unknown;
    const abort = () => { void worker.terminate(); };
    signal.addEventListener("abort", abort, { once: true });
    worker.once("message", (value: (Place | null)[]) => { places = value; });
    worker.once("error", error => { failure = error; });
    worker.once("exit", () => {
      signal.removeEventListener("abort", abort);
      if (places) resolve(places);
      else reject(failure ?? signal.reason ?? new Error("Couldn't check the folders."));
    });
  });
};
