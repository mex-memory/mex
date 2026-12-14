import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MachineKnowledgeBrief, MachineKnowledgeRules, MachineProject } from "@mex/hub-contracts/machine";
import { BrowserRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { MachineHub } from "./MachineHub";
import { getFixture } from "./fixtures";

const csrf = "test-csrf";
const repoId = "g-" + "a".repeat(24);
const path = "/work/source";
const worktree = "/work/another checkout";
const project: MachineProject = {
  id: repoId, name: "Source", kind: "git", shared: false, provisional: null,
  checkouts: [path, worktree].map(path => ({ path, state: "on", offUntil: null, exists: true })),
};
const knowledge = `/repos/${repoId}/knowledge`;
const home = getFixture("home").overview;
const sample = (name: string): MachineKnowledgeRules => ({
  files: [{ path: name, rules: 1, findings: [] }], conflicts: [],
  generated: [{ path: ".claude/rules/mex-local.md", sharing: "local" }],
});
const empty: MachineKnowledgeRules = { files: [], generated: [], conflicts: [] };
const revision = "065067bc-8903-4788-9ab3-ba0b529666f5";
const rulesApi = "/api/v1/knowledge/rules";
const previewApi = "/api/v1/knowledge/brief";
const missingEvaluator = "A brief needs MEX's native check evaluator; reinstall MEX or set MEX_HOOK_BINARY.";

function app(route: string, own: (url: string, init: RequestInit | undefined) => Response | undefined, liveEvents = false) {
  let events: Events | undefined;
  class Events extends EventTarget {
    constructor() { super(); events = this; }
    close() {}
  }
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const response = own(url, init);
    if (response) return response;
    if (url === "/api/v1/session") return Response.json({
      csrfToken: csrf, expiresAt: "2027-01-02T03:04:05.000Z", version: __MEX_HUB_VERSION__, mode: "background",
    });
    if (url === "/api/v1/projects") return Response.json({ projects: [project] });
    if (url === "/api/v1/jobs") return Response.json([]);
    if (url.startsWith("/api/v1/home?")) return Response.json(home);
    if (url === "/api/v1/review?limit=1") return Response.json({ total: 0, byRepo: {} });
    if (url === "/api/v1/agents") return Response.json({ agents: [] });
    if (url.startsWith("/api/v1/knowledge/landing")) return Response.json({
      generatedAt: "2026-11-25T12:00:00.000Z", groups: { byKind: [], byArea: [] },
    });
    throw new Error("Unexpected request " + url);
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("EventSource", liveEvents ? Events : undefined);
  if (!window.PointerEvent) vi.stubGlobal("PointerEvent", MouseEvent);
  window.history.replaceState(null, "", route);
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  render(<QueryClientProvider client={client}><BrowserRouter><MachineHub /></BrowserRouter></QueryClientProvider>);
  return { fetch, client, events: () => events };
}

afterEach(() => vi.unstubAllGlobals());

function expectPost(init: RequestInit | undefined, body: unknown) {
  expect(init).toMatchObject({ method: "POST", credentials: "same-origin" });
  expect(JSON.parse(String(init?.body))).toEqual(body);
  const headers = new Headers(init?.headers);
  expect(headers.get("idempotency-key")).toMatch(/^[a-f0-9-]{36}$/u);
  expect(headers.get("x-mex-csrf")).toBe(csrf);
}

it("loads Rule files per checkout and posts a revisioned update", async () => {
  const user = userEvent.setup();
  const { fetch } = app(knowledge + "/rule-files", (url, init) => {
    if (url === rulesApi) return Response.json(JSON.parse(String(init?.body)).action === "preview"
      ? { state: "preview", revision, files: [], agents: [] }
      : { state: "updated", files: [], agents: [], message: "Rule files updated." });
    if (!url.startsWith(rulesApi + "?")) return;
    const scope = new URL(url, window.location.origin).searchParams;
    expect(scope.get("repo")).toBe(repoId);
    return Response.json(scope.get("checkout") === path ? sample("AGENTS.md") : empty);
  });
  expect(await screen.findByRole("table", { name: "Rule files" })).toHaveTextContent("AGENTS.md");
  expect(fetch.mock.calls.some(([url]) => url === rulesApi)).toBe(false);

  await user.selectOptions(screen.getByRole("combobox", { name: "Checkout" }), worktree);
  expect(await screen.findByText("No rule files found.")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Preview changes" }));
  await user.click(await screen.findByRole("button", { name: "Apply update" }));
  expect(await screen.findByText("Rule files updated.")).toBeVisible();
  const writes = fetch.mock.calls.filter(([url]) => url === rulesApi);
  expect(writes).toHaveLength(2);
  expectPost(writes[0][1], { repoId, checkout: worktree, action: "preview" });
  expectPost(writes[1][1], { repoId, checkout: worktree, action: "apply", revision });
});

it("retries a failed read and clears an answer if the rule options change", async () => {
  const user = userEvent.setup();
  let failed = true;
  const rules = sample("AGENTS.md");
  rules.conflicts = [{
    id: "a".repeat(24), revision: "1".repeat(64), details: [], question: "Which command?",
    choices: [{ key: "1", label: "npm test" }, { key: "2", label: "pnpm test" }],
  }];
  const { client } = app(knowledge + "/rule-files", url => {
    if (url.startsWith(rulesApi + "?")) return failed ? new Response(null, { status: 500 }) : Response.json(rules);
  });
  expect(await screen.findByText("Couldn’t read the rule files.")).toBeVisible();
  failed = false;
  await user.click(screen.getByRole("button", { name: "Retry" }));
  await user.click(await screen.findByRole("button", { name: "Answer question" }));
  await user.click(screen.getByRole("radio", { name: "npm test" }));
  const save = screen.getByRole("button", { name: "Save answer" });
  expect(save).toBeEnabled();
  rules.conflicts[0].revision = "2".repeat(64);
  rules.conflicts[0].choices[0].label = "bun test";
  await act(() => client.invalidateQueries({ queryKey: ["knowledge", "rules"] }));
  expect(await screen.findByRole("radio", { name: "bun test" })).not.toBeChecked();
  expect(save).toHaveAccessibleDescription("The rules changed. Review the options and choose again.");
});

it("re-reads the rule snapshot on a Knowledge change event", async () => {
  let response = sample("AGENTS.md");
  const { events, fetch, client } = app(knowledge + "?view=rules", url =>
    url.startsWith(rulesApi + "?") ? Response.json(response) : undefined, true);
  expect(await screen.findByText("AGENTS.md")).toBeVisible();
  await waitFor(() => expect(events()).toBeDefined());
  await act(async () => { events()!.dispatchEvent(new Event("heartbeat")); });
  await waitFor(() => expect(client.isFetching({ queryKey: ["knowledge", "rules"] })).toBe(0));
  response = sample("CLAUDE.md");
  await act(() => { events()!.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ topics: ["knowledge"] }) })); });
  expect(await screen.findByText("CLAUDE.md")).toBeVisible();
  expect(fetch.mock.calls.some(([url]) => url === rulesApi)).toBe(false);
});

