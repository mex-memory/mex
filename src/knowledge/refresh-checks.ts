import { automaticCheckoutEnabled } from "../controls/index.js";
import type { RecordWriter } from "../record/index.js";
import { realPath } from "../record/project.js";

/** Background refresh only. Keep optional upgrades out of setup, hooks and
 * explicit checks. Current verdicts come first and have their own `checkMs`,
 * so missing history or a slow upgrade can't hold them back. Notes that gained
 * checks are evaluated again before this returns. */
export async function maintainKnowledge(
  writer: RecordWriter, project: string, checkout: string, signal?: AbortSignal, checkMs?: number,
): Promise<void> {
  const check = () => {
    const limits = [signal, checkMs === undefined ? undefined : AbortSignal.timeout(checkMs)].filter(item => item !== undefined);
    return refreshKnowledgeChecks(writer, project, checkout, limits.length ? AbortSignal.any(limits) : undefined, "incremental");
  };
  await check();
  let upgraded = 0;
  try {
    if (signal?.aborted || !automaticCheckoutEnabled(writer, project, checkout)) return;
    if (writer.db.prepare("SELECT 1 FROM settings WHERE scope=? AND key GLOB 'learning.deep.note.*' LIMIT 1").get(project)) {
      const { upgradeLearnedChecks } = await import("./upgrade-learned.js");
      upgraded = await upgradeLearnedChecks(writer, project, checkout, signal);
    }
  } catch { /* A later refresh can retry the original pin. */ }
  try {
    if (!signal?.aborted && writer.db.prepare("SELECT 1 FROM settings WHERE scope=? AND (key GLOB 'knowledge.gate.mx_setup*' OR key GLOB 'knowledge.gate.mx_fact*') LIMIT 1").get(project)) {
      const { upgradeSetupChecks } = await import("./upgrade-setup.js");
      upgraded += await upgradeSetupChecks(writer, project, checkout, signal);
    }
  } catch { /* Keep the old checks if original inputs or the recorder are unavailable. */ }
  if (upgraded) await check();
}

/**
 * Save the native evaluator's results for this checkout, even before the
 * first agent session. Call only after publication, outside the transaction.
 * An unavailable checker must never cause setup or paid work to run again.
 */
export async function refreshKnowledgeChecks(
  writer: RecordWriter, project: string, checkout: string, signal?: AbortSignal, mode: "force" | "incremental" = "force",
): Promise<void> {
  try {
    if (!signal?.aborted && automaticCheckoutEnabled(writer, project, checkout) && realPath(checkout) === checkout) {
      const { retireUnsupportedInferences } = await import("./retire-unsupported.js");
      retireUnsupportedInferences(writer, project, checkout, signal);
    }
  } catch { /* A later refresh retries retirement of unsupported inferences. */ }
  try {
    const { nativeRequest } = await import("../judge/native.js");
    if (signal?.aborted || !automaticCheckoutEnabled(writer, project, checkout) || realPath(checkout) !== checkout) return;
    await nativeRequest({
      action: "evaluate", checkout, project_id: project, mex_home: writer.location.home,
      record_directory: writer.location.directory, store: true, ...(mode === "incremental" ? { incremental: true } : {}),
    }, signal);
  } catch { /* Leave missing results for a later check. Never infer success from a saved rule. */ }
}

/** While the dashboard is in use, cover edits made outside an agent too.
 * One enabled checkout per minute. No watcher per file, model, or network.
 * Leave another project's turn intact even if the current store is busy.
 * The record says which saved runs are due, so nothing is remembered here and
 * runs finished while the dashboard is open get their turn. */
export function dashboardRefresh() {
  let previous = "";
  return async (writer: RecordWriter, signal: AbortSignal) => {
    const row = writer.db.prepare(`SELECT path, project_id FROM checkouts
      WHERE provisional IS NULL AND state='on'
      ORDER BY path<=?, path LIMIT 1`).get(previous) as { path: string; project_id: string } | undefined;
    if (!row) return;
    previous = row.path;
    if (writer.db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND state='running' LIMIT 1").get(row.project_id)) return;
    await maintainKnowledge(writer, row.project_id, row.path, signal, 10_000);
  };
}
