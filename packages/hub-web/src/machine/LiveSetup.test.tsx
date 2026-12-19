import type { MachineProject, MachineRepoSetup, MachineSetupStep } from "@mex/hub-contracts/machine";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { getFixture } from "./fixtures";
import { chooseRepo } from "./frame.test-helper";
import { MachineHub } from "./MachineHub";

const csrf = "setup-csrf";
const project: MachineProject = {
  id: "g-" + "a".repeat(24), name: "Shop", kind: "git", provisional: null, shared: false,
  checkouts: [{ path: "/work/shop", state: "on", offUntil: null, exists: true }],
};
const other: MachineProject = {
  ...project, id: "g-" + "b".repeat(24), name: "Docs",
  checkouts: [{ path: "/work/docs", state: "on", offUntil: null, exists: false }],
};
const revision = "c".repeat(64);
const base = "/api/v1/setup";
const scoped = (projectId = project.id) => base + "?repo=" + projectId;
const action = (name: string) => base + "/" + project.id + "/" + name;
const url = "/repos/" + project.id + "/setup";
const overview = getFixture("home").overview;
const graph: MachineSetupStep = {
  kind: "graph-build", jobId: "map-job", label: "Code map", scope: "/work/shop-checkout",
  state: "running", progress: { done: 2, total: 5, message: "2 of 5 files" }, revision,
  cost: { uncachedInput: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, startedAt: "2026-11-25T08:00:00Z", finishedAt: null,
};
const learn: MachineSetupStep = {
  ...graph, kind: "learn-deeper", jobId: "learn-job", label: "Deep analysis", scope: project.checkouts[0].path,
  state: "queued", progress: undefined,
};
function setup(changes: Partial<MachineRepoSetup> = {}): MachineRepoSetup {
  return {
    repoId: project.id, checkout: project.checkouts[0].path, steps: [graph], questions: [],
    summary: { elapsedMs: 1600, commandsSaved: true, findings: [{ label: "Rule files", text: "Read 2 files." }] }, ...changes,
  };
}

function app(path: string, mock: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined, events?: typeof EventSource) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const response = mock(url, init);
    if (response) return response;
    if (url === "/api/v1/session") return Response.json({
      csrfToken: csrf, expiresAt: "2027-01-02T03:04:05.000Z", version: __MEX_HUB_VERSION__, mode: "background",
    });
    if (url === "/api/v1/projects") return Response.json({ projects: [project, other] });
    if (url.startsWith("/api/v1/jobs")) return Response.json([]);
    if (url === "/api/v1/setup/runs") return Response.json({ runs: [] });
    if (url.startsWith("/api/v1/home?")) return Response.json(overview);
    if (url === "/api/v1/review?limit=1") return Response.json({ total: 0, byRepo: {} });
    if (url === "/api/v1/agents") return Response.json({ agents: [] });
    throw new Error("Unexpected request " + url);
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("EventSource", events);
  if (!window.PointerEvent) vi.stubGlobal("PointerEvent", MouseEvent);
  window.history.replaceState(null, "", path);
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  render(<QueryClientProvider client={client}><BrowserRouter><MachineHub /></BrowserRouter></QueryClientProvider>);
  return fetch;
}

function credentials(init: RequestInit | undefined) {
  expect(init).toMatchObject({ method: "POST", credentials: "same-origin" });
  const headers = new Headers(init?.headers);
  expect(headers.get("x-mex-csrf")).toBe(csrf);
  expect(headers.get("idempotency-key")).toMatch(/^[a-f0-9-]{36}$/u);
  return headers.get("idempotency-key");
}

function problem(status: number, code: string, detail: string) {
  return Response.json({ status, code, title: detail, detail, requestId: "test" }, { status });
}

const steps = () => within(screen.getByRole("region", { name: "Setup steps" }));

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

const scan = {
  runId: "shop", groupId: "selected", path: project.checkouts[0].path, displayPath: project.checkouts[0].path, name: project.name,
  repoId: project.id, state: "done", git: true, revision, startedAt: graph.startedAt, updatedAt: graph.startedAt,
  steps: [{ kind: "codeMap", state: "done", text: "Drew the code map" }],
};

class SetupEvents extends EventTarget {
  static live: EventTarget;
  constructor() { super(); SetupEvents.live = this; queueMicrotask(() => this.dispatchEvent(new Event("heartbeat"))); }
  close() {}
}

