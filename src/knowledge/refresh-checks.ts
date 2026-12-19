import { automaticCheckoutEnabled } from "../controls/index.js";
import type { RecordWriter } from "../record/index.js";
import { realPath } from "../record/project.js";

/**
 * Save the native evaluator's results for this checkout, even before the
 * first agent session. Call only after publication, outside the transaction.
 * An unavailable checker must never cause setup or paid work to run again.
 */
export async function refreshKnowledgeChecks(
  writer: RecordWriter, project: string, checkout: string, signal?: AbortSignal,
): Promise<void> {
  try {
    const { nativeRequest } = await import("../judge/native.js");
    if (signal?.aborted || !automaticCheckoutEnabled(writer, project, checkout) || realPath(checkout) !== checkout) return;
    await nativeRequest({
      action: "evaluate", checkout, project_id: project, mex_home: writer.location.home,
      record_directory: writer.location.directory, store: true,
    }, signal);
  } catch { /* Leave missing results for a later check. Never infer success from a saved rule. */ }
}
