import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MachineHealthSchema, MachineSettingsSchema, MachineUninstallPreviewSchema } from "@mex/hub-contracts/machine";
import { BrowserRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getFixture } from "./fixtures";
import { MachineHub } from "./MachineHub";
import { clearRemovedOutcome } from "./removed-outcome";

async function open(path: string, heading: string) {
  // jsdom 25 lacks the PointerEvent Base UI uses to forward a switch click.
  if (!window.PointerEvent) vi.stubGlobal("PointerEvent", MouseEvent);
  window.history.replaceState(null, "", path);
  const user = userEvent.setup();
  render(<BrowserRouter><MachineHub /></BrowserRouter>);
  await screen.findByRole("heading", { level: 2, name: heading });
  return user;
}

afterEach(() => { vi.unstubAllGlobals(); clearRemovedOutcome(); });

const section = (name: string) => within(screen.getByRole("region", { name }));
const toggle = (name: string) => screen.getByRole("switch", { name });
/** No money, tokens or internal names on any settings page. */
const plainWords = () => {
  const text = document.querySelector("main")?.textContent ?? "";
  expect(text).not.toMatch(/\btokens?\b|price|cost|savings|\$\d|\bHub\b|daemon|lease/iu);
};

describe("Settings tabs", () => {
  it("shows the seven settings tabs and keeps the fixtures valid", async () => {
    expect(() => MachineSettingsSchema.parse(getFixture("home").settings.settings)).not.toThrow();
    expect(() => MachineUninstallPreviewSchema.parse(getFixture("home").settings.uninstall)).not.toThrow();
    expect(() => MachineHealthSchema.parse(getFixture("settings-database").settings.health)).not.toThrow();
    await open("/settings/general?fixture=home", "General");
    const tabs = within(screen.getByRole("navigation", { name: "Settings" }));
    expect(tabs.getAllByRole("link").map(link => link.textContent)).toEqual(["This repo", "General", "Agents", "Privacy", "Storage", "Health", "Uninstall"]);
    plainWords();
  });
});