it("recovers a missed completion event but waits for a fresh checkout before advancing", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let running = true, updating = true;
  const fetch = app("/setup/quick", path => {
    if (path === base + "/runs") return Response.json({ runs: [{ ...scan, state: running ? "running" : "done" }] });
    if (path === scoped()) return Response.json({ repo: setup({ steps: [] }), updatingSince: updating ? graph.startedAt : undefined });
    if (path === action("analysis-offer")) return Response.json({ revision, agents: [], blocked: "No connected account." });
  }, SetupEvents as unknown as typeof EventSource);
  expect(await screen.findByRole("heading", { name: "Scanning repositories" })).toBeVisible();
  running = false;
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(await screen.findByText("Checking the repository folder…")).toBeVisible();
  expect(screen.queryByRole("link", { name: /Continue/ })).not.toBeInTheDocument();
  expect(fetch.mock.calls.some(([path]) => path === action("analysis-offer"))).toBe(false);
  updating = false;
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(await screen.findByRole("heading", { name: "Deep analysis unavailable" })).toBeVisible();
});

it("keeps mixed batches on the scan page when an older scan finishes after a newer one", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let running = true;
  const fetch = app("/setup/quick", path => {
    if (path === base + "/runs") return Response.json({ runs: [scan, {
      ...scan, runId: "docs", groupId: "earlier", repoId: other.id, name: other.name,
      path: other.checkouts[0].path, state: running ? "running" : "done",
    }] });
    if (path === scoped()) return Response.json({ repo: setup({ steps: [] }) });
    if (path === scoped(other.id)) return Response.json({ repo: setup({ repoId: other.id, checkout: other.checkouts[0].path, steps: [] }) });
  }, SetupEvents as unknown as typeof EventSource);
  expect(await screen.findByRole("heading", { name: "Scanning repositories" })).toBeVisible();
  running = false;
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(await screen.findByRole("link", { name: "Continue with Shop" })).toHaveAttribute("href", "/setup/deep-analysis");
  const older = within(screen.getByRole("article", { name: other.name }));
  expect(older.getByRole("link", { name: "Open repo Setup" })).toHaveAttribute("href", "/repos/" + other.id + "/setup");
  expect(window.location.pathname).toBe("/setup/quick");
  expect(fetch.mock.calls.some(([path]) => path.endsWith("/analysis-offer"))).toBe(false);
});

