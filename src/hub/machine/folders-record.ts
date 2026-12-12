import { openHooksReadOnly, openRecordReadOnly } from "../../record/index.js";
import { recordLocation, type LocationOptions } from "../../record/location.js";
import { readFactFile, type SetupRun } from "../../repo-start/facts.js";
import { REPO_SETUP } from "../../repo-start/setup-job-state.js";
import { machineTime } from "./machine-projects.js";
import { readStore } from "./read.js";

export type CandidateAgent = "claude-code" | "codex";
export interface FolderSighting { path: string; agent: CandidateAgent; at: string }
export const candidateAgents = ["claude-code", "codex"] as const;

export function recordedFolderSightings(location: LocationOptions): FolderSighting[] {
  return readStore(openHooksReadOnly, location, reader => (reader?.all<{
    checkout: string; agent: CandidateAgent; last_seen_at: string;
  }>(`SELECT checkout,agent,last_seen_at FROM sessions WHERE agent IN ('claude-code','codex')
    ORDER BY last_seen_at DESC,session_id DESC LIMIT 1000`) ?? []).flatMap(row => {
    const at = machineTime(row.last_seen_at);
    return at ? [{ path: row.checkout, agent: row.agent, at }] : [];
  }));
}

export interface KnownFolder { path: string; repoId?: string; status: "settingUp" | "setUp" }

/** The same three answers the start route gives. A repo MEX only knows about can still be set up. */
export function recordedSetupFolders(location: LocationOptions): KnownFolder[] {
  return readStore(openRecordReadOnly, location, reader => {
    if (!reader) return [];
    const record = recordLocation({ ...location, create: false });
    const checkouts = reader.all<{ path: string; repoId: string; reading: number }>(`SELECT path,project_id AS repoId, EXISTS (
      SELECT 1 FROM jobs JOIN settings ON scope='manual-job' AND key=jobs.id
      WHERE project_id=checkouts.project_id AND kind='file-index' AND json_extract(params,'$.checkout')=checkouts.path
        AND state IN ('queued','running','waiting','paused')
    ) AS reading FROM checkouts ORDER BY path LIMIT 2048`);
    const folders = new Map<string, KnownFolder>();
    for (const { path, repoId, reading } of checkouts) {
      const setup = readFactFile<SetupRun>(record, repoId, "setup.json", 16 << 10);
      if (!setup || setup.checkout !== undefined && setup.checkout !== path) continue;
      folders.set(path, { path, repoId, status: reading ? "settingUp" : "setUp" });
    }
    // A browser setup is queued before its repo is registered. Newest last, so it decides.
    for (const run of reader.all<{ path: string; repoId: string | null; state: string; reading: number }>(`SELECT
        json_extract(params,'$.path') AS path, json_extract(checkpoint,'$.repoId') AS repoId, state,
        EXISTS (SELECT 1 FROM json_each(jobs.checkpoint,'$.jobs') AS child JOIN jobs AS dependency
          ON dependency.id=json_extract(child.value,'$.id') WHERE dependency.state IN ('queued','running','waiting','paused')) AS reading
      FROM jobs WHERE kind=? AND state!='cancelled' ORDER BY created_at,rowid LIMIT 2048`, REPO_SETUP)) {
      const finished = (run.state === "done" || run.state === "done with gaps") && !run.reading;
      if (run.state === "failed" && folders.has(run.path)) continue;
      folders.set(run.path, { path: run.path, repoId: run.repoId ?? undefined, status: finished ? "setUp" : "settingUp" });
    }
    return [...folders.values()];
  });
}
