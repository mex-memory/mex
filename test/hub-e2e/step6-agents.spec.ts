import { AxeBuilder } from "@axe-core/playwright";
import { MachineAgentsSnapshotSchema, type MachineAgentsSnapshot, type MachineHookGuardNeed } from "@mex/hub-contracts/machine";
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import { fixtureAgents } from "../../packages/hub-web/src/machine/fixture-agents";

const root = fileURLToPath(new URL("../../packages/hub-web/", import.meta.url));
const screenshots = fileURLToPath(new URL("../../test-results/step6/", import.meta.url));
const csrf = "agents-browser-test";
const now = Date.parse("2026-12-13T14:16:00Z");
const at = (minutes = 0) => new Date(now + minutes * 60_000).toISOString();
const checkout = "/work/acme/api";
const repo = { id: "g-" + "b".repeat(24), name: "acme/api", kind: "git", provisional: null, shared: false,
  checkouts: [{ path: checkout, state: "on", exists: true, offUntil: null }] };
const axeTags = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

const removedAgain: MachineHookGuardNeed = { id: "q-removed", agent: "claude-code", at: at(-20), code: "removed-again",
  message: "MEX hooks were removed twice within a day.", actions: ["put-back", "leave-off"], fixable: true };
const crash: MachineHookGuardNeed = { id: "q-crash", agent: "claude-code", at: at(-5), code: "hook-error", errorCode: "panic",
  message: "The hook program crashed", actions: ["repair", "copy-bug-report"], fixable: true,
  bugReport: "MEX version: 0.9.0\nAgent: claude-code\nCode: panic" };

interface State {
  snapshot: MachineAgentsSnapshot;
  answers: { agent: string; body: unknown; csrf?: string; key?: string }[];
  refreshes: number;
  installCodexOnRefresh: boolean;
}

function base(variant: "home" | "agents-broken" | "agents-missing" = "home"): State {
  const { agents, otherAgents, hookGuard } = fixtureAgents(now, variant);
  return { snapshot: MachineAgentsSnapshotSchema.parse({ agents, otherAgents, hookGuard }), answers: [], refreshes: 0, installCodexOnRefresh: false };
}

let dev: ViteDevServer, cache: string, origin: string;
test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "mex-step6-agents-"));
  dev = await createServer({ root, cacheDir: cache, server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null, hmr: false } });
  await dev.listen();
  origin = "http://127.0.0.1:" + (dev.httpServer!.address() as AddressInfo).port;
});
test.afterAll(async () => {
  try { await dev?.close(); }
  finally { if (cache) rmSync(cache, { recursive: true, force: true }); }
});

async function mount(page: Page, state: State, path: string) {
  await page.clock.setFixedTime(now);
  await page.addInitScript(() => {
    class Events extends EventTarget {
      static CLOSED = 2;
      static current: Events;
      readyState = 1;
      close() { this.readyState = Events.CLOSED; }
      constructor() {
        super();
        Events.current = this;
        setTimeout(() => this.dispatchEvent(new Event("heartbeat")), 25);
      }
    }
    window.EventSource = Events as unknown as typeof EventSource;
    window.addEventListener("test-agents-refresh", () => Events.current?.dispatchEvent(new MessageEvent("change", {
      data: JSON.stringify({ topics: ["agents", "home", "review"] }),
    })));
  });
  await page.route("**/api/v1/**", async route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const path = pathname.slice("/api/v1/".length);
    const json = (value: unknown, status = 200) => route.fulfill({ status, json: value });
    if (path === "session") return json({ csrfToken: csrf, mode: "background", version: "0.9.0", expiresAt: at(60 * 24 * 365) });
    if (path === "session/heartbeat") return route.fulfill({ status: 204 });
    if (path === "projects") return json({ projects: [repo] });
    if (path === "jobs") return json([]);
    if (path === "agents") {
      if (searchParams.get("refresh") === "1") {
        state.refreshes++;
        if (state.installCodexOnRefresh) {
          state.snapshot = { ...state.snapshot, agents: state.snapshot.agents!.map(agent => agent.id === "claude-code"
            ? { ...agent, state: "notSetUp", detected: true, version: "2.7.0" } : agent) };
        }
      }
      return json(state.snapshot);
    }
    if (path.startsWith("agents/")) {
      const id = path.split("/")[1];
      return json({ agent: state.snapshot.agents!.find(agent => agent.id === id), hookGuard: state.snapshot.hookGuard });
    }
    if (path.startsWith("hook-guard/") && path.endsWith("/answer")) {
      const agent = path.split("/")[1]!;
      const headers = request.headers();
      state.answers.push({ agent, body: request.postDataJSON(), csrf: headers["x-mex-csrf"], key: headers["idempotency-key"] });
      const hookGuard = { ...state.snapshot.hookGuard!, needsYou: state.snapshot.hookGuard!.needsYou.filter(need => need.id !== request.postDataJSON().questionId) };
      state.snapshot = { ...state.snapshot, hookGuard };
      return json({ resolved: true, hookGuard });
    }
    if (path === "hook-guard") return json(state.snapshot.hookGuard);
    if (path === "setup") return json({ repos: [] });
    if (path === "home") return json({
      generatedAt: at(), launched: 0, needs: [], needsCount: {}, knowledge: {}, byRepo: {},
      activity: Array.from({ length: 7 }, (_, index) => ({ day: at(-index * 1440).slice(0, 10), sessions: 0, gave: 0, heldBack: 0 })), agents: [],
    });
    if (path === "review") return json({ cards: [], total: 0, byRepo: {}, oldest: null, nextCursor: null, answered: { total: 0, items: [] } });
    if (path === "sessions") return json({ sessions: [] });
    return json({ status: 404, code: "INVALID_REQUEST", title: "Not found", detail: "Not found", requestId: "agents-test" }, 404);
  });
  await page.addInitScript(() => localStorage.setItem("mex-hub-theme", "system"));
  await page.goto(origin + path);
}

