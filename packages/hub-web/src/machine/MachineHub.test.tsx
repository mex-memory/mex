import { StrictMode } from "react";
import type { MachineProject } from "@mex/hub-contracts/machine";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DashboardSession } from "./api";
import { getFixture } from "./fixtures";
import { MachineHub } from "./MachineHub";
import type { MachineAgent } from "./types";

const liveSession = {
  csrfToken: "write-proof",
  expiresAt: "2027-01-02T03:04:05.000Z",
  version: __MEX_HUB_VERSION__,
  mode: "background",
} satisfies DashboardSession;

const projects = [
  {
    id: "repo-alder", name: "Alder", kind: "git", shared: false, provisional: null,
    checkouts: [{ path: "/work/alder", state: "on", offUntil: null, exists: true }],
  },
  {
    id: "repo-birch", name: "Birch", kind: "folder", shared: false, provisional: "unborn",
    checkouts: [
      { path: "/work/birch", state: "off", offUntil: null, exists: false },
      { path: "/work/birch-other", state: "off until", offUntil: "2027-01-02T03:04:05.000Z", exists: true },
    ],
  },
] satisfies MachineProject[];

function problem(status: number, code = "TEST_PROBLEM", detail = "Test detail") {
  return Response.json(
    { title: "Request failed", status, code, detail, requestId: "test-id" },
    { status, headers: { "content-type": "application/problem+json" } },
  );
}

async function beat(stream?: EventTarget) {
  stream?.dispatchEvent(new Event("heartbeat"));
}

function mockHub({ anonymous = false, projectList = projects, session = liveSession, agents = [], locate }: {
  locate?: (body: unknown) => Response | Promise<Response>;
  anonymous?: boolean;
  projectList?: MachineProject[];
  session?: DashboardSession;
  agents?: MachineAgent[];
} = {}) {
  let signedIn = !anonymous;
  const bootstrap = vi.fn(async () => {
    signedIn = true;
    return Response.json({ csrfToken: session.csrfToken, expiresAt: session.expiresAt }, { status: 201 });
  });
  const readSession = vi.fn(async () => signedIn ? Response.json(session) : problem(401));
  const readProjects = vi.fn(async () => Response.json({ projects: projectList }));
  const jobs = vi.fn(async () => Response.json([]));
  const counts = vi.fn(async () => Response.json({ total: 0, byRepo: {} }));
  const heartbeat = vi.fn(async () => new Response(null, { status: 204 }));
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith("/locate") && locate) return locate(JSON.parse(String(_init?.body)));
    if (url === "/api/v1/review?limit=1") return counts();
    if (url.startsWith("/api/v1/review")) return Response.json({ total: 0, byRepo: {}, cards: [], nextCursor: null, oldest: null });
    if (url.startsWith("/api/v1/sessions?")) return Response.json({ sessions: [] });
    if (url.endsWith("/deep-analysis") || url.includes("/deep-analysis?")) return Response.json({ run: null });
    if (url === "/api/v1/usage") return Response.json({
      asOf: "2026-12-01T00:00:00.000Z", limitPercent: 3, percent: null, jobs: [], estimated: false,
      weeks: [3, 4, 5, 6].map(day => ({ from: "2026-11-0" + day, percent: null })),
    });
    if (url.startsWith("/api/v1/setup?repo=")) return Response.json({ repo: null });
    if (url.startsWith("/api/v1/home?")) return Response.json(getFixture("empty").overview);
    switch (url) {
      case "/api/v1/session/bootstrap": return bootstrap();
      case "/api/v1/session": return readSession();
      case "/api/v1/projects": return readProjects();
      case "/api/v1/jobs": return jobs();
      case "/api/v1/setup/candidates": return Response.json({ candidates: [] });
      case "/api/v1/setup/folders": return Response.json({ current: null, crumbs: [], folders: [], next: null });
      case "/api/v1/setup/check-path": {
        const { path } = JSON.parse(String(_init?.body));
        return Response.json({ folder: { path, displayPath: path, name: "Launch repo", git: true, canOpen: true, canAdd: true, status: "new" } });
      }
      case "/api/v1/agents": return Response.json({ agents });
      case "/api/v1/session/heartbeat": return heartbeat();
      default: throw new Error(`Unexpected request: ${url}`);
    }
  });
  vi.stubGlobal("fetch", fetch);
  return { bootstrap, readSession, readProjects, heartbeat, jobs, counts, fetch };
}

