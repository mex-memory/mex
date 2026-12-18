import { AxeBuilder } from "@axe-core/playwright";
import {
  MachineAgentSessionsSchema, MachineDeepRunSchema, MachineHomeSchema, MachineJobActionRequestSchema,
  MachineJobsSchema, MachineReviewCardSchema, MachineUsageSchema, type MachineDeepRun, type MachineJob,
} from "@mex/hub-contracts/machine";
import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";

const root = fileURLToPath(new URL("../../packages/hub-web/", import.meta.url));
const screenshots = fileURLToPath(new URL("../../test-results/step4/", import.meta.url));
const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const csrfToken = "step4-browser-test";
const at = (minutes = 0) => new Date(Date.now() + minutes * 60_000).toISOString();
const id = (letter: string) => "g-" + letter.repeat(24);
const [api, web, moved] = ["api", "web", "moved"].map((name, index) => ({
  id: id("abc"[index]!), name: "acme/" + name, kind: "git", shared: false, provisional: null,
  checkouts: [{ path: "/work/acme/" + name, offUntil: null, state: "on", exists: name !== "moved" }],
})) as [Repo, Repo, Repo];
type Repo = { id: string; name: string; kind: string; shared: boolean; provisional: null; checkouts: { path: string; offUntil: null; state: string; exists: boolean }[] };
const home = "/repos/" + api.id;
const jobsPath = "/activity/jobs";
const ruleText = "Validate request bodies with the schemas in src/schemas/.";
const jobPhases = ["running", "queued", "limit", "signedOut", "offline", "paused", "failed", "done", "stopped"] as const;
type JobPhase = typeof jobPhases[number];

const cards = [
  ["first", "Run pnpm test:unit in packages/api.", "Given 23 times, never marked wrong."],
  ["second", "The API uses port 4000.", "The code says 4000 (src/server.ts:18)."],
  ["third", "Keep service configuration in one place.", "A recent change confirmed this rule."],
  ["fourth", "Use the runtime logger.", "Several agents recorded the same rule."],
  ["fifth", "Check response codes in integration tests.", "The repo has a check for this."],
].map(([cardId, claim, reason]) => MachineReviewCardSchema.parse({
  key: api.id + ":" + cardId, cardId, repoId: api.id, claim, reason, text: claim, revision: "review-1", checkout: api.checkouts[0]!.path,
  kind: "rule", scope: ["**"], createdAt: at(-100), expiresAt: at(10_000), checkedByModel: false,
  actions: cardId === "second" ? ["use", "keepCurrent"] : ["keep"],
  ...(cardId === "second" && { contradiction: { current: [{ key: api.id + ":onlyYou:mx_oldport", audience: "onlyYou", claim: "The API uses port 3000." }] } }),
  sources: { count: 1, producer: "mex", checkouts: [api.checkouts[0]!.path] },
}));

const summary = {
  total: 184, upToDate: 141, codeChanged: 12, outOfDate: 7, notChecked: 24, onlyYou: 120, team: 64, byKind: {},
  onTrial: 31, checkedAt: at(-2),
};
const activity = [47, 14, 8, 42, 51, 63, 87].map((gave, index) => ({
  day: at((index - 6) * 1440).slice(0, 10), gave, heldBack: [0, 0, 0, 1, 2, 3, 3][index]!, sessions: [3, 2, 1, 4, 6, 11, 14][index]!,
}));
const metrics = { activity, agents: ["Claude Code", "Codex"], setUpAt: at(-12_960) };
const knowledge = { [api.id]: summary, [web.id]: { ...summary, total: 5, upToDate: 5, codeChanged: 0, outOfDate: 0, notChecked: 0, onlyYou: 4, team: 1, onTrial: 0 } };

