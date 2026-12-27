import { useEffect } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import type { MachineAgentSessionDetail, MachineAgentSessions } from "@mex/hub-contracts/machine";
import { getSessionDetail, getSessions, getUsage, postSessionPause, postUsageRefresh, type SessionFilters } from "./activity-api";
import { queryOptions, type ControlConnection } from "./data";

const sessionsKey = ["sessions"] as const;
const sessionListKey = [...sessionsKey, "list"] as const;
const sessionKey = (id: string) => [...sessionsKey, "detail", id] as const;

export function useActivityError(error: unknown, reportDataError: ControlConnection["reportDataError"]) {
  useEffect(() => {
    if (error) reportDataError(error);
  }, [error, reportDataError]);
}

export function useSessions(filters: SessionFilters, live: ControlConnection, enabled = true) {
  const query = useInfiniteQuery({
    ...queryOptions(live.events), placeholderData: undefined,
    queryKey: [...sessionListKey, filters], enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => getSessions(filters, pageParam, signal),
    getNextPageParam: (last, _pages, _previous, cursors) => cursors.includes(last.next) ? undefined : last.next,
  });
  useActivityError(enabled && query.error, live.reportDataError);
  return query;
}

export function useSessionDetail(id: string, live: ControlConnection) {
  const query = useInfiniteQuery({
    ...queryOptions(live.events), placeholderData: undefined,
    queryKey: sessionKey(id),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => getSessionDetail(id, pageParam, signal),
    getNextPageParam: (last, _pages, _previous, cursors) => cursors.includes(last.next) ? undefined : last.next,
  });
  useActivityError(query.error, live.reportDataError);
  return query;
}

export function useSessionPause(id: string, { csrfToken, reportDataError }: ControlConnection) {
  const client = useQueryClient();
  return useMutation({
    networkMode: "always", retry: false,
    mutationFn: (paused: boolean) => postSessionPause(id, paused, csrfToken),
    onSuccess: async (session) => {
      await client.cancelQueries({ queryKey: sessionKey(id), exact: true });
      client.setQueryData<InfiniteData<MachineAgentSessionDetail>>(sessionKey(id), current => current && ({
        ...current, pages: current.pages.map(page => ({ ...page, session })),
      }));
      client.setQueriesData<InfiniteData<MachineAgentSessions>>({ queryKey: sessionListKey }, current => current && ({
        ...current, pages: current.pages.map(page => ({
          ...page, sessions: page.sessions.map(row => row.id === session.id ? session : row),
        })),
      }));
      void client.invalidateQueries({ queryKey: sessionsKey });
    },
    onError: (error) => {
      reportDataError(error);
      void client.invalidateQueries({ queryKey: sessionKey(id) });
    },
  });
}

export function useUsage(repo: string | undefined, live: ControlConnection) {
  const query = useQuery({
    ...queryOptions(live.events), placeholderData: undefined,
    queryKey: ["usage", repo], queryFn: ({ signal }) => getUsage(repo, signal),
  });
  useActivityError(query.error, live.reportDataError);
  return query;
}

export function useUsageRefresh({ csrfToken, reportDataError }: ControlConnection) {
  const client = useQueryClient();
  return useMutation({
    networkMode: "always", retry: false,
    mutationFn: () => postUsageRefresh(csrfToken),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["usage"] }, { throwOnError: true });
      void client.invalidateQueries({ queryKey: ["settings"], exact: true });
    },
    onError: reportDataError,
  });
}
