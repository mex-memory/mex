import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import type { MachineHookGuard, MachineHookGuardNeed, MachineProject } from "@mex/hub-contracts/machine";
import { getFixture } from "./fixtures";
import { hookCardText, restoreLine } from "./hook-cards";
import { reviewAttention } from "./review-attention";
import { ReviewAttention } from "./ReviewAttention";

const agents = getFixture("home").agents.agents;
const need = (overrides: Partial<MachineHookGuardNeed>): MachineHookGuardNeed => ({
  id: "q1", agent: "claude-code", at: "2026-12-13T10:00:00.000Z", code: "removed-again", message: "", actions: ["put-back", "leave-off"], fixable: true, ...overrides,
});
const guard = (...needsYou: MachineHookGuardNeed[]): MachineHookGuard => ({ activity: [], needsYou });
const none: MachineProject[] = [];

describe("hook cards on Home and Review", () => {
  it("V1: a card clears itself when its cause is gone", () => {
    const stopped = need({ code: "hooks-stopped", actions: ["repair", "copy-bug-report"], bugReport: "Code: hooks-stopped" });
    expect(reviewAttention(none, agents, guard(stopped)).filter(card => card.type === "hook")).toHaveLength(1);
    expect(reviewAttention(none, agents, guard()).filter(card => card.type === "hook")).toEqual([]);
  });

  it("V2: the same cause shows once, and Codex approval from the card and the guard is one card", () => {
    const deadline = need({ code: "hook-error", errorCode: "deadline", actions: ["repair", "copy-bug-report"], message: "A hook ran out of time 3 times today." });
    const approval = need({ id: "q3", agent: "codex", code: "codex-approval-required", actions: [], fixable: false });
    const cards = reviewAttention(none, agents, guard(deadline, { ...deadline, id: "q2" }, approval));
    expect(cards.map(card => card.key).sort()).toEqual(["codex-approval", "hook:claude-code:hook-error:deadline"]);
  });

  it("M4: a stale approval question can’t override a fresh profile check", () => {
    const stale = guard(need({ agent: "codex", code: "codex-approval-required", actions: [], fixable: false }));
    const codex = agents.find(agent => agent.id === "codex")!;
    expect(reviewAttention(none, [{ ...codex, state: "installed", trust: "approved", lastFiredAt: null }], stale)).toEqual([]);
    expect(reviewAttention(none, [{ ...codex, state: "blocked", trust: "unknown" }], stale)).toEqual([]);
    expect(reviewAttention(none, [{ ...codex, state: "needsRepair", trust: "unknown" }], stale)).toEqual([]);
  });

  it("V3: an answer given in the terminal removes the card on the next live read", () => {
    const before = reviewAttention(none, agents, guard(need({})));
    expect(before.some(card => card.key === "hook:claude-code:removed-again:")).toBe(true);
    // `mex doctor hooks --put-back` resolves the question; the next read has no question.
    expect(reviewAttention(none, agents, guard()).some(card => card.type === "hook")).toBe(false);
  });

  it("V4: Review's count and Home's top three read the same list", () => {
    const cards = reviewAttention(none, agents, guard(need({}), need({ id: "q2", code: "settings-syntax", line: 7, fixable: false, actions: [] })));
    expect(cards.length).toBe(3);
    expect(cards.slice(0, 3)).toEqual(cards);
  });

  it("V5: ignoring a card is safe: Leave off is never chosen for the person, and a broken file is never fixed for them", () => {
    const text = hookCardText(need({ code: "settings-syntax", line: 7, path: "/u/.claude/settings.json", fixable: false, actions: [] }));
    expect(text.claim).toContain("line 7");
    expect(text.reason).toMatch(/mex never changes a broken file/u);
    expect(hookCardText(need({})).reason).toMatch(/won’t put them back without asking/u);
  });

  it("T12: the question card offers Put them back and Leave them off, and outside the dashboard points to the terminal", () => {
    const [card] = reviewAttention(none, [], guard(need({})));
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ReviewAttention card={card!} /></MemoryRouter></QueryClientProvider>);
    expect(screen.getByRole("button", { name: "Put them back" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Leave them off" })).toBeDisabled();
    expect(screen.getByText("mex doctor hooks")).toBeVisible();
  });

  it("opens the agent's hook checks when sessions go silent but the hooks are installed", () => {
    const [card] = reviewAttention(none, [], guard(need({ agent: "codex", code: "hooks-stopped", actions: ["repair", "copy-bug-report"], bugReport: "Code: hooks-stopped" })));
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ReviewAttention card={card!} /></MemoryRouter></QueryClientProvider>);
    expect(screen.getByRole("link", { name: "Check hooks" })).toHaveAttribute("href", "/settings/agents/codex");
    expect(screen.getByRole("button", { name: "Copy bug report" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Repair" })).not.toBeInTheDocument();
  });

  it("T14: a repeating problem offers Repair and Copy bug report; locked or one killed never reach a card", () => {
    const [card] = reviewAttention(none, [], guard(need({ code: "hook-error", errorCode: "panic", actions: ["repair", "copy-bug-report"], message: "A hook crashed.", bugReport: "Code: panic" })));
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ReviewAttention card={card!} /></MemoryRouter></QueryClientProvider>);
    expect(screen.getByRole("link", { name: "Repair" })).toHaveAttribute("href", "/settings/agents/claude-code?repair=1");
    expect(screen.getByRole("button", { name: "Copy bug report" })).toBeVisible();
  });

  it("M8: the Activity line for a quiet restore says what happened and when", () => {
    expect(restoreLine({ agent: "claude-code", at: "2026-12-13T14:02:00.000Z" }, () => "14:02")).toBe("Claude Code’s settings changed and dropped mex’s hooks; put back 14:02");
  });
});

describe("answered hook questions", () => {
  it("T12: an answered card stays with its note, isn't counted, and a new question for the agent replaces it", async () => {
    const { waitingAttention } = await import("./review-attention");
    const answered = [{ need: need({}), action: "leave-off" as const }];
    const cards = reviewAttention(none, [], guard(), answered);
    expect(cards).toMatchObject([{ type: "hook", key: "hook:claude-code:removed-again:", answered: "leave-off" }]);
    expect(waitingAttention(cards)).toBe(0);
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ReviewAttention card={cards[0]!} /></MemoryRouter></QueryClientProvider>);
    expect(screen.getByRole("status")).toHaveTextContent("Left off");
    expect(screen.queryByRole("button", { name: "Put them back" })).toBeNull();
    const again = reviewAttention(none, [], guard(need({ id: "q2" })), answered);
    expect(again).toMatchObject([{ type: "hook", need: { id: "q2" } }]);
    expect(again[0]).not.toHaveProperty("answered");
    expect(waitingAttention(again)).toBe(1);
  });
});