function deepRun(state: JobPhase, pending?: MachineDeepRun["pending"]): MachineDeepRun {
  const trial = { id: "first-rule", status: "trial" as const, text: ruleText, entryId: "mx_firstone" };
  const question = { id: "question-1", status: "question" as const, text: "Should every route validate a response body?" };
  return {
    id: "analysis", state: state === "limit" || state === "signedOut" || state === "offline" ? "waiting" : state === "stopped" ? "cancelled" : state,
    pending, agent: "Claude Code", stage: "Reading reviews", progress: { done: 128, total: 212, unit: "pull requests" },
    ...(state === "limit" && { wait: { reason: "Limit reached.", until: at(38) } }),
    ...(state === "queued" && { wait: { reason: "Another repo is first in line.", position: 2, ahead: { name: web.name } } }),
    ...(state === "signedOut" && { wait: { reason: "Sign in to the selected agent to continue." } }),
    ...(state === "offline" && { wait: { reason: "Offline. Deep analysis continues when the connection returns." } }),
    ...(state === "paused" && { wait: { reason: "Paused. Your rules are still saved." } }),
    ...(state === "failed" && { error: "mex couldn’t finish reading the source history." }),
    ...(state === "done" && { outcome: { learned: 31, trials: 30, dropped: 0, sources: 212 },
      wouldFire: [{ entryId: trial.entryId, commit: "abcdef1", path: "src/schemas/requests.ts", line: 12 }] }),
    canRetry: state === "failed", rules: state === "done" ? [trial, question] : [trial], questions: state === "done" ? [question] : [],
  };
}

function job(state: JobPhase, pending?: MachineDeepRun["pending"], completionOpened = false): MachineJob {
  const run = deepRun(state, pending);
  const wait = run.wait;
  const phase = run.state;
  return {
    id: run.id, repoId: api.id, label: "Deep analysis", kind: "learn-deeper",
    agent: "Claude Code", startedByYou: true, started: at(-12), resumed: state === "running",
    state: phase === "waiting" ? { phase, reason: wait!.reason } : phase === "failed"
      ? { phase, cause: run.error!, identicalFailures: 3 } : phase === "running"
      ? { phase, pausing: pending === "pause", stopping: pending === "cancel" }
      : { phase: state === "stopped" ? "stopped" : state as "queued" | "paused" | "done" },
    pending,
    progress: { completed: 128, total: 212 }, progressUnit: "pull requests",
    result: state === "stopped" ? undefined : { count: state === "done" ? 31 : 14, unit: "rule", verb: "Learned" },
    wait: state === "queued" ? { reason: "Waiting for acme/web to finish.", position: 2 } : wait,
    ...(state === "done" && { finished: at(), completionOpened }),
    ...(state === "failed" && { failure: { code: "JOB_FAILED", meaning: run.error! } }),
  };
}

const scheduled: MachineJob = {
  id: "weekly", kind: "learn-deeper-weekly", label: "Weekly refresh", repoId: web.id, state: { phase: "queued" },
  schedule: { since: at(-7200), due: at(10080), waitsForIdle: true, scheduledOnly: true },
};
const codeMap: MachineJob = {
  id: "map", kind: "graph-build", label: "Code map", repoId: web.id, state: { phase: "done" },
  started: at(-7210), finished: at(-7209), result: { count: 2431, verb: "Mapped", unit: "file" },
};
const failedFacts: MachineJob = {
  id: "facts", kind: "code-facts", label: "Code facts", repoId: web.id,
  state: { phase: "failed", cause: "mex couldn’t open a folder or file because access was denied.", identicalFailures: 3 },
  failure: { code: "JOB_FAILED", meaning: "mex couldn’t open a folder or file because access was denied." },
};

let dev: ViteDevServer, cache: string, origin: string;

test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "mex-step4-screens-"));
  dev = await createServer({ root, cacheDir: cache, server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null } });
  await dev.listen();
  origin = "http://127.0.0.1:" + (dev.httpServer!.address() as AddressInfo).port;
});

test.afterAll(async () => {
  try { await dev?.close(); }
  finally { if (cache) rmSync(cache, { recursive: true, force: true }); }
});

function sample() {
  return {
    repos: [api, web], rows: [...cards], state: undefined as JobPhase | undefined, opened: false,
    pending: undefined as MachineDeepRun["pending"], updating: false, sessions: true, speed: true, codexApproval: true,
    noUsage: false, homeBroken: false, hooksStopped: false, firstSession: false, trustUnknown: false,
    noRulesYet: false, proposals: 0, posts: [] as Array<{ action: string; idempotency: string }>,
    sessionScopes: [] as Array<string | null>, external: [] as string[],
  };
}

