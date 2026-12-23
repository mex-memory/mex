import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MachineUsage } from "@mex/hub-contracts/machine";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import UsagePage, { UsageContent } from "./UsagePage";

const usage = (percent: number | null, baseline?: MachineUsage["baseline"]): MachineUsage => ({
  asOf: "2026-12-18T12:00:00.000Z", limitPercent: 3, percent, estimated: false, baseline,
  jobs: [{ id: "deep", label: "Deep analysis · hono", mode: "requested", agents: [{ id: "claude-code", name: "Claude Code" }], percent }],
  weeks: ["2026-11-21", "2026-11-28", "2026-12-05", "2026-12-12"].map((from, i) => ({ from, percent: i === 3 ? percent : null })),
});

afterEach(() => { vi.unstubAllGlobals(); });

it("keeps real job information and separates the weekly automatic limit when a profile has no other use", () => {
  render(<MemoryRouter><UsageContent usage={usage(null, "empty")} scoped /></MemoryRouter>);
  const jobs = within(screen.getByRole("table", { name: "By job, last 4 weeks" }));
  expect(jobs.getByText("Deep analysis · hono")).toBeVisible();
  expect(jobs.getByText("Claude Code")).toBeVisible();
  expect(jobs.getByRole("columnheader", { name: "Started by" })).toBeVisible();
  expect(jobs.getByRole("cell", { name: "You" })).toBeVisible();
  expect(jobs.queryByText(/Unknown|Share of your use|Total|0%/u)).toBeNull();
  expect(screen.getByText(/No other agent use was found in this profile/u)).toBeVisible();
  expect(screen.getByRole("heading", { name: "Automatic work · 3% limit across all repos" })).toBeVisible();
  expect(screen.getByText(/rolling 7 days.*Deep analysis.*separate/u)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Show as table" })).toBeNull();
});

it("refreshes only on request, keeps the selected repo and shows the four-week comparison when available", async () => {
  const user = userEvent.setup();
  const client = new QueryClient();
  const calls: string[] = [];
  const repoId = "g-" + "1".repeat(24);
  let refreshed = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push(url);
    if (init.method === "POST") {
      expect(new Headers(init.headers).get("x-mex-csrf")).toBe("csrf");
      expect(new Headers(init.headers).get("idempotency-key")).toBeTruthy();
      expect(init.body).toBe("{}");
      refreshed = true;
      return Response.json({ refreshed: true });
    }
    return Response.json(refreshed ? usage(6.7) : usage(null, "unmeasured"));
  }));
  const { unmount } = render(<QueryClientProvider client={client}><MemoryRouter>
    <UsagePage live={{ events: "open", csrfToken: "csrf", reportDataError: vi.fn() }} repoId={repoId} />
  </MemoryRouter></QueryClientProvider>);
  const refresh = await screen.findByRole("button", { name: "Refresh usage" });
  const readUrl = "/api/v1/usage?repo=" + repoId;
  expect(calls).toEqual([readUrl]);
  await user.click(refresh);
  expect(await screen.findByText("Usage refreshed.")).toBeVisible();
  expect(calls).toEqual([readUrl, "/api/v1/usage/refresh", readUrl]);
  const jobs = within(screen.getByRole("table", { name: "By job, last 4 weeks" }));
  expect(jobs.getByRole("columnheader", { name: "Share of your use" })).toBeVisible();
  expect(jobs.getAllByText("6.7%")).toHaveLength(2);
  await user.click(screen.getByRole("button", { name: "Show as table" }));
  expect(screen.getByRole("table", { name: "Weekly share of your agents’ use" })).toHaveTextContent("No comparison");
  unmount();
  client.clear();
});

it("labels incomplete comparisons and never rounds a small positive share to zero", () => {
  const view = render(<MemoryRouter><UsageContent usage={usage(0.001, "partial")} scoped={false} /></MemoryRouter>);
  expect(screen.getByText(/Refresh usage again to include more/u)).toBeVisible();
  expect(within(screen.getByRole("table", { name: "By job, last 4 weeks" })).getAllByText("<0.01%")).toHaveLength(2);
  view.rerender(<MemoryRouter><UsageContent usage={usage(null, "unreadable")} scoped={false} /></MemoryRouter>);
  expect(screen.getByText(/couldn’t read some session totals/u)).toBeVisible();
  expect(screen.queryByText("Total")).toBeNull();
});
