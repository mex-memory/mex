import { useEffect, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MachineChangeEventSchema, type MachineJobActionRequest } from "@mex/hub-contracts/machine";
import { getHome, getJobs, getReviewCounts, HubProblemError, postJobAction, signOut } from "./api";
import type { MachineHookGuardNeed, MachineRepoActionRequest } from "@mex/hub-contracts/machine";
import {
  answerHookQuestion, changeSetting, checkAgentsAgain, checkHealthAgain, getAgent, getAgents, getHealth, getSettings, getUninstallPreview,
  previewAgentRepair, repairAgent, restoreCopy, runRepoAction, uninstallMex, type HookAnswer, type SettingsChange,
} from "./control-api";
import { retryKnowledgeBusy } from "./knowledge-write-state";
import type { BrowserAgentRepair, HubJob, JobAction, MachineAgent } from "./types";

const JOBS_KEY = ["jobs"];
const POLL_MS = 10_000;
/** mex sends a heartbeat every 25 seconds. A minute without one means something holds the stream back. */
const SILENCE_MS = 60_000;
export type HubEventState = "connecting" | "open" | "reconnecting" | "polling";

export function queryOptions(events: HubEventState) {
  return {
    placeholderData: keepPreviousData,
    refetchInterval: events === "open" ? false as const : POLL_MS,
    refetchIntervalInBackground: true,
    retry: false as const,
    networkMode: "always" as const,
  };
}

export function useHome(events: HubEventState, enabled: boolean) {
  const [tz] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const options = queryOptions(events);
  return useQuery({
    queryKey: ["home", tz], queryFn: () => getHome(tz), ...options, enabled,
    refetchInterval: query => query.state.data?.activityUpdating || query.state.data?.pending
      ? POLL_MS : options.refetchInterval,
  });
}

export function useReviewCount(events: HubEventState, enabled = true) {
  return useQuery({ queryKey: ["review", "counts"], queryFn: getReviewCounts, ...queryOptions(events), enabled });
}

export function useJobs(events: HubEventState, job?: string, enabled = true) {
  return useQuery({ queryKey: job ? [...JOBS_KEY, job] : JOBS_KEY, queryFn: () => getJobs(job), ...queryOptions(events), enabled });
}

const agentsKey = ["agents"] as const;
const agentKey = (agent: string | undefined) => ["agents", agent] as const;
const settingsKey = ["settings"] as const;

export interface ControlConnection {
  events: HubEventState;
  csrfToken: string;
  reportDataError: (error: unknown) => void;
  onCodexChecked?: (agent?: MachineAgent) => void;
}

export function useAgents(events: HubEventState, enabled = true) {
  return useQuery({ queryKey: agentsKey, queryFn: ({ signal }) => getAgents(signal),
    ...queryOptions(events), placeholderData: undefined, enabled });
}

export function useAgent(events: HubEventState, agent: string | undefined) {
  return useQuery({ queryKey: agentKey(agent), queryFn: ({ signal }) => getAgent(agent!, signal),
    ...queryOptions(events), placeholderData: undefined, enabled: agent !== undefined });
}

export function useSettings(events: HubEventState, enabled = true) {
  return useQuery({
    queryKey: settingsKey, queryFn: ({ signal }) => getSettings(signal),
    ...queryOptions(events), placeholderData: undefined, enabled,
  });
}

export function useUninstallPreview(events: HubEventState, enabled = true) {
  return useQuery({
    queryKey: ["settings", "uninstall"], queryFn: ({ signal }) => getUninstallPreview(signal),
    ...queryOptions(events), placeholderData: undefined, enabled,
  });
}

export function useHealth(events: HubEventState, enabled = true) {
  const options = queryOptions(events);
  return useQuery({
    queryKey: ["settings", "health"], queryFn: ({ signal }) => getHealth(signal),
    ...options, placeholderData: undefined, enabled,
    // The first read starts the checks; ask again until they finish.
    refetchInterval: query => !query.state.data || query.state.data.health && !query.state.data.updatingSince ? options.refetchInterval : 1_000,
  });
}

