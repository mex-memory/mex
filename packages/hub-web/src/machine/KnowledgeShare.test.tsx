import type { MachineProject, MachineShareReply, MachineShareSnapshot } from "@mex/hub-contracts/machine";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { fixtureShare } from "./fixture-share";
import KnowledgeShare from "./KnowledgeShare";

const project = {
  id: "acme-api", name: "acme/api", kind: "git", provisional: null, shared: false,
  checkouts: [{ path: "/work/acme/api", exists: true, state: "on", offUntil: null }],
} satisfies MachineProject;

function open(variant: string, scope?: MachineProject, item?: string) {
  const user = userEvent.setup();
  const fixture = fixtureShare(variant);
  const write = vi.spyOn(fixture, "write");
  render(<QueryClientProvider client={new QueryClient()}>
    <MemoryRouter initialEntries={["/knowledge/share" + (item ? "?item=" + item : "")]}>
      <KnowledgeShare fixture={fixture} project={scope} projects={[project]} />
    </MemoryRouter>
  </QueryClientProvider>);
  return { user, write, fixture };
}

function openRefreshing(snapshot: MachineShareSnapshot) {
  const client = new QueryClient({ defaultOptions: { queries: { refetchOnMount: false, gcTime: Infinity } } });
  const refresh = (value: MachineShareSnapshot) => client.setQueryData(["knowledge", "share", project.id, project.checkouts[0].path], value);
  refresh(snapshot);
  render(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={["/knowledge/share"]}>
      <KnowledgeShare project={project} projects={[project]} live={{ events: "open", csrfToken: "test", reportDataError: vi.fn() }} />
    </MemoryRouter>
  </QueryClientProvider>);
  return { user: userEvent.setup(), refresh };
}

