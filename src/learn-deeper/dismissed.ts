import type { RecordReader } from "../record/index.js";

/** Whether a person chose to skip Deep analysis for a repo. On its own so the setup page reads it without the job queue. */
export const LEARNING_DISMISSED = "learning.deep.skipped";
export const LEGACY_DISMISSAL = "hub.setup.learn-deeper.skipped";

export function learningDismissed(reader: Pick<RecordReader, "setting">, projectId: string): boolean {
  return reader.setting(projectId, LEARNING_DISMISSED) !== undefined || reader.setting(projectId, LEGACY_DISMISSAL) === "true";
}