/** One-off writes on Settings: repo actions, restore and uninstall. Each gets its own request key. */
export function useSettingsActions({ csrfToken, reportDataError }: ControlConnection) {
  const client = useQueryClient();
  const credentials = () => ({ csrfToken, idempotencyKey: crypto.randomUUID() });
  const refresh = () => { for (const queryKey of [settingsKey, ["home"], ["jobs"], ["machine", "projects"]]) void client.invalidateQueries({ queryKey }); };
  return {
    repoAction: (repoId: string, request: MachineRepoActionRequest) => runRepoAction(repoId, request, credentials())
      .then(result => { refresh(); return result; }, error => { reportDataError(error); throw error; }),
    checkAgain: () => checkHealthAgain(credentials()).then(result => {
      client.setQueryData(["settings", "health"], { health: result.health });
      void client.invalidateQueries({ queryKey: agentsKey });
      return result;
    }),
    restore: (date: string) => restoreCopy(date, credentials()).then(result => { void client.invalidateQueries(); return result; }),
    uninstall: (request: { purge: boolean; typed?: string }) => uninstallMex(request, credentials()),
  };
}

export function useAgentRepair({ csrfToken, reportDataError }: ControlConnection) {
  const client = useQueryClient();
  const prepare = useMutation({
    networkMode: "always", retry: false,
    mutationFn: ({ id, onRetry }: { id: MachineAgent["id"]; onRetry: () => void }) => {
      const credentials = { csrfToken, idempotencyKey: crypto.randomUUID() };
      return retryKnowledgeBusy(() => previewAgentRepair(id, credentials), onRetry);
    },
    onError: (error) => {
      reportDataError(error);
      void client.invalidateQueries({ queryKey: agentsKey });
    },
  });
  const repair = useMutation({
    networkMode: "always", retry: false,
    mutationFn: ({ preview, onRetry }: { preview: BrowserAgentRepair; onRetry: () => void }) => {
      const credentials = { csrfToken, idempotencyKey: crypto.randomUUID() };
      return retryKnowledgeBusy(() => repairAgent(preview, credentials), onRetry);
    },
    onSuccess: ({ agent }) => {
      client.setQueryData<Awaited<ReturnType<typeof getAgents>>>(agentsKey, current => current
        ? { ...current, agents: current.agents?.map(item => item.id === agent.id ? agent : item) } : undefined);
      client.setQueryData(agentKey(agent.id), { agent });
      void client.invalidateQueries({ queryKey: agentsKey });
      void client.invalidateQueries({ queryKey: ["settings", "uninstall"] });
    },
    onError: (error) => {
      reportDataError(error);
      if (error instanceof HubProblemError && error.status === 409) void client.invalidateQueries({ queryKey: agentsKey });
    },
  });
  return { prepare: prepare.mutateAsync, repair: repair.mutateAsync };
}

/** "Check again": re-detect the agents right now and show the answer everywhere that reads them. */
export function useCheckAgentsAgain(live?: Pick<ControlConnection, "reportDataError" | "onCodexChecked">, checkingCodex = true) {
  const client = useQueryClient();
  return useMutation({
    networkMode: "always", retry: false,
    mutationFn: () => checkAgentsAgain(),
    onSuccess: async (snapshot) => {
      // A poll started before this check must not restore the old approval prompt.
      await client.cancelQueries({ queryKey: agentsKey });
      client.setQueryData(agentsKey, snapshot);
      const { agents, hookGuard, pathWarning, issue } = snapshot;
      for (const agent of agents ?? []) client.setQueryData(agentKey(agent.id), { agent, hookGuard, pathWarning, issue });
      client.setQueryData<HookAnswered[]>(hookAnswersKey, []);
      void client.invalidateQueries({ queryKey: ["settings", "health"] });
      if (checkingCodex) live?.onCodexChecked?.(agents?.find(agent => agent.id === "codex"));
    },
    onError: (error) => live?.reportDataError(error),
  });
}

