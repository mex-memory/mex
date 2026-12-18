import { useEffect } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import type { MachineSetupRun } from "@mex/hub-contracts/machine";
import { queryOptions, type ControlConnection } from "./data";
import { getSetup, getSetupRuns } from "./setup-api";

const going: readonly MachineSetupRun["state"][] = ["queued", "running", "waiting", "needsYou"];

/** Only the newest selection can be preselected for a new Deep analysis. */
export function latestSelection(runs: readonly MachineSetupRun[]): MachineSetupRun[] {
  const newest = runs[0];
  if (!newest) return [];
  return newest.groupId === null ? [newest] : runs.filter(run => run.groupId === newest.groupId);
}

/** The repos picked together in the newest setup, plus any other that hasn't finished. Newest first, as MEX sends them. */
export function currentSetup(runs: readonly MachineSetupRun[]): MachineSetupRun[] {
  const [newest] = runs;
  return runs.filter(run => run === newest || run.groupId !== null && run.groupId === newest!.groupId || going.includes(run.state));
}

/** Refreshed by the same "setup" change events as the Setup page. */
export function useSetupRuns({ events, reportDataError }: Pick<ControlConnection, "events" | "reportDataError">, enabled = true) {
  const query = useQuery({ ...queryOptions(events), enabled, queryKey: ["setup", "runs"], queryFn: ({ signal }) => getSetupRuns(signal) });
  useEffect(() => { if (query.error) reportDataError(query.error); }, [query.error, reportDataError]);
  return query;
}

export function useSetupRunDetails(runs: readonly MachineSetupRun[], events: ControlConnection["events"]) {
  const ids = [...new Set(runs.flatMap(({ repoId }) => repoId ? [repoId] : []))];
  const queries = useQueries({ queries: ids.map(id => ({
    ...queryOptions(events), placeholderData: undefined,
    queryKey: ["setup", id], queryFn: ({ signal }: { signal: AbortSignal }) => getSetup(id, signal),
  })) });
  return new Map(ids.map((id, index) => [id, queries[index]!]));
}
