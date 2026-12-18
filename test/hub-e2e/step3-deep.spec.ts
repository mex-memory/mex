import { AxeBuilder } from "@axe-core/playwright";
import { MachineDeepRunSchema, MachineSetupLearningSchema, type MachineDeepRun } from "@mex/hub-contracts/machine";
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";

const root = fileURLToPath(new URL("../../packages/hub-web/", import.meta.url));
const screenshots = fileURLToPath(new URL("../../test-results/step3/", import.meta.url));
const csrf = "deep-fixture-write";
const revision = "c".repeat(64);
const at = "2026-12-12T08:00:00.000Z";
const expiresAt = "2030-01-01T00:00:00.000Z";
const repos = ["acme/api", "acme/web"].map((name, index) => ({
  id: "g-" + String(index + 1).repeat(24), name, kind: "git", provisional: null, shared: false,
  checkouts: [{ path: "/work/" + name, exists: true, state: "on", offUntil: null }],
}));
const first = repos[0]!;
const livePath = "/repos/" + first.id + "/activity/deep-analysis";
const offerPath = "/setup/deep-analysis";
const heading = "Deep analysis";
const start = (page: Page) => page.getByRole("button", { name: "Start analysis" });
const rules: MachineDeepRun["rules"] = [
  { id: "a", text: "Use the error envelope for all public endpoints.", status: "checking" },
  { id: "b", text: "Leave migrations reversible.", status: "trial", entryId: "mx_trial01" },
  { id: "c", text: "Keep names short.", status: "dropped", reason: "It doesn’t say what to do or when." },
  { id: "d", text: "Should queue workers retry a timeout twice?", status: "question", entryId: "mx_trial02" },
];
const running: MachineDeepRun = {
  id: "analysis", state: "running", agent: "Claude Code", stage: "Read sources",
  current: { subject: "PR #124", title: "<img src=x> Keep HTTP errors consistent" },
  progress: { done: 4, total: 10, unit: "pull requests" }, canRetry: false, rules, questions: [],
};

test.use({ viewport: { width: 1440, height: 1000 } });

let server: ViteDevServer;
let cache: string;
let origin: string;
test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "mex-step3d-vite-"));
  server = await createServer({ root, cacheDir: cache, server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null, hmr: false } });
  await server.listen();
  origin = `http://127.0.0.1:${(server.httpServer!.address() as AddressInfo).port}`;
});
test.afterAll(async () => {
  try { await server?.close(); }
  finally { if (cache) rmSync(cache, { recursive: true, force: true }); }
});

