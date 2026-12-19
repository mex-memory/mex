import { Worker } from "node:worker_threads";
import { openRecordReadOnly } from "../../record/index.js";
import { VERSION } from "../../version.js";
import { HUB_WORKER_HEAP_MB, workerScript, type PrewarmedHub } from "./prewarm.js";
import type { RunningMachineHub } from "./serve.js";
import { probeHello, readBound } from "./state.js";

export { HUB_WORKER_HEAP_MB } from "./prewarm.js";

/**
 * Runs the Hub for the background process: started when `mex hub` or an open tab asks
 * (background.hub_until in the future), stopped once nobody has asked for `idleMs`. Until
 * then the background process carries no Hub code or memory at all.
 */

export interface HubHostOptions {
  readonly home?: string;
  readonly cache?: string;
  readonly log?: (line: string) => void;
  /** Test seams: the built worker file and how long it may take to say it is ready. */
  readonly workerScript?: string;
  readonly startTimeoutMs?: number;
  /** A Hub thread the process started loading before it held the lease (see prewarm.ts). */
  readonly prewarmed?: PrewarmedHub;
}

/** A worker that neither answers nor exits is stopped, so the next tick can try again. */
const WORKER_START_TIMEOUT_MS = 20_000;

export class BackgroundHubHost {
  #worker: Worker | undefined;
  #inProcess: RunningMachineHub | undefined;
  #starting: Promise<void> | undefined;
  #failures = 0;
  #retryAt = 0;
  #prewarmed: PrewarmedHub | undefined;

  constructor(private readonly options: HubHostOptions = {}) { this.#prewarmed = options.prewarmed; }

  get running(): boolean { return this.#worker !== undefined || this.#inProcess !== undefined || this.#starting !== undefined; }

  /** Called every loop pass with the lease row's `hub_until`. */
  async tick(hubUntil: string | null, now: number, idleMs: number): Promise<void> {
    const until = hubUntil === null ? Number.NaN : Date.parse(hubUntil);
    const wanted = Number.isFinite(until) && until > now;
    if (wanted && !this.running && now >= this.#retryAt) {
      this.#starting = this.#start(now).finally(() => { this.#starting = undefined; });
      await this.#starting;
    } else if (this.running && !this.#starting && (!Number.isFinite(until) || now > until + idleMs)) await this.stop();
    // Nobody wants the dashboard after all: free the thread loaded for it.
    if (!wanted) this.#dropPrewarmed();
  }

  /** Stops the Hub, waiting for one that is still starting so it never outlives this call. */
  async stop(reason?: "updated"): Promise<void> {
    if (this.#starting) await this.#starting;
    this.#dropPrewarmed();
    const worker = this.#worker;
    const inProcess = this.#inProcess;
    this.#worker = undefined;
    this.#inProcess = undefined;
    if (worker) {
      const exited = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
      worker.postMessage({ type: "stop", reason });
      const timer = setTimeout(() => void worker.terminate(), 3_000);
      await exited;
      clearTimeout(timer);
    }
    await inProcess?.close(reason);
  }

  async #start(now: number): Promise<void> {
    try {
      const reader = openRecordReadOnly(this.options);
      let bound;
      try { bound = reader && readBound(reader); } finally { reader?.close(); }
      if (bound?.mode === "terminal" && bound.version === VERSION) {
        const hello = await probeHello(bound.port);
        if (hello?.homeId === bound.homeId && hello.version === VERSION) {
          this.#dropPrewarmed();
          this.#retryAt = now + 1_000;
          return;
        }
      }
      const script = this.options.workerScript ?? workerScript();
      const prewarmed = this.#prewarmed;
      this.#prewarmed = undefined;
      // A thread that already loaded the server code only has to bind. If it failed, start a fresh one.
      if (prewarmed && !prewarmed.exited) {
        try { this.#worker = await this.#startWorker(prewarmed.worker); }
        catch (error) {
          void prewarmed.worker.terminate();
          this.options.log?.(`dashboard: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
        }
      }
      if (!this.#worker) {
        if (script) this.#worker = await this.#startWorker(script);
        else {
          // Running from source (tests): no built worker, so serve on this thread.
          const { startMachineHub } = await import("./serve.js");
          this.#inProcess = await startMachineHub({ home: this.options.home, cache: this.options.cache, mode: "background" });
        }
      }
      this.#failures = 0;
    } catch (error) {
      this.#failures += 1;
      // Back off so a Hub that cannot start never turns the job loop into a spin.
      this.#retryAt = now + Math.min(60_000, 2_000 * 2 ** this.#failures);
      this.options.log?.(`dashboard: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
  }

  #dropPrewarmed(): void {
    const prewarmed = this.#prewarmed;
    this.#prewarmed = undefined;
    if (prewarmed && !prewarmed.exited) void prewarmed.worker.terminate();
  }

  /** Start a Hub thread from the built script, or tell an early thread to bind. */
  #startWorker(from: string | Worker): Promise<Worker> {
    return new Promise((resolve, reject) => {
      const worker = typeof from === "string" ? new Worker(from, {
        workerData: { home: this.options.home, cache: this.options.cache },
        resourceLimits: { maxOldGenerationSizeMb: HUB_WORKER_HEAP_MB },
      }) : from;
      worker.unref();
      const onMessage = (message: { type?: string; message?: string }) => {
        if (message?.type === "ready") { cleanup(); resolve(worker); }
        else if (message?.type === "error") { cleanup(); reject(new Error(message.message ?? "The MEX dashboard could not start.")); }
      };
      const onExit = (code: number) => { cleanup(); reject(new Error(`The MEX dashboard stopped (code ${code}).`)); };
      const timer = setTimeout(() => {
        cleanup();
        void worker.terminate();
        reject(new Error("The MEX dashboard didn't start in time. It will try again."));
      }, this.options.startTimeoutMs ?? WORKER_START_TIMEOUT_MS);
      timer.unref();
      const cleanup = () => { clearTimeout(timer); worker.off("message", onMessage); worker.off("exit", onExit); };
      worker.on("message", onMessage);
      worker.once("exit", onExit);
      worker.on("error", (error) => {
        cleanup();
        reject(error);
        this.options.log?.(`dashboard: ${error.message}`);
      });
      worker.once("exit", () => { if (this.#worker === worker) this.#worker = undefined; });
      if (typeof from !== "string") worker.postMessage({ type: "start" });
    });
  }
}
