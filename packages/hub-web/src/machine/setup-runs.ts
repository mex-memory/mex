import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { useQueries, useQuery } from "@tanstack/react-query";
import type { MachineSetupRun, MachineSetupSnapshot } from "@mex/hub-contracts/machine";
import { queryOptions, type ControlConnection } from "./data";
import { getSetup, getSetupRuns } from "./setup-api";
import { setupInProgress } from "./setup-journey";

const going: readonly MachineSetupRun["state"][] = ["queued", "running", "waiting", "needsYou"];

/** Keep a browser selection across reloads and Back, even if another tab starts a newer batch. */
export function useScanSelection() {
  const { state } = useLocation();
  return Array.isArray(state?.scanIds) ? state as { scanIds: string[]; offerIds?: string[]; advance?: boolean } : null;
}

/** Use the requested runs, or the newest selection when opening Deep analysis directly. */
export function latestSelection(runs: readonly MachineSetupRun[], ids?: readonly string[]): MachineSetupRun[] {
  if (ids) return runs.filter(run => ids.includes(run.runId));
  const newest = runs[0];
  if (!newest) return [];
  return newest.groupId === null ? [newest] : runs.filter(run => run.groupId === newest.groupId);
}

/** The repos picked together in the newest setup, plus any other that hasn't finished. Newest first, as MEX sends them. */
export function currentSetup(runs: readonly MachineSetupRun[], ids?: readonly string[]): MachineSetupRun[] {
  if (ids) return latestSelection(runs, ids);
  const [newest] = runs;
  return runs.filter(run => run === newest || run.groupId !== null && run.groupId === newest!.groupId || going.includes(run.state));
}

/** Refreshed by the same "setup" change events as the Setup page. */
export function useSetupRuns({ events, reportDataError }: Pick<ControlConnection, "events" | "reportDataError">, enabled = true) {
  const options = queryOptions(events);
  const query = useQuery({
    ...options, enabled, queryKey: ["setup", "runs"], queryFn: ({ signal }) => getSetupRuns(signal),
    // A final change event can arrive during an earlier read and be coalesced with it.
    refetchInterval: query => query.state.data?.runs.some(setupInProgress) ? 10_000 : options.refetchInterval,
  });
  useEffect(() => { if (query.error) reportDataError(query.error); }, [query.error, reportDataError]);
  return query;
}

export function useSetupRunDetails(runs: readonly MachineSetupRun[], events: ControlConnection["events"]) {
  const ids = [...new Set(runs.flatMap(({ repoId }) => repoId ? [repoId] : []))];
  const options = queryOptions(events);
  const queries = useQueries({ queries: ids.map(id => ({
    ...options, placeholderData: undefined,
    refetchInterval: ({ state }: { state: { data?: MachineSetupSnapshot } }) =>
      state.data?.updatingSince ? 2_000 : state.data?.repo === null ? 10_000 : options.refetchInterval,
    queryKey: ["setup", id], queryFn: ({ signal }: { signal: AbortSignal }) => getSetup(id, signal),
  })) });
  return new Map(ids.map((id, index) => [id, queries[index]!]));
}
