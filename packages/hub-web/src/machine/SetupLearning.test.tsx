import type { MachineProject, MachineSetupQuote, MachineSetupRun } from "@mex/hub-contracts/machine";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import SetupLearning from "./SetupLearning";

const csrf = "setup-csrf";
const offerRevision = "c".repeat(64);
const firstQuote = "a".repeat(64);
const nextQuote = "b".repeat(64);
const changedQuote = "d".repeat(64);
const head = "1".repeat(40);
const laterHead = "2".repeat(40);
const shop: MachineProject = {
  id: "g-" + "a".repeat(24), name: "Shop", kind: "git", provisional: null, shared: false,
  checkouts: [{ path: "/work/shop", state: "on", offUntil: null, exists: true }],
};
const docs: MachineProject = {
  ...shop, id: "g-" + "b".repeat(24), name: "Docs",
  checkouts: [{ path: "/work/docs checkout", state: "on", offUntil: null, exists: true }],
};

function quote(overrides: Partial<MachineSetupQuote> = {}): MachineSetupQuote {
  return {
    agent: "Codex", revision: firstQuote, privateRepo: true, checkout: shop.checkouts[0].path,
    head, branch: "topic", remote: { name: "origin", host: "github.com", slug: "example/shop" },
    source: { host: "github.com", slug: "example/shop", parent: false },
    since: "2025-05-25T12:00:00.000Z", until: "2026-11-25T12:00:00.000Z",
    refresh: true, partial: true, limits: "History covers the last 18 months.",
    cost: "mex cannot tell whether this Codex account is billed as a ChatGPT subscription or by API usage.",
    sources: [{ kind: "history" }],
    ...overrides,
  };
}

function legacyQuote(overrides: Partial<MachineSetupQuote> = {}): MachineSetupQuote {
  return {
    agent: "Codex", revision: firstQuote, privateRepo: true,
    sources: [{ kind: "reviews", count: 212 }, { kind: "docs", count: 2 }, { kind: "history" }],
    ...overrides,
  };
}

function run(project: MachineProject): MachineSetupRun {
  return {
    runId: project.id, groupId: "selected", path: project.checkouts[0].path, displayPath: project.checkouts[0].path,
    name: project.name, git: true, repoId: project.id, state: "done",
    steps: [{ kind: "codeMap", state: "done", text: "Drew the code map" }],
    revision: offerRevision, startedAt: "2026-11-25T08:00:00.000Z", updatedAt: "2026-11-25T08:00:00.000Z",
  };
}

function offer() {
  return { revision: offerRevision, agents: [{ id: "codex", name: "Codex" }, { id: "claude-code", name: "Claude Code" }] };
}

function step(project: MachineProject) {
  return {
    kind: "learn-deeper", jobId: project.id + "-learn", label: "Deep analysis", scope: project.checkouts[0].path,
    state: "queued", startedAt: "2026-11-25T12:00:00.000Z", finishedAt: null, revision: offerRevision,
  };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

function renderOffer(options: {
  projects?: MachineProject[];
  scopedRepo?: string;
  quotes: Record<string, MachineSetupQuote | (() => MachineSetupQuote)>;
}) {
  const { projects = [shop], quotes } = options;
  const scopedRepo = "scopedRepo" in options ? options.scopedRepo : shop.id;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/v1/setup/runs") return Response.json({ runs: projects.map(run) });
    const match = /^\/api\/v1\/setup\/([^/]+)\/(analysis-offer|quote|learn|skip-learning)$/u.exec(url);
    if (!match) throw new Error("Unexpected request " + url);
    const [, repoId, action] = match;
    const project = projects.find(row => row.id === repoId);
    if (!project) throw new Error("Unknown repo " + repoId);
    if (action === "analysis-offer") return Response.json(offer());
    if (action === "quote") {
      const current = quotes[repoId];
      return Response.json({ state: "offered", quote: typeof current === "function" ? current() : current });
    }
    if (action === "learn") return Response.json(step(project));
    if (action === "skip-learning") return Response.json({ saved: true });
    throw new Error("Unexpected action " + action + String(init?.body));
  });
  vi.stubGlobal("fetch", fetch);
  if (!window.PointerEvent) vi.stubGlobal("PointerEvent", MouseEvent);
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });
  const live = { events: "open" as const, csrfToken: csrf, reportDataError: vi.fn() };
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/setup/deep-analysis"]}>
    <SetupLearning live={live} projects={projects} scopedRepo={scopedRepo} homeHref="/" notices={null} main={null} />
  </MemoryRouter></QueryClientProvider>);
  return fetch;
}

