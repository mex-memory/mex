import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MachineAgentRepairPreviewSchema, MachineAgentSchema } from "@mex/hub-contracts/machine";
import { BrowserRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { getFixture } from "./fixtures";
import { MachineHub } from "./MachineHub";

async function openAgents(path = "/agents?fixture=home", heading = "Settings") {
  window.history.replaceState(null, "", path);
  const user = userEvent.setup();
  render(<BrowserRouter><MachineHub /></BrowserRouter>);
  await screen.findByRole("heading", { level: 1, name: heading });
  // The Agents page loads on demand after the Settings frame.
  await screen.findAllByRole("article", {}, { timeout: 10_000 });
  return user;
}

const card = (name: string) => within(screen.getByRole("article", { name }));

describe("Agents fixtures", () => {
  it("M7/O1/O5: shows full cards for Claude Code and Codex and placeholders for the other agents", async () => {
    const { agents, otherAgents, repairPreviews } = getFixture("agents-broken").agents;
    expect(MachineAgentSchema.array().parse(agents).map(({ name }) => name)).toEqual(["Claude Code", "Codex"]);
    expect(MachineAgentRepairPreviewSchema.array().parse(Object.values(repairPreviews))).toHaveLength(2);
    expect(otherAgents.map(({ name }) => name)).toEqual(["Cursor", "Gemini CLI", "GitHub Copilot", "Devin", "Antigravity", "Kiro", "OpenCode"]);
    await openAgents("/agents?fixture=agents-broken");
    expect(card("Claude Code").getByText("Needs you", { exact: true }).querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(card("Codex").getByText("Waiting for your approval", { exact: true })).toBeVisible();
    expect(card("Claude Code").getByText("Found · version 2.6.1")).toBeVisible();
    expect(card("Claude Code").getByText("2 of 12 missing", { exact: false })).toBeVisible();
    const others = within(screen.getByRole("region", { name: "Other agents" }));
    expect(others.getByRole("listitem", { name: "Cursor" })).toHaveTextContent("Found · support coming soon");
    expect(others.getByRole("listitem", { name: "Kiro" })).toHaveTextContent("Not installed · support coming soon");
    expect(others.queryByRole("button")).not.toBeInTheDocument();
    expect(others.queryByRole("link")).not.toBeInTheDocument();
  });

  it("T12: a second removal shows Put them back / Leave them off on the card, disabled with the terminal path outside the dashboard", async () => {
    await openAgents("/agents?fixture=agents-broken");
    const claude = card("Claude Code");
    expect(claude.getByText(/removed from Claude Code’s settings twice today/)).toBeVisible();
    expect(claude.getByRole("button", { name: "Put them back" })).toBeDisabled();
    expect(claude.getByRole("button", { name: "Leave them off" })).toBeDisabled();
    expect(claude.getAllByText(/mex doctor hooks/)[0]).toBeVisible();
  });

  it("T14/M4: shows where the settings live, a calm problems line linking to Health, and what MEX changed", async () => {
    const user = await openAgents();
    const claude = card("Claude Code");
    expect(claude.getByText("/Users/sam/.claude/settings.json")).toBeVisible();
    expect(claude.getByRole("link", { name: "1 problem" })).toHaveAttribute("href", "/settings/health?fixture=home");
    expect(claude.getByText(/your agent kept working/)).toBeVisible();
    expect(claude.getByText(/All in place · put back/)).toBeVisible();
    await user.click(claude.getByText("What MEX changed in its settings"));
    expect(claude.getByText(/Nothing else in the file was touched/)).toBeVisible();
    await user.click(claude.getByText("Show the exact lines"));
    expect(claude.getByLabelText("Exact lines MEX added for Claude Code")).toHaveTextContent("SessionStart");
  });

  it("O6: an agent that isn't installed says so, links to how to install it, and offers Check again", async () => {
    await openAgents("/agents?fixture=agents-missing");
    const claude = card("Claude Code");
    expect(claude.getByText("Not installed", { exact: true })).toBeVisible();
    expect(claude.getByText("Not found on this computer")).toBeVisible();
    expect(claude.getByRole("link", { name: "How to install Claude Code" })).toHaveAttribute("href", expect.stringContaining("claude-code"));
    expect(claude.getByRole("button", { name: "Check again" })).toBeDisabled();
    expect(claude.queryByText("Its settings")).not.toBeInTheDocument();
  });

  it("reviews the missing entries, repairs them, and updates the card and detail", async () => {
    const user = await openAgents("/agents?fixture=agents-broken");
    const claude = card("Claude Code");
    await user.click(claude.getByRole("button", { name: "Repair" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Repair Claude Code" }));
    expect(confirm.getByText(/MEX only changes its own hook entries/)).toBeVisible();
    const diff = confirm.getByRole("region", { name: "Diff for ~/.claude/settings.json" });
    expect(diff).toHaveTextContent("PreToolUse");
    expect(diff).toHaveTextContent("PostToolUse");
    await user.click(confirm.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("Claude Code is working again")).toBeVisible();
    expect(claude.queryByRole("button", { name: "Repair" })).not.toBeInTheDocument();

    await user.click(claude.getByRole("link", { name: "Details for Claude Code" }));
    expect(window.location.search).toBe("?fixture=agents-broken");
    const hooks = within(screen.getByRole("region", { name: "Hooks" }));
    expect(hooks.getByText("12 of 12 installed")).toBeVisible();
    expect(hooks.getAllByText("Installed", { exact: true })).toHaveLength(12);
    expect(within(screen.getByRole("region", { name: "Hooks put back" })).getByText(/dropped MEX’s hooks; put back/)).toBeVisible();
  });

  it("sends a shell-dependent repair to the actual installer command", async () => {
    const user = await openAgents("/agents?fixture=agents-terminal");
    const codex = card("Codex");
    await user.click(codex.getByRole("button", { name: "Repair" }));
    const terminal = within(await screen.findByRole("dialog", { name: "Repair Codex from your terminal" }));
    expect(terminal.getByText(/can’t read the Codex configuration/)).toBeVisible();
    expect(terminal.getByText("mex install")).toBeVisible();
    expect(terminal.queryByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
    await user.click(terminal.getByRole("button", { name: "Close" }));
    expect(codex.getByText("Needs repair")).toBeVisible();
  });

  it("O4: shows the Codex approval steps and never approves for the person", async () => {
    await openAgents();
    const codex = card("Codex");
    expect(codex.getByText(/Codex runs them only after you approve them once/)).toBeVisible();
    expect(codex.getByText("Review hooks")).toBeVisible();
    expect(codex.getAllByText("/hooks")[0]).toBeVisible();
    expect(codex.getByRole("button", { name: "I approved them, check again" })).toBeDisabled();
    expect(codex.queryByRole("button", { name: /^approve|trust|repair/i })).not.toBeInTheDocument();
  });

  it("groups written files and copies the chosen path", async () => {
    const user = await openAgents("/agents/claude-code?fixture=home");
    const clipboard = vi.spyOn(navigator.clipboard, "writeText");
    const files = within(screen.getByRole("region", { name: "Files MEX wrote" }));
    expect(files.getByRole("heading", { name: "On this machine" })).toBeVisible();
    expect(files.getByRole("heading", { name: "In Storefront" })).toBeVisible();
    expect(files.getByText("Hidden from git")).toBeVisible();
    const path = "/work/storefront/.claude/rules/mex-local.md";
    await user.click(files.getByRole("button", { name: "Copy path " + path }));
    await waitFor(() => expect(clipboard).toHaveBeenCalledWith(path));
  });
});
