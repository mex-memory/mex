import { Worker, parentPort, threadId, workerData } from "node:worker_threads";
import type { MachineReviewRow, MachineReviewActionRequest } from "@mex/hub-contracts/machine";
import { KnowledgeError } from "../../knowledge/entry.js";
import { recordBusy } from "../../record/writer-wait.js";
import type { LocationOptions } from "../../record/location.js";
import type { HomeSnapshot } from "./home-snapshot.js";
import type { readReviewDetail } from "./review.js";
import type { decideExtraReview, findExtraReview } from "./review-extra.js";
import type { reviewOutcome } from "./review-outcome.js";
import type { callReviewService, decideUpkeep, ReviewActionInput, ReviewUpkeepInput } from "./review-services.js";
import { HubRequestError } from "./security.js";

type Base = { location: LocationOptions; now: number; env?: NodeJS.ProcessEnv };
type Request = Base & (
  | { type: "snapshot"; previous?: HomeSnapshot; only?: string }
  | { type: "detail"; repoId: string; cardId: string; row: MachineReviewRow }
  | { type: "extra" | "outcome"; repoId: string; cardId: string }
  | { type: "decide"; repoId: string; cardId: string; request: MachineReviewActionRequest }
  | ReviewUpkeepInput
  | ReviewActionInput
);

type Replies = {
  snapshot: HomeSnapshot;
  detail: Awaited<ReturnType<typeof readReviewDetail>>;
  extra: ReturnType<typeof findExtraReview>;
  decide: Awaited<ReturnType<typeof decideExtraReview>>;
  upkeep: ReturnType<typeof decideUpkeep>;
  outcome: ReturnType<typeof reviewOutcome>;
  action: Awaited<ReturnType<typeof callReviewService>>;
};

type WorkerReply = { value: Replies[keyof Replies] } | { problem: Pick<HubRequestError, "status" | "code" | "title"> & { detail: string } }
  | { knowledge: { code: string; message: string } } | { busy: true };
type DetailRequest = Extract<Request, { type: "detail" }>;
type DetailReply = WorkerReply & { id?: number; threadId?: number; failed?: true };
type DetailJob = {
  id: number;
  request: DetailRequest;
  signal?: AbortSignal;
  resolve: (value: Replies["detail"]) => void;
  reject: (error: unknown) => void;
  timer?: NodeJS.Timeout;
  abort?: () => void;
  deadline: number;
  done: boolean;
};

const DETAIL_TIMEOUT_MS = 13_000;
const DETAIL_IDLE_MS = 15_000;
const DETAIL_QUEUE_LIMIT = 8;
const unavailable = () => new HubRequestError(503, "REVIEW_UNAVAILABLE", "Review couldn’t finish", "Try again in a moment.");
const busy = () => new HubRequestError(503, "MEX_BUSY", "mex is busy", "Try again in a moment.");

async function handle(input: Request): Promise<Replies[keyof Replies]> {
  const { type, location, now, env } = input;
  switch (type) {
    case "snapshot": {
      const { takeHomeSnapshot } = await import("./home-snapshot.js");
      return takeHomeSnapshot(location, input.previous, () => now, AbortSignal.timeout(5_000), input.only, env);
    }
    case "detail": {
      const { readReviewDetail } = await import("./review.js");
      return readReviewDetail(location, input.repoId, input.cardId, input.row, now, env);
    }
    case "extra": {
      const { findExtraReview } = await import("./review-extra.js");
      return findExtraReview(location, input.repoId, input.cardId, now, env);
    }
    case "outcome": {
      const { reviewOutcome } = await import("./review-outcome.js");
      return reviewOutcome(location, input.repoId, input.cardId);
    }
    case "decide": {
      const { decideExtraReview } = await import("./review-extra.js");
      return decideExtraReview(location, input.repoId, input.cardId, now, env, input.request);
    }
    case "upkeep": {
      const { decideUpkeep } = await import("./review-services.js");
      return decideUpkeep(input);
    }
    case "action": {
      const { callReviewService } = await import("./review-services.js");
      return callReviewService(input);
    }
  }
}

function replyFor(error: unknown): WorkerReply | undefined {
  if (error instanceof HubRequestError) return {
    problem: { status: error.status, code: error.code, title: error.title, detail: error.message },
  };
  if (error instanceof KnowledgeError) return { knowledge: { code: error.code, message: error.message } };
  if (recordBusy(error)) return { busy: true };
}

function settle<T>(reply: WorkerReply | undefined, resolve: (value: T) => void, reject: (error: unknown) => void) {
  if (reply && "value" in reply) return resolve(reply.value as T);
  if (reply && "problem" in reply) {
    const { status, code, title, detail } = reply.problem;
    return reject(new HubRequestError(status, code, title, detail));
  }
  if (reply && "knowledge" in reply) return reject(new KnowledgeError(reply.knowledge.code, reply.knowledge.message));
  if (reply && "busy" in reply) return reject(busy());
  reject(unavailable());
}

