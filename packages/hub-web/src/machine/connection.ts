import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { clearRemovedOutcome } from "./removed-outcome";
import { bootstrapSession, getProjects, getSession, heartbeat, HubNetworkError, HubProblemError, isUnauthorized } from "./api";

const SESSION_KEY = ["machine", "session"];
const PROJECTS_KEY = ["machine", "projects"];
const RECOVERY_INTERVAL = 10_000;
const HEARTBEAT_INTERVAL = 60_000;
const FOLDER_KEY = "mex-launch-folder";

export type ConnectionProblem = { kind: "removed" | "missingHome" } | { kind: "needsNewer"; message?: string }
  | { kind: "database"; code: string; message?: string };

function connectionProblem(error: unknown): ConnectionProblem | undefined {
  if (!(error instanceof HubProblemError)) return;
  const body = typeof error.body === "object" && error.body !== null
    ? error.body as { code?: unknown; message?: unknown } : undefined;
  const code = error.problem?.code ?? body?.code;
  if (error.status === 410 && code === "MEX_REMOVED") return { kind: "removed" };
  if (error.status === 410 && code === "MISSING_HOME") return { kind: "missingHome" };
  // MEX can't read its database: the page turns into Health's database state with a copy to restore.
  if (error.status === 503 && typeof code === "string" && /^RECORD_(?:DB_|RESTORE_)/u.test(code)) {
    return { kind: "database", code, message: error.problem?.detail };
  }
  if (code === "NEEDS_NEWER_MEX") {
    const message = typeof body?.message === "string" ? body.message : error.problem?.detail;
    return { kind: "needsNewer", message };
  }
}

function launchParams(hash = window.location.hash) {
  return new URLSearchParams(hash.slice(1));
}

function hasLaunchLink(params = launchParams()) {
  return params.has("token") || params.has("folder");
}

export function pageHash(hash: string): string {
  return hasLaunchLink(launchParams(hash)) ? "" : hash;
}

function readLaunchLink() {
  const params = launchParams();
  if (!hasLaunchLink(params)) return;
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, "", `${pathname}${search}`);
  const folder = params.get("folder");
  return { token: params.get("token"), folder: folder && folder.length <= 32_767 ? folder : null };
}

function savedFolder() {
  try { return window.sessionStorage.getItem(FOLDER_KEY); }
  catch { return null; }
}

export function useMachineConnection() {
  const queryClient = useQueryClient();
  const [connectionLost, setConnectionLost] = useState(false);
  const [problem, setProblem] = useState<ConnectionProblem>();
  const [folder, setFolder] = useState(savedFolder);
  const rejectedLink = useRef(false);

  const rememberFolder = useCallback((path: string | null) => {
    setFolder(path);
    try {
      if (path) window.sessionStorage.setItem(FOLDER_KEY, path);
      else window.sessionStorage.removeItem(FOLDER_KEY);
    } catch { /* This tab still has the path in memory. */ }
  }, []);

  const recordFailure = useCallback((error: unknown) => {
    if (error instanceof HubNetworkError) setConnectionLost(true);
    const failure = connectionProblem(error);
    if (failure) setProblem(failure);
    return failure;
  }, []);

  const session = useQuery({
    queryKey: SESSION_KEY,
    queryFn: async () => {
      const link = readLaunchLink();
      if (link?.token != null) {
        rejectedLink.current = false;
        rememberFolder(null);
        try {
          await bootstrapSession(link.token);
          rememberFolder(link.folder);
        } catch (error) {
          rejectedLink.current = isUnauthorized(error);
          if (recordFailure(error)) throw error;
        }
      }

      const current = await getSession().catch((error: unknown) => {
        if (isUnauthorized(error)) return null;
        recordFailure(error);
        throw error;
      });
      setConnectionLost(false);
      // A new link in this tab can follow a reinstall or an update.
      setProblem(undefined);
      clearRemovedOutcome();
      if (!current || rejectedLink.current) {
        rememberFolder(null);
        queryClient.removeQueries({ queryKey: PROJECTS_KEY });
        queryClient.removeQueries({ queryKey: ["home"] });
        queryClient.removeQueries({ queryKey: ["jobs"] });
        queryClient.removeQueries({ queryKey: ["sessions"] });
        queryClient.removeQueries({ queryKey: ["usage"] });
        queryClient.removeQueries({ queryKey: ["knowledge"] });
        queryClient.removeQueries({ queryKey: ["review"] });
        queryClient.removeQueries({ queryKey: ["agents"] });
        queryClient.removeQueries({ queryKey: ["settings"] });
        queryClient.removeQueries({ queryKey: ["setup"] });
        queryClient.removeQueries({ queryKey: ["setup-quote"] });
        queryClient.removeQueries({ queryKey: ["deep-offer"] });
        queryClient.removeQueries({ queryKey: ["deep-run"] });
      } else if (link?.token == null && link?.folder) {
        rememberFolder(link.folder);
      }
      return { current: rejectedLink.current ? null : current, rejectedLink: rejectedLink.current };
    },
    retry: false,
    networkMode: "always",
    enabled: !problem,
    refetchInterval: connectionLost && !problem ? RECOVERY_INTERVAL : false,
    refetchIntervalInBackground: true,
  });

  const refreshSession = session.refetch;
  useEffect(() => {
    async function onHashChange() {
      if (!hasLaunchLink()) return;
      await refreshSession({ cancelRefetch: false });
      // A session check already in progress may have read the previous URL.
      if (hasLaunchLink()) void refreshSession({ cancelRefetch: false });
    }
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [refreshSession]);

  const projects = useQuery({
    queryKey: PROJECTS_KEY,
    queryFn: async () => {
      try {
        return await getProjects();
      } catch (error) {
        recordFailure(error);
        if (isUnauthorized(error)) void refreshSession({ cancelRefetch: false });
        throw error;
      }
    },
    enabled: Boolean(session.data?.current) && !connectionLost && !problem,
    retry: false,
    networkMode: "always",
  });

  const checkSession = useCallback(() => { void refreshSession({ cancelRefetch: false }); }, [refreshSession]);
  const reportDataError = useCallback((error: unknown) => {
    recordFailure(error);
    if (isUnauthorized(error)) checkSession();
  }, [checkSession, recordFailure]);

  // After a database copy is restored, every page reads again.
  const recover = useCallback(() => {
    setProblem(undefined);
    void queryClient.invalidateQueries();
  }, [queryClient]);

  useHeartbeat(problem ? undefined : session.data?.current?.csrfToken, reportDataError, checkSession);
  return { session, projects, connectionLost, problem, folder, dismissFolder: () => rememberFolder(null), checkSession, reportDataError, recover };
}

function useHeartbeat(
  csrfToken: string | undefined,
  reportDataError: (error: unknown) => void,
  checkSession: () => void,
) {
  useEffect(() => {
    if (!csrfToken) return;
    let active = true;
    let timer: number | undefined;

    const send = async () => {
      try {
        await heartbeat(csrfToken);
      } catch (error) {
        if (!active) return;
        reportDataError(error);
        if (!(error instanceof HubNetworkError) && !isUnauthorized(error) && !connectionProblem(error)) checkSession();
        return;
      }
      // Check for updates and renew the sign-in on long-lived tabs.
      if (active) checkSession();
    };

    function schedule(immediate: boolean) {
      window.clearInterval(timer);
      if (document.visibilityState !== "visible") return;
      if (immediate) void send();
      timer = window.setInterval(send, HEARTBEAT_INTERVAL);
    }

    const onVisibilityChange = () => schedule(true);
    schedule(false);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [csrfToken, checkSession, reportDataError]);
}
