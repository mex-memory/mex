import { openHooksReadOnly, openRecordReadOnly } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";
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

export interface KnownFolder { path: string; repoId: string; status: "settingUp" | "setUp" }

export function recordedSetupFolders(location: LocationOptions): KnownFolder[] {
  return readStore(openRecordReadOnly, location, reader => reader?.all<{
    path: string; repoId: string; pending: number;
  }>(`SELECT path,project_id AS repoId, (state<>'on' AND EXISTS (
    SELECT 1 FROM jobs WHERE project_id=checkouts.project_id AND kind='file-index' AND state IN ('queued','running','waiting')
  )) AS pending FROM checkouts ORDER BY path LIMIT 8192`).map(({ path, repoId, pending }) => ({
    path, repoId, status: pending ? "settingUp" : "setUp",
  })) ?? []);
}