describe("Knowledge Share page", () => {
  it("keeps new notes unchecked after the user has chosen what to share", async () => {
    const { snapshot } = fixtureShare("populated");
    const { user, refresh } = openRefreshing(snapshot);
    await user.click(screen.getByRole("checkbox", { name: /Run.*pnpm/ }));
    refresh({ ...snapshot, offered: [...snapshot.offered, { ...snapshot.offered[0], id: "mx_newitem", title: "New note" }] });
    expect(await screen.findByRole("checkbox", { name: /New note/ })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Check 1 note" })).toBeVisible();
  });

  it("requires a fresh public confirmation if the unfinished share changes", async () => {
    const { snapshot } = fixtureShare("share-stopped");
    snapshot.visibility = "public";
    const { user, refresh } = openRefreshing(snapshot);
    const confirmation = screen.getByRole("checkbox", { name: /I understand/ });
    await user.click(confirmation);
    expect(confirmation).toBeChecked();
    refresh({ ...snapshot, pending: { ...snapshot.pending!, revision: "b".repeat(64) } });
    await waitFor(() => expect(confirmation).not.toBeChecked());
    expect(screen.getByRole("button", { name: "Finish it" })).toHaveAttribute("aria-disabled", "true");
  });

  it("links to a repo when the dashboard is scoped to All repos", () => {
    open("share-empty");
    expect(screen.getByRole("link", { name: "acme/api" })).toHaveAttribute("href", "/repos/acme-api/knowledge/share");
  });

  it("ticks the linked note and only sends selected IDs to Check", async () => {
    const { user, write } = open("populated", project, "mx_seeddata");
    expect(screen.getByRole("checkbox", { name: /Seed data/ })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /Run.*pnpm/ })).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Check 1 note" }));
    expect(write).toHaveBeenCalledWith({ action: "check", selected: ["mx_seeddata"] });
    expect(await screen.findByText("Nothing is pushed yet.")).toBeVisible();
    expect(screen.getByText("db.staging.acme.internal")).toBeVisible();
    expect(screen.getByRole("link", { name: "Edit note mx_staging" })).toHaveAttribute("href",
      "/repos/acme-api/knowledge/items/acme-api%3AonlyYou%3Amx_staging");
    expect(screen.getByText(".mex/sources.json")).toBeVisible();
  });

  it("does not substitute other notes when the requested note is unavailable", () => {
    open("populated", project, "mx_buildcache");
    expect(screen.getByRole("status")).toHaveTextContent("This note isn’t available to share. Its checks haven’t held against today’s code.");
    for (const box of screen.getAllByRole("checkbox")) expect(box).not.toBeChecked();
  });

  it("offers a trial unticked, and ticks only that trial when its own link was followed", async () => {
    const { user, write } = open("populated", project);
    const trial = screen.getByRole("checkbox", { name: /Prefer named exports.*On trial · given 9 times/ });
    expect(trial).not.toBeChecked();
    await user.click(trial);
    await user.click(screen.getByRole("button", { name: "Check 3 notes" }));
    expect(write).toHaveBeenCalledWith({ action: "check", selected: ["mx_runtests", "mx_seeddata", "mx_uiimports"] });
    cleanup();
    open("populated", project, "mx_uiimports");
    expect(screen.getByRole("checkbox", { name: /Prefer named exports/ })).toBeChecked();
    expect(screen.getByRole("button", { name: "Check 1 note" })).toBeVisible();
  });

  it("hides a note that may hold a secret and offers to replace it", async () => {
    const { user, fixture } = open("populated", project);
    fixture.snapshot.blocked[0] = { id: "mx_staging", reasons: ["secret"], revision: "a".repeat(64) };
    await user.click(screen.getByRole("button", { name: "Check 2 notes" }));
    expect(await screen.findByText(/a note with a possible password or key, hidden here/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Edit note mx_staging" }));
    expect(screen.getByRole("textbox", { name: "Replacement note" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(screen.getByRole("button", { name: "Check 2 notes" }));
    expect(await screen.findByRole("button", { name: "Create share branch" })).not.toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("textbox", { name: "Replacement note" })).toBeNull();
  });

  it("keeps the public warning on every step and asks for confirmation before Create", async () => {
    const { user, write } = open("share-public", project);
    expect(screen.getByText("acme/api is public.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Check 2 notes" }));
    const create = await screen.findByRole("button", { name: "Create share branch" });
    expect(create).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("Confirm that anyone could read the notes first.")).toBeVisible();
    await user.click(create);
    expect(write).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("checkbox", { name: /I understand anyone could read/ }));
    await user.click(create);
    expect(await screen.findByText(/created with 1 commit/)).toBeVisible();
    expect(screen.getByText("acme/api is public.")).toBeVisible();
    expect(write).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole("button", { name: "Open pull request" }));
    expect(await screen.findByRole("link", { name: "View pull request" })).toBeVisible();
    expect(write.mock.calls[2][0].action).toBe("open");
  });

  it("describes what Discard keeps when a stopped branch already has a commit", async () => {
    const { user } = open("share-stopped", project);
    expect(screen.getByText("A share stopped partway on 10 Dec")).toBeVisible();
    expect(screen.getByText("Discard keeps the branch and its commit.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(await screen.findByText("The unfinished share was discarded. Its branch and commit were kept.")).toBeVisible();
  });

  it("shows a different preview after an exact share changes", async () => {
    const { user, write, fixture } = open("populated", project);
    await user.click(screen.getByRole("button", { name: "Check 2 notes" }));
    const create = await screen.findByRole("button", { name: "Create share branch" });
    write.mockResolvedValueOnce({
      type: "preview", revision: "a930bd2b-fbd7-419d-a9c8-130efdc7212b", changed: true, snapshot: fixture.snapshot,
      selected: ["mx_seeddata"], files: [{ path: ".mex/sources.json", patch: "+A new preview" }],
    } satisfies MachineShareReply);
    await user.click(create);
    expect(await screen.findByText(/What would be shared changed/)).toBeVisible();
    expect(screen.getByText("+A new preview")).toBeVisible();
  });
});