it("ignores a late setup response after leaving a partial retry", async () => {
  const user = userEvent.setup();
  const retryPath = other.checkouts[0].path;
  let finish!: (response: Response) => void;
  const retry = new Promise<Response>(resolve => { finish = resolve; });
  let attempts = 0;
  app("/setup/choose", path => {
    if (path === base + "/candidates") return Response.json({ candidates: [project, other].map(repo => ({
      path: repo.checkouts[0].path, displayPath: repo.checkouts[0].path, name: repo.name,
      git: true, canOpen: true, canAdd: true, status: "new", agents: [],
    })) });
    if (path === base + "/start") return ++attempts === 1 ? Response.json({ repos: [
      { path: scan.path, outcome: "queued", runId: scan.runId },
      { path: retryPath, outcome: "refused", reason: "Setup is busy." },
    ] }) : retry;
  });
  await user.click(await screen.findByRole("checkbox", { name: /Shop/ }));
  await user.click(screen.getByRole("checkbox", { name: /Docs/ }));
  await user.click(screen.getByRole("button", { name: "Continue" }));
  expect(await screen.findByRole("link", { name: "Continue to Local scan" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Continue" }));
  expect(attempts).toBe(2);
  expect(screen.queryByRole("link", { name: "Continue to Local scan" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("link", { name: "Back" }));
  await waitFor(() => expect(window.location.pathname).toBe("/"));
  await act(async () => {
    finish(Response.json({ repos: [{ path: retryPath, outcome: "queued", runId: "docs" }] }));
    await retry;
  });
  expect(window.location.pathname).toBe("/");
});

it("advances an instantly finished selection once, even when another batch starts before the first read", async () => {
  const user = userEvent.setup();
  const checkout = scan.path;
  const fetch = app("/setup/choose", path => {
    if (path === base + "/candidates") return Response.json({ candidates: [{
      path: checkout, displayPath: checkout, name: project.name, git: true, canOpen: true, canAdd: true, status: "new", agents: [],
    }] });
    if (path === base + "/start") return Response.json({ repos: [{ path: checkout, outcome: "queued", runId: scan.runId }] });
    if (path === base + "/runs") return Response.json({ runs: [
      { ...scan, runId: "other", repoId: other.id, name: other.name, groupId: "later", state: "running" }, scan,
    ] });
    if (path === scoped()) return Response.json({ repo: setup({ steps: [] }) });
    if (path === action("analysis-offer")) return Response.json({ revision, agents: [], blocked: "No connected account." });
  });
  await user.click(await screen.findByRole("checkbox", { name: /Shop/ }));
  await user.click(screen.getByRole("button", { name: "Continue" }));
  expect(await screen.findByRole("heading", { name: "Deep analysis unavailable" })).toBeVisible();
  expect(fetch.mock.calls.some(([path]) => path === scoped(other.id) || path.endsWith("/learn") || path.endsWith("/skip-learning"))).toBe(false);
  await user.click(screen.getByRole("link", { name: "Back" }));
  expect(await screen.findByRole("heading", { name: "Local scan complete" })).toBeVisible();
  expect(screen.getByRole("link", { name: "Continue" })).toHaveAttribute("href", "/setup/deep-analysis");
  expect(screen.queryByRole("article", { name: other.name })).not.toBeInTheDocument();
});

it("repeats only free setup for the displayed checkout and explains a stale selection", async () => {
  const user = userEvent.setup();
  const checkout = project.checkouts[0].path;
  const fetch = app(url, path => {
    if (path === scoped()) return Response.json({ repo: setup({ steps: [{ ...graph, state: "done" }] }) });
    if (path === base + "/start") return Response.json({
      repos: [{ path: checkout, outcome: "refused", reason: "The repo folder changed." }],
    });
  });
  await user.click(await screen.findByRole("button", { name: "Run free setup again" }));
  expect(await screen.findByText("The repo folder changed.")).toBeVisible();
  const posts = fetch.mock.calls.filter(([, init]) => init?.method === "POST");
  expect(posts).toHaveLength(1);
  const [path, init] = posts[0]!;
  expect(path).toBe(base + "/start");
  expect(new Headers(init?.headers).get("x-mex-csrf")).toBe(csrf);
  expect(JSON.parse(String(init?.body))).toEqual({
    requestId: expect.any(String), repos: [{ path: checkout, rerunFor: project.id }],
  });
});

it("opens live Setup, switches repos, and links to the Deep analysis offer without requesting a quote", async () => {
  const user = userEvent.setup();
  const repo = setup({ offerRevision: revision });
  const fetch = app("/setup", path => {
    if (path === base) return Response.json({ repos: [
      { repoId: project.id, status: "running", checkout: repo.checkout }, { repoId: other.id, status: "missing" },
    ] });
    if (path === scoped()) return Response.json({ repo });
    if (path === scoped(other.id)) return Response.json({ repo: setup({ repoId: other.id, missingCheckout: true, checkout: "/work/docs", steps: [] }) });
  });
  const list = within(await screen.findByRole("list", { name: "Repos" }));
  expect(list.getByText("In progress", { exact: true })).toBeVisible();
  expect(list.getByText("Folder missing", { exact: true })).toBeVisible();
  await chooseRepo(user, other.name);
  expect(await screen.findByText(/The repo folder is missing/)).toBeVisible();
  expect(screen.getByRole("link", { name: "Choose a folder" })).toHaveAttribute("href", "/setup/choose");
  expect(screen.queryByRole("button", { name: /Locate/ })).not.toBeInTheDocument();
  await chooseRepo(user, project.name);
  expect(await screen.findByText("/work/shop-checkout")).toBeVisible();
  expect(steps().getByRole("progressbar")).toHaveAttribute("value", "2");
  expect(steps().getByRole("link", { name: "Run Deep analysis" })).toHaveAttribute("href", "/setup/deep-analysis?repo=" + project.id);
  expect(fetch.mock.calls.some(([path]) => path === action("quote"))).toBe(false);
});

it("sends step revisions, retries a busy job with the same key, and shows the batch request", async () => {
  const user = userEvent.setup();
  let step = graph, calls = 0;
  const fetch = app(url, path => {
    if (path === scoped()) return Response.json({ repo: setup({ steps: [step] }) });
    if (path === action("steps/map-job")) {
      if (++calls === 1) return problem(503, "MEX_BUSY", "Try again in a moment.");
      step = { ...step, pending: "pause", revision: "f".repeat(64) };
      return Response.json(step);
    }
  }, SetupEvents as unknown as typeof EventSource);
  await user.click(await screen.findByRole("button", { name: "Pause" }));
  expect(await screen.findByText("mex is busy, retrying…")).toBeVisible();
  const pause = await steps().findByText(/Pausing after this batch/);
  expect(pause).toBeVisible();
  expect(steps().getByRole("button", { name: "Pause" })).toHaveAttribute("aria-disabled", "true");
  const seen = fetch.mock.calls.filter(([path]) => path === action("steps/map-job"));
  expect(seen).toHaveLength(2);
  expect(seen.map(([, init]) => credentials(init))).toEqual([expect.any(String), new Headers(seen[0][1]?.headers).get("idempotency-key")]);
  expect(JSON.parse(String(seen[1][1]?.body))).toEqual({ action: "pause", expectedRevision: revision });

  step = { ...step, state: "paused", pending: undefined };
  act(() => SetupEvents.live.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ topics: ["setup"] }) })));
  expect(await steps().findByRole("button", { name: "Resume" })).toBeEnabled();
});