/** A Put back / Leave off answer, kept on its card until the next hook check. */
export interface HookAnswered { need: MachineHookGuardNeed; action: HookAnswer["action"]; at: number }
const hookAnswersKey = ["hook-answers"] as const;
/** The background checks hooks every 3 minutes; Check again checks at once. Either ends the note. */
export const HOOK_ANSWER_SHOWN_MS = 3 * 60_000;

/** Answers given on this page since the last hook check. */
export function useHookAnswers(): HookAnswered[] {
  const client = useQueryClient();
  return useQuery({
    queryKey: hookAnswersKey, queryFn: () => client.getQueryData<HookAnswered[]>(hookAnswersKey) ?? [],
    initialData: [] as HookAnswered[], staleTime: Infinity, gcTime: Infinity,
  }).data;
}

/** Put back / Leave off, for the current "removed again" question. */
export function useHookAnswer(live?: ControlConnection) {
  const client = useQueryClient();
  return useMutation({
    networkMode: "always", retry: false,
    mutationFn: ({ agent, answer, onRetry }: { agent: MachineAgent["id"]; answer: HookAnswer; need?: MachineHookGuardNeed; onRetry: () => void }) => {
      if (!live) throw new Error("Answer from your mex dashboard, or run mex doctor hooks.");
      const credentials = { csrfToken: live.csrfToken, idempotencyKey: crypto.randomUUID() };
      return retryKnowledgeBusy(() => answerHookQuestion(agent, answer, credentials), onRetry);
    },
    onSuccess: ({ hookGuard, resolved }, { need, answer }) => {
      if (resolved && need) {
        const at = Date.now();
        client.setQueryData<HookAnswered[]>(hookAnswersKey, (current = []) =>
          [...current.filter(item => item.need.agent !== need.agent), { need, action: answer.action, at }]);
        setTimeout(() => client.setQueryData<HookAnswered[]>(hookAnswersKey, (current = []) => current.filter(item => item.at !== at)), HOOK_ANSWER_SHOWN_MS);
      }
      client.setQueryData<Awaited<ReturnType<typeof getAgents>>>(agentsKey, current => current ? { ...current, hookGuard } : current);
      void client.invalidateQueries({ queryKey: agentsKey });
    },
    onError: (error) => {
      live?.reportDataError(error);
      void client.invalidateQueries({ queryKey: agentsKey });
    },
  });
}

export function useSettingChange({ csrfToken, reportDataError }: ControlConnection) {
  const client = useQueryClient();
  return useMutation({
    networkMode: "always", retry: false,
    mutationFn: ({ change, revision, onRetry }: { change: SettingsChange; revision: string; onRetry: () => void }) => {
      const credentials = { csrfToken, idempotencyKey: crypto.randomUUID() };
      return retryKnowledgeBusy(() => changeSetting(change, revision, credentials), onRetry);
    },
    onSuccess: () => {
      for (const queryKey of [settingsKey, ["home"], ["machine", "projects"]]) void client.invalidateQueries({ queryKey });
    },
    onError: (error) => {
      reportDataError(error);
      if (error instanceof HubProblemError && error.status === 409) void client.invalidateQueries({ queryKey: settingsKey });
    },
  }).mutateAsync;
}

/** After signing out, the session check finds no cookie and shows the sign-in screen. */
export function useSignOut({ csrfToken, reportDataError }: ControlConnection) {
  return useMutation({
    networkMode: "always", retry: false,
    mutationFn: (scope: "thisBrowser" | "everywhere") => signOut(scope, csrfToken),
    onSuccess: () => reportDataError(new HubProblemError(401)),
    onError: reportDataError,
  }).mutateAsync;
}