function repoList() {
  return within(screen.getByRole("list"));
}

it("shows checkout, revision, source, cost and refresh for each repository", async () => {
  renderOffer({
    projects: [shop, docs], scopedRepo: undefined,
    quotes: {
      [shop.id]: quote(),
      [docs.id]: quote({
        checkout: docs.checkouts[0].path, branch: undefined, detached: true, head: laterHead,
        source: { host: "github.com", slug: "example/docs", parent: true }, refresh: false,
        cost: "Docs cost stays with the Codex account.",
      }),
    },
  });
  expect(await screen.findByText("Checkout: " + shop.checkouts[0].path)).toBeVisible();
  expect(await screen.findByText("Checkout: " + docs.checkouts[0].path)).toBeVisible();
  const shopRow = repoList().getByText("Shop").closest("li")!;
  const docsRow = repoList().getByText("Docs").closest("li")!;
  expect(within(shopRow).getByText("Checkout: " + shop.checkouts[0].path)).toBeVisible();
  expect(within(shopRow).getByText("Revision: topic at " + head)).toBeVisible();
  expect(within(shopRow).getByText("Source: github.com example/shop")).toBeVisible();
  expect(within(shopRow).getByText(/Cost: mex cannot tell whether this Codex account/)).toBeVisible();
  expect(within(shopRow).getByText("Refresh: Weekly refresh stays on after this run.")).toBeVisible();
  expect(within(docsRow).getByText("Checkout: " + docs.checkouts[0].path)).toBeVisible();
  expect(within(docsRow).getByText("Revision: detached " + laterHead)).toBeVisible();
  expect(within(docsRow).getByText("Source: github.com example/docs · immediate parent of this fork")).toBeVisible();
  expect(within(docsRow).getByText("Cost: Docs cost stays with the Codex account.")).toBeVisible();
  expect(within(docsRow).getByText("Refresh: This run does not schedule a weekly refresh.")).toBeVisible();
  expect(screen.getByText(/Weekly refresh follows the analysis details for each repository/)).toBeVisible();
  expect(screen.queryByText(/Weekly refresh stays on after this run\. The existing/)).not.toBeInTheDocument();
});

it("does not promise a weekly refresh when it is disabled", async () => {
  renderOffer({ quotes: { [shop.id]: quote({ refresh: false }) } });
  expect(await screen.findByText("Refresh: This run does not schedule a weekly refresh.")).toBeVisible();
  expect(screen.getByText(/This run does not schedule a weekly refresh\. The existing GitHub or GitLab sign-in/)).toBeVisible();
  expect(screen.queryByText(/Weekly refresh stays on after this run/)).not.toBeInTheDocument();
});