describe("General", () => {
  it("W1: each change saves at once and says Saved", async () => {
    const user = await open("/settings/general?fixture=home", "General");
    const limit = within(screen.getByRole("radiogroup", { name: "Limit for mex’s own AI use" }));
    expect(limit.getAllByRole("radio").map(radio => radio.textContent)).toEqual(["1%", "3% (default)", "5%", "10%"]);
    expect(limit.getByRole("radio", { name: "3% (default)" })).toBeChecked();
    await user.click(limit.getByRole("radio", { name: "5%" }));
    expect(limit.getByRole("radio", { name: "5%" })).toBeChecked();
    expect(screen.getByText("Saved", { exact: true })).toBeVisible();
    expect(screen.getByRole("radiogroup", { name: "Limit for mex’s own AI use" })).toHaveAccessibleDescription(/automatic work across all repos over a rolling 7 days.*Deep analysis is separate.*last 7 days/u);

    for (const name of ["Background work", "Learn from what you type"]) {
      const control = toggle(name);
      const before = control.getAttribute("aria-checked");
      await user.click(control);
      expect(control.getAttribute("aria-checked")).not.toBe(before);
    }
    const colors = within(screen.getByRole("radiogroup", { name: "Theme" }));
    await user.click(colors.getByRole("radio", { name: "Dark" }));
    expect(colors.getByRole("radio", { name: "Dark" })).toBeChecked();
    expect(section("About").getByText("Local data folder")).toBeVisible();
    expect(section("About").getByRole("button", { name: "Copy path /Users/sam/.mex" })).toBeVisible();
    expect(section("About").getByText("mex setup --terminal")).toBeVisible();
    plainWords();
  });

  it("requires confirmation to sign every browser out", async () => {
    const user = await open("/settings/general?fixture=home", "General");
    await user.click(section("This browser").getByRole("button", { name: "Sign out everywhere" }));
    const confirmation = within(await screen.findByRole("alertdialog", { name: "Sign out everywhere?" }));
    await user.click(confirmation.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
});

describe("This repo", () => {
  it("W1, L8: repo switches save at once and the deep analysis agent applies to the next run", async () => {
    const user = await open("/repos/storefront/settings/repo?fixture=home", "Storefront");
    expect(screen.queryByRole("switch", { name: "Give learned rules at every session start" })).toBeNull();
    for (const name of ["mex in Storefront", "Save session details", "Weekly refresh"]) {
      const control = toggle(name);
      const before = control.getAttribute("aria-checked");
      await user.click(control);
      expect(control.getAttribute("aria-checked")).not.toBe(before);
      expect(screen.getAllByText("Saved", { exact: true }).length).toBeGreaterThan(0);
    }
    const agent = screen.getByRole("radiogroup", { name: "Deep analysis agent for Storefront" });
    expect(agent).toHaveAccessibleDescription(/applies to the next run/u);
    await user.click(within(agent).getByRole("radio", { name: "Codex" }));
    expect(within(agent).getByRole("radio", { name: "Codex" })).toBeChecked();
    expect(within(agent).queryByRole("radio", { name: /Cursor|Copilot/u })).toBeNull();
    expect(section("Setup").getByRole("link", { name: "Open local scan" })).toHaveAttribute("href", expect.stringContaining("/repos/storefront/setup"));
    expect(section("Setup").getByRole("link", { name: "Run deep analysis" })).toBeVisible();
    plainWords();
  });

  it("I4, I6: removing a repo asks keep or delete, shows the size and stops a running deep analysis first", async () => {
    const user = await open("/repos/design-kit/settings/repo?fixture=home", "Design kit");
    expect(section("Setup").getByRole("link", { name: "View progress" })).toHaveAttribute("href", expect.stringContaining("/repos/design-kit/activity/deep-analysis"));
    await user.click(screen.getByRole("button", { name: "Remove repo" }));
    const dialog = within(await screen.findByRole("alertdialog", { name: "Remove Design kit from mex?" }));
    expect(dialog.getByRole("radio", { name: /Keep it on this computer/u })).toBeChecked();
    const remove = dialog.getByRole("radio", { name: /Delete it \(256 MB: 21 personal items, session details and its cache\)/u });
    expect(dialog.getByText("Deep analysis is running for this repo. It stops first.")).toBeVisible();
    await user.click(remove);
    expect(dialog.getByRole("button", { name: "Remove and delete data" })).toBeVisible();
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  });

  it("asks for a repo when none is chosen", async () => {
    await open("/settings/repo?fixture=home", "This repo");
    expect(section("Choose a repo").getAllByRole("link", { name: "Open its settings" }).length).toBeGreaterThan(0);
  });
});

describe("Privacy", () => {
  it("J5: shows what left this computer and exactly what a report holds", async () => {
    const user = await open("/settings/privacy?fixture=home", "Privacy");
    expect(screen.getByText(/Your personal notes are stored/u)).toHaveTextContent("/Users/sam/.mex");
    await user.click(screen.getByRole("button", { name: "See exactly what’s sent" }));
    expect(screen.getByText(/"installation_id"/u)).toBeVisible();
    const sent = section("What left this computer, last 7 days");
    expect(sent.getByText("Storefront (214 pull requests read), Design kit")).toBeVisible();
    expect(sent.getByText("To Claude Code")).toBeVisible();
    expect(sent.getByText("Deep analysis, Check a learned rule · Storefront")).toBeVisible();
    expect(sent.getByText("5 anonymous usage reports.")).toBeVisible();
    expect(sent.getByText("This page itself sends nothing and loads nothing from the internet.")).toBeVisible();
    plainWords();
  });

  it("W1: agent memory and hint lifetime save at once; turning memory off says why the lifetime is locked", async () => {
    const user = await open("/settings/privacy?fixture=home", "Privacy");
    const keep = within(screen.getByRole("radiogroup", { name: "Keep unconfirmed hints for" }));
    expect(keep.getByRole("radio", { name: "6 months" })).toBeChecked();
    await user.click(keep.getByRole("radio", { name: "3 months" }));
    expect(keep.getByRole("radio", { name: "3 months" })).toBeChecked();
    await user.click(toggle("Read your agents’ own memory"));
    expect(toggle("Read your agents’ own memory")).not.toBeChecked();
    expect(screen.getByRole("radiogroup", { name: "Keep unconfirmed hints for" })).toHaveAccessibleDescription(/Turn on reading your agents’ memory/u);
  });

  it("M7: explains why usage stats are forced off", async () => {
    await open("/settings/privacy?fixture=settings-forced-off", "Privacy");
    const telemetry = toggle("Anonymous usage stats");
    expect(telemetry).toHaveAttribute("aria-disabled", "true");
    expect(telemetry).toHaveAccessibleDescription("Off because DO_NOT_TRACK is set");
  });
});

describe("Storage", () => {
  it("I4: shows size per repo and total, and clearing a cache says what it frees first", async () => {
    const user = await open("/settings/storage?fixture=home", "Storage");
    const table = within(screen.getByRole("table"));
    const row = within(table.getByRole("row", { name: /Storefront/u }));
    expect(row.getByText("31 MB")).toBeVisible();
    expect(row.getByText("462 MB")).toBeVisible();
    expect(row.getByText("493 MB")).toBeVisible();
    expect(table.getByRole("row", { name: /mex files/u })).toHaveTextContent("338 MB");
    expect(table.getByRole("row", { name: /^Total/u })).toHaveTextContent("1.2 GB");
    await user.click(row.getByRole("button", { name: "Clear cache for Storefront" }));
    const dialog = within(await screen.findByRole("alertdialog", { name: "Clear the cache for Storefront?" }));
    expect(dialog.getByText(/This frees 462 MB\. .*Your knowledge stays\./u)).toBeVisible();
    await user.click(dialog.getByRole("button", { name: "Clear cache" }));
    expect(await screen.findByText(/mex is rebuilding the code map and file index/iu)).toBeVisible();
    await waitFor(() => expect(within(screen.getByRole("row", { name: /Storefront/u })).getByRole("button", { name: "Clear cache for Storefront" })).toBeDisabled());
  });

  it("I4, I6: deleting a repo's data says what is lost and that deep analysis stops first", async () => {
    const user = await open("/settings/storage?fixture=home", "Storage");
    await user.click(screen.getByRole("button", { name: "Delete data for Design kit" }));
    const dialog = within(await screen.findByRole("alertdialog", { name: "Delete everything mex keeps for Design kit?" }));
    expect(dialog.getByText(/256 MB: 21 personal items, session details, and its cache\./u)).toBeVisible();
    expect(dialog.getByText("Deep analysis is running for this repo. It stops first.")).toBeVisible();
    expect(dialog.getByText("mex stops working in this repo until you set it up again.")).toBeVisible();
    await user.click(dialog.getByRole("button", { name: "Delete 256 MB" }));
    await waitFor(() => expect(screen.queryByRole("row", { name: /Design kit/u })).not.toBeInTheDocument());
    plainWords();
  });
});

describe("Health", () => {
  it("M8: lists checks and this week's problems with code, meaning and what to do", async () => {
    const user = await open("/settings/health?fixture=home", "Health");
    const checks = section("Checks");
    expect(checks.getByText("Codex’s hooks wait for your approval")).toBeVisible();
    expect(checks.getByRole("link", { name: "How to approve" })).toHaveAttribute("href", expect.stringContaining("/settings/agents/codex"));
    const problems = within(section("Problems this week").getByRole("table"));
    const row = within(problems.getByRole("row", { name: /ran out of time/u }));
    expect(row.getByText("deadline")).toBeVisible();
    expect(row.getByText("If this keeps happening, run mex doctor")).toBeVisible();
    expect(row.getByText("3")).toBeVisible();
    await user.click(screen.getByText("What each error code means"));
    expect(screen.getByText("RECORD_DB_UNREADABLE")).toBeVisible();
    const clipboard = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText: clipboard }, configurable: true });
    await user.click(section("Bug report").getByRole("button", { name: "Copy bug report" }));
    expect(await screen.findByText(/Copied\./u)).toBeVisible();
    expect(section("Bug report").getByRole("link", { name: "Open GitHub issue" })).toHaveAttribute("href", "https://github.com/mex-memory/mex/issues/new");
    expect(clipboard.mock.calls[0]?.[0]).toMatch(/^MEX bug report/u);
    plainWords();
  });

  it("M6: an unreadable database shows the cause and restores the dated copy after a confirm", async () => {
    const user = await open("/settings/health?fixture=settings-database", "Health");
    const alert = within(screen.getByRole("alert"));
    expect(alert.getByRole("heading", { name: "mex can’t read its database" })).toBeVisible();
    expect(alert.getByText("RECORD_DB_UNREADABLE")).toBeVisible();
    expect(alert.getByText("mex doctor")).toBeVisible();
    await user.click(alert.getByRole("button", { name: /^Restore the .* copy$/u }));
    const confirm = within(await screen.findByRole("alertdialog", { name: /^Restore the .* copy\?$/u }));
    expect(confirm.getByText(/What it learned after that is lost/u)).toBeVisible();
    await user.click(confirm.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "mex can’t read its database" })).not.toBeInTheDocument());
    expect(section("Checks").getByText("Its database reads and writes fine")).toBeVisible();
  });
});

