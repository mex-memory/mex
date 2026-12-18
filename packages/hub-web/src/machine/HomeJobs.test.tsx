import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getFixture } from "./fixtures";
import { MachineHub } from "./MachineHub";
import type { HomeOverview, HubJob } from "./types";

function jobRow(label: string) {
  const heading = screen.getByRole("heading", { name: label });
  const element = heading.closest("li")!;
  return { heading, row: within(element) };
}

class MockEventSource extends EventTarget {
  static readonly CLOSED = 2;
  static instances: MockEventSource[] = [];
  readyState = 0;
  onerror?: () => void;
  close = vi.fn(() => { this.readyState = MockEventSource.CLOSED; });

  constructor(readonly url: string) {
    super();
    MockEventSource.instances.push(this);
  }

  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("heartbeat"));
  }

  disconnect() {
    this.readyState = MockEventSource.CLOSED;
    this.onerror?.();
  }

  change(...topics: string[]) {
    this.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ topics }) }));
  }
}

function problem(status: number, job?: HubJob) {
  return Response.json({ status, title: "Couldn’t complete the request", detail: "Test response", code: "TEST", requestId: "test", job }, {
    status, headers: { "content-type": "application/problem+json" },
  });
}

function liveHub(path = "/", overview?: HomeOverview) {
  window.history.replaceState(null, "", path);
  vi.stubGlobal("EventSource", MockEventSource);
  const fixture = getFixture("home");
  const getSession = vi.fn(async () => Response.json(fixture.session));
  const getHome = vi.fn(async (_path: string) => Response.json(overview ?? fixture.overview));
  const getJobs = vi.fn(async () => Response.json(fixture.jobs));
  const postAction = vi.fn(async (_path: string, _init?: RequestInit) => problem(500));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === "/api/v1/review" || url.startsWith("/api/v1/review?repo=")) return Response.json(fixture.review ?? { total: 0, byRepo: {}, cards: [], nextCursor: null, oldest: null });
    if (url.startsWith("/api/v1/review/cards/")) return Response.json(fixture.review?.cards.find(({ key }) => key === decodeURIComponent(url.split("/").at(-1)!)));
    if (url.startsWith("/api/v1/sessions?")) return Response.json({ sessions: [] });
    if (url.startsWith("/api/v1/setup?repo=")) return Response.json({ repo: null });
    if (url === "/api/v1/usage" || url.startsWith("/api/v1/usage?repo=")) return Response.json({
      asOf: fixture.overview.generatedAt, limitPercent: 3, percent: null, jobs: [], estimated: false,
      weeks: fixture.overview.activity.slice(0, 4).map(({ day }) => ({ from: day, percent: null })),
    });
    if (url === "/api/v1/review?limit=1") return Response.json({ total: 0, byRepo: {} });
    if (url.startsWith("/api/v1/home?")) return getHome(url);
    if (url.includes("/actions")) return postAction(url, init);
    if (url === "/api/v1/agents") return Response.json({ agents: [] });
    if (url === "/api/v1/jobs") return getJobs();
    if (url.startsWith("/api/v1/repos/") && url.includes("/deep-analysis")) return Response.json({ run: null });
    if (url === "/api/v1/session") return getSession();
    if (url === "/api/v1/session/heartbeat") return new Response(null, { status: 204 });
    if (url === "/api/v1/projects") return Response.json({ projects: fixture.projects });
    throw new Error("Unexpected Hub request");
  }));
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  const view = render(
    <QueryClientProvider client={client}>
      <BrowserRouter><MachineHub /></BrowserRouter>
    </QueryClientProvider>,
  );
  return { ...view, fixture, getHome, getJobs, getSession, postAction };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  MockEventSource.instances = [];
});