async function fixture(page: Page, data = sample()) {
  await page.addInitScript(() => {
    class Events extends EventTarget {
      static current: Events;
      constructor() { super(); Events.current = this; queueMicrotask(() => this.dispatchEvent(new Event("heartbeat"))); }
      close() {}
    }
    Object.defineProperty(window, "EventSource", { value: Events });
    window.addEventListener("step4-refresh", event => Events.current?.dispatchEvent(new MessageEvent("change", {
      data: JSON.stringify({ topics: (event as CustomEvent).detail }),
    })));
  });
  page.on("request", request => { if (new URL(request.url()).origin !== origin) data.external.push(request.url()); });
  await page.route("**/api/v1/**", async route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const path = pathname.slice("/api/v1/".length);
    const repo = searchParams.get("repo");
    const json = (value: unknown) => route.fulfill({ json: value });
    if (path === "session") return json({ csrfToken, expiresAt: "2030-01-01T00:00:00.000Z", mode: "background", version });
    if (path === "session/heartbeat") return route.fulfill({ status: 204 });
    if (path === "projects") return json({ projects: data.repos });
    if (path === "home") {
      const snapshot = data.firstSession ? { ...metrics, activity: activity.map(({ day }) => ({ day, gave: 0, heldBack: 0, sessions: 0 })) } : metrics;
      return data.homeBroken ? route.fulfill({ status: 503 }) : json(MachineHomeSchema.parse({
        ...snapshot, generatedAt: at(), activityReady: true, activityUpdating: data.updating, byRepo: { [api.id]: snapshot, [web.id]: snapshot },
        needs: [], needsCount: {}, knowledge: { ...knowledge, [api.id]: { ...summary, proposals: data.proposals, ...(data.updating && { updatingSince: at() }) } },
      }));
    }
    if (path === "review") {
      const rows = data.rows.filter(row => !repo || row.repoId === repo);
      return json({ total: rows.length, byRepo: { [api.id]: rows.length }, cards: rows, oldest: rows[0]?.createdAt ?? null, nextCursor: null });
    }
    if (path.startsWith("review/cards/")) {
      const [key, action] = path.split("/").slice(2);
      const card = data.rows.find(row => row.key === decodeURIComponent(key!));
      if (!card) return route.fulfill({ status: 404 });
      if (!action) return json(card);
      expect(request.headers()["x-mex-csrf"]).toBe(csrfToken);
      expect(request.headers()["idempotency-key"]).toBeTruthy();
      expect(request.postDataJSON()).toEqual({ action: "keep", expectedRevision: card.revision });
      data.rows = data.rows.filter(row => row !== card);
      return json({ type: "applied", outcome: "kept", toast: "Kept for you", knowledgeKey: api.id + ":onlyYou:mx_firstone" });
    }
    if (path === "agents" || path === "agents/claude-code") {
      const agents = ["claude-code", "codex"].map(agent => ({
        id: agent, name: agent === "codex" ? "Codex" : "Claude Code", detected: true,
        state: agent === "codex" ? data.codexApproval ? "needsApproval" : data.firstSession || data.trustUnknown ? "installed" : "working" : "working",
        trust: agent === "codex" ? data.codexApproval ? "needsApproval" : data.trustUnknown ? "unknown" : "approved" : "unknown",
        hooks: { canVerify: true, events: [] }, lastFiredAt: data.firstSession ? null : at(), errors: [], files: [], repair: "unavailable",
      }));
      if (path === "agents/claude-code") return json({ agent: agents[0] });
      return json({ agents, hookGuard: { activity: [], needsYou: data.hooksStopped ? [{
        id: "stopped", agent: "claude-code", at: at(), code: "hooks-stopped", message: "No hooks fired.",
        actions: ["repair", "copy-bug-report"], bugReport: "Code: hooks-stopped", fixable: true,
      }] : [] } });
    }
    if (path === "setup/candidates") return json({ candidates: [] });
    if (path === "setup/folders") return json({ current: null, crumbs: [], folders: [], next: null });
    if (path === "setup") return json({ repo: {
      repoId: repo ?? api.id, checkout: api.checkouts[0]!.path, steps: [], questions: [],
      summary: { findings: [{ label: "Rule files", text: "Read 3 files." }, { label: "Commands", text: "Found 14 commands." }] },
    } });
    if (path === "sessions") {
      expect(searchParams.get("limit")).toBe("3");
      data.sessionScopes.push(repo);
      return json(MachineAgentSessionsSchema.parse({ setUpAt: metrics.setUpAt, sessions: !data.sessions ? [] :
        ["fix/login-redirect", "main", undefined].map((branch, index) => ({
          id: "session-" + index, repoId: repo ?? api.id, agent: index === 1 ? { id: "codex", name: "Codex" } : { id: "claude-code", name: "Claude Code" },
          checkout: api.checkouts[0]!.path, branch, startedAt: at(-20 - index * 60), lastSeenAt: at(-4 - index * 60),
          running: index === 0, paused: false, gave: 12 + index, heldBack: 1, problems: 0,
        })) }));
    }
    if (path === "usage") return data.noUsage ? route.fulfill({ status: 503 }) : json(MachineUsageSchema.parse({
      asOf: at(), limitPercent: 3, percent: 1.2, weeks: [0, 1, 2, 3].map(index => ({ from: at(-index * 10080).slice(0, 10), percent: 1.2 })),
      jobs: [], estimated: false, speed: data.speed ? { usualMs: 4, slowMs: 12 } : undefined,
    }));
    if (path === "jobs") return json(MachineJobsSchema.parse([
      ...(data.state ? [{ ...job(data.state, data.pending, data.opened), ...(data.noRulesYet && { result: undefined }) }] : []), failedFacts, scheduled, codeMap,
    ]));
    if (path.endsWith("/deep-analysis")) return json(MachineDeepRunSchema.parse({
      run: data.state && pathname.includes(api.id) && (!searchParams.has("unopened") || data.state === "done" && !data.opened)
        ? { ...deepRun(data.state, data.pending), ...(data.noRulesYet && { rules: [] }) } : null,
    }));
    if (path === "jobs/analysis/actions") {
      const input = MachineJobActionRequestSchema.parse(request.postDataJSON());
      expect(request.headers()["x-mex-csrf"]).toBe(csrfToken);
      const key = request.headers()["idempotency-key"]!;
      expect(key).toBeTruthy();
      data.posts.push({ action: input.action, idempotency: key });
      if (input.action === "openCompletion") data.opened = true;
      if (input.action === "pause") data.pending = "pause";
      if (input.action === "stop") data.pending = "cancel";
      if (input.action === "reset") data.state = "queued";
      return json(job(data.state!, data.pending, data.opened));
    }
    return route.fulfill({ status: 404 });
  });
  return data;
}