if (workerData?.mexReviewDetail && parentPort) {
  const port = parentPort;
  // Load the detail reader once, then serve. Node buffers parent posts until this listener exists.
  void import("./review.js").then(({ readReviewDetail }) => {
    let queue = Promise.resolve();
    port.on("message", (message: { id?: number; request?: DetailRequest }) => {
      const id = message?.id, request = message?.request;
      if (typeof id !== "number" || request?.type !== "detail") return;
      queue = queue.then(async () => {
        try {
          port.postMessage({
            id, threadId,
            value: await readReviewDetail(request.location, request.repoId, request.cardId, request.row, request.now, request.env),
          });
        } catch (error) {
          const reply = replyFor(error);
          if (reply) port.postMessage({ id, threadId, ...reply });
          else { port.postMessage({ id, failed: true }); process.exit(1); }
        }
      }).catch(() => { process.exit(1); });
    });
  }, () => { process.exit(1); });
} else if (workerData?.mexReview && parentPort) {
  void handle(workerData.mexReview).then(value => parentPort!.postMessage({ value }), (error: unknown) => {
    if (error instanceof HubRequestError) parentPort!.postMessage({
      problem: { status: error.status, code: error.code, title: error.title, detail: error.message },
    });
    else if (error instanceof KnowledgeError) parentPort!.postMessage({ knowledge: { code: error.code, message: error.message } });
    else if (recordBusy(error)) parentPort!.postMessage({ busy: true });
  });
}

/** One lazy detail worker owned by a single Hub. Card results are never cached. */
export class ReviewDetailReader {
  #worker: Worker | undefined;
  #queue: DetailJob[] = [];
  #current: DetailJob | undefined;
  #nextId = 1;
  #closed = false;
  #idle: NodeJS.Timeout | undefined;
  readonly #timeoutMs: number;
  readonly #idleMs: number;
  readonly #limit: number;

  constructor(options: { timeoutMs?: number; idleMs?: number; queueLimit?: number } = {}) {
    this.#timeoutMs = options.timeoutMs ?? DETAIL_TIMEOUT_MS;
    this.#idleMs = options.idleMs ?? DETAIL_IDLE_MS;
    this.#limit = options.queueLimit ?? DETAIL_QUEUE_LIMIT;
  }