describe("Uninstall", () => {
  it("I1, I6, I8: previews what is put back and what stays, warns about sessions and ends on mex is removed", async () => {
    const user = await open("/settings/uninstall?fixture=home", "Uninstall");
    const putsBack = section("What changes");
    expect(putsBack.getByText(/Remove 12 mex hooks from Claude Code/u)).toBeVisible();
    expect(putsBack.getByText(/Remove 9 mex hooks from Codex/u)).toBeVisible();
    expect(putsBack.getByText("Deep analysis is running for Design kit. It stops first.")).toBeVisible();
    expect(section("What stays").getByText(/Your saved data in/u)).toHaveTextContent("~/.mex (1.2 GB)");
    expect(screen.getByRole("note")).toHaveTextContent("2 agent sessions are running. Your agents keep working without mex from their next step.");
    await user.click(putsBack.getByRole("button", { name: "See every change" }));
    const details = within(await screen.findByRole("dialog", { name: "Uninstall preview" }));
    expect(details.getByText("Files that stay")).toBeVisible();
    await user.click(details.getAllByText("Session hooks")[0]!);
    expect(details.getAllByText("After uninstall")[0]).toBeVisible();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Uninstall mex" }));
    expect(await screen.findByRole("heading", { name: "mex is removed" })).toBeVisible();
    expect(screen.getByText(/reconnect your agents/u)).toHaveTextContent("~/.mex");
    expect(screen.getByText("npm uninstall -g mex-agent")).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy command" })).toBeVisible();
  });

  it("I2: deleting all data needs the word delete typed first", async () => {
    const user = await open("/settings/uninstall?fixture=home", "Uninstall");
    await user.click(screen.getByRole("checkbox", { name: /Also delete all mex data \(1\.2 GB\)/u }));
    const button = screen.getByRole("button", { name: "Uninstall and delete data" });
    expect(button).toBeDisabled();
    await user.type(screen.getByLabelText("Type delete to confirm"), "dele");
    expect(button).toBeDisabled();
    await user.type(screen.getByLabelText("Type delete to confirm"), "te");
    expect(button).toBeEnabled();
    await user.click(button);
    expect(await screen.findByRole("heading", { name: "mex is removed" })).toBeVisible();
    expect(screen.getByText(/All mex data was deleted/u)).toBeVisible();
    expect(screen.queryByText(/reconnect your agents/u)).toBeNull();
  });
});
