import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Activity } from "./HomePage";

const day = (sessions: number, gave: number, date = "2026-12-13") => ({ day: date, sessions, gave, heldBack: 0 });

describe("Home activity totals", () => {
  it("uses the singular for one session and one item", () => {
    render(<Activity days={[day(1, 1)]} />);
    expect(screen.getByText(/^session$/u)).toBeInTheDocument();
    expect(screen.getByText(/^item given$/u)).toBeInTheDocument();
  });

  it("uses the plural for other counts", () => {
    render(<Activity days={[day(0, 2, "2026-12-12"), day(3, 0)]} />);
    expect(screen.getByText(/^sessions$/u)).toBeInTheDocument();
    expect(screen.getByText(/^items given$/u)).toBeInTheDocument();
  });

  it("replaces an empty plot with guidance and distinguishes sessions with no deliveries", () => {
    const view = render(<Activity days={[day(0, 0)]} />);
    expect(screen.getByText("No agent sessions in the last 7 days.")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
    view.rerender(<Activity days={[day(2, 0)]} />);
    expect(screen.getByText("2 sessions with no items given or held back.")).toBeVisible();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("keeps held-back activity even when no items were given and shows sessions in the table", async () => {
    const user = userEvent.setup();
    render(<Activity days={[{ ...day(1, 0), heldBack: 2 }]} />);
    expect(screen.getByRole("img", { name: /1 session, 0 given and 2 held back/ })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Show as table" }));
    const table = within(screen.getByRole("table", { name: "Daily agent activity" }));
    expect(table.getAllByRole("columnheader").map(cell => cell.textContent)).toEqual(["Day", "Sessions", "Given", "Held back"]);
    expect(table.getAllByRole("cell").map(cell => cell.textContent)).toEqual(["1", "0", "2"]);
  });
});