const open = (page: Page, path: string) => page.goto(origin + path);
const refresh = (page: Page, ...topics: string[]) => page.evaluate(topics => window.dispatchEvent(new CustomEvent("step4-refresh", { detail: topics })), topics);
const deepCard = (page: Page) => page.getByRole("article", { name: "Deep analysis", exact: true });
const jobsRow = (page: Page, name = "Deep analysis · acme/api") => page.getByRole("listitem", { name, exact: true });

test("keeps unreviewed suggestions above the fold after a report was opened, until the last decision", async ({ page }) => {
  const data = await fixture(page);
  data.rows = [];
  data.codexApproval = false;
  data.opened = true;
  data.state = "done";
  data.proposals = 2;
  for (const path of ["/", home]) {
    await open(page, path);
    const review = page.getByRole("link", { name: /2 suggested rules need your input/ });
    await expect(review).toBeInViewport();
    await expect(review).toHaveAttribute("href", (path === "/" ? "" : path) + "/knowledge/items?status=proposed");
    await expect(page.getByText("Nothing needs you right now.")).toHaveCount(0);
  }
  data.proposals = 1;
  await refresh(page, "home");
  await expect(page.getByRole("link", { name: /1 suggested rule needs your input/ })).toBeVisible();
  data.proposals = 0;
  await refresh(page, "home");
  await expect(page.getByText("Nothing needs you right now.")).toBeVisible();
  await expect(page.getByRole("link", { name: /Review suggestions/ })).toHaveCount(0);
});