it("links from a skipped offer and from a finished run", async () => {
  const user = userEvent.setup();
  let repo = setup({ learnDeeper: { state: "skipped" } });
  app(url, path => {
    if (path === base) return Response.json({ repos: [{ repoId: project.id, status: "running" }] });
    if (path === scoped()) return Response.json({ repo });
  });
  expect(await screen.findByText("Not started", { exact: true })).toBeVisible();
  expect(screen.getByRole("link", { name: "Run Deep analysis" })).toBeVisible();
  repo = setup({ steps: [{ ...learn, state: "done", finishedAt: "2026-11-25T08:02:00Z" }] });
  await user.click(screen.getByRole("link", { name: "Show every repo" }));
  await user.click(await screen.findByRole("link", { name: project.name }));
  expect(await screen.findByRole("link", { name: "View Deep analysis" })).toHaveAttribute("href", "/repos/" + project.id + "/activity/deep-analysis");
});

it("keeps outcomes visible while pending questions refresh", async () => {
  const user = userEvent.setup();
  let questions: MachineRepoSetup["questions"] = ["a", "b", "c"].map((hex, i) => ({
    id: hex.repeat(24), revision: hex.repeat(64), type: "test-command", question: "Which command for package " + i + "?",
    details: [], choices: [{ key: "1", label: "Use make" }, { key: "2", label: "Use npm" }],
  }));
  const [first, ...rest] = questions;
  const fetch = app(url, (path, init) => {
    if (path === scoped()) return Response.json({ repo: setup({ questions }) });
    if (path === action("questions")) {
      const body = JSON.parse(String(init?.body));
      const decided = body.action === "answerMany" ? questions.filter(question => question.id === body.answers[0].question.id) : questions;
      questions = questions.filter(question => !decided.includes(question));
      return Response.json({ questions: decided.map(question => ({ ...question, outcome: body.action === "answerMany"
        ? { status: "saved", line: 'Saved: your agents get it as "you said"' } : { status: "skipped" } })) });
    }
  });
  const firstQuestion = within(await screen.findByRole("group", { name: first.question }));
  await user.click(firstQuestion.getByRole("radio", { name: "Use make" }));
  await user.click(screen.getByRole("button", { name: "Save answers" }));
  expect(await screen.findByText('Saved: your agents get it as "you said"')).toBeVisible();
  expect(screen.getByRole("region", { name: "Setup questions" })).toHaveFocus();
  await user.click(screen.getByRole("button", { name: "Skip for now" }));
  await waitFor(() => expect(screen.getAllByText("Skipped", { exact: true })).toHaveLength(2));
  const writes = fetch.mock.calls.filter(([path]) => path === action("questions"));
  expect(writes.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { action: "answerMany", answers: [{ question: { id: first.id, revision: first.revision }, choice: "1" }] },
    { action: "skipAll", questions: rest.map(({ id, revision }) => ({ id, revision })) },
  ]);
  for (const [, init] of writes) credentials(init);
});

it("refreshes a last-good setup snapshot every ten seconds without events", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let sample: { repo: MachineRepoSetup; updatingSince?: string } = { repo: setup(), updatingSince: "2026-11-25T08:00:00Z" };
  const fetch = app(url, path => path === scoped() ? Response.json(sample) : undefined);
  expect(await screen.findByText("Updating setup…")).toBeVisible();
  expect(screen.getByText("Read 2 files.")).toBeVisible();
  const reads = fetch.mock.calls.filter(([path]) => path === scoped()).length;
  sample = { repo: setup({ steps: [{ ...graph, state: "done", finishedAt: "2026-11-25T08:01:00Z" }] }) };
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(await steps().findByText("Done", { exact: true })).toBeVisible();
  expect(fetch.mock.calls.filter(([path]) => path === scoped())).toHaveLength(reads + 1);
});
