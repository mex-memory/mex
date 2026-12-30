import type { MachineProject } from "@mex/hub-contracts/machine";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getFixture } from "./fixtures";
import { accessible, chooseRepo, labelled } from "./frame.test-helper";
import { MachineHub } from "./MachineHub";
import type { KnowledgeDetail } from "./types";

const personal = "Validate checkout inputs at the API boundary";
const team = "Keep the checkout total in integer cents";
const hint = "Try the compact menu story when checking keyboard focus";
const changedCart = "Use the checkout seed when testing the guest cart";
const landingPath = "/knowledge?fixture=home";

function renderFixture(path = landingPath + "&view=list") {
  window.history.replaceState(null, "", path);
  render(<BrowserRouter><MachineHub /></BrowserRouter>);
  return userEvent.setup();
}

const params = () => new URLSearchParams(window.location.search);
const list = () => within(screen.getByRole("table", { name: "Items" }));
const row = (claim: string) => list().getByRole("link", { name: new RegExp(`^${claim}`) });
const detail = (claim: string) => within(screen.getByRole("region", { name: claim }));
const card = (name: string) => within(screen.getByRole("region", { name }));

const textLink = (text: string) => accessible(screen.getByText(text), "link", text);
const rowLink = (claim: string) => accessible(within(labelled("table", "Items")).getByText(claim), "link", new RegExp(`^${claim}`));
const findHeading = (name: string) => waitFor(() =>
  within(labelled("region", name)).getByRole("heading", { level: 2, name }));

async function openItem(user: ReturnType<typeof userEvent.setup>, claim: string) {
  await screen.findByRole("table", { name: "Items" });
  await user.click(row(claim));
  return await screen.findByRole("heading", { level: 2, name: claim });
}