it("opens the only repo, posts the selected brief checkout and agent and retries the evaluator error", async () => {
  const user = userEvent.setup();
  let unavailable = true;
  const reply = { text: "[mex start-preview]\nA live preview.", included: 1 } satisfies MachineKnowledgeBrief;
  const { fetch } = app("/knowledge/brief", url => {
    if (url !== previewApi) return;
    return unavailable ? Response.json({
      title: "Brief unavailable", code: "CHECKS_UNAVAILABLE", status: 424, detail: missingEvaluator, requestId: "test",
    }, { status: 424 }) : Response.json(reply);
  });
  await user.selectOptions(await screen.findByRole("combobox", { name: "Checkout" }), worktree);
  await user.selectOptions(screen.getByRole("combobox", { name: "Agent" }), "codex");
  expect(await screen.findByRole("alert")).toHaveTextContent(missingEvaluator);
  unavailable = false;
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("region", { name: "What the agent gets" })).toHaveTextContent("A live preview.");
  const writes = fetch.mock.calls.filter(([url]) => url === previewApi);
  expectPost(writes.at(-1)?.[1], { repoId, checkout: worktree, agent: "codex" });
});


it("keeps the last rule data visible while an update is being read", async () => {
  app(knowledge + "/rule-files", url => url.startsWith(rulesApi + "?")
    ? Response.json({ ...sample("AGENTS.md"), updatingSince: "2026-11-25T12:00:00.000Z" }) : undefined);
  expect(await screen.findByText("Updating rule files…")).toBeVisible();
  expect(screen.getByRole("table", { name: "Rule files" })).toHaveTextContent("AGENTS.md");
});

it("G2 announces a retry and then explains that a busy record could not save", async () => {
  const user = userEvent.setup();
  app(knowledge + "/rule-files", (url, init) => {
    if (url.startsWith(rulesApi + "?")) return Response.json(sample("AGENTS.md"));
    if (url !== rulesApi) return;
    if (JSON.parse(String(init?.body)).action === "preview") return Response.json({ state: "preview", revision, files: [], agents: [] });
    return Response.json({ title: "MEX is busy", status: 503, code: "MEX_BUSY", detail: "Couldn't save; try again.", requestId: "test" }, { status: 503 });
  });
  await user.click(await screen.findByRole("button", { name: "Preview changes" }));
  await user.click(await screen.findByRole("button", { name: "Apply update" }));
  expect(await screen.findByText("MEX is busy, retrying…")).toBeVisible();
  expect(await screen.findByText("Couldn't save; try again.", {}, { timeout: 7_000 })).toBeVisible();
  expect(screen.getByRole("button", { name: "Apply update" })).toBeEnabled();
}, 10_000);