describe("live Home and Jobs", () => {
  it("shows only reported progress for each repository and links to the matching analysis", async () => {
    const { getJobs } = liveHub();
    getJobs.mockResolvedValueOnce(Response.json([
      { id: "index", repoId: "storefront", kind: "file-index", label: "Indexing", state: { phase: "done" },
        result: { count: 548, verb: "Mapped", unit: "file" } },
      { id: "analysis", repoId: "storefront", kind: "learn-deeper", label: "Deep analysis", state: { phase: "running" },
        progressUnit: "pull requests" },
    ]));
    const table = within(await screen.findByRole("table", { name: "Repositories" }));
    expect(await table.findByText("548 files indexed")).toHaveAttribute("href", "/repos/storefront/setup");
    expect(table.getByText("Reading reviews")).toHaveAttribute("href", "/repos/storefront/activity/deep-analysis?job=analysis");
    expect(table.getByRole("link", { name: /View details · Deep analysis for Design kit/ })).toHaveAttribute("href", "/repos/design-kit/activity/deep-analysis");
  });

  it("backs out of a direct repository link without leaving the dashboard", async () => {
    const user = userEvent.setup();
    liveHub("/repos/storefront/activity/jobs");
    const back = () => screen.findByRole("button", { name: "Back" });
    await screen.findByRole("heading", { name: "Now" });
    await user.click(await back());
    await screen.findByRole("heading", { name: "Storefront", level: 1 });
    await user.click(await back());
    await screen.findByRole("heading", { name: "Workspace", level: 1 });
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("retraces scope changes without looping back to the previous repository", async () => {
    const user = userEvent.setup();
    liveHub();
    const back = () => screen.findByRole("button", { name: "Back" });
    const table = within(await screen.findByRole("table", { name: "Repositories" }));
    await user.click(table.getByRole("link", { name: "Storefront" }));
    await user.click(await screen.findByRole("button", { name: "Repo switcher: Storefront" }));
    await user.click(screen.getByRole("menuitem", { name: "Design kit" }));
    await screen.findByRole("heading", { name: "Design kit", level: 1 });
    await user.click(await back());
    await screen.findByRole("heading", { name: "Storefront", level: 1 });
    await user.click(await back());
    await screen.findByRole("heading", { name: "Workspace", level: 1 });
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("shows Home loading and Retry, then keeps the last result if a live refetch fails", async () => {
    const user = userEvent.setup();
    const api = liveHub();
    let finish!: (response: Response) => void;
    api.getHome.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    expect(await screen.findByText("Loading Home…")).toBeVisible();
    expect(await screen.findByText(/No sessions since setup/)).toBeVisible();
    expect(api.getHome).toHaveBeenCalledWith(`/api/v1/home?${new URLSearchParams({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone })}`);
    act(() => finish(problem(500)));
    expect(await screen.findByText("Couldn’t load Home.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Up to date", { exact: true })).toBeVisible();
    expect(screen.queryByText("Couldn’t load Home.")).toBeNull();

    const [stream] = MockEventSource.instances;
    expect(stream.url).toBe("/api/v1/events");
    api.getHome.mockResolvedValueOnce(problem(500));
    act(() => stream.change("home"));
    expect(await screen.findByText("Couldn’t load Home.")).toBeVisible();
    expect(screen.getByText("Up to date", { exact: true })).toBeVisible();
  });

  it("keeps the first snapshot pending and hides the usage panel when there's no sample", async () => {
    const { overview } = getFixture("home");
    liveHub("/", { ...overview, pending: true, activityReady: false, knowledge: {} });
    expect(await screen.findByText("Knowledge updating…")).toBeVisible();
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/v1/usage", expect.anything()));
    expect(screen.queryByText(/share of your agents’ use unavailable/i)).toBeNull();
    expect(screen.queryByRole("meter")).toBeNull();
    expect(screen.getByRole("heading", { name: "Latest sessions" })).toBeVisible();
  });

  it("polls Home and Jobs every ten seconds while the stream is closed and stops when open", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const api = liveHub();
    await screen.findByText("Up to date", { exact: true });
    const [stream] = MockEventSource.instances;
    act(() => stream.open());
    await waitFor(() => expect(api.getHome).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.getJobs).toHaveBeenCalledTimes(2));
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(api.getHome).toHaveBeenCalledTimes(2);
    expect(api.getJobs).toHaveBeenCalledTimes(2);

    act(() => stream.disconnect());
    expect(screen.getByText("Live updates are off (your network blocks streaming). Refreshing every 10 s.")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(9_999));
    expect(api.getHome).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(1));
    await waitFor(() => expect(api.getHome).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(api.getJobs).toHaveBeenCalledTimes(3));
    api.unmount();
    expect(stream.close).toHaveBeenCalledTimes(1);
    expect(MockEventSource.instances).toHaveLength(1);
  });

  it("closes the stream and re-links after an unauthorized reconnect", async () => {
    const api = liveHub();
    await screen.findByRole("heading", { name: "Workspace" });
    const [stream] = MockEventSource.instances;
    api.getSession.mockResolvedValueOnce(problem(401));
    act(() => stream.disconnect());
    expect(await screen.findByRole("heading", { name: "Open mex from the terminal" })).toBeVisible();
    expect(stream.close).toHaveBeenCalledTimes(1);
  });

  it("shows Jobs load errors with Retry and retains rows on a failed refresh", async () => {
    const user = userEvent.setup();
    const api = liveHub("/jobs");
    api.getJobs.mockResolvedValueOnce(problem(500));
    expect(await screen.findByText("Couldn’t load jobs.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "Now" })).toBeVisible();
    api.getJobs.mockResolvedValueOnce(problem(500));
    act(() => MockEventSource.instances[0].change("jobs"));
    expect(await screen.findByText("Couldn’t load jobs.")).toBeVisible();
    expect(jobRow("Building the code map · Storefront").heading).toBeVisible();
  });

  it("moves focus to Jobs when a live update removes the focused row", async () => {
    const api = liveHub("/jobs");
    await screen.findByRole("heading", { name: "Now" });
    const row = jobRow("Building the code map · Storefront");
    act(() => row.heading.focus());
    api.getJobs.mockResolvedValueOnce(Response.json(api.fixture.jobs.slice(1)));
    act(() => MockEventSource.instances[0].change("jobs"));
    await waitFor(() => expect(screen.getByRole("heading", { level: 2, name: "Jobs" })).toHaveFocus());
  });

  it("disables the action in flight, silently refetches a 409 and puts other errors near the button", async () => {
    const user = userEvent.setup();
    const api = liveHub("/jobs");
    await screen.findByRole("heading", { name: "Now" });
    const job = api.fixture.jobs[0];
    const paused = { ...job, state: { phase: "paused" } } satisfies HubJob;
    let settle!: (response: Response) => void;
    api.postAction.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
    const { row } = jobRow("Building the code map · Storefront");
    const pause = row.getByRole("button", { name: "Pause" });
    await user.click(pause);
    expect(pause).toBeDisabled();
    expect(pause).toHaveAccessibleDescription("Pausing after this batch.");
    const [path, init] = api.postAction.mock.calls[0];
    expect(path).toBe(`/api/v1/jobs/${job.id}/actions`);
    expect(init).toMatchObject({ method: "POST", body: JSON.stringify({ action: "pause", expectedState: "running" }) });
    expect(new Headers(init?.headers).get("x-mex-csrf")).toBe(api.fixture.session.csrfToken);
    api.getJobs.mockResolvedValueOnce(Response.json([paused, ...api.fixture.jobs.slice(1)]));
    act(() => settle(problem(409, paused)));
    const resume = await row.findByRole("button", { name: "Resume" });
    await waitFor(() => expect(resume).toBeEnabled());
    expect(row.queryByText(/Couldn’t update/)).toBeNull();

    api.postAction.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
    await user.click(resume);
    expect(resume).toBeDisabled();
    expect(resume).toHaveAccessibleDescription("Asking mex to continue…");
    act(() => settle(problem(500)));
    expect(await row.findByText("Couldn’t update this job. Try again.")).toBeVisible();
    expect(resume).toBeEnabled();
  });
});
