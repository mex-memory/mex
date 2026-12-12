import type { MachineReviewActionRequest } from "@mex/hub-contracts/machine";
import { KnowledgeError } from "../../knowledge/entry.js";
import { queueNativeRebuild } from "../../knowledge/native-queue.js";
import type { LocationOptions } from "../../record/location.js";
import { reviewAction, type ReviewAction, type ReviewDependencies } from "../../review/actions.js";
import { recordChecks } from "../../judge/native.js";
import { repositoryPolicy, type RepositoryPolicy } from "../../filter/repository.js";
import { snapshotReview, groupRevision } from "../../review/queue.js";
import { upkeepAction } from "../../knowledge/upkeep.js";
import { reviewLimits } from "./review-snapshot.js";

export type ReviewActionInput = { type: "action"; location: LocationOptions; now: number; env?: NodeJS.ProcessEnv;
  checkout: string; cardId: string; action: ReviewAction; revision: string; edited?: MachineReviewActionRequest["edited"]; expect?: string };
export type ReviewUpkeepInput = { type: "upkeep"; location: LocationOptions; now: number; env?: NodeJS.ProcessEnv;
  repoId: string; cardId: string; checkout: string; id: string; upkeep: "restore" | "verify"; revision: string };

export async function callReviewService(
  input: ReviewActionInput, overrides: Partial<ReviewDependencies> = {},
) {
  const { checkout, cardId, action, revision, edited, expect, location, env, now } = input;
  const fields = edited && { oneLine: edited.claim, kind: edited.kind, scope: edited.scope };
  let policy: RepositoryPolicy | undefined;
  try {
    const result = await reviewAction(cardId, action, { ...location, projectPath: checkout, env },
      { text: edited?.text, fields, apply: Boolean(expect), expect }, {
        ...overrides, clock: () => now,
        ...(action === "share" ? {
          repository: async (root: string) => {
            try { policy = await (overrides.repository ?? repositoryPolicy)(root); } catch { policy = undefined; }
            return policy?.authorized && policy.visibility !== "unknown" ? policy : { visibility: "unknown" as const, authorized: false };
          },
          recordChecks: async (...args: Parameters<typeof recordChecks>) => {
            try { return await (overrides.recordChecks ?? recordChecks)(...args); }
            catch { throw new KnowledgeError("CHECKS_CHANGED", "The checks couldn’t run. Try again from this checkout."); }
          },
        } : {}),
      }, { allCards: true, expectedGroupRevision: revision, limits: reviewLimits });
    if (result.applied && action !== "share") queueNativeRebuild(checkout, {}, location);
    return { result, policy };
  } catch (error) {
    if (error instanceof KnowledgeError) return { code: error.code, message: error.message, policy };
    throw error;
  }
}

export function decideUpkeep(input: ReviewUpkeepInput) {
  const { location, env, now, checkout, id, upkeep, repoId, cardId, revision } = input;
  const key = upkeepAction(upkeep, id, { ...location, projectPath: checkout, env }, now, writer => {
    const group = snapshotReview(writer, repoId, writer.location.home, checkout, now, reviewLimits).find(group => group.id === cardId);
    if (!group || groupRevision(group) !== revision || writer.checkout(checkout)?.project_id !== repoId) {
      throw new KnowledgeError("STALE_PREVIEW", "The rule changed. Open Review again.");
    }
  });
  queueNativeRebuild(checkout, {}, location);
  return key;
}
