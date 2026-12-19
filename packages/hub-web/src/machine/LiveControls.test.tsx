import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { MachineHub } from "./MachineHub";
import { getFixture } from "./fixtures";
import { clearRemovedOutcome } from "./removed-outcome";
import type { MachineAgent, MachineSettings } from "./types";

const csrf = "test-csrf";
const revision = "a".repeat(64);
const previewToken = "d68f76e9-c491-4814-8655-208344dde420";
const data = getFixture("home");
const missing = getFixture("agents-broken").agents;

function app(path: string, own: (url: string, init: RequestInit | undefined) => Response | undefined) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const response = own(url, init);
    if (response) return response;
    if (url === "/api/v1/session") return Response.json({
      csrfToken: csrf, expiresAt: "2027-01-02T03:04:05.000Z", version: __MEX_HUB_VERSION__, mode: "background",
    });
    if (url === "/api/v1/projects") return Response.json({ projects: [] });
    if (url === "/api/v1/jobs") return Response.json([]);
    if (url.startsWith("/api/v1/home?")) return Response.json(data.overview);
    if (url === "/api/v1/review?limit=1") return Response.json({ total: 0, byRepo: {} });
    if (url === "/api/v1/agents") return Response.json({ agents: [] });
    throw new Error("Unexpected request " + url);
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("EventSource", undefined);
  if (!window.PointerEvent) vi.stubGlobal("PointerEvent", MouseEvent);
  window.history.replaceState(null, "", path);
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  render(<QueryClientProvider client={client}><BrowserRouter><MachineHub /></BrowserRouter></QueryClientProvider>);
  return fetch;
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); clearRemovedOutcome(); });

it("rechecks Codex approval on the detail page and confirms it before the first session", async () => {
  const user = userEvent.setup();
  const pending = { ...missing.agents[1], detected: true, lastFiredAt: null };
  let agent: MachineAgent = pending;
  const fetch = app("/settings/agents/codex", url => {
    if (url === "/api/v1/agents" || url === "/api/v1/agents?refresh=1") return Response.json({ agents: [agent] });
    if (url === "/api/v1/agents/codex") return Response.json({ agent });
  });
  const card = within(await screen.findByRole("article", { name: "Codex" }));
  const check = card.getByRole("button", { name: "I approved them, check again" });
  await user.click(check);
  expect(await card.findByText(/Approval is still missing in this Codex profile/)).toBeVisible();
  agent = { ...pending, trust: "approved", state: "installed", statusNote: "mex hasn’t seen these hooks run since installation." };
  await user.click(check);
  expect(await screen.findByText("Codex hooks approved for this profile.")).toBeVisible();
  expect(card.getByText("Hooks approved")).toBeVisible();
  expect(card.getByText(/hasn’t seen these hooks run/)).toBeVisible();
  expect(card.queryByText("Connected")).not.toBeInTheDocument();
  expect(card.queryByText("Waiting for your approval")).not.toBeInTheDocument();

  agent = { ...agent, state: "working", lastFiredAt: new Date().toISOString() };
  await user.click(card.getByRole("button", { name: "Check again" }));
  expect(await card.findByText("Connected")).toBeVisible();
  expect(fetch.mock.calls.filter(([url]) => url === "/api/v1/agents?refresh=1")).toHaveLength(3);
  expect(fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
});

it.each([
  ["/", "codex-hook-disabled", "A mex hook is off in this Codex profile."],
  ["/knowledge/review", "command-unavailable", "The Codex hook command is unavailable."],
  ["/setup/done", "codex-approval-unknown", "mex couldn’t verify hook approval in this Codex profile."],
] as const)("explains why the approval prompt disappeared after a recheck on %s", async (path, code, message) => {
  const user = userEvent.setup();
  const pending = { ...missing.agents[1], detected: true, lastFiredAt: null };
  const repoId = "g-" + "a".repeat(24);
  const at = "2026-11-25T08:00:00Z";
  const fetch = app(path, url => {
    if (url === "/api/v1/projects") return Response.json({ projects: data.projects });
    if (url === "/api/v1/review") return Response.json({ cards: [], total: 0, byRepo: {}, nextCursor: null, oldest: null });
    if (url === "/api/v1/agents") return Response.json({ agents: [pending] });
    if (url === "/api/v1/agents?refresh=1") return Response.json({ agents: [{
      ...pending, trust: "unknown", state: code === "command-unavailable" ? "needsRepair" : "blocked",
      problem: { code, message, fixable: code === "command-unavailable" },
    }] });
    if (url === "/api/v1/setup/runs") return Response.json({ runs: [{
      runId: "shop", groupId: "selected", path: "/shop", displayPath: "/shop", name: "Shop",
      repoId, state: "done", git: true, revision, startedAt: at, updatedAt: at,
      steps: [{ kind: "codeMap", state: "done", text: "Drew the code map" }],
    }] });
    if (url === "/api/v1/setup?repo=" + repoId) return Response.json({ repo: {
      repoId, checkout: "/shop", steps: [], questions: [], summary: { findings: [] },
    } });
  });
  await user.click(await screen.findByRole("button", { name: "Check again" }));
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.getByRole("link", { name: "Review Codex settings" })).toHaveAttribute("href", "/settings/agents/codex");
  expect(screen.queryByText("Codex hooks approved for this profile.")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Check again" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Dismiss approval message" }));
  expect(screen.queryByText(message)).not.toBeInTheDocument();
  expect(fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
});

