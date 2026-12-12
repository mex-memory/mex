import { queueJob } from "../record/background.js";
import type { RecordWriter } from "../record/index.js";
import type { EnqueueOptions } from "../record/jobs.js";
import { LEARN_KIND, type LearningPlan } from "./plan.js";

/** Hub's dismissal is project-wide and is cleared by any new approved run. */
export const LEARNING_DISMISSED = "hub.setup.learn-deeper.skipped";

/** Enqueue the approved plan through the same record job service in both surfaces. */
export function queueLearning(writer: RecordWriter, projectId: string, plan: LearningPlan, seed?: EnqueueOptions["seed"]) {
  return queueJob(writer, { kind: LEARN_KIND, projectId, manual: true, params: plan, tokensEstimate: plan.estimate, seed(db, jobId, createdAt) {
    seed?.(db, jobId, createdAt);
    db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(projectId, LEARNING_DISMISSED);
  }
  });
}