describe("Knowledge landing", () => {
  describe("default view", () => {
    let user: ReturnType<typeof userEvent.setup>;
    let totals: HTMLElement;

    beforeEach(async () => {
      user = renderFixture(landingPath);
      totals = await waitFor(() => labelled("region", "Knowledge status totals"));
    });

    it("opens by kind with the status summary and the three most recently used rules", async () => {
      expect(await screen.findByRole("radio", { name: "By kind" })).toBeChecked();
      expect(screen.getAllByRole("heading", { level: 2 }).map(({ textContent }) => textContent)).toEqual([
        "Rules", "Decisions", "Recipes", "Pitfalls", "Procedures", "Facts", "Hints from your agent",
      ]);
      expect(within(totals).getByText("40")).toBeVisible();
      expect(card("Rules").getByRole("img", { name: "12 up to date, 2 code changed, 2 not checked" })).toBeVisible();
      expect(card("Rules").getByRole("list")).toBeVisible();
      const links = within(card("Rules").getByRole("list")).getAllByRole("link");
      expect(links).toHaveLength(3);
      expect(links[0]).toHaveAccessibleName(personal + " Storefront");
      expect(links[1]).toHaveAccessibleName("Use the shared spacing scale in new components Design kit");
      expect(links[2]).toHaveAccessibleName(/^Check links when moving a page Docs/);
      expect(card("Hints from your agent").queryByText(/six months/)).toBeNull();
      expect(screen.queryByRole("table", { name: "Items" })).toBeNull();
      expect(screen.queryByRole("combobox", { name: "Kind" })).toBeNull();
    });

    it("sees all rules in a filtered list and returns to the landing", async () => {
      await screen.findByRole("heading", { name: "Rules" });
      await user.click(card("Rules").getByRole("link", { name: "See all 16 in Rules" }));
      expect(params().get("kind")).toBe("rule");
      expect(list().getAllByRole("link")).toHaveLength(16);
      expect(row(personal)).toBeVisible();
      expect(screen.getByRole("heading", { name: "Rules", level: 2 })).toBeVisible();

      await user.selectOptions(screen.getByRole("combobox", { name: "Who" }), "team");
      await user.click(screen.getByRole("link", { name: "All kinds and areas" }));
      expect(window.location.pathname + window.location.search).toBe(landingPath);
      expect(screen.getByRole("radio", { name: "By kind" })).toBeChecked();
    });

    it("opens the full list and selects a note directly from a kind card", async () => {
      await user.click(within(totals).getByRole("link", { name: "View all items" }));
      expect(params().get("view")).toBe("list");
      expect(screen.getByText("Showing 20 of 40")).toBeVisible();
      await user.click(textLink("All kinds and areas"));

      await user.click(within(labelled("region", "Rules")).getByRole("link", { name: personal + " Storefront" }));
      expect(await findHeading(personal)).toHaveFocus();
      const panel = within(labelled("region", personal));
      expect(panel.getByRole("list", { name: "Item details" })).toHaveTextContent("Storefront");
      expect(params().get("kind")).toBe("rule");
      const link = rowLink(personal);
      expect(link).toHaveAttribute("aria-current", "page");
      await user.click(panel.getByRole("link", { name: "Close item" }));
      expect(link).toHaveFocus();
    });

    it("groups multi-pattern notes under each area and filters to the area and repo", async () => {
      const group = within(await screen.findByRole("radiogroup", { name: "Group knowledge by" }));
      await user.click(group.getByText("By area"));
      expect(params().get("view")).toBe("area");
      expect(group.getByRole("radio", { name: "By area" })).toBeChecked();
      expect(screen.getAllByRole("heading", { level: 2 }).slice(0, 4).map(({ textContent }) => textContent)).toEqual([
        "Whole repo", "Storefront · apps/api", "Design kit · packages/ui", "Storefront · apps/web",
      ]);
      expect(card("Storefront · apps/api").getByRole("link", { name: team + " Rule" })).toBeVisible();
      expect(card("Storefront · packages/money").getByRole("link", { name: team + " Rule" })).toBeVisible();
      expect(screen.getByText(/Most items apply to the whole repo/)).toBeVisible();

      await user.click(card("Storefront · apps/api").getByRole("link", { name: /^See all / }));
      expect(params().get("area")).toBe("apps/api/**");
      expect(params().get("repo")).toBe("storefront");
      expect(screen.getByRole("combobox", { name: "Area" })).toHaveValue("apps/api/**");
      expect(list().getAllByRole("link")).toHaveLength(4);
      expect(row(team)).toBeVisible();
      expect(list().queryByRole("link", { name: new RegExp(`^${changedCart}`) })).toBeNull();
    });
  });

  it("keeps the area view in a repo and matches an exact path", async () => {
    const user = renderFixture(landingPath + "&view=area");
    await screen.findByRole("heading", { name: "Storefront · apps/api" });
    await chooseRepo(user, "Storefront");
    expect(window.location.pathname).toBe("/repos/storefront/knowledge");
    expect(params().get("view")).toBe("area");
    expect(screen.getByRole("heading", { name: "apps/api" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Design kit · packages/ui" })).toBeNull();

    await user.click(card("apps/api/src/checkout.ts").getByRole("link", { name: changedCart + " Recipe" }));
    expect(params().get("area")).toBe("apps/api/src/checkout.ts");
    expect(params().has("repo")).toBe(false);
    expect(list().getAllByRole("link")).toHaveLength(1);
    expect(row(changedCart)).toHaveAttribute("aria-current", "page");
    expect(await screen.findByRole("heading", { name: changedCart })).toHaveFocus();
    await user.click(screen.getByRole("link", { name: "All kinds and areas" }));
    expect(window.location.pathname).toBe("/repos/storefront/knowledge");
    expect(window.location.search).toBe("?fixture=home");
    expect(screen.getByRole("radio", { name: "By kind" })).toBeChecked();
  });

  it("keeps review items in the Review tab and shows the breakdown on Items", async () => {
    renderFixture(landingPath);
    const totals = within(await screen.findByRole("region", { name: "Knowledge status totals" }));
    expect(totals.getByText(/personal · .*team · [0-9]+ temporary/)).toBeVisible();
    expect(totals.getByText(/holds back out-of-date items/)).toBeVisible();
    expect(screen.queryByRole("region", { name: /Needs a look/ })).toBeNull();
    expect(screen.getByRole("link", { name: /^Review/ })).toBeVisible();
  });
});

describe("Knowledge fixtures", () => {
  it("reads every filter from the URL and writes selection changes back", async () => {
    const user = renderFixture("/knowledge?fixture=home&kind=rule&audience=team&status=code-changed&repo=design-kit&q=focus");
    await screen.findByRole("table", { name: "Items" });
    expect(list().getAllByRole("link")).toHaveLength(1);
    expect(row("Keep the keyboard focus ring on menu items")).toBeVisible();
    expect(screen.getByRole("searchbox", { name: "Search knowledge" })).toHaveValue("focus");
    expect(screen.getByRole("combobox", { name: "Who" })).toHaveValue("team");
    expect(screen.getByRole("combobox", { name: "Status" })).toHaveValue("code-changed");
    expect(screen.getByRole("combobox", { name: "Repo" })).toHaveValue("design-kit");

    const source = screen.getByRole("combobox", { name: "Source" });
    await user.selectOptions(source, "reviews");
    expect(params().get("source")).toBe("reviews");
    expect(params().get("audience")).toBe("team");
    expect(params().get("q")).toBe("focus");
    expect(source).toHaveFocus();
  });

  it("opens the Knowledge page from Home with a shared status filter", async () => {
    const user = renderFixture("/repos/storefront?fixture=home");
    const card = await screen.findByRole("region", { name: "What mex knows" });
    expect(within(card).getByRole("link", { name: "Open Knowledge" })).toHaveAttribute("href", "/repos/storefront/knowledge?fixture=home");
    await user.click(within(card).getByRole("link", { name: /^View code changed items/ }));
    await screen.findByRole("heading", { name: "Knowledge" });
    expect(window.location.pathname).toBe("/repos/storefront/knowledge");
    expect(params().get("status")).toBe("code-changed");
    expect(list().getAllByRole("link")).toHaveLength(2);
    expect(screen.queryByRole("combobox", { name: "Repo" })).toBeNull();
  });

  it("opens a status-filtered list from the legend and changes it in the list", async () => {
    const user = renderFixture(landingPath);
    await user.click(await screen.findByRole("button", { name: "Code changed 3" }));
    expect(params().get("status")).toBe("code-changed");
    expect(list().getAllByRole("link")).toHaveLength(3);
    expect(screen.getByText(/mex will recheck eligible items in the background/)).toBeVisible();
    const status = screen.getByRole("combobox", { name: "Status" });
    await user.selectOptions(status, "not-checked");
    expect(list().getAllByRole("link")).toHaveLength(4);
    expect(screen.getByText(/no conclusive result yet/)).toBeVisible();
    await user.selectOptions(status, "no-check");
    expect(list().getAllByRole("link")).toHaveLength(5);
    expect(screen.getByText(/Review it yourself when the code changes/)).toBeVisible();
    await user.selectOptions(status, "");
    expect(screen.queryByText(/Review it yourself when the code changes/)).toBeNull();
    expect(list().getAllByRole("link")).toHaveLength(20);
    expect(params().get("fixture")).toBe("home");
  });

  it("debounces search, matches note text, and preserves the fixture in the URL", async () => {
    const user = renderFixture(landingPath);
    const search = await screen.findByRole("searchbox", { name: "Search knowledge" });
    expect(screen.queryByRole("table", { name: "Items" })).toBeNull();
    await user.type(search, "declined-card");
    expect(params().has("q")).toBe(false);
    await waitFor(() => expect(params().get("q")).toBe("declined-card"));
    expect(within(await screen.findByRole("table", { name: "Items" })).getAllByRole("link")).toHaveLength(1);
    expect(row("Reproduce a checkout failure with the payment sandbox")).toBeVisible();
    expect(search).toHaveFocus();
    expect(params().get("fixture")).toBe("home");
  });

  it("leaves out-of-date matches out of a search, says how many, and shows them on request", async () => {
    const user = renderFixture(landingPath);
    const search = await screen.findByRole("searchbox", { name: "Search knowledge" });
    await user.type(search, "fixtures");
    await waitFor(() => expect(params().get("q")).toBe("fixtures"));
    expect(await screen.findByText(/1 out-of-date item also matches\. mex holds it back from your agents\./)).toBeVisible();
    expect(row("Keep real customer names out of test fixtures")).toBeVisible();
    expect(list().queryByRole("link", { name: /^Avoid reusing checkout fixtures/ })).toBeNull();
    await user.clear(search);
    await user.type(search, "checkout fixtures");
    await waitFor(() => expect(params().get("q")).toBe("checkout fixtures"));
    expect(await screen.findByText("All matches are out of date.")).toBeVisible();
    const note = screen.getByText(/1 out-of-date item matches\. mex holds it back from your agents\./);
    await user.click(within(note).getByRole("button", { name: "Show it" }));
    await waitFor(() => expect(params().get("status")).toBe("out-of-date"));
    expect(row("Avoid reusing checkout fixtures after a schema change")).toBeVisible();
    expect(screen.queryByText(/out-of-date items? (also )?match/)).toBeNull();
  }, 20_000);

  it("appends the next fixture page and lets a keyboard user open and close a row from it", async () => {
    const user = renderFixture();
    expect(await screen.findByText("Showing 20 of 40")).toBeVisible();
    await user.click(within(labelled("region", "Knowledge items")).getByRole("button", { name: "Load more" }));
    expect(screen.getByText("Showing 40 of 40")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    const link = rowLink("Check the generated navigation in a local preview");
    link.focus();
    await user.keyboard("{Enter}");
    const heading = await findHeading("Check the generated navigation in a local preview");
    expect(heading).toHaveFocus();
    expect(link).toHaveAttribute("aria-current", "page");
    expect(decodeURIComponent(window.location.pathname)).toBe("/knowledge/items/docs-site:hint:mx_previewhint");
    await user.click(labelled("link", "Close item"));
    expect(link).toHaveFocus();
  });

  it("opens a scoped detail and shows its evidence, checks, use and history", async () => {
    const user = renderFixture("/repos/storefront/knowledge?fixture=home&view=list");
    const heading = await openItem(user, personal);
    const panel = detail(personal);
    expect(heading).toHaveFocus();
    expect(decodeURIComponent(window.location.pathname)).toBe("/repos/storefront/knowledge/items/storefront:onlyYou:mx_checkout");
    expect(panel.getByText("Applies to").parentElement).toHaveTextContent(/Applies to\s*apps\/api/);
    expect(panel.getByText(/The provider got an invalid address from guest checkout/).tagName).toBe("BLOCKQUOTE");
    expect(panel.getAllByText("Last checked", { exact: false })).toHaveLength(2);
    expect(panel.getByText(/Given to agents 14 times/)).toBeVisible();
    expect(panel.getAllByText(/Checked by model: still true/)).toHaveLength(2);
    await user.click(row("The checkout tax total is calculated on the server"));
    const nextPanel = detail("The checkout tax total is calculated on the server");
    const timeline = nextPanel.getByRole("button", { name: "Show all" });
    const events = document.getElementById(timeline.getAttribute("aria-controls")!)!;
    expect(within(events).getAllByRole("listitem")).toHaveLength(5);
    await user.click(timeline);
    expect(within(events).getAllByRole("listitem")).toHaveLength(7);
  });

  it("saves a personal edit and returns focus to the Edit button", async () => {
    const user = renderFixture();
    await openItem(user, personal);
    await user.click(detail(personal).getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("textbox", { name: "One-line summary" })).toHaveFocus();
    fireEvent.change(screen.getByRole("textbox", { name: "One-line summary" }), { target: { value: "Validate every checkout request" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Note text" }), { target: { value: "Use the same checkout validator for both cart types." } });
    await user.click(screen.getByRole("button", { name: "Save" }));
    const panel = detail("Validate every checkout request");
    expect(panel.getByText("Use the same checkout validator for both cart types.")).toBeVisible();
    expect(panel.getByText("Saved")).toHaveAttribute("role", "status");
    expect(panel.getByRole("button", { name: "Edit" })).toHaveFocus();
    expect(panel.getByText(/mex has no automatic check/)).toBeVisible();
  });

  it("reviews and confirms the team file diff for an edit", async () => {
    const user = renderFixture();
    await openItem(user, team);
    expect(detail(team).getByText(/Added by Priya/)).toHaveTextContent("a1b2c3d");
    expect(detail(team).getByText("Applies to").parentElement).toHaveTextContent("apps/api/**, packages/money/**");
    await user.click(detail(team).getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Note text" }), { target: { value: "Send and store integer cents. Format only at display time." } });
    await user.click(screen.getByRole("button", { name: "Save" }));
    const alert = await screen.findByRole("alertdialog", { name: "Review changes to team note" });
    const dialog = within(alert);
    expect(dialog.getByText(/This changes the file in/)).toHaveTextContent("/work/storefront");
    const diff = dialog.getByRole("region", { name: "File diff" });
    expect(diff).toHaveTextContent("--- a/.mex/learned/mx_checkout.md");
    expect(diff.querySelector('[data-line="-"]')).toHaveTextContent(/Calculate and store/);
    expect(diff.querySelector('[data-line="+"]')).toHaveTextContent(/Send and store integer cents/);
    await user.click(dialog.getByRole("button", { name: "Confirm" }));
    expect(detail(team).getByText("Send and store integer cents. Format only at display time.")).toBeVisible();
    expect(detail(team).getByText("Saved")).toBeVisible();
    expect(row(personal)).toBeVisible();
  });

  it.each(["Reload", "Keep mine", "Edit again"] as const)("resolves a stale edit with %s", async (action) => {
    const user = renderFixture("/knowledge?fixture=conflict&view=list");
    await openItem(user, personal);
    await user.click(detail(personal).getByRole("button", { name: "Edit" }));
    const attempt = "Normalize the shipping address before validation.";
    fireEvent.change(screen.getByRole("textbox", { name: "Note text" }), { target: { value: attempt } });
    await user.click(screen.getByRole("button", { name: "Save" }));
    const dialog = within(await screen.findByRole("dialog", { name: "This item changed since you opened it" }));
    expect(dialog.getByRole("heading", { name: "Current item" })).toBeVisible();
    expect(dialog.getByRole("heading", { name: "Your edit" })).toBeVisible();
    expect(dialog.getByText(/against the saved cart/)).toBeVisible();
    expect(dialog.getByText(attempt)).toBeVisible();
    await user.click(dialog.getByRole("button", { name: action }));
    if (action === "Edit again") {
      expect(screen.getByRole("textbox", { name: "Note text" })).toHaveValue(attempt);
      await user.click(screen.getByRole("button", { name: "Save" }));
    }
    if (action === "Reload") expect(detail(personal).getByText(/against the saved cart/)).toBeVisible();
    else expect(detail(personal).getByText(attempt)).toBeVisible();
  });

  it.each([
    { claim: personal, title: "Forget this note?", copy: /file stays on disk/, audience: "Only you" },
    { claim: team, title: "Forget this team note?", copy: /marks this note as retired/, audience: "Your team" },
    { claim: hint, title: "Forget this hint?", copy: /own memory is untouched/, audience: "Hint from your agent" },
  ])("forgets $audience items after the correct confirmation", async ({ claim, title, copy }) => {
    const user = renderFixture();
    await openItem(user, claim);
    const panel = detail(claim);
    if (claim === hint) {
      expect(panel.getByRole("button", { name: "Edit" })).toBeDisabled();
      expect(panel.getByRole("button", { name: "Edit" })).toHaveAccessibleDescription(/Edit this hint/);
      expect(panel.queryByRole("button", { name: "Share with team" })).toBeNull();
    }
    await user.click(panel.getByRole("button", { name: "Forget" }));
    const dialog = within(await screen.findByRole("alertdialog", { name: title }));
    expect(dialog.getByText(copy)).toBeVisible();
    await user.type(dialog.getByRole("textbox", { name: /Reason/ }), "Retired after checking the new behaviour.");
    if (claim === team) {
      await user.click(dialog.getByRole("button", { name: "Review changes" }));
      const review = within(await screen.findByRole("alertdialog", { name: "Review retirement" }));
      expect(review.getByText(/uncommitted change in Git/)).toHaveTextContent(".mex/learned/mx_checkout.md");
      expect(review.getByRole("region", { name: "File diff" })).toHaveTextContent(/status: retired/);
      await user.click(review.getByRole("button", { name: "Confirm" }));
    } else {
      await user.click(dialog.getByRole("button", { name: "Forget" }));
    }
    const back = await screen.findByRole("link", { name: "All kinds and areas" });
    await waitFor(() => expect(list().queryByRole("link", { name: new RegExp(`^${claim}`) })).toBeNull());
    await user.click(back);
    await user.click(await screen.findByRole("link", { name: "Forgotten or dropped (4)" }));
    const table = await screen.findByRole("table", { name: "Forgotten or dropped items" });
    const retired = within(table).getByRole("rowheader", { name: claim }).closest("tr")!;
    // J6: the list shows what the item said; a dropped trial can come back.
    expect(retired).toHaveTextContent("Retired after checking");
    if (claim !== personal) {
      expect(retired).toHaveTextContent("Forgotten");
      expect(within(retired).queryByRole("button", { name: /^Restore/ })).toBeNull();
      return;
    }
    expect(retired).toHaveTextContent("Dropped");
    await user.click(within(retired).getByRole("button", { name: `Restore ${claim}` }));
    expect(await screen.findByRole("heading", { name: claim })).toBeVisible();
    expect(screen.getByText("Item restored to Knowledge.")).toBeInTheDocument();
  }, 12_000);

  it("J6 shows what each forgotten item said and preserves its repo scope", async () => {
    renderFixture("/repos/storefront/knowledge/forgotten?fixture=home");
    const table = await screen.findByRole("table", { name: "Forgotten or dropped items" });
    expect(within(table).getAllByRole("columnheader").map(({ textContent }) => textContent)).toEqual([
      "Item", "When", "Repo", "What happened",
    ]);
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(table).not.toHaveTextContent("mx_legacycart");
    expect(table).toHaveTextContent("Read the cart from the legacy session store");
    expect(table).not.toHaveTextContent("mx_oldtokens");
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(within(screen.getByRole("main")).getByRole("link", { name: "Knowledge" }))
      .toHaveAttribute("href", "/repos/storefront/knowledge?fixture=home");
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("keeps a trial personal when checking it and making it permanent", async () => {
    const user = renderFixture();
    await openItem(user, personal);
    const panel = detail(personal);
    expect(panel.queryByRole("link", { name: "Share with team" })).toBeNull();
    await user.click(panel.getByRole("button", { name: "Check now" }));
    expect(await panel.findByText("Check finished")).toBeVisible();
    await user.click(panel.getByRole("button", { name: "Make permanent" }));
    expect(panel.queryByText(/^(Live|Temporary)$/)).toBeNull();
    expect(panel.queryByRole("link", { name: "Share with team" })).toBeNull();
  });

  it("adds a personal note and selects it with its original text and scope", async () => {
    const user = renderFixture("/knowledge?fixture=home&q=checkout");
    await user.click(await screen.findByRole("button", { name: "Add a note" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add a note" }));
    const note = dialog.getByRole("textbox", { name: "What should mex remember?" });
    await waitFor(() => expect(note).toHaveFocus());
    expect(dialog.getByRole("combobox", { name: "Kind" })).toHaveValue("rule");
    expect(dialog.getByPlaceholderText("Whole repo")).toBeVisible();
    expect(dialog.getByText("Personal")).toBeVisible();
    await user.selectOptions(dialog.getByRole("combobox", { name: "Repo" }), "design-kit");
    await user.selectOptions(dialog.getByRole("combobox", { name: "Kind" }), "procedure");
    await user.click(dialog.getByRole("button", { name: "Add pattern" }));
    const scope = dialog.getByRole("textbox", { name: "Scope pattern 1" });
    expect(scope).toHaveFocus();
    fireEvent.change(scope, { target: { value: "packages/ui/**" } });
    fireEvent.change(note, { target: { value: "Review the design tokens\n\n<mark>Keep this as plain text.</mark>" } });
    await user.click(dialog.getByRole("button", { name: "Save note" }));
    const heading = await screen.findByRole("heading", { name: "Review the design tokens" });
    expect(heading).toHaveFocus();
    expect(params().has("q")).toBe(false);
    expect(row("Review the design tokens")).toHaveAttribute("aria-current", "page");
    const panel = detail("Review the design tokens");
    expect(panel.getByText("<mark>Keep this as plain text.</mark>")).toBeVisible();
    expect(panel.getByText("Applies to").parentElement).toHaveTextContent("packages/ui");
  }, 12_000);

  it("takes people without a repo to setup instead of offering an unusable Add note dialog", async () => {
    renderFixture("/knowledge?fixture=empty");
    const empty = within(await screen.findByRole("region", { name: "Knowledge items" }));
    expect(empty.getByRole("link", { name: "Add a repo" })).toHaveAttribute("href", "/setup?fixture=empty");
    expect(screen.queryByRole("button", { name: "Add a note" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Knowledge status totals" })).toBeNull();
  });

  it("clears a no-match search and keeps the list visible during an update", async () => {
    const user = renderFixture("/knowledge?fixture=updating&q=zigzag&kind=hint");
    expect(await screen.findByText("No items match these filters.")).toBeVisible();
    expect(screen.getByText("Refreshing saved items and check results…")).toHaveAttribute("role", "status");
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByText("Showing 20 of 40")).toBeVisible();
    expect(params().get("fixture")).toBe("updating");
    expect(params().has("q")).toBe(false);
    expect(params().has("kind")).toBe(false);
  });
});

const repoId = "g-" + "a".repeat(24);
const checkout = "/work/alder";
const knownRepo = {
  id: repoId, name: "Alder", kind: "git", shared: false, provisional: null,
  checkouts: [{ path: checkout, state: "on", offUntil: null, exists: true }],
} satisfies MachineProject;
const time = "2026-11-24T18:00:00.000Z";
const statusCounts = { upToDate: 0, codeChanged: 0, outOfDate: 0, notChecked: 3, noCheck: 0 };

function item(id: string, oneLine: string, audience: "onlyYou" | "team" = "onlyYou"): KnowledgeDetail {
  return {
    id, key: repoId + ":" + audience + ":" + id, repoId, audience, oneLine, text: oneLine + ".",
    kind: "rule", scope: ["**"], status: "notChecked", revision: "a".repeat(64),
    lastUsedAt: null, useCount30Days: 0, history: [], checks: [],
    ...(audience === "team" ? { checkout, source: { type: "team", path: ".mex/learned/" + id + ".md", checkout } }
      : { source: { type: "note", at: time } }),
  };
}

function livePage(items: KnowledgeDetail[], nextCursor: string | null = null, total = items.length) {
  return Response.json({ items, nextCursor, total, generatedAt: time,
    counts: { status: { ...statusCounts, notChecked: total }, kind: { rule: total }, audience: {} } });
}

function problem(status: number, code: string, extra: Record<string, unknown> = {}) {
  return Response.json({ title: "Try again", status, code, detail: "This request needs attention.", requestId: "test", ...extra }, { status });
}

function renderLive(request: (url: URL, init?: RequestInit) => Response | Promise<Response>, path = "/knowledge?view=list") {
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, window.location.origin);
    switch (url.pathname) {
      case "/api/v1/session": return Response.json({ version: __MEX_HUB_VERSION__, csrfToken: "signed", expiresAt: time, mode: "background" });
      case "/api/v1/projects": return Response.json({ projects: [knownRepo] });
      case "/api/v1/home": return Response.json(getFixture("empty").overview);
      case "/api/v1/jobs": return Response.json([]);
      case "/api/v1/agents": return Response.json({ agents: [] });
      case "/api/v1/review": return Response.json({ total: 0, byRepo: {} });
      default: return request(url, init);
    }
  });
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  window.history.replaceState(null, "", path);
  render(<QueryClientProvider client={client}><BrowserRouter><MachineHub /></BrowserRouter></QueryClientProvider>);
  return { user: userEvent.setup(), fetch };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("Deep analysis decisions", () => {
  const rule = "Keep route names unique.";
  const suggestion: KnowledgeDetail = {
    ...item("mx_deeprouter", rule), text: rule, proposal: true, origin: "reviews", scope: ["src/router/**"],
    source: { type: "recorded", at: time, description: "Learned from code review" },
    evidence: "Use distinct names.", sourceUrl: "https://github.com/example/repo/pull/42#issuecomment-111",
  };
  const path = "/repos/" + repoId + "/knowledge/items/" + encodeURIComponent(suggestion.key) + "?status=proposed";
  const renderDecision = () => {
    let current: KnowledgeDetail | undefined = suggestion;
    const writes: { path: string; body: Record<string, unknown> }[] = [];
    const { user } = renderLive((url, init) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        writes.push({ path: url.pathname, body });
        if (url.pathname.endsWith("/forget")) {
          current = undefined;
          return Response.json({ id: suggestion.id, repoId, audience: "onlyYou", at: time });
        }
        current = {
          ...suggestion, proposal: undefined, revision: "b".repeat(64),
          oneLine: body.oneLine ?? rule, text: body.text ?? rule, status: "upToDate",
          checkSummary: { status: "upToDate", checkedAt: time },
          checks: [{ kind: "source", target: suggestion.sourceUrl!, result: null, checkedAt: null }],
        };
      }
      if (url.pathname.includes("/items/")) return current ? Response.json(current) : problem(404, "NOT_FOUND");
      return livePage(current?.proposal ? [current] : []);
    }, path);
    return { user, writes };
  };

  it("accepts the linked suggestion and shows the resulting check without asking for another click", async () => {
    const { user, writes } = renderDecision();
    const accept = await screen.findByRole("button", { name: "Use rule" });
    const panel = detail(rule);
    expect(panel.getByText("Needs your input")).toBeVisible();
    expect(panel.getByText("Use distinct names.")).toBeVisible();
    expect(panel.getByRole("link", { name: "Open review comment" })).toHaveAttribute("href", suggestion.sourceUrl);
    expect(panel.queryByText("Not checked")).toBeNull();
    expect(panel.queryByRole("button", { name: /Check now|Mark wrong|Forget/ })).toBeNull();
    await user.click(accept);
    expect(await screen.findByText("Rule accepted")).toBeVisible();
    expect(writes).toEqual([{ path: expect.stringMatching(/\/permanent$/u), body: { expectedRevision: suggestion.revision } }]);
    expect(screen.getByRole("button", { name: "Check now" })).toBeVisible();
    expect(screen.getByText("Source link")).toBeVisible();
    expect(screen.queryByText(/issuecomment-111/)).toBeNull();
  });

  it("focuses the rule and saves the edited text and summary together only on confirmation", async () => {
    const { user, writes } = renderDecision();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const field = screen.getByRole("textbox", { name: "Rule" });
    expect(field).toHaveFocus();
    await user.clear(field);
    await user.type(field, "Choose unique paths.");
    expect(writes).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Save and use" }));
    expect(await screen.findByRole("heading", { name: "Choose unique paths." })).toBeVisible();
    expect(writes).toEqual([{ path: expect.stringMatching(/\/edit$/u), body: {
      expectedRevision: suggestion.revision, approveProposal: true, text: "Choose unique paths.",
      oneLine: "Choose unique paths.", kind: "rule", scope: suggestion.scope,
    } }]);
  });

  it("keeps the suggestion until dismissal is confirmed", async () => {
    const { user, writes } = renderDecision();
    await user.click(await screen.findByRole("button", { name: "Dismiss" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Dismiss this suggestion?" });
    expect(dialog).toHaveTextContent("Forgotten or dropped");
    expect(writes).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(window.location.pathname + window.location.search).toBe("/repos/" + repoId + "/knowledge?status=proposed"));
    expect(writes).toEqual([{ path: expect.stringMatching(/\/forget$/u), body: {
      expectedRevision: suggestion.revision, reason: "Dismissed after Deep analysis",
    } }]);
  });
});

describe("Live Knowledge", () => {
  it("keeps a suggestion visible while refreshing an otherwise empty repo", async () => {
    renderLive(() => Response.json({
      generatedAt: time, updatingSince: time, proposalCount: 1, groups: { byKind: [], byArea: [] },
    }), "/repos/" + repoId + "/knowledge");
    expect(await screen.findByRole("link", { name: "1 suggested rule needs your input" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Knowledge status totals" })).toBeNull();
    expect(screen.queryByText(/Add a note about a command/)).toBeNull();
  });

  it.each(["", "/repos/" + repoId])("opens suggested rules separately from saved checks at %s", async prefix => {
    const proposed = { ...item("mx_deeprule", "Match route segments"), proposal: true };
    const active = { ...item("mx_liverule", "Use a trailing slash"), status: "upToDate" as const };
    const group = { kind: "rule", count: 76, statusCounts: { ...statusCounts, upToDate: 76, notChecked: 0 }, topItems: [active] };
    const { user, fetch } = renderLive(url => {
      if (url.pathname.endsWith("/landing")) return Response.json({
        generatedAt: time, proposalCount: 2, groups: { byKind: [group], byArea: [] },
      });
      return livePage(url.searchParams.get("status") === "proposed" ? [proposed] : [active]);
    }, prefix + "/knowledge");
    const link = await screen.findByRole("link", { name: "2 suggested rules need your input" });
    expect(link).toHaveAttribute("href", prefix + "/knowledge/items?status=proposed");
    const totals = card("Knowledge status totals");
    expect(totals.getByRole("button", { name: "Up to date 76" })).toBeVisible();
    expect(totals.queryByText("Not checked")).toBeNull();
    await user.click(totals.getByText("When does mex check the code?"));
    expect(totals.getByText(/after setup and Deep analysis/)).toBeVisible();
    await user.click(link);
    expect(await listLink(proposed.oneLine)).toBeVisible();
    expect(list().getByText("Needs your input")).toBeVisible();
    expect(list().queryByText("Not checked")).toBeNull();
    expect(list().queryByText("Given in 7 days")).toBeNull();
    const status = screen.getByRole("combobox", { name: "Status" });
    expect(status).toHaveValue("proposed");
    const request = fetch.mock.calls.map(([url]) => new URL(url, window.location.origin))
      .find(url => url.searchParams.get("status") === "proposed");
    expect(request?.searchParams.get("repo")).toBe(prefix ? repoId : null);
    await user.selectOptions(status, "");
    expect(await listLink(active.oneLine)).toBeVisible();
    expect(list().queryByText(proposed.oneLine)).toBeNull();
  });

  it.each([
    { automatic: false, checkedAt: time, message: /mex has no automatic check/ },
    { automatic: true, checkedAt: null, message: /No saved result yet/ },
    { automatic: true, checkedAt: time, message: /couldn’t verify this item. Last attempt/ },
  ])("explains missing results with automatic checks=$automatic and checkedAt=$checkedAt", async ({ automatic, checkedAt, message }) => {
    const note: KnowledgeDetail = {
      ...item("mx_check123", "Check the payment handler"),
      status: automatic ? "notChecked" : "noCheck",
      checkSummary: { status: automatic ? "notChecked" : "noCheck", checkedAt },
      checks: automatic ? [{ kind: "source", target: "src/payment.ts", result: null, checkedAt: null }] : [],
    };
    const { user } = renderLive(url => url.pathname.includes("/items/") ? Response.json(note) : livePage([note]));
    await user.click(await listLink(note.oneLine));
    await screen.findByRole("heading", { name: note.oneLine });
    const panel = detail(note.oneLine);
    expect(panel.getByText(message)).toBeVisible();
    expect(panel.queryByText(/Last checked/)).toBeNull();
    expect(Boolean(panel.queryByRole("button", { name: "Check now" }))).toBe(automatic);
  });

  it("explains exactly what a check on an edited folder rule verifies", async () => {
    let note: KnowledgeDetail = {
      ...item("mx_jsxnote", "Return JSX directly"), scope: ["src/jsx/**"], status: "noCheck",
      source: { type: "note", at: "2026-11-24T00:00:00.000Z", edited: true }, checkSummary: { status: "noCheck", checkedAt: null },
      evidence: "Return JSX directly.", history: [{ type: "edited", at: time }],
    };
    const { user } = renderLive((url, init) => {
      if (init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toMatchObject({ expectedRevision: note.revision });
        note = { ...note, revision: "b".repeat(64), status: "limited", checkSummary: { status: "limited", checkedAt: time },
          checks: [{ exact: false, kind: "scope", target: "src/jsx/**", result: null, checkedAt: null }] };
      }
      return url.pathname.includes("/items/") ? Response.json(note) : livePage([note]);
    });
    await user.click(await listLink(note.oneLine));
    await screen.findByRole("heading", { name: note.oneLine });
    const panel = detail(note.oneLine);
    expect(panel.getByText("No code check")).toBeVisible();
    expect(panel.getByText(/You edited this on/).querySelector("time")).toHaveAttribute("datetime", time);
    expect(panel.getAllByText("Return JSX directly.")).toHaveLength(1);
    expect(panel.queryByRole("button", { name: "Check now" })).toBeNull();
    await user.click(panel.getByRole("button", { name: "Find checks" }));
    expect(await panel.findByText(/only checks whether files match this path/)).toBeVisible();
    expect(panel.getByText("src/jsx/**")).toBeVisible();
    expect(panel.getAllByText("Limited check").length).toBeGreaterThan(0);
    expect(panel.getByText(/runs locally without using a model/)).toBeVisible();
    expect(panel.getByRole("button", { name: "Check now" })).toBeVisible();
    expect(panel.queryByRole("button", { name: "Find checks" })).toBeNull();
  });

  it("offers guidance without claiming a successful check for a plain personal note", async () => {
    const note: KnowledgeDetail = { ...item("mx_plainnote", "Keep changes small"), status: "noCheck" };
    const { user } = renderLive(url => url.pathname.includes("/items/") ? Response.json(note) : livePage([note]));
    await user.click(await listLink(note.oneLine));
    await screen.findByRole("heading", { name: note.oneLine });
    const panel = detail(note.oneLine);
    await user.click(panel.getByRole("button", { name: "Find checks" }));
    expect(await panel.findByText(/couldn’t find a code reference/)).toBeVisible();
    expect(panel.queryByText("Check finished")).toBeNull();
    expect(panel.queryByRole("button", { name: /Find checks|Check now/ })).toBeNull();
  });

  it("keeps a note personal when an old review link is opened", async () => {
    const note = item("mx_first123", "Check the payment handler");
    const path = "/repos/" + repoId + "/knowledge/items/" + encodeURIComponent(note.key) + "?reviewForShare=" + note.id;
    const { user, fetch } = renderLive(url => url.pathname.includes("/items/") ? Response.json(note) : livePage([note]), path);
    expect(await screen.findByRole("heading", { name: note.oneLine })).toBeVisible();
    expect(screen.queryByText("Review before sharing")).toBeNull();
    await user.click(detail(note.oneLine).getByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Saved")).toBeVisible();
    expect(screen.queryByRole("link", { name: "Share with team" })).toBeNull();
    expect(fetch.mock.calls.some(([url]) => url.includes("/knowledge/share"))).toBe(false);
  });

  it("keeps the current repo open when an earlier Add note request finishes", async () => {
    const original = item("mx_prior123", "Existing note");
    const created = item("mx_added123", "Late reply");
    let finish!: (response: Response) => void;
    const save = new Promise<Response>(resolve => { finish = resolve; });
    let notes = [original];
    const { user } = renderLive((_url, init) => init?.method === "POST" ? save : livePage(notes));
    await listLink(original.oneLine);
    await user.click(screen.getByRole("button", { name: "Add a note" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add a note" }));
    const body = dialog.getByRole("textbox", { name: "What should mex remember?" });
    fireEvent.change(body, { target: { value: created.oneLine } });
    await user.click(dialog.getByRole("button", { name: "Save note" }));
    expect(body).toBeDisabled();
    expect(dialog.getByRole("combobox", { name: "Kind" })).toBeDisabled();
    const next = "/repos/" + repoId + "/knowledge";
    window.history.pushState(null, "", next + "?view=list");
    fireEvent.popState(window);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await listLink(original.oneLine);
    notes = [original, created];
    finish(Response.json(created));
    expect(await listLink(created.oneLine)).toBeVisible();
    expect(window.location.pathname).toBe(next);
  });

  it("provides a route back to the list when the item request fails", async () => {
    const note = item("mx_first123", "Could not load");
    const { user } = renderLive(url => url.pathname.includes("/items/") ? problem(500, "INTERNAL_ERROR") : livePage([note]));
    await user.click(await listLink(note.oneLine));
    expect(await screen.findByText("Couldn’t load item.")).toBeVisible();
    await user.click(within(screen.getByRole("main")).getByRole("link", { name: "Knowledge" }));
    expect(window.location.pathname).toBe("/knowledge");
    expect(row(note.oneLine)).toHaveFocus();
  });

  it("shows loading, reports a read failure, and retries the list", async () => {
    const note = item("mx_first123", "Read from the server");
    let fail!: (response: Response) => void;
    const blocked = new Promise<Response>((resolve) => { fail = resolve; });
    const read = vi.fn().mockReturnValueOnce(blocked).mockImplementation(() => livePage([note]));
    const { user } = renderLive(() => read());
    expect(await screen.findByText("Loading Knowledge…")).toBeVisible();
    fail(problem(500, "INTERNAL_ERROR"));
    expect(await screen.findByText("Couldn’t load Knowledge.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await listLink(note.oneLine)).toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("uses the next cursor, appends rows, and focuses the first new one", async () => {
    const first = item("mx_first123", "First result");
    const second = item("mx_second123", "Second result");
    const read = vi.fn((url: URL) => url.searchParams.has("cursor") ? livePage([second], null, 2) : livePage([first], "after-first", 2));
    const { user } = renderLive(read);
    await listLink(first.oneLine);
    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(await listLink(second.oneLine)).toHaveFocus();
    expect(row(first.oneLine)).toBeVisible();
    expect(screen.getByText("Showing 2 of 2")).toBeVisible();
    expect(read.mock.calls.map(([url]) => url.searchParams.get("cursor"))).toEqual([null, "after-first"]);
  });

  it("starts at page one when a newer snapshot invalidates the cursor", async () => {
    const first = item("mx_first123", "Old first result");
    const latest = item("mx_latest123", "New first result");
    let changed = false;
    const read = vi.fn((url: URL) => {
      if (url.searchParams.has("cursor")) { changed = true; return problem(409, "KNOWLEDGE_CHANGED"); }
      return changed ? livePage([latest]) : livePage([first], "old-generation", 2);
    });
    const { user } = renderLive(read);
    await listLink(first.oneLine);
    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(await listLink(latest.oneLine)).toBeVisible();
    expect(list().queryByRole("link", { name: /Old first result/ })).toBeNull();
    expect(read.mock.calls.map(([url]) => url.searchParams.get("cursor"))).toEqual([null, "old-generation", null]);
  });

  it("G4 shows a conflict returned by the server and can keep the file’s current text", async () => {
    const original = item("mx_first123", "Opened rule");
    const latest = { ...original, oneLine: "Terminal rule", text: "A newer version written in the terminal.", revision: "b".repeat(64) };
    let current = original;
    const { user } = renderLive((url, init) => {
      if (init?.method === "POST") {
        current = latest;
        return problem(409, "REVISION_CONFLICT", { current, attempted: JSON.parse(String(init.body)) });
      }
      return url.pathname.includes("/items/") ? Response.json(current) : livePage([current]);
    });
    await openItem(user, original.oneLine);
    await user.click(detail(original.oneLine).getByRole("button", { name: "Edit" }));
    await user.clear(screen.getByRole("textbox", { name: "Note text" }));
    await user.type(screen.getByRole("textbox", { name: "Note text" }), "My browser edit.");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog", { name: "This item changed since you opened it" });
    expect(within(dialog).getByText(latest.text)).toBeVisible();
    expect(within(dialog).getByText("My browser edit.")).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Reload" }));
    expect(await screen.findByText(latest.text)).toBeVisible();
  });

  it("posts a team edit preview, shows the diff, then sends its revision on confirm", async () => {
    const original = item("mx_shared123", "A team rule", "team");
    const diff = "-Original text\n+Reviewed text";
    const revision = "c".repeat(64);
    const token = "2026-12-12T12:00:00.000Z~" + revision;
    let saved = original;
    const writes: Array<{ body: Record<string, unknown>; headers: Headers }> = [];
    const { user } = renderLive((url, init) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        writes.push({ body, headers: new Headers(init.headers) });
        if (!body.apply) return Response.json({ preview: { diff, checkout, path: ".mex/learned/mx_shared123.md", revision: token } });
        saved = { ...original, text: body.text, revision };
        return Response.json(saved);
      }
      return url.pathname.includes("/items/") ? Response.json(saved) : livePage([saved]);
    });
    await openItem(user, original.oneLine);
    await user.click(detail(original.oneLine).getByRole("button", { name: "Edit" }));
    await user.clear(screen.getByRole("textbox", { name: "Note text" }));
    await user.type(screen.getByRole("textbox", { name: "Note text" }), "Reviewed text");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const preview = await screen.findByRole("alertdialog", { name: "Review changes to team note" });
    expect(within(preview).getByRole("region", { name: "File diff" })).toHaveTextContent("+Reviewed text");
    expect(writes[0].body).toMatchObject({ text: "Reviewed text", expectedRevision: original.revision, checkout });
    expect(writes[0].body).not.toHaveProperty("apply");
    await user.click(within(preview).getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("Saved")).toBeVisible();
    expect(writes[1].body).toMatchObject({ apply: true, previewRevision: token, checkout });
    expect(writes[0].headers.get("x-mex-csrf")).toBe("signed");
    expect(writes[0].headers.get("idempotency-key")).not.toBe(writes[1].headers.get("idempotency-key"));
  });

  it("announces a busy retry, reuses the key, and reports a second busy failure", async () => {
    const note = item("mx_first123", "Locked note");
    const requests: Headers[] = [];
    const { user } = renderLive((url, init) => {
      if (init?.method === "POST") {
        requests.push(new Headers(init.headers));
        return problem(503, "MEX_BUSY", { detail: "mex is busy. Try again in a moment." });
      }
      return url.pathname.includes("/items/") ? Response.json(note) : livePage([note]);
    });
    await openItem(user, note.oneLine);
    await user.click(detail(note.oneLine).getByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("mex is busy, retrying…")).toBeVisible();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "Note text" })).toBeDisabled();
    expect(requests).toHaveLength(1);
    expect(await screen.findByText("Couldn't save. Try again.", {}, { timeout: 2_000 })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Note text" })).toBeEnabled();
    expect(requests).toHaveLength(2);
    expect(requests[0].get("idempotency-key")).toMatch(/^[\da-f-]{36}$/u);
    expect(requests[1].get("idempotency-key")).toBe(requests[0].get("idempotency-key"));
  });
});

const listLink = (claim: string) => screen.findByRole("link", { name: new RegExp("^" + claim) });

function knowledgeChanges() {
  class KnowledgeEvents extends EventTarget {
    static current: KnowledgeEvents;
    constructor() { super(); KnowledgeEvents.current = this; }
    close() {}
  }
  vi.stubGlobal("EventSource", KnowledgeEvents);
  return () => KnowledgeEvents.current.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ topics: ["knowledge"] }) }));
}

it("warns when refreshing a cached item fails and retries without dropping edits", async () => {
  const refresh = knowledgeChanges();
  const note = item("mx_early123", "An open note");
  let failed = false;
  const { user } = renderLive(url => {
    if (!url.pathname.includes("/items/")) return livePage([note]);
    return failed ? problem(500, "INTERNAL_ERROR") : Response.json(note);
  });
  await openItem(user, note.oneLine);
  await user.click(detail(note.oneLine).getByRole("button", { name: "Edit" }));
  const body = screen.getByRole("textbox", { name: "Note text" });
  fireEvent.change(body, { target: { value: "Unsaved draft" } });
  failed = true;
  refresh();
  const warning = await screen.findByText(/Couldn’t refresh this item/);
  failed = false;
  await user.click(within(warning).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(warning).not.toBeInTheDocument());
  expect(screen.getByRole("textbox", { name: "Note text" })).toHaveValue("Unsaved draft");
});

it.each([false, true])("removes a forgotten item from another tab while preserving any draft (editing %s)", async editing => {
  const refresh = knowledgeChanges();
  const note = item("mx_early123", "An open note");
  let forgotten = false;
  const { user } = renderLive((url) => {
    if (url.pathname.includes("/items/")) return forgotten ? problem(404, "INVALID_REQUEST") : Response.json(note);
    return livePage(forgotten ? [] : [note]);
  });
  await openItem(user, note.oneLine);
  if (editing) {
    await user.click(detail(note.oneLine).getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Note text" }), { target: { value: "Keep my draft" } });
  }
  forgotten = true;
  refresh();
  expect(await screen.findByRole("heading", { name: "Item unavailable" })).toBeVisible();
  expect(screen.queryByText(note.text)).toBeNull();
  if (editing) {
    expect(screen.getByRole("alert")).toHaveTextContent("Copy your changes");
    expect(screen.getByRole("textbox", { name: "Note text" })).toHaveValue("Keep my draft");
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Discard draft" }));
    expect(screen.queryByRole("textbox", { name: "Note text" })).toBeNull();
  }
});