it("uses a live agent preview, sends the reviewed revision and updates the warning dot and detail", async () => {
  const user = userEvent.setup();
  const claude = { ...missing.agents[0], detected: true, errors: [] };
  let agent: MachineAgent = claude;
  const plan = { ...missing.repairPreviews["claude-code"], revision, previewToken };
  const fetch = app("/agents", (url) => {
    if (url === "/api/v1/agents") return Response.json({ agents: [agent] });
    if (url === "/api/v1/agents/claude-code") return Response.json({ agent });
    if (url.endsWith("/repair/preview")) return Response.json(plan);
    if (url.endsWith("/repair")) {
      agent = { ...claude, state: "working", repair: "unavailable", hooks: {
        canVerify: true, events: claude.hooks.events.map(event => ({ ...event, status: "installed" })),
      } };
      return Response.json({ agent });
    }
  });
  const card = within(await screen.findByRole("article", { name: "Claude Code" }));
  const nav = within(screen.getByRole("navigation", { name: "Settings" })).getByRole("link", { name: "Agents" });
  expect(nav).toHaveAttribute("aria-current", "page");
  await user.click(card.getByRole("button", { name: "Repair" }));
  const dialog = within(await screen.findByRole("alertdialog", { name: "Repair Claude Code" }));
  expect(dialog.getByRole("region")).toHaveTextContent("PreToolUse");
  await user.click(dialog.getByRole("button", { name: "Confirm" }));
  expect(await screen.findByText("Claude Code is working again")).toBeVisible();
  expect(card.getByText("Connected", { exact: true })).toBeVisible();
  expect(nav).not.toHaveAttribute("aria-description");

  const calls = fetch.mock.calls.filter(([url]) => url.endsWith("/repair/preview") || url.endsWith("/repair"));
  expect(calls).toHaveLength(2);
  for (const [, init] of calls) {
    expect(init).toMatchObject({ method: "POST", credentials: "same-origin" });
    expect(new Headers(init?.headers).get("idempotency-key")).toMatch(/^[a-f0-9-]{36}$/);
    expect(new Headers(init?.headers).get("x-mex-csrf")).toBe(csrf);
  }
  expect(JSON.parse(String(calls[1][1]?.body))).toEqual({ revision, previewToken });
  await user.click(card.getByRole("link", { name: "Details for Claude Code" }));
  expect(await screen.findByText("12 of 12 installed")).toBeVisible();
  expect(fetch.mock.calls.some(([url]) => url === "/api/v1/agents/claude-code")).toBe(true);
});

