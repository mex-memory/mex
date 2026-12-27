import type { RecordWriter } from "../record/index.js";
import { put } from "./state.js";

export const reviewAnswerPrefix = "review.answer.";

/** Keep the actual decision time, independent of when a card first appeared. */
export function recordReviewAnswer(writer: RecordWriter, repoId: string, id: string, at: number, choice: string, claim: string, knowledgeKey?: string) {
  put(writer, repoId, reviewAnswerPrefix + id, { id, repoId, at: new Date(at).toISOString(), choice, claim: claim.slice(0, 500), knowledgeKey });
  writer.db.prepare(`DELETE FROM settings WHERE scope=? AND key IN (
    SELECT key FROM settings WHERE scope=? AND key GLOB ? ORDER BY
    CASE WHEN json_valid(value) THEN json_extract(value,'$.at') END DESC, key LIMIT -1 OFFSET 500
  )`).run(repoId, repoId, reviewAnswerPrefix + "*");
}
