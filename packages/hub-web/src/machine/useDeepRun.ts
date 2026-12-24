import { useQuery } from "@tanstack/react-query";
import { queryOptions, type ControlConnection } from "./data";
import { getDeepRun } from "./setup-api";

export function useDeepRun(repoId: string | undefined, live: ControlConnection | undefined, jobId?: string, unopened?: boolean) {
  return useQuery({
    queryKey: ["deep-run", repoId, jobId, unopened], queryFn: ({ signal }) => getDeepRun(repoId!, signal, jobId, unopened),
    ...queryOptions(live?.events ?? "connecting"), placeholderData: undefined, enabled: !!repoId && !!live,
    refetchInterval: current => {
      const state = current.state.data?.run?.state;
      return state === "running" || state === "waiting" || state === "queued" ? 2_000 : queryOptions(live?.events ?? "connecting").refetchInterval;
    },
  });
}