it.each([
  ["done", "Run deep analysis again", "/setup/deep-analysis?repo=storefront"],
  ["paused", "View progress", "/repos/storefront/activity/deep-analysis"],
  ["running", "View progress", "/repos/storefront/activity/deep-analysis"],
] as const)("uses the repo’s actual %s analysis state in Settings", async (state, label, href) => {
  app("/repos/storefront/settings/repo", url => {
    if (url === "/api/v1/projects") return Response.json({ projects: data.projects });
    if (url === "/api/v1/settings") return Response.json({ settings: data.settings.settings });
    if (url === "/api/v1/repos/storefront/deep-analysis") return Response.json({
      run: { id: "run-1", state, canRetry: false, rules: [], questions: [] },
    });
  });
  const setup = within(await screen.findByRole("region", { name: "Setup" }));
  expect(await setup.findByRole("link", { name: label })).toHaveAttribute("href", href);
});

it("W1: posts a live setting with its revision and CSRF, and the row says Saved", async () => {
  const user = userEvent.setup();
  let settings: MachineSettings = { ...data.settings.settings, general: { ...data.settings.settings.general, aiLimit: { percent: 3, source: "default", revision } } };
  const fetch = app("/settings/general", (url, init) => {
    if (url === "/api/v1/settings" && init?.method === "POST") {
      settings = { ...settings, general: { ...settings.general, aiLimit: { percent: 5, source: "global", revision: "b".repeat(64) } } };
      return Response.json({ saved: true });
    }
    if (url === "/api/v1/settings") return Response.json({ settings });
  });
  const limit = within(await screen.findByRole("radiogroup", { name: "Limit for mex’s own AI use" }));
  await user.click(limit.getByRole("radio", { name: "5%" }));
  expect(await screen.findByText("Saved", { exact: true })).toBeVisible();
  await waitFor(() => expect(limit.getByRole("radio", { name: "5%" })).toBeChecked());
  const init = fetch.mock.calls.find(([url, init]) => url === "/api/v1/settings" && init?.method === "POST")?.[1];
  expect(JSON.parse(String(init?.body))).toEqual({ change: { type: "aiLimit", percent: 5 }, expectedRevision: revision });
  expect(new Headers(init?.headers).get("x-mex-csrf")).toBe(csrf);
  expect(new Headers(init?.headers).get("idempotency-key")).toBeTruthy();
});

