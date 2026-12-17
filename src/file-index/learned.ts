import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { automaticWorkEnabled, checkoutOn } from "../controls/index.js";
import type { RecordWriter } from "../record/index.js";
import { enqueueJob, jobKind, type BatchContext } from "../record/jobs.js";
import { realPath } from "../record/project.js";
import { checkoutKey, indexDirectory, pointerFile } from "./store.js";
import type { IndexJobParams } from "./job.js";

// Setup usually queued this already. A standalone learning run can finish
// on an enabled checkout that has never had its own file index. Only a
// missing pointer is a reason to start. Leave unreadable or newer ones alone.
function needsIndex(writer: RecordWriter, project: string, checkout: string): boolean {
  try {
    const row = writer.checkout(checkout);
    if (row?.project_id !== project || row.path !== checkout || !checkoutOn(row) || !automaticWorkEnabled(writer, project)) return false;
    return realPath(checkout) === checkout && lstatSync(pointerFile(indexDirectory(writer.location.directory, project),
      checkoutKey(checkout)), { throwIfNoEntry: false }) === undefined;
  } catch { return false; }
}

// A sibling worktree being on does not grant permission to index this one.
// Publication could have been rolled back between enqueue and execution.
export function canIndexLearned(writer: RecordWriter, project: string, checkout: string, parent: string, id: string): boolean {
  // A later request owns the build, even when it has since been paused or cancelled.
  const latest = writer.db.prepare("SELECT id FROM jobs WHERE project_id=? AND kind='file-index' AND json_extract(params,'$.checkout')=? ORDER BY rowid DESC LIMIT 1")
    .get(project, checkout);
  if (latest?.id !== id) return false;
  return !!writer.db.prepare("SELECT 1 FROM jobs WHERE id=? AND project_id=? AND kind='learn-deeper' AND state IN ('done','done with gaps') AND json_extract(params,'$.checkout')=?")
    .get(parent, project, checkout) && needsIndex(writer, project, checkout);
}

class SkipIndex extends Error {}

// Publication can register literals only in an existing index directory.
// On the first build, collect them before the builder reads its pattern set.
// Setup may already own that build when the learner finishes.
export async function registerFirstPatterns(writer: RecordWriter, project: string): Promise<void> {
  const directory = indexDirectory(writer.location.directory, project);
  if (existsSync(directory) || !writer.db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND kind='learn-deeper' AND results>0 LIMIT 1").get(project)) return;
  const [{ readNotes }, { parseEntry }, { registerPatterns }] = await Promise.all([
    import("../knowledge/personal-store.js"), import("../knowledge/entry.js"), import("../knowledge/check.js"),
  ]);
  const entries = [...readNotes(writer.location.home, project).files.values()].map(parseEntry).filter(entry => entry.mex.status === "active");
  if (!entries.length) return;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  registerPatterns(writer.location.directory, project, entries);
}

export async function queueLearnedIndex({ writer, job, signal }: BatchContext, checkout: string): Promise<void> {
  const projectId = job.project_id;
  if (!projectId || job.kind !== "learn-deeper" || signal?.aborted || !needsIndex(writer, projectId, checkout)) return;
  if (!jobKind("file-index")) await import("./job.js");
  try {
    enqueueJob(writer, {
      kind: "file-index", projectId, params: { checkout, learnedFor: job.id } satisfies IndexJobParams,
      seed(db, queued) {
        // Check under the enqueue transaction. Do not restart a failed or
        // cancelled build, or race a request to pause or undo learning.
        const owner = db.prepare("SELECT 1 FROM jobs WHERE id=? AND state='running' AND owner=? AND request IS NULL")
          .get(job.id, job.owner);
        const last = db.prepare("SELECT state FROM jobs WHERE project_id=? AND kind='file-index' AND id<>? AND json_extract(params,'$.checkout')=? ORDER BY rowid DESC LIMIT 1")
          .get(projectId, queued.id, checkout);
        if (!owner || signal?.aborted || !needsIndex(writer, projectId, checkout)
          || last && last.state !== "done" && last.state !== "done with gaps") throw new SkipIndex();
      },
    });
  } catch (error) {
    if (!(error instanceof SkipIndex)) throw error;
  }
}