it("accepts a timestamp-only quote renewal and starts with the renewed revision", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  let current = quote();
  const fetch = renderOffer({ quotes: { [shop.id]: () => current } });
  expect(await screen.findByText("Checkout: " + shop.checkouts[0].path)).toBeVisible();
  expect(screen.getByText("History: 2025-05-25T12:00:00.000Z to 2026-11-25T12:00:00.000Z")).toBeVisible();
  expect(screen.getByRole("button", { name: "Start analysis" })).toBeEnabled();
  current = quote({
    revision: nextQuote, since: "2025-05-25T12:04:00.000Z", until: "2026-11-25T12:04:00.000Z",
  });
  await act(() => vi.advanceTimersByTimeAsync(4 * 60_000));
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/quote")).length).toBeGreaterThan(1));
  expect(await screen.findByText("History: 2025-05-25T12:04:00.000Z to 2026-11-25T12:04:00.000Z")).toBeVisible();
  expect(screen.getByText("Checkout: " + shop.checkouts[0].path)).toBeVisible();
  expect(screen.getByRole("button", { name: "Start analysis" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "I’ve reviewed these details" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Start analysis" }));
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/learn"))).toBe(true));
  const started = fetch.mock.calls.find(([url]) => String(url).endsWith("/learn"));
  expect(JSON.parse(String(started?.[1]?.body))).toEqual({ quoteRevision: nextQuote });
});

it("keeps mixed refresh text and review when a later quote changes", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let docsQuote = quote({
    checkout: docs.checkouts[0].path, branch: undefined, detached: true, head: laterHead,
    source: { host: "github.com", slug: "example/docs", parent: true }, refresh: false,
    cost: "Docs cost stays with the Codex account.",
    remote: { name: "origin", host: "github.com", slug: "example/docs" },
  });
  renderOffer({
    projects: [shop, docs], scopedRepo: undefined,
    quotes: {
      [shop.id]: quote({ refresh: false }),
      [docs.id]: () => docsQuote,
    },
  });
  expect(await screen.findByText("Checkout: " + shop.checkouts[0].path)).toBeVisible();
  expect(screen.getByText(/This run does not schedule a weekly refresh\. The existing GitHub or GitLab sign-in/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Start analysis" })).toBeEnabled();
  docsQuote = quote({
    revision: changedQuote, checkout: docs.checkouts[0].path, branch: "release", head,
    source: { host: "github.com", slug: "example/docs", parent: true }, refresh: true,
    cost: "Docs cost stays with the Codex account.",
    remote: { name: "origin", host: "github.com", slug: "example/docs" },
  });
  await act(() => vi.advanceTimersByTimeAsync(4 * 60_000));
  const shopRow = repoList().getByText("Shop").closest("li")!;
  const docsRow = repoList().getByText("Docs").closest("li")!;
  expect(await within(docsRow).findByText("Refresh: Weekly refresh stays on after this run.")).toBeVisible();
  expect(within(shopRow).getByText("Refresh: This run does not schedule a weekly refresh.")).toBeVisible();
  expect(within(shopRow).getByText("Checkout: " + shop.checkouts[0].path)).toBeVisible();
  expect(within(docsRow).getByText("The analysis details changed. Review the checkout, source, and account.")).toBeVisible();
  expect(within(docsRow).getByRole("button", { name: "I’ve reviewed these details" })).toBeVisible();
  expect(within(shopRow).queryByRole("button", { name: "I’ve reviewed these details" })).not.toBeInTheDocument();
  expect(screen.getByText(/Weekly refresh follows the analysis details for each repository/)).toBeVisible();
  expect(screen.queryByText(/This run does not schedule a weekly refresh\. The existing/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Weekly refresh stays on after this run\. The existing/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Start analysis" })).toBeDisabled();
  expect(screen.getByText("Review the updated analysis details before starting.")).toBeVisible();
});

it("holds a materially changed quote until the person reviews it", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  let current = quote();
  const fetch = renderOffer({ quotes: { [shop.id]: () => current } });
  expect(await screen.findByText("Revision: topic at " + head)).toBeVisible();
  current = quote({
    revision: changedQuote, branch: "release", head: laterHead, privateRepo: false,
    source: { host: "github.com", slug: "example/other", parent: false },
  });
  await act(() => vi.advanceTimersByTimeAsync(4 * 60_000));
  expect(await screen.findByText("Revision: release at " + laterHead)).toBeVisible();
  expect(screen.getByText("Source: github.com example/other")).toBeVisible();
  expect(screen.getByText("The analysis details changed. Review the checkout, source, and account.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Start analysis" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Start analysis" }));
  expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/learn"))).toBe(false);
  const review = screen.getByRole("button", { name: "I’ve reviewed these details" });
  review.focus();
  expect(review).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(screen.getByRole("button", { name: "Start analysis" })).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "Start analysis" }));
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/learn"))).toBe(true));
  const started = fetch.mock.calls.find(([url]) => String(url).endsWith("/learn"));
  expect(JSON.parse(String(started?.[1]?.body))).toEqual({ quoteRevision: changedQuote });
});

it("keeps analysis details reachable from the keyboard", async () => {
  const user = userEvent.setup();
  renderOffer({ quotes: { [shop.id]: quote() } });
  const summary = await screen.findByText("Analysis details");
  summary.focus();
  expect(summary).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(screen.getByText("Remote: origin · github.com example/shop")).toBeVisible();
  await user.tab();
  expect(screen.getByRole("radio", { name: /Codex/ })).toHaveFocus();
});

it("keeps the sources disclosure for a quote that only lists sources", async () => {
  renderOffer({ quotes: { [shop.id]: legacyQuote() } });
  expect(await screen.findByText("Sources", { exact: true })).toBeVisible();
  expect(screen.queryByText("Analysis details")).not.toBeInTheDocument();
  expect(screen.getByText("212 pull requests and reviews · 2 project guides and decisions · 18 months of history")).not.toBeVisible();
  expect(screen.getByRole("button", { name: "Start analysis" })).toBeEnabled();
});

it("shows analysis details when the quote includes checkout, remote and cost", async () => {
  renderOffer({ quotes: { [shop.id]: quote() } });
  expect(await screen.findByText("Analysis details")).toBeVisible();
  expect(screen.queryByText("Sources", { exact: true })).not.toBeInTheDocument();
  expect(screen.getByText("Remote: origin · github.com example/shop")).toBeVisible();
  expect(screen.getByText("History: 2025-05-25T12:00:00.000Z to 2026-11-25T12:00:00.000Z")).toBeVisible();
  expect(screen.getByText("Sources: 18 months of history")).toBeVisible();
  expect(screen.getByText("Limits: History covers the last 18 months.")).toBeVisible();
});

it("keeps each repository summary readable when several projects are offered", async () => {
  renderOffer({
    projects: [shop, docs], scopedRepo: undefined,
    quotes: {
      [shop.id]: quote(),
      [docs.id]: quote({
        checkout: docs.checkouts[0].path, branch: undefined, detached: true, head: laterHead,
        source: { host: "github.com", slug: "example/docs", parent: true }, refresh: false,
        cost: "Docs cost stays with the Codex account.",
        remote: { name: "origin", host: "github.com", slug: "example/docs" },
      }),
    },
  });
  expect(await screen.findByText("Checkout: " + shop.checkouts[0].path)).toBeVisible();
  const shopRow = repoList().getByText("Shop").closest("li")!;
  const docsRow = repoList().getByText("Docs").closest("li")!;
  expect(within(shopRow).getByText("Checkout: " + shop.checkouts[0].path)).toBeVisible();
  expect(within(shopRow).getByText("Revision: topic at " + head)).toBeVisible();
  expect(within(shopRow).getByText("Source: github.com example/shop")).toBeVisible();
  expect(within(shopRow).getByText(/Cost: mex cannot tell whether this Codex account/)).toBeVisible();
  expect(within(shopRow).getByText("Refresh: Weekly refresh stays on after this run.")).toBeVisible();
  expect(within(shopRow).getByText("Analysis details")).toBeVisible();
  expect(within(shopRow).getByText("Remote: origin · github.com example/shop")).not.toBeVisible();
  expect(within(docsRow).getByText("Checkout: " + docs.checkouts[0].path)).toBeVisible();
  expect(within(docsRow).getByText("Revision: detached " + laterHead)).toBeVisible();
  expect(within(docsRow).getByText("Source: github.com example/docs · immediate parent of this fork")).toBeVisible();
  expect(within(docsRow).getByText("Cost: Docs cost stays with the Codex account.")).toBeVisible();
  expect(within(docsRow).getByText("Refresh: This run does not schedule a weekly refresh.")).toBeVisible();
  expect(within(docsRow).getByText("Analysis details")).toBeVisible();
  expect(within(docsRow).getByText("Remote: origin · github.com example/docs")).not.toBeVisible();
});

it("does not promise subscription billing", async () => {
  renderOffer({ quotes: { [shop.id]: quote() } });
  expect(await screen.findByText(/mex cannot tell whether this account is billed as a subscription or by API usage/)).toBeVisible();
  expect(screen.getByText(/Cost: mex cannot tell whether this Codex account is billed as a ChatGPT subscription or by API usage/)).toBeVisible();
  expect(screen.getByText(/mex does not bill you/)).toBeVisible();
  expect(screen.queryByText(/uses your ChatGPT plan|uses your Claude plan|guaranteed/iu)).not.toBeInTheDocument();
});
