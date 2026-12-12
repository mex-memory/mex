import { queueJob } from "../record/background.js";
import type { RecordWriter } from "../record/index.js";
import type { EnqueueOptions } from "../record/jobs.js";
import { LEARN_KIND, type LearningPlan } from "./plan.js";

export const LEARNING_DISMISSED = "learning.deep.skipped";
const LEGACY_DISMISSAL = "hub.setup.learn-deeper.skipped";

export function learningDismissed(reader: Pick<RecordWriter, "setting">, projectId: string): boolean {
  return reader.setting(projectId, LEARNING_DISMISSED) !== undefined || reader.setting(projectId, LEGACY_DISMISSAL) === "true";
}

export function dismissLearning(writer: RecordWriter, projectId: string, at = new Date().toISOString()): void {
  writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value").run(projectId, LEARNING_DISMISSED, at);
}

export function saveLearningAgent(db: RecordWriter["db"], scope: string, agent: string): void {
  db.prepare("INSERT INTO settings VALUES(?,'learning.agent',?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value").run(scope, agent);
}

/** Enqueue the approved plan through the same record job service in both surfaces. */
export function queueLearning(writer: RecordWriter, projectId: string, plan: LearningPlan, seed?: EnqueueOptions["seed"]) {
  return queueJob(writer, { kind: LEARN_KIND, projectId, manual: true, params: plan, tokensEstimate: plan.estimate, seed(db, jobId, createdAt) {
    seed?.(db, jobId, createdAt);
    db.prepare("DELETE FROM settings WHERE scope=? AND key IN (?,?)").run(projectId, LEARNING_DISMISSED, LEGACY_DISMISSAL);
  }
  });
}