export function useHubEvents(checkSession: () => void): HubEventState {
  const client = useQueryClient();
  const [state, setState] = useState<HubEventState>("connecting");

  useEffect(() => {
    if (typeof EventSource === "undefined") { setState("polling"); return; }
    let source: EventSource | undefined;
    let retry: number | undefined;
    let fallback: number | undefined;
    let silence: number | undefined;
    let delay = 1_000;
    const refresh = (topic: string) => client.invalidateQueries({ queryKey: [topic] }, { cancelRefetch: false });
    const onChange = (event: Event) => {
      if (!(event instanceof MessageEvent) || typeof event.data !== "string") return;
      let data: unknown;
      try { data = JSON.parse(event.data); } catch { return; }
      const parsed = MachineChangeEventSchema.safeParse(data);
      if (parsed.success) {
        const topics = new Set(parsed.data.topics);
        if (topics.has("review")) void client.invalidateQueries({ queryKey: ["machine", "projects"] }, { cancelRefetch: false });
        if (topics.has("home") || topics.has("knowledge")) topics.add("review");
        if (topics.has("jobs") || topics.has("knowledge")) void refresh("deep-run");
        for (const topic of topics) void refresh(topic);
      }
    };

    function stopFallback() {
      window.clearTimeout(fallback);
      fallback = undefined;
    }

    function startFallback() {
      if (fallback === undefined) fallback = window.setTimeout(() => setState("polling"), POLL_MS);
    }

    function disconnect() {
      window.clearTimeout(silence);
      source?.removeEventListener("change", onChange);
      source?.close();
      source = undefined;
    }

    function connect() {
      const stream = new EventSource("/api/v1/events");
      source = stream;
      stream.addEventListener("change", onChange);
      let live = false;
      // A proxy can pass the headers on and hold the body back, so only a heartbeat proves the stream works.
      stream.addEventListener("heartbeat", async () => {
        if (source !== stream) return;
        window.clearTimeout(silence);
        silence = window.setTimeout(() => {
          live = false;
          setState("polling");
        }, SILENCE_MS);
        if (live) return;
        live = true;
        // Re-read before clearing the reconnect notice. The stream carries only change signals.
        await Promise.all(["home", "jobs", "knowledge", "review", "agents", "settings", "setup", "deep-run", "sessions", "usage"]
          .map(refresh).concat(refresh("machine")));
        if (source !== stream || !live) return;
        stopFallback();
        delay = 1_000;
        setState("open");
      });
      stream.onerror = () => {
        if (source !== stream) return;
        const closed = stream.readyState === EventSource.CLOSED;
        disconnect();
        if (closed) {
          stopFallback();
          setState("polling");
        } else {
          startFallback();
          setState(current => current === "polling" ? current : "reconnecting");
        }
        // EventSource doesn't expose HTTP status. The session check detects sign-out or removal.
        checkSession();
        retry = window.setTimeout(connect, delay);
        delay = Math.min(2 * delay, POLL_MS);
      };
    }

    startFallback();
    connect();
    return () => {
      stopFallback();
      window.clearTimeout(retry);
      disconnect();
    };
  }, [checkSession, client]);

  return state;
}

function expectedState({ state }: HubJob): MachineJobActionRequest["expectedState"] {
  switch (state.phase) {
    case "doneWithGaps": return "done with gaps";
    case "stopped": return "cancelled";
    default: return state.phase;
  }
}

export function useJobActions(csrfToken: string, reportDataError: (error: unknown) => void) {
  const client = useQueryClient();
  const { mutateAsync } = useMutation({
    mutationFn: ({ job, action }: { job: HubJob; action: JobAction }) => postJobAction(job.id, action, expectedState(job), csrfToken),
    onSuccess: (updated) => {
      client.setQueriesData<readonly HubJob[]>({ queryKey: JOBS_KEY }, (jobs) => jobs?.map((job) => job.id === updated.id ? updated : job));
      void client.invalidateQueries({ queryKey: JOBS_KEY });
    },
    networkMode: "always",
  });

  return async (job: HubJob, action: JobAction) => {
    try { await mutateAsync({ job, action }); }
    catch (error) {
      if (error instanceof HubProblemError && error.status === 409) {
        await client.invalidateQueries({ queryKey: JOBS_KEY });
        return;
      }
      reportDataError(error);
      throw error;
    }
  };
}
