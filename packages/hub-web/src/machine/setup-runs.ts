import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import type { MachineSetupRun } from "@mex/hub-contracts/machine";
import { queryOptions, type ControlConnection } from "./data";
import { getSetupRuns } from "./setup-api";

const going: readonly MachineSetupRun["state"][] = ["queued", "running", "waiting", "needsYou"];

/** The repos picked together in the newest setup, plus any other that hasn't finished. Newest first, as MEX sends them. */
export function currentSetup(runs: readonly MachineSetupRun[]): MachineSetupRun[] {
  const [newest] = runs;
  return runs.filter(run => run === newest || run.groupId !== null && run.groupId === newest!.groupId || going.includes(run.state));
}

/** Refreshed by the same "setup" change events as the Setup page. */
export function useSetupRuns({ events, reportDataError }: Pick<ControlConnection, "events" | "reportDataError">) {
  const query = useQuery({ queryKey: ["setup", "runs"], queryFn: ({ signal }) => getSetupRuns(signal), ...queryOptions(events) });
  useEffect(() => { if (query.error) reportDataError(query.error); }, [query.error, reportDataError]);
  return query;
}