type Options = { changeDuringSwitch?: boolean; preparing?: boolean; registering?: boolean; noRemote?: string; several?: boolean; offline?: boolean; missing?: boolean; stale?: boolean; run?: MachineDeepRun | null; slowSecond?: boolean };
async function fixtures(page: Page, options: Options = {}) {
  const projects = options.several ? repos : [first];
  const requests: Array<{ repo: string; body: { quoteRevision: string } }> = [];
  const skipped: string[] = [];
  const actions: string[] = [];
  let offline = options.offline;
  let updated = false;
  let preparing = options.preparing;
  let offerRevision = revision;
  let run = options.run ?? null;
  let releaseSecond!: () => void;
  const second = new Promise<void>(resolve => { releaseSecond = resolve; });
  await page.addInitScript(() => {
    class MockStream extends EventTarget {
      constructor() { super(); queueMicrotask(() => this.dispatchEvent(new MessageEvent("heartbeat"))); }
      close() {}
    }
    Object.defineProperty(window, "EventSource", { value: MockStream });
  });
  await page.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    expect(url.origin).toBe(origin);
    const path = url.pathname;
    if (!path.startsWith("/api/v1/")) return route.continue();
    const api = path.slice("/api/v1/".length);
    const json = (value: unknown, status = 200) => route.fulfill({ json: value, status });
    if (req.method() === "POST" && !api.startsWith("session")) expect(req.headers()["x-mex-csrf"]).toBe(csrf);
    if (api.startsWith("setup/") && req.method() === "POST") expect(req.headers()["idempotency-key"]).toBeTruthy();
    if (api === "session" || api === "session/bootstrap") return json({ csrfToken: csrf, expiresAt, version: "0.9.0-beta.2.1", mode: "background" }, api.endsWith("bootstrap") ? 201 : 200);
    if (api === "session/heartbeat") return route.fulfill({ status: 204 });
    if (api === "projects") return json({ projects });
    if (api === "agents") return json({ agents: [] });
    if (api === "review") return json({ total: 0, byRepo: {} });
    if (api === "home") return json({});
    if (api === "jobs") return json(run?.state === "running" ? [
      { id: "analysis", label: "Deep analysis", kind: "learn-deeper", repoId: first.id, progress: { completed: 4, total: 10 }, state: { phase: "running" }, cost: null },
    ] : []);
    if (api === "setup") {
      const project = projects.find(repo => repo.id === url.searchParams.get("repo"));
      return json({ repos: [], repo: project ? {
        repoId: project.id, checkout: project.checkouts[0]!.path, questions: [], summary: { findings: [] },
        steps: requests.some(row => row.repo === project.id) ? [{
          kind: "learn-deeper", jobId: "analysis", label: "Deep analysis", state: project.id === first.id ? "running" : "queued",
          scope: null, startedAt: at, finishedAt: null,
        }] : [],
      } : null });
    }
    if (api === "setup/runs") return json({ runs: projects.slice().reverse().map(repo => ({
      runId: "run-" + repo.id, groupId: "group", path: repo.checkouts[0]!.path, displayPath: repo.checkouts[0]!.path, name: repo.name,
      git: true, repoId: options.registering ? null : repo.id, state: options.registering ? "running" : "done", steps: [{ kind: "agents", state: "done", text: "Ready" }], revision, startedAt: at, updatedAt: at,
    })) });
    if (api.endsWith("/analysis-offer") && preparing) {
      preparing = false;
      return json({ revision, agents: [{ id: "codex", name: "Codex" }], preparing: true, blocked: "Waiting for the local scan…" });
    }
    if (api.endsWith("/analysis-offer")) return json({
      revision: offerRevision, preferred: "claude-code",
      agents: [
        { id: "claude-code", name: "Claude Code", ...(options.missing && { reason: "Install the Claude Code command-line tool." }) },
        { id: "codex", name: "Codex", ...(options.missing && { reason: "Sign in to Codex, then check again." }) },
      ],
    });
    if (api.endsWith("/quote")) {
      if (options.slowSecond && api.includes(repos[1]!.id)) await second;
      const body = req.postDataJSON();
      expect(body.expectedRevision).toBe(offerRevision);
      if (options.changeDuringSwitch && body.agent === "codex" && offerRevision === revision) {
        offerRevision = "f".repeat(64);
        return json({ status: 409, title: "Setup changed", code: "REVISION_CONFLICT", requestId: "fixture" }, 409);
      }
      if (options.noRemote && api.includes(options.noRemote)) return json(MachineSetupLearningSchema.parse({ state: "no-review-remote" }));
      if (offline) return json(MachineSetupLearningSchema.parse({ state: "unavailable", retry: true, reason: "Deep analysis needs internet to start. It will check again when the connection returns." }));
      const agent = body.agent === "codex" ? "Codex" : "Claude Code";
      return json(MachineSetupLearningSchema.parse({ state: "offered", quote: {
        revision: (updated ? "e" : body.agent === "codex" ? "b" : "d").repeat(64), agent,
        privateRepo: api.includes(first.id), sources: [{ kind: "reviews", count: 212 }, { kind: "docs", count: 2 }, { kind: "history" }],
      } }));
    }
    if (api.endsWith("/learn")) {
      requests.push({ repo: api.split("/")[1]!, body: req.postDataJSON() });
      if (options.stale && !updated) {
        updated = true;
        return json({ status: 409, title: "Deep analysis details changed", detail: "Review the sources and account before starting.", code: "REVISION_CONFLICT", requestId: "fixture" }, 409);
      }
      run = running;
      return json({ kind: "learn-deeper", jobId: "analysis", label: "Deep analysis", state: "queued", scope: null, startedAt: at, finishedAt: null });
    }
    if (api.endsWith("/skip-learning")) {
      skipped.push(req.postDataJSON().expectedRevision);
      return json({ saved: true });
    }
    if (api === "repos/" + first.id + "/deep-analysis") return json(MachineDeepRunSchema.parse({ run }));
    if (api === "jobs/analysis/actions") {
      const action = req.postDataJSON().action as string;
      actions.push(action);
      if (action === "openCompletion") return json({ id: "analysis", label: "Deep analysis", kind: "learn-deeper", repoId: first.id, state: { phase: "done" }, cost: null });
      run = action === "stop" ? { ...running, state: "cancelled", rules: [] }
        : action === "pause" ? { ...running, state: "paused", wait: { reason: "Paused. Your rules are still saved." } } : running;
      return json({ id: "analysis", label: "Deep analysis", kind: "learn-deeper", repoId: first.id, state: { phase: "queued" }, cost: null });
    }
    return json({}, 404);
  });
  return { requests, skipped, actions, connect: () => { offline = false; }, releaseSecond };
}