function renderHub(path = "/") {
  window.history.replaceState(null, "", path);
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <BrowserRouter><MachineHub /></BrowserRouter>
      </QueryClientProvider>
    </StrictMode>,
  );
  return client;
}

function advance(milliseconds: number) {
  return act(() => vi.advanceTimersByTimeAsync(milliseconds));
}

afterEach(() => {
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("mex dashboard", () => {
  it("B2 explains how to sign in from the terminal and copies the command", async () => {
    const user = userEvent.setup();
    mockHub({ anonymous: true });
    renderHub();
    expect(await screen.findByRole("heading", { name: "Open mex from the terminal" })).toBeVisible();
    expect(screen.getByText(/Your sign-in then lasts 30 days on this browser/)).toBeVisible();
    expect(screen.queryByText(/already used or has expired/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Copy command" }));
    expect(await navigator.clipboard.readText()).toBe("mex");
  });

  it("explains a rejected link and strips its fragment while preserving the path and query", async () => {
    const api = mockHub({ anonymous: true });
    api.bootstrap.mockResolvedValueOnce(problem(401));
    renderHub("/repos/repo-alder?from=terminal#token=used-link");
    expect(await screen.findByText("That sign-in link was already used or has expired.")).toBeVisible();
    expect(window.location.pathname + window.location.search).toBe("/repos/repo-alder?from=terminal");
    expect(window.location.hash).toBe("");
    expect(api.readProjects).not.toHaveBeenCalled();
  });

  it("exchanges the link once and removes the fragment before checking the cookie", async () => {
    const api = mockHub({ anonymous: true });
    api.readSession.mockImplementationOnce(async () => {
      expect(window.location.hash).toBe("");
      return Response.json(liveSession);
    });
    renderHub("/#token=new-link");
    expect(await screen.findByRole("heading", { level: 1, name: "Workspace" })).toBeVisible();
    expect(api.bootstrap).toHaveBeenCalledTimes(1);
    expect(api.fetch.mock.calls[0]).toEqual(["/api/v1/session/bootstrap", expect.objectContaining({
      body: JSON.stringify({ token: "new-link" }),
      credentials: "same-origin",
      method: "POST",
    })]);
  });

  it("accepts a new link pasted into an open re-link page", async () => {
    mockHub({ anonymous: true });
    renderHub();
    await screen.findByRole("heading", { name: "Open mex from the terminal" });
    act(() => { window.location.hash = "token=new-link"; });
    expect(await screen.findByRole("heading", { level: 1, name: "Workspace" })).toBeVisible();
    expect(window.location.hash).toBe("");
  });

  it("shows a missing folder on scoped Home even when another checkout exists", async () => {
    mockHub();
    renderHub("/repos/repo-birch");
    expect(await screen.findByRole("heading", { level: 1, name: "Birch" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Repo switcher: Birch" })).toBeVisible();
    const needs = await screen.findByRole("region", { name: "Needs your attention" });
    expect(within(needs).getByText(/can’t find a folder for Birch/)).toBeVisible();
    expect(within(needs).getByRole("link", { name: "Open repo settings" })).toHaveAttribute("href", "/repos/repo-birch/settings/repo");
  });

  it("C6 marks a repo without commits as provisional and says what waits", async () => {
    mockHub();
    renderHub("/repos/repo-birch");
    expect(await screen.findByRole("heading", { level: 1, name: "Birch" })).toBeVisible();
    expect(screen.getByText("Provisional")).toBeVisible();
    expect(screen.getByText(/No commits yet\. Checks that use the repo’s history start after the first commit\./)).toBeVisible();
  });

  it("C6 says a shallow clone gives partial history-based results, and shows nothing for a full repo", async () => {
    mockHub({ projectList: [{ ...projects[0]!, provisional: "shallow" }, { ...projects[1]!, id: "repo-full", name: "Full", provisional: null }] });
    renderHub("/repos/repo-alder");
    expect(await screen.findByText(/Shallow clone\. mex reads only the commits in this clone/)).toBeVisible();
    cleanup();
    mockHub();
    renderHub("/repos/repo-alder");
    expect(await screen.findByRole("heading", { level: 1, name: "Alder" })).toBeVisible();
    expect(screen.queryByText("Provisional")).not.toBeInTheDocument();
  });

  it("C9 offers the upgrade command for a checkout that still has mex 0.8 files", async () => {
    mockHub({ projectList: [{ ...projects[0]!, checkouts: [{ path: "/work/alder", state: "on", offUntil: null, exists: true, legacy: true }] }] });
    renderHub("/repos/repo-alder");
    const card = await screen.findByRole("region", { name: "This repo uses mex 0.8" });
    expect(card).toHaveTextContent("/work/alder");
    expect(within(card).getByText("mex upgrade")).toBeVisible();
    expect(within(card).getByRole("button", { name: /Copy/ })).toBeVisible();
  });

  it("D4 warns on setup screens when mex's data would be lost with the container, and only then", async () => {
    mockHub({ projectList: [], session: { ...liveSession, home: { path: "/root/.mex", isDefault: true, lostOnRebuild: true } } });
    renderHub("/setup/choose");
    const warning = await screen.findByRole("complementary", { name: "mex data at risk" });
    expect(warning).toHaveTextContent("Your mex data is lost when this container is rebuilt. Mount a volume at ~/.mex to keep it.");
    cleanup();
    mockHub({ projectList: [], session: { ...liveSession, home: { path: "/root/.mex", isDefault: true } } });
    renderHub("/setup/choose");
    expect(await screen.findByRole("heading", { name: "Choose repositories" })).toBeVisible();
    expect(screen.queryByRole("complementary", { name: "mex data at risk" })).not.toBeInTheDocument();
  });

  it("C4 locates a moved folder from its card, explains a refusal and reports the new folder", async () => {
    const bodies: unknown[] = [];
    mockHub({
      locate: async body => {
        bodies.push(body);
        if (bodies.length === 1) return problem(409, "INVALID_REQUEST", "That folder holds a different repo. Use Add repo to set it up.");
        return Response.json({ path: "/new/birch", outcome: "queued", runId: "run-1" });
      },
    });
    const user = userEvent.setup();
    renderHub("/repos/repo-birch");
    const needs = await screen.findByRole("region", { name: "Needs your attention" });
    await user.click(within(needs).getByRole("button", { name: "Locate…" }));
    const input = within(needs).getByRole("textbox", { name: "Where is the repo now?" });
    await user.click(within(needs).getByRole("button", { name: "Use this folder" }));
    expect(within(needs).getByText("Enter the full path of the folder where the repo is now.")).toBeVisible();
    expect(bodies).toHaveLength(0);
    await user.type(input, "/other/repo");
    await user.click(within(needs).getByRole("button", { name: "Use this folder" }));
    expect(await within(needs).findByText("That folder holds a different repo. Use Add repo to set it up.")).toBeVisible();
    await user.clear(input);
    await user.type(input, "  /new/birch ");
    await user.click(within(needs).getByRole("button", { name: "Use this folder" }));
    expect(await within(needs).findByText("Found it. Setting up /new/birch…")).toBeVisible();
    expect(bodies[1]).toMatchObject({ from: "/work/birch", path: "/new/birch" });
    expect((bodies[1] as { requestId: string }).requestId).not.toBe((bodies[0] as { requestId: string }).requestId);
  });

  it("links an unknown repo back to Workspace", async () => {
    const user = userEvent.setup();
    mockHub();
    renderHub("/repos/unknown");
    expect(await screen.findByRole("heading", { name: "This repo isn't known to mex on this machine" })).toBeVisible();
    await user.click(screen.getByRole("link", { name: "Workspace" }));
    expect(screen.getByRole("heading", { level: 1, name: "Workspace" })).toBeVisible();
  });

  it("waits for Home before reading the overview on an Activity deep link", async () => {
    const api = mockHub();
    const user = userEvent.setup();
    renderHub("/activity/sessions");
    const reads = () => api.fetch.mock.calls.filter(([url]) => url.startsWith("/api/v1/home?"));
    await screen.findByRole("heading", { level: 1, name: "Activity" });
    expect(reads()).toHaveLength(0);
    await user.click(screen.getByRole("link", { name: "Home" }));
    await waitFor(() => expect(reads()).toHaveLength(1));
  });

  it("M1 opens the intro and keeps provider details out of the welcome message before choosing repos", async () => {
    const [claude, codex] = getFixture("empty").agents.agents;
    const api = mockHub({ projectList: [], agents: [{ ...claude!, detected: true }, { ...codex!, detected: false }] });
    const user = userEvent.setup();
    renderHub();
    expect(await screen.findByRole("heading", { name: "Project memory for every agent." })).toBeVisible();
    expect(screen.getByText("mex remembers the decisions, conventions and lessons behind your code and brings them into every agent session.")).toBeVisible();
    expect(screen.queryByText(/Found on this computer:|Claude Code|Codex/)).not.toBeInTheDocument();
    const header = within(screen.getByRole("banner"));
    expect(header.getByText("mex", { selector: "strong" })).toBeVisible();
    expect(header.getByRole("button", { name: /^Theme:/ })).toBeVisible();
    await user.click(screen.getByRole("link", { name: "Choose repositories" }));
    expect(window.location.pathname).toBe("/setup/choose");
    expect(await screen.findByRole("heading", { name: "Choose repositories" })).toBeVisible();
    expect(await screen.findByRole("region", { name: "Folder browser" })).toBeVisible();
    expect(api.fetch.mock.calls.some(([url]) => url.startsWith("/api/v1/home?"))).toBe(false);
  });

  it("keeps a launch folder as text in this tab and lets the user dismiss it", async () => {
    const path = "C:\\workspace\\<img src=x onerror=alert(1)> & docs";
    const api = mockHub({ anonymous: true });
    const user = userEvent.setup();
    renderHub("/jobs?from=terminal#token=fresh&folder=" + encodeURIComponent(path));
    const notice = await screen.findByRole("complementary", { name: "Folder setup" });
    expect(notice).toHaveTextContent(path);
    expect(notice.querySelector("img")).toBeNull();
    expect(window.location.hash).toBe("");
    expect(window.location.pathname + window.location.search).toBe("/activity/jobs?from=terminal");
    expect(api.fetch.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ token: "fresh" }));
    await user.click(within(notice).getByRole("link", { name: "Set it up" }));
    expect(await screen.findByRole("heading", { name: "Choose repositories" })).toBeVisible();
    expect((await screen.findByText(path))).toBeVisible();
    expect(screen.getByRole("checkbox", { name: /Launch repo/ })).toBeChecked();
    await user.click(screen.getByRole("link", { name: "mex home" }));
    await user.click(screen.getByRole("button", { name: "Dismiss folder notice" }));
    expect(screen.queryByText(path)).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem("mex-launch-folder")).toBeNull();
  });

  it("O3 keeps the custom mex home path out of the sidebar", async () => {
    const path = "\\\\wsl$\\Ubuntu\\home\\someone\\.mex";
    mockHub({ session: { ...liveSession, home: { path, isDefault: false } } });
    renderHub();
    const sidebar = await screen.findByRole("complementary", { name: "mex" });
    expect(sidebar).not.toHaveTextContent("mex data folder");
    expect(sidebar).not.toHaveTextContent(path);
    expect(sidebar.querySelector("footer")).toBeNull();
  });

  it("O3 omits the path for a default mex home", async () => {
    mockHub({ session: { ...liveSession, home: { path: "/home/person/.mex", isDefault: true } } });
    renderHub();
    expect(await screen.findByRole("heading", { name: "Workspace", level: 1 })).toBeVisible();
    expect(screen.queryByText("/home/person/.mex")).not.toBeInTheDocument();
  });

  it.each([
    [410, "MEX_REMOVED", "mex was removed"],
    [410, "MISSING_HOME", "mex stopped running"],
    [409, "NEEDS_NEWER_MEX", "This page needs a newer mex"],
  ])("shows recovery for %s %s and withholds the dashboard", async (status, code, title) => {
    const api = mockHub();
    api.readSession.mockResolvedValueOnce(problem(status, code, "Install mex 0.10 or newer."));
    renderHub();
    expect(await screen.findByRole("heading", { name: title })).toBeVisible();
    if (code === "NEEDS_NEWER_MEX") expect(screen.getByText("Install mex 0.10 or newer.")).toBeVisible();
    expect(api.readProjects).not.toHaveBeenCalled();
    expect(document.title).toBe("mex");
  });

  it("leaves the recovery page when a new sign-in link opens in the same tab", async () => {
    const api = mockHub();
    api.readSession.mockResolvedValueOnce(problem(410, "MEX_REMOVED"));
    renderHub();
    await screen.findByRole("heading", { name: "mex was removed" });
    act(() => { window.location.hash = "token=fresh"; });
    expect(await screen.findByRole("heading", { level: 1, name: "Workspace" })).toBeVisible();
    expect(api.bootstrap).toHaveBeenCalledOnce();
  });

  it("surfaces missing folders from the live project list in Needs your attention", async () => {
    mockHub();
    renderHub();
    const needs = await screen.findByRole("region", { name: "Needs your attention" });
    expect(within(needs).getByText(/can’t find a folder for Birch/)).toBeVisible();
  });

  it("A6 keeps the last repos with a stopped notice and recovers by checking every ten seconds", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const api = mockHub();
    const client = renderHub();
    await screen.findByRole("heading", { level: 1, name: "Workspace" });

    api.readProjects.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    api.readSession.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await act(() => client.refetchQueries({ queryKey: ["machine", "projects"] }));
    expect(await screen.findByText(/mex stopped running/)).toBeVisible();
    expect(screen.getByText(/mex stopped running/).closest("[role=status]")).toHaveAttribute("aria-live", "polite");
    expect(screen.getByRole("button", { name: "Repo switcher: Workspace" })).toBeVisible();
    await advance(9_999);
    expect(api.readSession).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(api.readSession).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/mex stopped running/)).toBeVisible();
    await advance(10_000);
    await waitFor(() => expect(screen.queryByText(/mex stopped running/)).not.toBeInTheDocument());
    expect(api.readSession).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("button", { name: "Repo switcher: Workspace" })).toBeVisible();
  });

  it("H1 offers reload when mex has been updated", async () => {
    mockHub({ session: { ...liveSession, version: "3000.0.0" } });
    renderHub();
    const message = await screen.findByText("mex was updated to 3000.0.0.");
    expect(message.closest("[role=status]")).toHaveAttribute("aria-live", "polite");
    expect(screen.getByRole("button", { name: "Reload" })).toBeVisible();
  });

  it("shows when mex is running from the terminal", async () => {
    mockHub({ session: { ...liveSession, mode: "terminal" } });
    renderHub();
    expect(await screen.findByText("Running from this terminal. Closing it stops mex’s page.")).toBeVisible();
    expect(screen.queryByText(__MEX_HUB_VERSION__, { exact: true })).not.toBeInTheDocument();
  });

  it("sends the heartbeat on return to a visible tab and once a minute while visible", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const api = mockHub();
    renderHub();
    await screen.findByRole("heading", { level: 1, name: "Workspace" });
    await advance(60_000);
    expect(api.heartbeat).not.toHaveBeenCalled();

    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    expect(api.heartbeat).toHaveBeenCalledTimes(1);
    const init = api.fetch.mock.calls.find(([url]) => url === "/api/v1/session/heartbeat")?.[1];
    expect(init).toMatchObject({ method: "POST", credentials: "same-origin" });
    expect(new Headers(init?.headers).get("x-mex-csrf")).toBe(liveSession.csrfToken);
    await advance(60_000);
    expect(api.heartbeat).toHaveBeenCalledTimes(2);

    visibility.mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    await advance(60_000);
    expect(api.heartbeat).toHaveBeenCalledTimes(2);
  });

  it("shows the stopped banner only when the heartbeat cannot reach the Hub", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const api = mockHub();
    api.heartbeat.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    renderHub();
    await screen.findByRole("heading", { level: 1, name: "Workspace" });
    await advance(60_000);
    expect(await screen.findByText(/mex stopped running/)).toBeVisible();
  });

  it("does not claim the Hub stopped when it answers the heartbeat with an error", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const api = mockHub();
    api.heartbeat.mockResolvedValueOnce(problem(500));
    renderHub();
    await screen.findByRole("heading", { level: 1, name: "Workspace" });
    await advance(60_000);
    await waitFor(() => expect(api.readSession.mock.calls.length).toBeGreaterThan(1));
    expect(screen.queryByText(/mex stopped running/)).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Workspace" })).toBeVisible();
  });

  it("asks to sign in again when every browser was signed out", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const api = mockHub();
    renderHub();
    await screen.findByRole("heading", { level: 1, name: "Workspace" });
    api.heartbeat.mockResolvedValueOnce(problem(401));
    api.readSession.mockImplementation(async () => problem(401));
    await advance(60_000);
    expect(await screen.findByRole("heading", { name: "Open mex from the terminal" })).toBeVisible();
    expect(screen.queryByText(/mex stopped running/)).toBeNull();
  });

  it("A7 warns during a stream disconnect and retries with increasing delays", async () => {
    const streams: MockEventSource[] = [];
    class MockEventSource extends EventTarget {
      static CLOSED = 2;
      readyState = 0;
      onerror?: () => void;
      close = vi.fn();
      constructor() { super(); streams.push(this); }
    }
    vi.stubGlobal("EventSource", MockEventSource);
    const api = mockHub();
    api.counts.mockImplementation(async () => Response.json({ total: 2, byRepo: {} }));
    renderHub();
    expect(await screen.findByRole("heading", { name: "Workspace", level: 1 })).toBeVisible();
    await act(() => beat(streams.at(-1)));
    await waitFor(() => expect(document.title).toBe("(3) mex"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const initial = streams.length;
    act(() => streams.at(-1)?.onerror?.());
    expect(screen.getByText(/Reconnecting to mex/).closest("[role=status]")).toHaveAttribute("aria-live", "polite");
    expect(document.title).toBe("mex");
    await advance(999);
    expect(streams).toHaveLength(initial);
    await advance(1);
    expect(streams).toHaveLength(initial + 1);
    act(() => streams.at(-1)?.onerror?.());
    await advance(1_999);
    expect(streams).toHaveLength(initial + 1);
    await advance(1);
    expect(streams).toHaveLength(initial + 2);
    await act(() => beat(streams.at(-1)));
    expect(screen.queryByText(/Reconnecting to mex/)).not.toBeInTheDocument();
  });

  it("A10 refreshes by itself when a proxy opens the stream but holds its messages back", async () => {
    let stream: EventTarget | undefined;
    vi.stubGlobal("EventSource", class extends EventTarget {
      static CLOSED = 2;
      close = vi.fn();
      constructor() { super(); stream = this; }
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mockHub();
    renderHub();
    await advance(0);
    act(() => { stream!.dispatchEvent(new Event("open")); });
    await advance(10_000);
    expect(screen.getByText(/Live updates are off/)).toBeVisible();
    await act(() => beat(stream));
    await advance(0);
    expect(screen.queryByText(/Live updates are off/)).not.toBeInTheDocument();
    await advance(59_999);
    expect(screen.queryByText(/Live updates are off/)).not.toBeInTheDocument();
    await advance(1);
    expect(screen.getByText(/Live updates are off/)).toBeVisible();
    await act(() => beat(stream));
    await advance(0);
    expect(screen.queryByText(/Live updates are off/)).not.toBeInTheDocument();
  });

  it("A10 announces blocked streaming and refreshes the page data every ten seconds", async () => {
    vi.stubGlobal("EventSource", undefined);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const api = mockHub();
    renderHub();
    expect(await screen.findByText(/Live updates are off.*Refreshing every 10 s/)).toBeVisible();
    await waitFor(() => expect(api.counts).toHaveBeenCalledTimes(1));
    await advance(9_999);
    expect(api.counts).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(api.counts).toHaveBeenCalledTimes(2);
  });

  it("V4 puts progress before the count in the title and leaves the navigation unnumbered", async () => {
    const api = mockHub();
    api.counts.mockResolvedValueOnce(Response.json({ total: 2, byRepo: {} }));
    api.jobs.mockResolvedValueOnce(Response.json([{
      id: "learning", repoId: "repo-alder", label: "Deep analysis", kind: "learn-deeper",
      state: { phase: "running" }, progress: { completed: 2, total: 5 },
    }]));
    const client = renderHub();
    await screen.findByRole("heading", { name: "Workspace", level: 1 });
    await waitFor(() => expect(document.title).toBe("(40%) mex"));
    const navigation = screen.getByRole("navigation", { name: "Primary" });
    expect(within(navigation).getAllByRole("link").map(link => link.textContent?.trim())).toEqual(["Home", "Knowledge", "Activity", "Settings"]);
    act(() => client.setQueryData(["jobs"], []));
    await waitFor(() => expect(document.title).toBe("(3) mex"));
  });
});