it("W3: a refused value shows MEX's plain message and keeps the old value", async () => {
  const user = userEvent.setup();
  const settings: MachineSettings = { ...data.settings.settings, general: { ...data.settings.settings.general, aiLimit: { percent: 3, source: "default", revision } } };
  app("/settings/general", (url, init) => {
    if (url === "/api/v1/settings" && init?.method === "POST") {
      return Response.json({ type: "about:blank", title: "That value can’t be saved", status: 400, code: "INVALID_VALUE", detail: "Choose 1, 3, 5 or 10%.", requestId: "r1" },
        { status: 400, headers: { "content-type": "application/problem+json" } });
    }
    if (url === "/api/v1/settings") return Response.json({ settings });
  });
  const limit = within(await screen.findByRole("radiogroup", { name: "Limit for mex’s own AI use" }));
  await user.click(limit.getByRole("radio", { name: "10%" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Choose 1, 3, 5 or 10%.");
  await waitFor(() => expect(limit.getByRole("radio", { name: "3% (default)" })).toBeChecked());
});

it("I1, I7: uninstalls from the browser and keeps the final page when MEX answers that it was removed", async () => {
  const user = userEvent.setup();
  let removed = false;
  const fetch = app("/settings/uninstall", (url, init) => {
    const gone = () => Response.json({ type: "about:blank", title: "MEX was removed", status: 410, code: "MEX_REMOVED", detail: "Type `mex` in a terminal to start again.", requestId: "r2" },
      { status: 410, headers: { "content-type": "application/problem+json" } });
    if (removed && url !== "/api/v1/settings/uninstall") return gone();
    if (url === "/api/v1/settings/uninstall" && init?.method === "POST") {
      removed = true;
      return Response.json({ removed: true, purged: false, dataPath: "/Users/sam/.mex", dataSize: 312_000_000, programCommand: "npm uninstall -g mex-agent" });
    }
    if (url === "/api/v1/settings/uninstall") return Response.json({ preview: data.settings.uninstall });
  });
  await user.click(await screen.findByRole("button", { name: "Uninstall mex" }));
  expect(await screen.findByRole("heading", { name: "mex is removed" })).toBeVisible();
  expect(fetch.mock.calls.some(([url, call]) => url === "/api/v1/settings/uninstall" && call?.method === "POST"
    && JSON.parse(String(call.body)).purge === false && new Headers(call.headers).get("x-mex-csrf") === csrf)).toBe(true);
  expect(screen.getByText(/reconnect your agents/u)).toHaveTextContent("/Users/sam/.mex (312 MB)");
});

it("I7: another open tab shows MEX was removed, never a broken page", async () => {
  app("/settings/general", (url) => {
    if (url === "/api/v1/session") return Response.json({ type: "about:blank", title: "MEX was removed", status: 410, code: "MEX_REMOVED", detail: "Type `mex`.", requestId: "r3" },
      { status: 410, headers: { "content-type": "application/problem+json" } });
  });
  expect(await screen.findByRole("heading", { name: "mex was removed" })).toBeVisible();
  expect(screen.queryByRole("heading", { name: "mex is removed" })).toBeNull();
});

it("M6: an unreadable database turns the page into the database state, restores the copy and reads again", async () => {
  const user = userEvent.setup();
  let broken = true;
  const day = "2026-12-09";
  const fetch = app("/settings/general", (url, init) => {
    if (url === "/api/v1/settings/health/restore" && init?.method === "POST") {
      broken = false;
      return Response.json({ restored: true, date: day });
    }
    if (url === "/api/v1/settings/health") {
      return Response.json({ health: { ...data.settings.health, database: { readable: !broken, code: "RECORD_DB_UNREADABLE", copies: [day] } } });
    }
    if (broken && url === "/api/v1/projects") {
      return Response.json({ type: "about:blank", title: "MEX can’t read its database", status: 503, code: "RECORD_DB_UNREADABLE", detail: "The database file is damaged.", requestId: "r4" },
        { status: 503, headers: { "content-type": "application/problem+json" } });
    }
    if (url === "/api/v1/settings") return Response.json({ settings: data.settings.settings });
  });
  expect(await screen.findByRole("heading", { name: "mex can’t read its database" })).toBeVisible();
  expect(screen.getByText(/The database file is damaged\./u)).toBeVisible();
  const label = new Date(day).toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
  await user.click(await screen.findByRole("button", { name: `Restore the ${label} copy` }));
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Restore" }));
  expect(await screen.findByRole("heading", { level: 2, name: "General" })).toBeVisible();
  const restore = fetch.mock.calls.find(([url]) => url === "/api/v1/settings/health/restore")?.[1];
  expect(JSON.parse(String(restore?.body))).toMatchObject({ date: day, confirmed: true });
  expect(new Headers(restore?.headers).get("x-mex-csrf")).toBe(csrf);
});

it("signs every browser out after confirmation and returns to the sign-in screen", async () => {
  const user = userEvent.setup();
  let signedIn = true;
  const fetch = app("/settings", (url, init) => {
    if (url === "/api/v1/session" && !signedIn) return Response.json({ title: "Sign in from the terminal", status: 401 }, { status: 401 });
    if (url === "/api/v1/settings/uninstall") return Response.json({ preview: data.settings.uninstall });
    if (url === "/api/v1/settings") return Response.json({ settings: { ...data.settings.settings, browser: { signOut: { source: "default" }, signOutEverywhere: { source: "default" } } } });
    if (url === "/api/v1/session/sign-out-everywhere" && init?.method === "POST") {
      signedIn = false;
      return new Response(null, { status: 204 });
    }
  });
  await user.click(await screen.findByRole("button", { name: "Sign out everywhere" }));
  await user.click(within(await screen.findByRole("alertdialog", { name: "Sign out everywhere?" })).getByRole("button", { name: "Sign out everywhere" }));
  expect(await screen.findByRole("heading", { name: "Open mex from the terminal" })).toBeVisible();
  const init = fetch.mock.calls.find(([url]) => url === "/api/v1/session/sign-out-everywhere")?.[1];
  expect(new Headers(init?.headers).get("x-mex-csrf")).toBe(csrf);
});

it("polls live agent status every ten seconds when events are unavailable", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let agents = missing.agents;
  const fetch = app("/agents", url => url === "/api/v1/agents" ? Response.json({ agents }) : undefined);
  expect(await screen.findByRole("article", { name: "Claude Code" })).toHaveTextContent("2 missing");
  const reads = fetch.mock.calls.filter(([url]) => url === "/api/v1/agents").length;
  agents = data.agents.agents;
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  await waitFor(() => expect(screen.getByRole("article", { name: "Claude Code" })).toHaveTextContent("Connected"));
  expect(fetch.mock.calls.filter(([url]) => url === "/api/v1/agents").length).toBeGreaterThan(reads);
});

it("distinguishes installed hooks from an observed session and clears a silent failure on recovery", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const claude = { ...data.agents.agents[0], lastFiredAt: null };
  const codex = { ...data.agents.agents[1], state: "working", trust: "approved", lastFiredAt: new Date().toISOString(),
    statusNote: "Previously observed a hook." };
  const stopped = { id: "q1", agent: "codex", at: new Date().toISOString(), code: "hooks-stopped", message: "No hooks",
    actions: ["repair", "copy-bug-report"], bugReport: "Code: hooks-stopped", fixable: true };
  let pending = true;
  app("/agents", url => url === "/api/v1/agents" ? Response.json({
    agents: [claude, codex], hookGuard: { activity: [], needsYou: pending ? [stopped] : [] },
  }) : undefined);
  const card = within(await screen.findByRole("article", { name: "Codex" }));
  expect(screen.getByRole("article", { name: "Claude Code" })).toHaveTextContent("Hooks installed");
  expect(card.getByText("Needs you")).toBeVisible();
  expect(card.getByText(/Start a new Codex session/)).toBeVisible();
  expect(card.getByRole("button", { name: "Copy bug report" })).toBeVisible();
  expect(card.queryByText(/Connected|All in place|Previously observed/)).not.toBeInTheDocument();
  expect(card.queryByRole("button", { name: "Put them back" })).not.toBeInTheDocument();
  pending = false;
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  await waitFor(() => expect(card.getByText("Connected")).toBeVisible());
  expect(card.queryByRole("button", { name: "Copy bug report" })).not.toBeInTheDocument();
});

it("T12: after Put them back, the agent card keeps a short Put back note until the next check", async () => {
  const user = userEvent.setup();
  const claude: MachineAgent = { ...missing.agents[0], detected: true, errors: [] };
  const question = { id: "q1", agent: "claude-code" as const, at: "2026-12-13T10:00:00.000Z", code: "removed-again", message: "MEX’s hooks were removed again.", actions: ["put-back" as const, "leave-off" as const], fixable: true };
  let hookGuard: { activity: never[]; needsYou: typeof question[] } = { activity: [], needsYou: [question] };
  const fetch = app("/agents", (url) => {
    if (url === "/api/v1/agents") return Response.json({ agents: [claude], hookGuard });
    if (url === "/api/v1/hook-guard/claude-code/answer") {
      hookGuard = { activity: [], needsYou: [] };
      return Response.json({ resolved: true, hookGuard });
    }
  });
  const card = within(await screen.findByRole("article", { name: "Claude Code" }));
  await user.click(await card.findByRole("button", { name: "Put them back" }));
  expect(await card.findByText("Put back", { exact: true })).toBeVisible();
  expect(card.queryByRole("button", { name: "Put them back" })).toBeNull();
  const answer = fetch.mock.calls.find(([url]) => url === "/api/v1/hook-guard/claude-code/answer");
  expect(JSON.parse(String(answer?.[1]?.body))).toEqual({ questionId: "q1", action: "put-back" });
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url === "/api/v1/agents").length).toBeGreaterThan(1));
  expect(card.getByText("Put back", { exact: true })).toBeVisible();
}, 20_000);