test("an interrupted page download keeps navigation usable and reload recovers", async ({ page }) => {
  await fixture(page);
  await page.route("**/JobsPage.tsx*", route => route.abort("failed"), { times: 1 });
  await open(page, jobsPath);
  await expect(page.getByRole("alert").filter({ hasText: "This page couldn’t load" })).toBeVisible();
  await page.getByRole("link", { name: "Home", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Needs your attention", exact: true })).toBeVisible();
  await page.goBack();
  await page.getByRole("button", { name: "Reload page" }).click();
  await expect(page.getByRole("heading", { name: "Now", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reload page" })).toHaveCount(0);
});

async function shot(page: Page, name: string) {
  if (process.env.MEX_STEP4_SCREENSHOTS !== "1") return;
  await page.evaluate(async () => {
    await document.fonts.ready;
    window.scrollTo(0, 0);
  });
  await page.screenshot({ path: join(screenshots, name + ".png"), fullPage: true, animations: "disabled", caret: "hide" });
}

test("Home scopes Sessions, shares Review actions, and clears resolved causes", async ({ page }) => {
  const data = sample();
  data.repos.push(moved);
  await fixture(page, data);
  await open(page, "/");
  await expect(page.getByRole("heading", { name: "Workspace", exact: true })).toBeVisible();
  const list = page.getByRole("table", { name: "Repositories" });
  await expect(list.getByRole("link", { name: /2,431 files mapped/ })).toHaveAttribute("href", "/repos/" + web.id + "/setup");
  await expect(page.getByRole("link", { name: "Add repository" })).toHaveAttribute("href", "/setup/choose");
  await expect(page.getByText("Connect Codex sessions")).toBeVisible();
  await expect(page.getByText("Repo folder missing")).toBeVisible();
  await expect(page.getByRole("link", { name: "See all 7 in Review" })).toBeVisible();
  const first = page.getByRole("article", { name: cards[0].claim });
  await first.getByRole("button", { name: "Keep for me" }).click();
  await expect(first).toHaveCount(0);
  await expect(page.getByRole("link", { name: "See all 6 in Review" })).toBeVisible();
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(page.getByText(/Approval is still missing in this Codex profile/)).toBeVisible();
  data.codexApproval = false;
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(page.getByText("Connect Codex sessions")).toHaveCount(0);
  await open(page, home);
  await expect(page.getByRole("link", { name: "All sessions" })).toHaveAttribute("href", home + "/activity/sessions");
  await expect(page.getByText("fix/login-redirect")).toBeVisible();
  await expect(page.getByRole("article", { name: cards[1].claim })).toContainText("Current note · The API uses port 3000.");
  expect(data.sessionScopes).toContain(api.id);
  expect(data.sessionScopes).toContain(null);
  await expect(page.getByRole("region", { name: "Latest sessions" }).getByRole("row")).toHaveCount(4);
  await expect(page.getByRole("link", { name: /Open Claude Code session on fix\/login-redirect/ })).toHaveAttribute("href", home + "/activity/sessions/session-0");
});

test("Repo switcher finds matching folders and keeps keyboard focus visible on a short screen", async ({ page }) => {
  const data = await fixture(page);
  const checkout = api.checkouts[0]!;
  const other = { ...api, id: id("d"), checkouts: [{ ...checkout, path: "/archive/acme/api" }] };
  data.repos.push(other, ...Array.from({ length: 125 }, (_, i) => ({
    ...web, id: "g-" + i.toString(16).padStart(24, "0"), name: i ? "library-" + i : "lib".repeat(60),
    checkouts: [{ ...checkout, path: "/work/library-" + i }],
  })));
  await page.setViewportSize({ width: 360, height: 395 });
  await open(page, home);
  const toggle = page.getByRole("button", { name: "Open menu" });
  const switcher = page.getByRole("button", { name: /^Repo switcher:/ });
  await toggle.click();
  await switcher.press("ArrowUp");
  const add = page.getByRole("menuitem", { name: "Add repo" });
  await expect(add).toBeFocused();
  await expect(add).toBeInViewport({ ratio: 1 });
  expect(await page.getByRole("menu").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.keyboard.press("Escape");
  await expect(switcher).toBeFocused();
  await switcher.press("Enter");
  const search = page.getByRole("searchbox", { name: "Find a repo" });
  await expect(search).toBeFocused();
  await search.fill("ACME/api");
  await expect(page.getByRole("menuitem", { name: /acme\/api/ })).toHaveCount(2);
  await expect(page.getByRole("menuitem", { name: /\/archive\/acme\/api/ })).toBeVisible();
  expect((await new AxeBuilder({ page }).include("#mex-sidebar").analyze()).violations).toEqual([]);
  await shot(page, "switcher-many-360");
  await search.press("Enter");
  await expect(page.getByRole("menuitem", { name: /\/work\/acme\/api/ })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();
  await search.fill("missing");
  await expect(page.getByText("No matching repos")).toBeVisible();
  await search.press("Enter");
  await expect(search).toBeFocused();
  await search.fill("archive");
  await search.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: /archive/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(origin + "/repos/" + other.id);
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(switcher).toHaveAccessibleName(/archive/);
  await switcher.click();
  await expect(search).toHaveValue("");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(toggle).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await toggle.click();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.locator('button[aria-controls="mex-sidebar"]')).toHaveAttribute("aria-expanded", "false");
  await page.setViewportSize({ width: 360, height: 640 });
  await expect(toggle).toBeVisible();
  const back = page.getByRole("button", { name: "Back", exact: true });
  await back.click();
  await expect(page).toHaveURL(origin + home);
  await back.click();
  await expect(page).toHaveURL(origin + "/");
  await expect(back).toHaveCount(0);
});

test("T11 Home never describes failing hooks or unobserved installs as connected", async ({ page }) => {
  const data = await fixture(page);
  data.hooksStopped = true;
  await open(page, home);
  await expect(page.getByText("Hooks stopped working")).toBeVisible();
  await expect(page.getByText(/Claude Code connected/)).toHaveCount(0);
  const check = page.getByRole("link", { name: "Check hooks", exact: true });
  await expect(check).toHaveAttribute("href", "/settings/agents/claude-code");
  await check.click();
  const card = page.getByRole("article", { name: "Claude Code" });
  await expect(card.getByText("Needs you", { exact: true })).toBeVisible();
  await expect(card.getByText(/Start a new Claude Code session with hooks enabled/)).toBeVisible();
  await expect(card.getByRole("button", { name: "Copy bug report" })).toBeVisible();
  await expect(card.getByText("Connected", { exact: true })).toHaveCount(0);
  data.hooksStopped = false;
  data.firstSession = true;
  await refresh(page, "agents");
  await expect(card.getByText("Hooks installed", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Copy bug report" })).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole("heading", { name: api.name, exact: true })).toBeVisible();
  await expect(page.getByText("Hooks installed for Claude Code")).toHaveCount(0);
  await expect(page.getByText("Connect Codex sessions")).toBeVisible();
  data.firstSession = false;
  data.codexApproval = false;
  data.trustUnknown = true;
  await refresh(page, "agents");
  await expect(page.getByText("Connect Codex sessions")).toHaveCount(0);
  await expect(page.getByText("Hooks installed for Codex")).toHaveCount(0);
  await expect(page.getByText(/Codex connected/)).toHaveCount(0);
});

test("F4 M2 M3 M5 keeps the numbers during refresh and exposes quick findings and empty sessions", async ({ page }) => {
  const data = await fixture(page);
  data.sessions = false;
  data.speed = false;
  await open(page, home);
  await expect(page.getByText("Found 14 commands.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Run Deep analysis" })).toHaveAttribute("href", "/setup/deep-analysis?repo=" + api.id);
  await expect(page.getByText(/No sessions since setup/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Speed", exact: true })).toHaveCount(0);
  const total = page.getByRole("region", { name: "What mex knows" }).getByText("184 items", { exact: true });
  await expect(total).toBeVisible();
  data.updating = true;
  await refresh(page, "home");
  await expect(page.getByText("Knowledge updating…")).toBeVisible();
  await expect(total).toBeVisible();
  data.homeBroken = true;
  data.noUsage = true;
  await refresh(page, "home", "usage");
  await expect(page.getByText("Couldn’t load Home.")).toBeVisible();
  await expect(total).toBeVisible();
  await expect(page.getByText(/No sessions since setup/)).toBeVisible();
});

test("M1 first use shows the intro and opens Choose repos", async ({ page }) => {
  const data = await fixture(page);
  data.repos = [];
  await open(page, "/");
  await page.getByRole("link", { name: "Choose repositories" }).click();
  await expect(page.getByRole("heading", { name: "Choose repositories" })).toBeVisible();
});

test("Home links to progress until the first rule arrives", async ({ page }) => {
  const data = await fixture(page);
  data.state = "running";
  data.noRulesYet = true;
  await open(page, home);
  const card = deepCard(page);
  await expect(card.getByRole("link", { name: "View progress" })).toBeVisible();
  data.noRulesYet = false;
  await refresh(page, "jobs");
  await expect(card.getByRole("link", { name: "See the rules" })).toBeVisible();
});

test("G5 G6 L1 L6 M7 shares live action reasons, Stop confirmation and finished-run opening between tabs", async ({ page, context }) => {
  const data = await fixture(page);
  data.state = "running";
  await open(page, "/");
  await expect(deepCard(page).getByText("14 rules so far")).toBeVisible();
  await expect(deepCard(page)).toContainText("Live “" + ruleText + "”");
  await expect(deepCard(page)).not.toContainText(/\btrials?\b/iu);
  const second = await context.newPage();
  await fixture(second, data);
  await open(second, jobsPath);
  const pause = deepCard(page).getByRole("button", { name: "Pause" });
  await pause.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(pause).toBeDisabled();
  await expect(pause).toHaveAccessibleDescription("Pausing after this batch.");
  await refresh(second, "jobs");
  await expect(jobsRow(second).getByRole("button", { name: "Pause" })).toBeDisabled();
  expect(data.posts.filter(post => post.action === "pause")).toHaveLength(1);
  data.state = "paused";
  data.pending = undefined;
  await refresh(page, "jobs");
  await deepCard(page).getByRole("button", { name: "Stop" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("Stopping removes the rules this run added");
  await expect(page.getByRole("button", { name: "Keep running" })).toBeFocused();
  await page.keyboard.press("Escape");
  data.state = "done";
  await refresh(page, "jobs");
  await expect(page.getByRole("heading", { name: "Deep analysis finished: 31 rules" })).toBeVisible();
  await expect(page.getByText("212 sources read · 30 live")).toBeVisible();
  await expect(page.getByText("Where these rules would have applied")).toBeVisible();
  await expect(page.getByText("Should every route validate a response body?")).toHaveCount(0);
  await expect(page.getByRole("listitem").filter({ hasText: "abcdef1" })).toContainText(ruleText);
  await open(second, home);
  await expect(second.getByRole("heading", { name: "Deep analysis finished: 31 rules" })).toBeVisible();
  await page.getByRole("link", { name: "See the rules" }).click();
  await expect.poll(() => data.opened).toBe(true);
  await refresh(second, "jobs");
  await expect(second.getByRole("heading", { name: "Deep analysis finished: 31 rules" })).toHaveCount(0);
  await open(second, home);
  await expect(second.getByRole("heading", { name: "Latest sessions" })).toBeVisible();
  await expect(second.getByRole("heading", { name: "Deep analysis finished: 31 rules" })).toHaveCount(0);
});

test("L2–L7 uses plain job descriptions, safe copy details, progress counts and an idle schedule", async ({ page, context }) => {
  const data = await fixture(page);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  data.state = "running";
  await open(page, jobsPath);
  const row = jobsRow(page);
  await expect(row.getByText("Resumed after sleep · 1 batch redone")).toBeVisible();
  await expect(row.getByText(/Started by you 12 min ago · runs with Claude Code/)).toBeVisible();
  await expect(row.getByText(/128 of 212 pull requests · 14 rules so far/)).toBeVisible();
  await expect(row).not.toContainText(/min left|estimate/iu);
  await expect(page.getByText(/Due by.*10 minutes/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Run now" })).toHaveCount(0);
  for (const [state, text] of [["queued", "Waiting for acme/web to finish."], ["limit", "Limit reached."],
    ["signedOut", "Sign in to the selected agent"], ["offline", "continues when the connection returns"], ["paused", "Your rules are still saved"]] as const) {
    data.state = state;
    await refresh(page, "jobs");
    await expect(row).toContainText(text);
  }
  data.state = "failed";
  await refresh(page, "jobs");
  await expect(row).toContainText("Stopped after 3 tries");
  await row.getByRole("button", { name: "Copy details" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("JOB_FAILED: mex couldn’t finish reading the source history.");
  await row.getByRole("button", { name: "Try again" }).click();
  await expect(row).toContainText("Waiting for acme/web to finish. Place 2 in line.");
  await expect(page.getByText(/tokens|\b(?:verdict|receipt|daemon|lease|lane)\b|\$\d/)).toHaveCount(0);
});

for (const [width, theme] of [[1440, "light"], [1440, "dark"], [360, "light"], [360, "dark"]] as const) {
  test(`K1–K4 renders Home and Jobs in ${theme} at ${width}px`, async ({ page }) => {
    test.setTimeout(75_000);
    const data = await fixture(page);
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.addInitScript(() => localStorage.setItem("mex-hub-theme", "system"));
    await page.context().route(url => url.origin !== origin, route => route.abort("internetdisconnected"));
    const checkWidth = async (expected: number = width) => {
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(expected);
    };
    for (const variant of ["one-repo", "all-repos", "live", "finished", "nothing-needs-you", "just-set-up", "updating"] as const) {
      data.state = variant === "live" ? "running" : variant === "finished" ? "done" : undefined;
      data.rows = variant === "nothing-needs-you" || variant === "just-set-up" ? [] : [...cards];
      data.codexApproval = data.rows.length > 0;
      data.updating = variant === "updating";
      data.sessions = variant !== "just-set-up";
      data.firstSession = !data.sessions;
      await open(page, variant === "all-repos" ? "/" : home);
      await expect(page.getByRole("heading", { name: variant === "all-repos" ? "Workspace" : api.name, exact: true })).toBeVisible();
      await expect(page.getByText("Up to date", { exact: true })).toBeVisible();
      if (variant === "live") await expect(deepCard(page)).toBeVisible();
      if (variant === "finished") await expect(page.getByRole("heading", { name: "Deep analysis finished: 31 rules" })).toBeVisible();
      if (variant === "updating") await expect(page.getByText("Activity updating…")).toBeVisible();
      if (variant === "just-set-up") {
        await expect(page.getByText("No agent sessions in the last 7 days.")).toBeVisible();
        await expect(page.getByRole("heading", { name: "Latest sessions" })).toHaveCount(0);
      }
      await expect(page.getByRole("heading", { name: "Speed", exact: true })).toBeVisible();
      await checkWidth();
      if (variant === "one-repo") {
        const chart = page.getByRole("region", { name: "What mex gave your agents, last 7 days" });
        const bar = chart.getByRole("button", { name: /given 47, held back 0/i });
        await bar.focus();
        await expect(page.getByRole("tooltip")).toContainText("47");
        await page.keyboard.press("Escape");
        await expect(page.getByRole("tooltip")).toHaveCount(0);
        await chart.getByRole("button", { name: "Show as table" }).click();
        await expect(chart.getByRole("table", { name: "Daily agent activity" })).toBeVisible();
        await chart.getByRole("button", { name: "Show chart" }).click();
        await expect(page.getByRole("region", { name: "What mex knows" })).toContainText("Out of date, held back");
        expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations).toEqual([]);
      }
      await shot(page, `home-${variant}-${width}-${theme}`);
    }
    for (const state of jobPhases) {
      data.state = state;
      await open(page, jobsPath);
      for (const title of ["Now", "Coming up", "Done"]) await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Deep analysis · acme/api", exact: true })).toBeVisible();
      await checkWidth();
      if (state === "running") expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations).toEqual([]);
      await shot(page, `jobs-${state}-${width}-${theme}`);
    }
    expect(data.external).toEqual([]);
    await page.setViewportSize({ width: 720, height: 900 });
    await page.evaluate(() => { document.body.style.zoom = "2"; });
    await checkWidth(720);
    await open(page, home);
    await expect(page.getByRole("heading", { name: "Needs your attention", exact: true })).toBeVisible();
    await page.evaluate(() => { document.body.style.zoom = "2"; });
    await checkWidth(720);
    await page.getByRole("button", { name: "Open menu" }).click();
    const toggle = page.getByRole("button", { name: /Theme: System/ });
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.keyboard.press("Enter");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  });
}