async function open(page: Page, path: string) {
  await page.goto(origin + path + "#token=fixture");
}

async function capture(page: Page, name: string) {
  if (process.env.MEX_STEP3_SCREENSHOTS !== "1") return;
  mkdirSync(screenshots, { recursive: true });
  await page.screenshot({ path: join(screenshots, name + ".png"), fullPage: true, animations: "disabled", caret: "hide" });
}

async function axe(page: Page) {
  // Colours measured halfway through a fade would be reported as low contrast.
  await page.waitForFunction(() => document.getAnimations().every(animation =>
    animation.playState !== "running" || animation.effect?.getTiming().iterations === Infinity));
  const accessibility = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(accessibility.violations).toEqual([]);
}

test("shows the private excerpt warning without a duration, then starts with the keyboard once", async ({ page }) => {
  const sample = await fixtures(page);
  await open(page, offerPath);
  await expect(page.getByRole("heading", { name: heading })).toBeVisible();
  await expect(start(page)).toBeEnabled();
  await expect(page.getByText(/excerpts from this repo to your Claude Code account/)).toBeVisible();
  await expect(page.getByText(/Plan usage depends on how much history mex reads/)).toBeVisible();
  await expect(page.getByText(/up to five questions/)).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Back", exact: true })).toHaveAttribute("href", "/setup/quick");
  await expect(page.getByRole("navigation", { name: "Setup steps" })).toHaveCount(0);
  await expect(page.getByText(/tokens|ceiling|estimate|about \d+ min|\$\d/u)).toHaveCount(0);
  await capture(page, "deep-offer-one");
  await axe(page);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to main content" })).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  if (await page.locator("summary:focus").count()) await page.keyboard.press("Tab");
  await expect(page.getByRole("radio", { name: /Claude Code/ })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByText(/excerpts from this repo to your Codex account/)).toBeVisible();
  await expect(start(page)).toBeEnabled();
  await expect(page.getByRole("main")).not.toContainText(/\b(?:estimate|estimated time|about \d+ min(?:utes?)?|\d+ min(?:utes?)? left)\b/iu);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Back", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Later" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(start(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(url => url.pathname === "/setup/done");
  expect(sample.requests).toEqual([{ repo: first.id, body: { quoteRevision: "b".repeat(64) } }]);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(first.name + " is ready");
  await expect(page.getByText("Local scan complete")).toBeVisible();
  await expect(page.getByRole("link", { name: "Continue" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open dashboard" })).toHaveAttribute("href", "/");
  await expect(page.getByRole("list", { name: "Setup results" }).getByText("In progress", { exact: true })).toBeVisible();
  await capture(page, "deep-summary-one");
  await axe(page);
  await page.getByRole("link", { name: "View progress" }).click();
  await expect(page).toHaveURL(url => url.pathname === livePath);
  await expect(page.getByRole("article", { name: "Deep analysis" }).getByRole("button", { name: "Pause" })).toBeVisible();
});

test("checks repositories independently and sends one start for each selected repo in order", async ({ page }) => {
  const sample = await fixtures(page, { several: true, slowSecond: true });
  await open(page, offerPath);
  await expect(page.getByText(/excerpts from this repo to your Claude Code account/)).toBeVisible();
  await expect(page.getByText("Checking repository access…")).toBeVisible();
  await expect(start(page)).toBeDisabled();
  sample.releaseSecond();
  await expect(start(page)).toBeEnabled();
  await expect(page.getByRole("checkbox", { name: "acme/web" })).toBeChecked();
  await expect(page.getByRole("main")).not.toContainText(/\b(?:estimate|estimated time|about \d+ min(?:utes?)?|\d+ min(?:utes?)? left)\b/iu);
  await capture(page, "deep-offer-several");
  await page.getByRole("checkbox", { name: "acme/web" }).uncheck();
  await expect(page.getByRole("checkbox", { name: "acme/web" })).not.toBeChecked();
  await page.getByRole("checkbox", { name: "acme/web" }).check();
  await start(page).click();
  await expect(page).toHaveURL(url => url.pathname === "/setup/done");
  await expect(page.getByRole("link", { name: "View progress" })).toHaveCount(2);
  await expect(page.getByText("Queued · Starts automatically")).toBeVisible();
  expect(sample.requests.map(row => row.repo)).toEqual(repos.map(row => row.id));
});

test("does not offer other projects while selected repos are being registered", async ({ page }) => {
  const sample = await fixtures(page, { registering: true });
  await open(page, offerPath);
  await expect(page.getByText(/local scan is still registering/)).toBeVisible();
  await expect(start(page)).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Back", exact: true })).toHaveAttribute("href", "/setup/quick");
  await page.getByRole("link", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/setup\/done$/u);
  expect(sample.requests).toEqual([]);
  expect(sample.skipped).toEqual([]);
});

test("an early Continue waits for local scan registration, then enables analysis without a reload", async ({ page }) => {
  const sample = await fixtures(page, { preparing: true });
  await open(page, offerPath);
  await expect(page.getByText("Waiting for the local scan…")).toBeVisible();
  await expect(start(page)).toBeDisabled();
  await expect(start(page)).toBeEnabled({ timeout: 8_000 });
  expect(sample.requests).toEqual([]);
  expect(sample.skipped).toEqual([]);
});

test("keeps a valid choice usable while refocusing the tab and renewing sources", async ({ page }) => {
  const sample = await fixtures(page);
  await page.clock.install();
  await open(page, offerPath);
  await expect(start(page)).toBeEnabled();
  const again = page.getByRole("button", { name: "Check again" });
  for (const kind of ["analysis-offer", "quote"]) {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/" + kind, async route => { await pending; await route.fallback(); }, { times: 1 });
    const checking = page.waitForRequest("**/" + kind);
    const finished = page.waitForResponse("**/" + kind);
    await page.clock.fastForward(kind === "analysis-offer" ? 12_000 : 4 * 60_000);
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await checking;
    try {
      await expect(page.getByText("Sources", { exact: true })).toBeVisible();
      await expect(start(page)).toBeEnabled({ timeout: 1500 });
      await expect(again).toHaveCount(0);
    } finally { release(); }
    await finished;
    await expect(start(page)).toBeEnabled();
  }
  expect(sample.requests).toEqual([]);
});

test("shows a single pending check, then retries a failure once and reports recovery", async ({ page }) => {
  const sample = await fixtures(page);
  let attempts = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/quote", async route => {
    if (++attempts === 1) return route.abort();
    await pending;
    await route.fallback();
  });
  await open(page, offerPath);
  const again = page.getByRole("button", { name: "Check again" });
  await expect(again).toBeEnabled();
  await expect(start(page)).toBeDisabled();
  await expect(page.getByText(/deselect a repository/)).toHaveCount(0);
  await again.click();
  try {
    await expect(page.getByRole("status").filter({ hasText: /Checking repository access/ })).toBeVisible();
    await expect(again).toHaveCount(0);
    await expect(start(page)).toBeDisabled();
  } finally { release(); }
  await expect(start(page)).toBeEnabled();
  await expect(again).toHaveCount(0);
  expect(attempts).toBe(2);
  expect(sample.requests).toEqual([]);
});

test("refreshes the offer when a scan finishes during an agent switch without submitting approval", async ({ page }) => {
  const sample = await fixtures(page, { changeDuringSwitch: true });
  await open(page, offerPath);
  await expect(start(page)).toBeEnabled();
  await page.getByRole("radio", { name: /Codex/ }).check();
  await expect(page.getByText(/excerpts from this repo to your Codex account/)).toBeVisible();
  await expect(start(page)).toBeEnabled();
  expect(sample.requests).toEqual([]);
});

test("E4 wakes an offline offer when the connection returns", async ({ page }) => {
  const sample = await fixtures(page, { offline: true });
  await open(page, offerPath);
  await expect(page.getByText(/needs internet to start/)).toBeVisible();
  await expect(start(page)).toBeDisabled();
  await capture(page, "deep-offer-offline");
  sample.connect();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(start(page)).toBeEnabled();
  expect(sample.requests).toEqual([]);
});

test("lets a local-only repo continue without choosing an account or starting a run", async ({ page }) => {
  const sample = await fixtures(page, { noRemote: first.id });
  await open(page, offerPath);
  await expect(page.getByText("Add a GitHub or GitLab remote to run Deep analysis.")).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(0);
  await expect(start(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page).toHaveURL(/\/setup\/done$/u);
  expect(sample.skipped).toEqual([revision]);
  expect(sample.requests).toEqual([]);
});

test("keeps the eligible repo available alongside a local-only repo", async ({ page }) => {
  const sample = await fixtures(page, { several: true, noRemote: first.id });
  await open(page, offerPath);
  await expect(page.getByRole("checkbox", { name: first.name })).toBeDisabled();
  await expect(start(page)).toBeEnabled();
  expect(sample.requests).toEqual([]);
});

test("shows both unavailable agents and skips without an estimate", async ({ page }) => {
  const sample = await fixtures(page, { missing: true });
  await open(page, offerPath);
  await expect(page.getByRole("radio", { name: /Sign in to Codex/ })).toBeDisabled();
  await expect(page.getByRole("radio", { name: /Install the Claude Code/ })).toBeDisabled();
  await expect(start(page)).toBeDisabled();
  await expect(page.getByText("Set up Claude Code or Codex, or choose Later.")).toBeVisible();
  await expect(page.getByText(/Starting sends/)).toHaveCount(0);
  await capture(page, "deep-offer-no-agent");
  await page.getByRole("button", { name: "Later" }).click();
  await expect(page).toHaveURL(/\/setup\/done$/u);
  expect(sample.skipped).toEqual([revision]);
  expect(sample.requests).toEqual([]);
});

test("asks for a fresh confirmation after the analysis plan changes", async ({ page }) => {
  const sample = await fixtures(page, { stale: true });
  await open(page, offerPath);
  await start(page).click();
  await expect(page.getByRole("status").filter({ hasText: "Review the updated analysis details" })).toBeFocused();
  await expect(start(page)).toBeEnabled();
  await expect(page.getByRole("main")).not.toContainText(/\b(?:estimate|estimated time|about \d+ min(?:utes?)?|\d+ min(?:utes?)? left)\b/iu);
  expect(sample.requests).toHaveLength(1);
  await start(page).click();
  await expect(page).toHaveURL(url => url.pathname === "/setup/done");
  expect(sample.requests.map(row => row.body.quoteRevision)).toEqual(["d".repeat(64), "e".repeat(64)]);
});

test("K1 follows progress without announcing each count and restores keyboard focus on Pause and Stop", async ({ page }) => {
  const sample = await fixtures(page, { run: running });
  await open(page, livePath);
  await expect(page).toHaveTitle("(40%) mex");
  await expect(page.getByText("PR #124 · <img src=x> Keep HTTP errors consistent")).toBeVisible();
  await expect(page.locator("img[src=x]")).toHaveCount(0);
  await expect(page.getByRole("progressbar", { name: "pull requests progress" })).toHaveAttribute("value", "4");
  expect(await page.getByRole("progressbar").evaluate(element => !!element.closest("[aria-live], [role=status]"))).toBe(false);
  await expect(page.getByRole("link", { name: "Leave migrations reversible." })).toHaveAttribute("href", /onlyYou%3Amx_trial01/u);
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await expect(page.getByRole("main")).not.toContainText(/\btrials?\b/iu);
  await expect(page.getByRole("main")).not.toContainText(/Keep names short|Not added|It doesn’t say what to do/iu);
  await capture(page, "deep-live-running");
  await axe(page);
  const pause = page.getByRole("button", { name: "Pause", exact: true });
  await pause.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Paused. Your rules are still saved." })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(pause).toBeEnabled();
  await expect(page.getByRole("heading", { name: "Deep analysis", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "View job" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(pause).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("alertdialog", { name: "Stop Deep analysis?" });
  await expect(dialog.getByText(/removes the rules this run added/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Keep running" })).toBeFocused();
  await capture(page, "deep-live-stop-dialog");
  await axe(page);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Deep analysis", exact: true })).toBeFocused();
  await expect(page.getByText("Stopped. The rules added by this run were removed.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Run Deep analysis again" })).toBeVisible();
  expect(sample.actions).toEqual(["pause", "resume", "stop"]);
});

const scenes: Array<[string, MachineDeepRun, string]> = [
  ["no new rules", { ...running, state: "done with gaps", current: undefined, progress: undefined,
    outcome: { sources: 391, learned: 0, trials: 0, dropped: 42 },
    rules: Array.from({ length: 42 }, (_, i) => ({ ...rules[2]!, id: "drop-" + i, text: "Keep names short " + i })), questions: [] }, "Deep analysis found no new rules"],
  ["waiting", { ...running, state: "queued", current: undefined, progress: undefined, rules: [], wait: { reason: "Another repo is first in line.", ahead: { name: "acme/web" }, position: 2 } }, "Waiting in line"],
  ["limit", { ...running, state: "waiting", current: undefined, wait: { reason: "Limit reached.", until: at } }, "Limit reached."],
  ["finished", { ...running, state: "done", current: undefined, progress: undefined, outcome: { sources: 25, learned: 2, trials: 1, dropped: 1 }, rules: rules.slice(1), questions: [rules[3]!],
    wouldFire: [{ entryId: "mx_trial01", path: "src/api.ts", commit: "aabbccd" }] }, "Deep analysis finished"],
  ["failed", { ...running, state: "failed", current: undefined, progress: undefined, error: "The selected agent took too long to answer.", canRetry: true }, "The selected agent took too long to answer."],
];
for (const [name, run, label] of scenes) {
  test(`shows the ${name} live state`, async ({ page }) => {
    await fixtures(page, { run });
    await open(page, livePath);
    await expect(page.getByText(label, { exact: true })).toBeVisible();
    await expect(page.getByRole("main")).not.toContainText(/\b(?:estimate|estimated time|about \d+ min(?:utes?)?|\d+ min(?:utes?)? left)\b/iu);
    if (name === "waiting") await expect(page.getByText(/Waiting for acme\/web to finish.*Place 2/)).toBeVisible();
    if (name === "failed") await expect(page.getByRole("button", { name: "Try again" })).toBeEnabled();
    if (name === "no new rules") {
      await expect(page.locator('[data-phase="done"]').getByText("Finished", { exact: true })).toBeVisible();
      await expect(page.getByRole("link", { name: "View job" })).toHaveAttribute("href", /\/activity\/jobs.*#job-analysis$/);
      await expect(page.getByText("391 sources read")).toBeVisible();
      await expect(page.getByRole("main")).not.toContainText(/with gaps|skipped sources|details weren’t saved|not added|Keep names short|It doesn’t say|Run Deep analysis again|Source details/iu);
      await expect(page.getByRole("region", { name: "Rules from this run" })).toHaveCount(0);
    }
    if (name === "finished") {
      await expect(page.getByText("1 rule added automatically · 25 sources read")).toBeVisible();
      await expect(page.getByRole("main")).not.toContainText(/not added|weren’t added|Keep names short|Run Deep analysis again/iu);
      const questions = page.getByRole("region", { name: "1 suggestion needs your input" });
      await expect(questions.getByRole("link", { name: /Should queue workers retry a timeout twice.*Review/ })).toHaveAttribute("href", /mx_trial02\?status=proposed$/);
      await expect(page.getByRole("heading", { level: 3 }).first()).toHaveText("1 suggestion needs your input");
      const example = page.getByRole("region", { name: "Where these rules would have applied" });
      await expect(example.getByText("Leave migrations reversible.")).toBeVisible();
      await expect(example.locator("code")).toHaveCSS("font-family", /^"IBM Plex Mono"/u);
    }
    await capture(page, "deep-live-" + name);
  });
}

test("offers review for the three pending suggestions without asking about rejected ones", async ({ page }) => {
  const pending = ["Validate route parameters.", "Encode named paths.", "Keep empty segments."].map((text, index) =>
    ({ ...rules[3]!, id: "pending-" + index, entryId: "mx_pending" + index, text }));
  const rejected = Array.from({ length: 14 }, (_, index) =>
    ({ ...rules[2]!, id: "drop-" + index, entryId: "mx_ignored" + index }));
  const live = Array.from({ length: 44 }, (_, index) =>
    ({ ...rules[1]!, id: "live-" + index, entryId: "mx_saved" + index, text: "Verify route " + index }));
  await fixtures(page, { run: {
    ...running, state: "done with gaps", progress: undefined, current: undefined,
    outcome: { sources: 887, learned: 47, trials: 44, dropped: 14 },
    rules: [...rejected, ...live, ...pending], questions: pending,
    gaps: [{ label: "Permissions", cause: "unverified", detail: "Unable to check reviewer permissions." }],
    wouldFire: [{ entryId: "mx_ignored1", path: "ignored.ts", commit: "aabbccd" }],
  } });
  await open(page, livePath);
  const report = page.getByRole("article", { name: "Deep analysis" });
  await expect(report.getByText("44 rules added automatically · 887 sources read")).toBeVisible();
  const review = report.getByRole("region", { name: "3 suggestions need your input" });
  await expect(review.getByRole("link")).toHaveCount(3);
  for (const [index, rule] of pending.entries()) {
    const link = review.getByRole("link").nth(index);
    await expect(link).toContainText(rule.text);
    await expect(link).toContainText("Review");
    await expect(link).toHaveAttribute("href", "/repos/" + first.id + "/knowledge/items/" +
      encodeURIComponent(first.id + ":onlyYou:" + rule.entryId) + "?status=proposed");
  }
  await expect(review.getByRole("link").first()).toBeInViewport();
  await expect(report.getByRole("region", { name: "Rules from this run" }).getByRole("link")).toHaveCount(44);
  await expect(report).not.toContainText(/Source details|permissions|47 rules|not added|Keep names short|ignored.ts|Run Deep analysis again/iu);
  await axe(page);
});

test("keeps internal exclusions out of completed runs and links to the available rules", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 900 });
  await fixtures(page, { run: {
    ...running, state: "done with gaps", rulesIncomplete: true,
    outcome: { sources: 125, learned: 70, trials: 70, dropped: 8 },
    rules: [rules[1]!, rules[2]!],
    gaps: [
      { label: "Pull requests", cause: "limit", detail: "The run limit excluded 12 older pull requests." },
      { label: "Privacy", cause: "excluded", detail: "Privacy checks kept some excerpts out of the analysis." },
    ],
  } });
  await open(page, livePath);
  const report = page.getByRole("article", { name: "Deep analysis" });
  await expect(report.getByText("70 rules added automatically · 125 sources read")).toBeVisible();
  await expect(report.getByRole("progressbar")).toHaveCount(0);
  await expect(report).not.toContainText(/with gaps|this run has gaps/iu);
  await expect(report.getByText(/Only part of this run’s rule list/)).toBeVisible();
  await expect(report.getByRole("link", { name: "See current items in Knowledge" })).toHaveAttribute("href", /\/knowledge\/items/u);
  await expect(report).not.toContainText(/Source details|Privacy checks|Reading limits|Intentional exclusions|Unverified details|Keep names short|Not added|weren’t added|Run Deep analysis again/iu);
  await expect(report.getByText("Live", { exact: true })).toBeVisible();
  await expect(report).not.toContainText(/\btrials?\b/iu);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await capture(page, "deep-partial");
  await axe(page);
});

test("distinguishes an interrupted analysis from a successful one", async ({ page }) => {
  const recovery = "mex couldn’t continue this run. Start a new run to check the remaining sources.";
  await fixtures(page, { run: { ...running, state: "done with gaps", recovery } });
  await open(page, livePath);
  const report = page.getByRole("article", { name: "Deep analysis" });
  await expect(report.getByRole("heading", { name: "Deep analysis stopped early" })).toBeVisible();
  await expect(report.getByText("Stopped early", { exact: true })).toBeVisible();
  await expect(report.getByRole("alert")).toHaveText(recovery);
  await expect(report.getByRole("link", { name: "Run Deep analysis again" })).toBeVisible();
  await expect(report).not.toContainText(/Finished|with gaps/iu);
});

test("M2 links an empty live run back to the repo’s offer", async ({ page }) => {
  await fixtures(page);
  await open(page, livePath);
  await expect(page.getByRole("link", { name: /Open the Deep analysis offer/ })).toHaveAttribute("href", offerPath + "?repo=" + first.id);
});

for (const [name, width, colorScheme] of [["dark", 1440, "dark"], ["360", 360, "light"]] as const) {
  test(`K3 and D7 keep the offer and run usable at ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    if (colorScheme === "light") await page.addInitScript(() => localStorage.setItem("mex-hub-theme", "system"));
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await fixtures(page, { run: running });
    await open(page, offerPath);
    await expect(start(page)).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
    await capture(page, "deep-offer-" + name);
    await axe(page);
    if (name === "dark") {
      await page.getByRole("button", { name: /Switch to Light/iu }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await page.getByRole("button", { name: /Switch to System/iu }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    }
    await open(page, livePath);
    await expect(page.getByText(/PR #124/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await capture(page, "deep-live-" + name);
    await axe(page);
    if (name === "360") {
      // A 1440 px window at 200% zoom gets a 720 CSS pixel layout viewport.
      await page.setViewportSize({ width: 720, height: 1000 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(720);
    }
  });
}