const notify = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("test-agents-refresh")));
const agentCard = (page: Page, name: string) => page.getByRole("article", { name });
async function shot(page: Page, name: string) {
  if (process.env.MEX_STEP6_SCREENSHOTS !== "1") return;
  mkdirSync(screenshots, { recursive: true });
  await page.screenshot({ path: join(screenshots, name + ".png"), fullPage: true, animations: "disabled", caret: "hide" });
}
async function axe(page: Page) {
  // Measure the selected theme once foreground and background transitions finish.
  await page.waitForFunction(() => document.getAnimations().every(animation =>
    animation.playState !== "running" || animation.effect?.getTiming().iterations === Infinity));
  expect((await new AxeBuilder({ page }).withTags(axeTags).analyze()).violations).toEqual([]);
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`M7 O1 O4 O5 shows the two agents, their facts and the placeholders (${colorScheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await mount(page, base(), "/settings/agents");
    const claude = agentCard(page, "Claude Code");
    await expect(claude.getByText("Connected", { exact: true })).toBeVisible();
    await expect(claude.getByText("/Users/sam/.claude/settings.json")).toBeVisible();
    await expect(claude.getByRole("link", { name: "1 problem" })).toHaveAttribute("href", /\/settings\/health/u);
    const codex = agentCard(page, "Codex");
    await expect(codex.getByText("Waiting for your approval", { exact: true })).toBeVisible();
    await expect(codex.getByText("Review hooks")).toBeVisible();
    const others = page.getByRole("region", { name: "Other agents" });
    await expect(others.getByRole("listitem")).toHaveCount(7);
    await expect(others.getByRole("button")).toHaveCount(0);
    await expect(page.getByText(/\b(?:Hub|tokens?|cost|savings|daemon)\b/u)).toHaveCount(0);
    await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
    await axe(page);
    await shot(page, "agents-" + colorScheme);
  });
}

test("T12 V1 V3 Put them back answers once with CSRF and the agent card keeps a Put back note", async ({ page }) => {
  const state = base("agents-broken");
  state.snapshot = { ...state.snapshot, hookGuard: { activity: [], needsYou: [removedAgain] } };
  await mount(page, state, "/settings/agents");
  const claude = agentCard(page, "Claude Code");
  await expect(claude.getByText(/removed from Claude Code’s settings twice today/u)).toBeVisible();
  await claude.getByRole("button", { name: "Put them back" }).click();
  // The question goes; a short note says what was chosen until the next hook check.
  await expect(claude.getByRole("status").getByText("Put back", { exact: true })).toBeVisible();
  await expect(claude.getByRole("button", { name: "Leave them off" })).toHaveCount(0);
  expect(state.answers).toEqual([{ agent: "claude-code", body: { questionId: "q-removed", action: "put-back" }, csrf, key: expect.any(String) }]);
  await expect(claude.getByRole("button", { name: "Put them back" })).toHaveCount(0);
  await axe(page);
});

test("T14 V2 V4 a crash escalates to one Home card with Repair and Copy bug report; it leaves when answered in the terminal", async ({ page }) => {
  const state = base();
  state.snapshot = { ...state.snapshot, hookGuard: { activity: [], needsYou: [crash, { ...crash, id: "q-crash-2" }] } };
  await mount(page, state, "/");
  const cards = page.getByRole("article", { name: /Claude Code: The hook program crashed/u });
  await expect(cards).toHaveCount(1);
  await expect(cards.getByRole("link", { name: "Repair" })).toHaveAttribute("href", "/settings/agents/claude-code?repair=1");
  await expect(cards.getByRole("button", { name: "Copy bug report" })).toBeVisible();
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
    await axe(page);
  }
  // `mex doctor hooks` answered it; the next live update has no question.
  state.snapshot = { ...state.snapshot, hookGuard: { activity: [], needsYou: [] } };
  await notify(page);
  await expect(cards).toHaveCount(0);
});

test("O6 Check again re-detects an agent installed after the page opened", async ({ page }) => {
  const state = base("agents-missing");
  state.installCodexOnRefresh = true;
  await mount(page, state, "/settings/agents");
  const claude = agentCard(page, "Claude Code");
  await expect(claude.getByText("Not installed", { exact: true })).toBeVisible();
  await claude.getByRole("button", { name: "Check again" }).click();
  await expect(claude.getByText("Found · version 2.7.0")).toBeVisible();
  expect(state.refreshes).toBe(1);
  await page.emulateMedia({ colorScheme: "dark" });
  await axe(page);
});
