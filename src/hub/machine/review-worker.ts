import { Worker, parentPort, workerData } from "node:worker_threads";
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

if (workerData?.mexReview && parentPort) {
  void handle(workerData.mexReview).then(value => parentPort!.postMessage({ value }), (error: unknown) => {
    if (error instanceof HubRequestError) parentPort!.postMessage({
      problem: { status: error.status, code: error.code, title: error.title, detail: error.message },
    });
    else if (error instanceof KnowledgeError) parentPort!.postMessage({ knowledge: { code: error.code, message: error.message } });
    else if (recordBusy(error)) parentPort!.postMessage({ busy: true });
  });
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
      if (reply && "busy" in reply) return reject(new HubRequestError(503, "MEX_BUSY", "MEX is busy", "Try again in a moment."));
      reject(new HubRequestError(503, "REVIEW_UNAVAILABLE", "Review couldn’t finish", "Try again in a moment."));
    });
  });
}
