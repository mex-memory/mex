import type { RecordWriter } from "../record/index.js";
import { enqueueJobIn, inJobTransaction, ownerId, ownerPid, processAlive, updateForegroundJob, type JobRow } from "../record/jobs.js";
import type { SetupPlace } from "./free-setup.js";
import { REPO_SETUP, setupCheckpoint, setupForPath, setupParams, setupStillGoing, type SetupCheckpoint, type SetupJobParams } from "./setup-job-state.js";

export function reserveTerminalSetup(writer: RecordWriter, place: SetupPlace, caller: SetupJobParams["caller"], install: boolean) {
  const owner = ownerId("foreground");
  return inJobTransaction(writer.db, () => {
    const previous = setupForPath(writer, place.root);
    if (previous && setupStillGoing(writer, previous)) {
      const pid = previous.owner ? ownerPid(previous.owner) : undefined;
      // A terminal rerun may take back an interrupted terminal setup. Browser
      // requests leave it to the background worker's normal recovery instead.
      if (setupParams(previous).source === "terminal" && (previous.state === "queued" ||
        (previous.state === "running" && pid !== undefined && !processAlive(pid)))) {
        writer.db.prepare("UPDATE jobs SET state='running',owner=?,checkpoint=NULL,reason=NULL,progress=NULL WHERE id=?")
          .run(owner, previous.id);
        return { id: previous.id, owner };
      }
      // A completed terminal run can be requested again normally. Its child
      // jobs are already deduplicated, even when a no-wait terminal left them.
      if (previous.state !== "done" || setupParams(previous).source === "browser") {
        return { existing: previous };
      }
    }
    const params: SetupJobParams = { path: place.root, git: place.kind === "git", caller, install, source: "terminal" };
    const result = enqueueJobIn(writer, { kind: REPO_SETUP, owner, params, manual: true });
    return result.existing ? { existing: result.job } : { id: result.job.id, owner };
  });
}

export function publishTerminalSetup(writer: RecordWriter, run: { id: string; owner: string }, checkpoint: SetupCheckpoint,
  state: "running" | "done" | "cancelled" = "running") {
  updateForegroundJob(writer, run.id, run.owner, checkpoint, state);
}

export async function runningSetupLink(writer: RecordWriter, job: JobRow, signIn: boolean): Promise<string> {
  const { preferredPort, readBound, mintBootstrap } = await import("../hub/machine/state.js");
  const bound = readBound(writer);
  const address = `http://127.0.0.1:${bound?.port ?? preferredPort(writer)}`;
  const repoId = setupCheckpoint(job).repoId;
  const path = repoId ? `/repos/${encodeURIComponent(repoId)}/setup` : "/";
  return address + path + (bound && signIn ? "#token=" + mintBootstrap(writer) : "");
}