  get threadId() { return this.#worker?.threadId; }

  warm() {
    if (this.#closed) return;
    if (this.#ensureWorker()) this.#armIdle();
  }

  read(input: Omit<DetailRequest, "type">, signal?: AbortSignal): Promise<Replies["detail"]> {
    signal?.throwIfAborted();
    if (this.#closed) return Promise.reject(unavailable());
    if (this.#queue.length + (this.#current ? 1 : 0) >= this.#limit) return Promise.reject(busy());
    const { home, cache } = input.location;
    const request: DetailRequest = {
      type: "detail", location: { home, cache }, repoId: input.repoId, cardId: input.cardId,
      row: input.row, now: input.now, env: input.env,
    };
    return new Promise((resolve, reject) => {
      const job: DetailJob = {
        id: this.#nextId++, request, signal, resolve, reject, done: false,
        deadline: Date.now() + this.#timeoutMs,
      };
      job.abort = () => this.#abort(job);
      job.timer = setTimeout(() => this.#timeout(job), this.#timeoutMs);
      signal?.addEventListener("abort", job.abort, { once: true });
      this.#queue.push(job);
      this.#pump();
    });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearIdle();
    this.#dropWorker();
    const jobs = this.#current ? [this.#current, ...this.#queue] : this.#queue;
    this.#current = undefined;
    this.#queue = [];
    for (const job of jobs) this.#finish(job, undefined, unavailable());
  }

  #ensureWorker() {
    if (this.#worker) return true;
    if (this.#closed) return false;
    try {
      const worker = new Worker(new URL("./review-worker.js", import.meta.url), { workerData: { mexReviewDetail: true }, execArgv: [] });
      this.#worker = worker;
      worker.on("message", (message: DetailReply) => this.#onMessage(worker, message));
      worker.on("error", () => this.#onGone(worker));
      worker.on("exit", () => this.#onGone(worker));
      worker.unref();
      return true;
    } catch {
      this.#worker = undefined;
      return false;
    }
  }

  #pump() {
    if (this.#closed || this.#current) return;
    while (this.#queue.length) {
      const job = this.#queue.shift()!;
      if (job.done) continue;
      if (Date.now() >= job.deadline) {
        this.#finish(job, undefined, unavailable());
        continue;
      }
      this.#clearIdle();
      if (!this.#ensureWorker() || !this.#worker) {
        this.#finish(job, undefined, unavailable());
        continue;
      }
      this.#current = job;
      const worker = this.#worker;
      worker.ref();
      try { worker.postMessage({ id: job.id, request: job.request }); }
      catch {
        this.#dropWorker();
        this.#current = undefined;
        this.#finish(job, undefined, unavailable());
      }
      if (this.#current) return;
    }
    this.#armIdle();
  }

  #onMessage(worker: Worker, message: DetailReply) {
    if (this.#worker !== worker || this.#closed) return;
    const job = this.#current;
    if (!job || message?.id !== job.id) return;
    this.#current = undefined;
    if (message.failed) {
      this.#dropWorker();
      this.#finish(job, undefined, unavailable());
    } else this.#finishReply(job, message);
    this.#pump();
  }

  #onGone(worker: Worker) {
    if (this.#worker !== worker) return;
    this.#worker = undefined;
    this.#clearIdle();
    if (this.#current) {
      const job = this.#current;
      this.#current = undefined;
      this.#finish(job, undefined, unavailable());
    }
    if (!this.#closed) this.#pump();
  }

  #abort(job: DetailJob) {
    if (job.done) return;
    const queued = this.#queue.indexOf(job);
    if (queued >= 0) {
      this.#queue.splice(queued, 1);
      this.#finish(job, undefined, unavailable());
      return;
    }
    if (this.#current !== job) return;
    this.#dropWorker();
    this.#current = undefined;
    this.#finish(job, undefined, unavailable());
    this.#pump();
  }

  #timeout(job: DetailJob) {
    if (job.done) return;
    const queued = this.#queue.indexOf(job);
    if (queued >= 0) {
      this.#queue.splice(queued, 1);
      this.#finish(job, undefined, unavailable());
      if (!this.#current) this.#pump();
      return;
    }
    if (this.#current !== job) return;
    this.#dropWorker();
    this.#current = undefined;
    this.#finish(job, undefined, unavailable());
    this.#pump();
  }

  #finishReply(job: DetailJob, reply: WorkerReply) {
    if (job.done) return;
    job.done = true;
    if (job.timer) clearTimeout(job.timer);
    if (job.abort && job.signal) job.signal.removeEventListener("abort", job.abort);
    settle(reply, job.resolve, job.reject);
  }

  #finish(job: DetailJob, value: Replies["detail"] | undefined, error?: unknown) {
    if (job.done) return;
    job.done = true;
    if (job.timer) clearTimeout(job.timer);
    if (job.abort && job.signal) job.signal.removeEventListener("abort", job.abort);
    if (error) job.reject(error);
    else job.resolve(value!);
  }

  #armIdle() {
    if (this.#closed || !this.#worker || this.#current || this.#queue.length) return;
    this.#worker.unref();
    this.#clearIdle();
    this.#idle = setTimeout(() => {
      this.#idle = undefined;
      if (!this.#current && !this.#queue.length) this.#dropWorker();
    }, this.#idleMs);
    this.#idle.unref();
  }

  #clearIdle() {
    if (!this.#idle) return;
    clearTimeout(this.#idle);
    this.#idle = undefined;
  }

  #dropWorker() {
    const worker = this.#worker;
    this.#worker = undefined;
    if (!worker) return;
    void worker.terminate().catch(() => {});
  }
}

export function runReviewWorker<T extends Request>(input: T, signal?: AbortSignal): Promise<Replies[T["type"]]> {
  signal?.throwIfAborted();
  const { home, cache } = input.location;
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./review-worker.js", import.meta.url), { workerData: { mexReview: { ...input, location: { home, cache } } }, execArgv: [] });
    let reply: { value: Replies[T["type"]] } | { problem: Pick<HubRequestError, "status" | "code" | "title"> & { detail: string } }
      | { knowledge: KnowledgeError } | { busy: true } | undefined;
    const stop = () => { void worker.terminate(); };
    const write = ["action", "decide", "upkeep"].includes(input.type);
    const timeout = setTimeout(stop, write ? 120_000 : input.type === "snapshot" ? 6_000 : 13_000);
    signal?.addEventListener("abort", stop, { once: true });
    worker.once("message", message => { reply = message; });
    worker.once("error", () => { /* Report a safe error after exit. */ });
    worker.once("exit", () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", stop);
      if (reply && "value" in reply) return resolve(reply.value);
      if (reply && "problem" in reply) {
        const { status, code, title, detail } = reply.problem;
        return reject(new HubRequestError(status, code, title, detail));
      }
      if (reply && "knowledge" in reply) return reject(new KnowledgeError(reply.knowledge.code, reply.knowledge.message));
      if (reply && "busy" in reply) return reject(new HubRequestError(503, "MEX_BUSY", "mex is busy", "Try again in a moment."));
      reject(new HubRequestError(503, "REVIEW_UNAVAILABLE", "Review couldn’t finish", "Try again in a moment."));
    });
  });
}
