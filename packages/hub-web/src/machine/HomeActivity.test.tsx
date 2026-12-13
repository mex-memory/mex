import { render, screen } from "@testing-library/react";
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
});
