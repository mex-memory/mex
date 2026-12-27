import type { MachineDeepRun, MachineJob } from "@mex/hub-contracts/machine";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { jobActionRequest, postJobAction } from "./api";
import { LiveRun } from "./DeepAnalysis";
import { getFixture } from "./fixtures";

const project = getFixture("home").projects[0];
const queued: MachineDeepRun = { id: "analysis", state: "queued", canRetry: false, rules: [], questions: [] };
const running = {
  id: queued.id, repoId: project.id, kind: "learn-deeper", label: "Deep analysis", state: { phase: "running" },
} satisfies MachineJob;

function conflict(job: unknown, code = "JOB_CONFLICT") {
  return Response.json({ status: 409, title: "The job changed", code, detail: "Refresh Jobs.", requestId: "test", job }, { status: 409 });
}

function showRun() {
  const client = new QueryClient();
  const live = { events: "open" as const, csrfToken: "csrf", reportDataError: vi.fn() };
  const page = (run: MachineDeepRun) => <QueryClientProvider client={client}><MemoryRouter>
    <LiveRun project={project} run={run} live={live} />
  </MemoryRouter></QueryClientProvider>;
  const { rerender } = render(page(queued));
  return { update: (run: MachineDeepRun) => rerender(page(run)), reportDataError: live.reportDataError };
}

afterEach(() => { vi.unstubAllGlobals(); });

it("pauses the same run if the worker started just before the click, with a fresh key", async () => {
  const user = userEvent.setup();
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(conflict(running))
    .mockResolvedValueOnce(Response.json({ ...running, pending: "pause" }));
  vi.stubGlobal("fetch", fetch);
  const { update, reportDataError } = showRun();
  await user.click(screen.getByRole("button", { name: "Pause" }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  const keys = fetch.mock.calls.map(([path, init], i) => {
    expect(path).toBe("/api/v1/jobs/analysis/actions");
    expect(JSON.parse(String(init?.body))).toEqual({ action: "pause", expectedState: i ? "running" : "queued" });
    const headers = new Headers(init?.headers);
    expect(headers.get("x-mex-csrf")).toBe("csrf");
    expect(headers.get("idempotency-key")).toBeTruthy();
    return headers.get("idempotency-key");
  });
  expect(keys[0]).not.toEqual(keys[1]);
  update({ ...queued, state: "running", pending: "pause" });
  expect(screen.getByRole("button", { name: "Pause" })).toBeDisabled();
  expect(screen.getByText("Pausing after this batch.")).toBeVisible();
  expect(reportDataError).not.toHaveBeenCalled();
});

it("clears a stale conflict when the finished report arrives", async () => {
  const user = userEvent.setup();
  const fetch = vi.fn(async () => conflict({ ...running, state: { phase: "done" } }));
  vi.stubGlobal("fetch", fetch);
  const { update } = showRun();
  await user.click(screen.getByRole("button", { name: "Pause" }));
  expect(await screen.findByText(/The run changed/)).toBeVisible();
  expect(fetch).toHaveBeenCalledTimes(1);
  update({ ...queued, state: "done" });
  expect(screen.queryByText(/The run changed/)).not.toBeInTheDocument();
  expect(screen.getByText("Finished.")).toBeInTheDocument();
});

it.each([
  ["pause", "queued", { ...running, id: "another-job" }],
  ["pause", "queued", { ...running, pending: "pause" }],
  ["pause", "queued", { ...running, pending: "cancel" }],
  ["pause", "queued", { ...running, state: { phase: "running", pausing: true } }],
  ["pause", "queued", { ...running, state: { phase: "running", stopping: true } }],
  ["pause", "queued", undefined],
  ["pause", "running", running],
  ["stop", "queued", running],
  ["resume", "paused", running],
] as const)("does not replay a stale %s from %s (case %#)", async (action, state, job) => {
  const fetch = vi.fn(async () => conflict(job));
  vi.stubGlobal("fetch", fetch);
  await expect(postJobAction(queued.id, action, state, "csrf")).rejects.toMatchObject({ status: 409 });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("uses the running key for a busy retry and never follows a second conflict", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(conflict(running))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(conflict(running));
  vi.stubGlobal("fetch", fetch);
  const request = jobActionRequest(queued.id, "pause", "queued", "csrf");
  await expect(request()).rejects.toMatchObject({ status: 503 });
  await expect(request()).rejects.toMatchObject({ status: 409 });
  expect(fetch).toHaveBeenCalledTimes(3);
  const keys = fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("idempotency-key"));
  expect(keys[1]).toBe(keys[2]);
  expect(keys[0]).not.toBe(keys[1]);
});
