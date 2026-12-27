import { AxeBuilder } from "@axe-core/playwright";
import {
  MachineSetupAnswerRequestSchema, MachineSetupRunActionSchema, MachineSetupRunsSchema,
  type MachineRepoSetup, type MachineSetupQuestion, type MachineSetupRun,
} from "@mex/hub-contracts/machine";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";

const root = fileURLToPath(new URL("../../packages/hub-web/", import.meta.url));
const screenshots = fileURLToPath(new URL("../../test-results/step3/", import.meta.url));
const quick = "/setup/quick", questions = "/setup/questions", ready = "/setup/done";
const id = (letter: string) => "g-" + letter.repeat(24);
const revision = "c".repeat(64);
const csrfToken = "setup-browser-test";
const at = "2026-12-12T00:00:00.000Z";
const folders = ["api", "web", "new", "moved"].map((name, index) => ({
  id: id("abde"[index]!), name: "acme/" + name, kind: "git", shared: false, provisional: null,
  checkouts: [{ path: "/work/acme/" + name, offUntil: null, state: "on", exists: name !== "moved" }],
}));
const [api, web, unstarted, moved] = folders as [typeof folders[number], typeof folders[number], typeof folders[number], typeof folders[number]];
const repoPath = (repo: typeof api) => "/repos/" + repo.id + "/setup";
const first: MachineSetupQuestion = {
  id: "1".repeat(24), revision, type: "rule-conflict", question: "Which command runs the tests?",
  details: ["Your rule files disagree.", "From AGENTS.md", "From CLAUDE.md"],
  choices: [{ key: "1", label: "`pnpm test:unit`", evidence: "From AGENTS.md" }, { key: "2", label: "`pnpm test`", evidence: "From CLAUDE.md" }],
};
const late: MachineSetupQuestion = {
  id: "2".repeat(24), revision, type: "layer-exception", question: "Is the CLI allowed to use console.log?",
  details: ["Other packages use the shared logger."],
  choices: [{ key: "1", label: "Yes, it is the exception" }, { key: "2", label: "No, use the shared logger" }],
};
const retryProblem = { message: "Couldn’t read packages/legacy. Access is denied.", folder: "packages/legacy", actions: ["retry", "skipFolder"] as const };

function run(repo: typeof api, state: MachineSetupRun["state"]): MachineSetupRun {
  const done = state === "done" || state === "doneWithGaps";
  const early = state === "queued";
  return {
    runId: repo === api ? "terminal-api" : "browser-web", groupId: "batch", state, path: repo.checkouts[0]!.path,
    displayPath: repo.checkouts[0]!.path, name: repo.name, git: true, repoId: repo.id, revision, startedAt: at, updatedAt: at,
    ...(early ? { ahead: 1 } : { findings: { commands: 14, ruleFiles: 3 } }),
    ...(state === "needsYou" || state === "failed" ? { problem: { ...retryProblem, actions: [...retryProblem.actions] } } : {}),
    ...(state === "waiting" ? { problem: { message: "Not enough disk space to finish setup", actions: ["retry"] } } : {}),
    steps: [
      { kind: "agents", state: early ? "pending" : "done", text: early ? "Checking your agents" : "Set up hooks for Claude Code and Codex" },
      { kind: "files", state: early ? "pending" : state === "needsYou" || state === "failed" ? "failed" : "done", text: early ? "Reading repo files" : "Read 2,431 files" },
      { kind: "rules", state: early ? "pending" : "done", text: early ? "Reading commands and rule files" : "Found 14 commands and 3 rule files",
        ...(early ? {} : { details: ["AGENTS.md, CLAUDE.md, packages/billing/CLAUDE.md"] }) },
      { kind: "facts", state: early ? "pending" : "done", text: early ? "Reading Git history for code facts" : "Learned 64 code facts", ...(early ? {} : { count: 64 }) },
      { kind: "codeMap", state: early ? "pending" : state === "doneWithGaps" ? "gaps" : done ? "done" : "running",
        text: early ? "Drawing the code map" : done ? "Drew the code map" : "Drawing the code map, so agents know what calls what",
        ...(state === "doneWithGaps" ? { details: ["Two files were too large to map."] } : {}),
        ...(!done && !early ? { progress: { done: 62, total: 100 } } : {}) },
    ],
  };
}

function setup(repo: typeof api, list: MachineSetupQuestion[], state?: "running" | "queued"): MachineRepoSetup {
  return {
    repoId: repo.id, checkout: repo.checkouts[0]!.path, questions: list, summary: { findings: [] },
    steps: state ? [{ kind: "learn-deeper", label: "Deep analysis", jobId: repo.id, scope: null, state, startedAt: at,
      finishedAt: null, cost: { uncachedInput: 0, cacheWrite: 0, cacheRead: 0, output: 0 } }] : [],
  };
}

let dev: ViteDevServer, cache: string, origin: string;

test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "mex-step3-screens-"));
  dev = await createServer({ root, cacheDir: cache, server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null, hmr: false } });
  await dev.listen();
  origin = `http://127.0.0.1:${(dev.httpServer!.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  try { await dev?.close(); }
  finally { if (cache) rmSync(cache, { recursive: true, force: true }); }
});

async function fixture(page: Page, initialRuns = [run(api, "running"), run(web, "queued")]) {
  const data = {
    runs: initialRuns, repos: new Map<string, MachineRepoSetup | null>([
      [api.id, setup(api, [first], "running")], [web.id, setup(web, [], "queued")],
      [unstarted.id, null], [moved.id, { ...setup(moved, []), missingCheckout: true }],
    ]),
    codex: "needsApproval", detected: true, fail: "", changes: [] as ReturnType<typeof MachineSetupRunActionSchema.parse>[],
    answers: [] as Array<{ repoId: string; request: ReturnType<typeof MachineSetupAnswerRequestSchema.parse> }>,
    external: [] as string[], offers: [] as string[], learning: [] as string[],
  };
  await page.addInitScript(() => {
    class SetupEvents extends EventTarget {
      static current: SetupEvents;
      readyState = 0;
      onerror?: () => void;
      constructor() { super(); SetupEvents.current = this; queueMicrotask(() => this.dispatchEvent(new Event("heartbeat"))); }
      close() {}
    }
    Object.defineProperty(window, "EventSource", { value: SetupEvents });
    window.addEventListener("setup-changed", () => SetupEvents.current?.dispatchEvent(
      new MessageEvent("change", { data: JSON.stringify({ topics: ["setup", "agents"] }) }),
    ));
    window.addEventListener("setup-disconnected", () => SetupEvents.current?.onerror?.());
  });
  page.on("request", request => { if (new URL(request.url()).origin !== origin) data.external.push(request.url()); });
  await page.route("**/api/v1/**", async route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const url = pathname.slice("/api/v1/".length);
    const json = (value: unknown) => route.fulfill({ json: value });
    if (url === "session") return json({ csrfToken, expiresAt: "2030-01-01T00:00:00.000Z" });
    if (url === "session/heartbeat") return route.fulfill({ status: 204 });
    if (url === "projects") return json({ projects: folders });
    if (url === "review") return json({ total: 0, byRepo: {} });
    if (url === "jobs") return json([]);
    if (url === "home") return json({});
    if (url === "agents") return json({ agents: [{
      id: "codex", name: "Codex", detected: data.detected, state: data.codex === "needsApproval" ? "needsApproval" : "installed",
      trust: data.codex, hooks: { canVerify: true, events: [] }, lastFiredAt: null, files: [], errors: [], repair: "unavailable",
    }] });
    if (url === "setup") {
      const repo = searchParams.get("repo");
      return json(repo ? { repo: data.repos.get(repo) ?? null } : { repos: [] });
    }
    if (url === "setup/runs") return json(MachineSetupRunsSchema.parse({ runs: data.runs }));
    if (url === "setup/candidates") return json({ candidates: [] });
    if (url === "setup/check-path") {
      const { path } = request.postDataJSON();
      return json({ folder: { path, displayPath: path, name: unstarted.name, git: true, canOpen: true, canAdd: true, status: "new" } });
    }
    if (url === "setup/folders") return json({ current: null, crumbs: [], folders: [], next: null });
    if (url.startsWith("setup/runs/")) {
      expect(request.headers()["x-mex-csrf"]).toBe(csrfToken);
      data.changes.push(MachineSetupRunActionSchema.parse(request.postDataJSON()));
      const next = run(web, "running");
      data.runs = data.runs.map(row => row.runId === next.runId ? next : row);
      return json(next);
    }
    if (url.endsWith("/analysis-offer")) {
      data.offers.push(url.split("/")[1]!);
      return json({ revision, agents: [], blocked: "Connect an account to use Deep analysis." });
    }
    if (url.endsWith("/learn") || url.endsWith("/skip-learning")) data.learning.push(url);
    if (url.endsWith("/questions")) {
      const repoId = url.split("/")[1]!;
      const requestBody = MachineSetupAnswerRequestSchema.parse(request.postDataJSON());
      expect(request.headers()["x-mex-csrf"]).toBe(csrfToken);
      expect(request.headers()["idempotency-key"]).toBeTruthy();
      data.answers.push({ repoId, request: requestBody });
      if (data.fail === repoId) return route.fulfill({ status: 409, json: {
        code: "REVISION_CONFLICT", title: "Question changed", detail: "Check its current answer and try again.", status: 409, requestId: "test",
      } });
      const repo = data.repos.get(repoId)!;
      const selected = requestBody.action === "answerMany" ? requestBody.answers.map(item => item.question.id)
        : requestBody.action === "skipAll" ? requestBody.questions.map(item => item.id) : [requestBody.question.id];
      const questions = repo.questions.filter(q => selected.includes(q.id));
      repo.questions = repo.questions.filter(q => !selected.includes(q.id));
      return json({ questions: questions.map(q => ({ ...q, outcome: requestBody.action === "skipAll"
        ? { status: "skipped" } : { status: "saved", line: "Saved." } })) });
    }
    return route.fulfill({ status: 404 });
  });
  return data;
}

const event = (page: Page, type = "setup-changed") => page.evaluate(type => window.dispatchEvent(new Event(type)), type);
const open = (page: Page, path: string) => page.goto(origin + path);
const card = (page: Page, name: string) => page.getByRole("article", { name });
const heading = (page: Page) => page.getByRole("heading", { level: 1 });
const screenName = { [quick]: "quick", [questions]: "questions", [ready]: "ready", [repoPath(api)]: "setup-page" };

async function shot(page: Page, name: string) {
  if (process.env.MEX_STEP3_SCREENSHOTS !== "1") return;
  await page.evaluate(() => document.fonts.load("600 16px \"IBM Plex Mono\"").then(() => document.fonts.ready).then(() => undefined));
  await page.screenshot({ path: join(screenshots, name + ".png"), fullPage: true, animations: "disabled", caret: "hide" });
}

async function scan(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target) }))).toEqual([]);
}

async function tabTo(page: Page, target: Locator) {
  for (let index = 0; index < 22; index++) {
    if (await target.evaluate(node => node === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}

test("explains why Git history was skipped for the matching checkout", async ({ page }) => {
  const scan = run(web, "done");
  scan.steps = scan.steps.map(step => step.kind === "facts"
    ? { kind: "facts", state: "skipped", text: "Git history wasn’t read for this setup." } : step);
  const data = await fixture(page, [scan]);
  const reason = "Git history skipped. This is a shallow clone.";
  data.repos.set(web.id, { ...setup(web, []), unavailableSteps: [{ kind: "code-facts", reason }] });
  await open(page, quick);
  await expect(card(page, web.name)).toContainText(reason);
});

test("S1 S2 S3 S5 R4 keeps the same terminal run after closing, catches up and shows the queue and repo change", async ({ page, context }) => {
  const data = await fixture(page, [{ ...run(api, "running"), groupId: null }, run(web, "queued")]);
  await open(page, quick);
  await expect(card(page, api.name).getByRole("progressbar", { name: "Code map" })).toHaveAttribute("value", "62");
  await expect(card(page, web.name)).toContainText("1 repo ahead of it");
  await page.close();
  const reopened = await context.newPage();
  const resumed = await fixture(reopened, data.runs.map(row => row.repoId === api.id ? { ...row, note: "The repo changed during setup. mex read the changed files again." } : row));
  await open(reopened, quick);
  await expect(card(reopened, api.name)).toContainText("mex read the changed files again.");
  await event(reopened, "setup-disconnected");
  await expect(reopened.getByText(/Reconnecting to mex/)).toBeVisible();
  await expect(card(reopened, api.name)).toBeVisible();
  resumed.runs = [run(api, "done"), run(web, "running")];
  await expect(reopened.getByText(/Reconnecting to mex/)).toBeHidden();
  await expect(card(reopened, api.name).getByRole("status").filter({ hasText: /^Done$/u })).toBeVisible();
});

test("S8 S9 L5 K1 shows independent failures and keeps focus when retrying or skipping a folder", async ({ page, context }) => {
  const data = await fixture(page, [run(api, "done"), run(web, "needsYou")]);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page, quick);
  const webCard = card(page, web.name);
  await expect(webCard).toContainText("Access is denied.");
  await expect(card(page, api.name)).toContainText("Done");
  await webCard.getByRole("button", { name: "Copy details" }).click();
  await expect(webCard.getByRole("button", { name: "Copied" })).toBeFocused();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("packages/legacy");
  const retry = webCard.getByRole("button", { name: "Try again" });
  await retry.focus();
  await page.keyboard.press("Enter");
  await expect(webCard.getByRole("heading")).toBeFocused();
  await expect(webCard).toContainText("Running");
  expect(data.changes).toEqual([{ action: "retry", expectedRevision: revision }]);
  data.runs = [run(api, "done"), run(web, "needsYou")];
  await event(page);
  await webCard.getByRole("button", { name: "Skip that folder" }).click();
  await expect(webCard.getByRole("heading")).toBeFocused();
  expect(data.changes.at(-1)?.action).toBe("skipFolder");
  data.runs = [run(api, "done"), run(web, "waiting")];
  await event(page);
  await expect(webCard).toContainText("Not enough disk space to finish setup");
  await expect(webCard.getByRole("button", { name: "Try again" })).toBeVisible();
});

test("Local scan distinguishes a blocked repo from work in progress and a finished setup", async ({ page }) => {
  const data = await fixture(page, [run(web, "failed")]);
  await open(page, quick);
  await expect(page.getByRole("heading", { name: "Local scan needs attention" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open dashboard" })).toHaveAttribute("href", "/");
  await expect(page.getByRole("link", { name: "Continue", exact: true })).toHaveCount(0);
  await expect(page.getByText(/while the scan runs/)).toHaveCount(0);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Scanning repositories" })).toBeVisible();
  await expect(page.getByText(/while the scan runs/)).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Continue/ })).toHaveCount(0);
  data.runs = [run(web, "waiting")];
  await event(page);
  await expect(page.getByRole("heading", { name: "Local scan needs attention" })).toBeVisible();
  data.runs = [run(web, "done")];
  await event(page);
  await expect(page).toHaveURL(origin + "/setup/deep-analysis");
  await expect.poll(() => data.offers).toContain(web.id);
  expect(data.learning).toEqual([]);
});

test("Local scan only offers verified results when a folder is missing or another scan failed", async ({ page }) => {
  const data = await fixture(page, [run(api, "running"), run(web, "queued")]);
  await open(page, quick);
  await expect(card(page, web.name)).toContainText("Queued");
  data.runs = [run(api, "done")];
  await event(page);
  await expect(page.getByText(/couldn’t find every selected scan/)).toBeVisible();
  data.runs = [run(api, "done"), run(web, "done")];
  data.repos.set(web.id, null);
  await page.getByRole("button", { name: "Check again" }).click();
  const webCard = card(page, web.name);
  await expect(webCard).toContainText("Couldn’t verify this repository.");
  data.repos.set(web.id, { ...setup(web, []), missingCheckout: true });
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(webCard).toContainText("Repository folder missing.");
  await expect(webCard.getByRole("link", { name: "Open repo Setup" })).toHaveAttribute("href", repoPath(web));
  data.runs = [run(api, "done"), run(web, "failed")];
  await event(page);
  await expect(webCard.getByRole("button", { name: "Try again" })).toBeVisible();
  await page.getByRole("link", { name: "Continue with ready repositories" }).click();
  await expect(page).toHaveURL(origin + "/setup/deep-analysis");
  await expect.poll(() => data.offers).toContain(api.id);
  expect(data.offers).not.toContain(web.id);
  expect(data.learning).toEqual([]);
  await page.getByRole("link", { name: "Back", exact: true }).click();
  await expect(webCard.getByRole("button", { name: "Try again" })).toBeVisible();
});

test("Local scan points to paused work and keeps results with gaps available for review", async ({ page }) => {
  const data = await fixture(page, [run(api, "running")]);
  const repo = setup(api, [], "running");
  repo.steps = [{ ...repo.steps[0]!, kind: "graph-build", label: "Code map", state: "paused" }];
  data.repos.set(api.id, repo);
  await open(page, quick);
  await expect(page.getByRole("link", { name: "View jobs" })).toHaveAttribute("href", "/activity/jobs");
  await expect(page.getByRole("link", { name: /Continue/ })).toHaveCount(0);
  data.runs = [run(api, "doneWithGaps")];
  data.repos.set(api.id, setup(api, []));
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(heading(page)).toHaveText("Local scan completed with gaps");
  await expect(card(page, api.name)).toContainText("Two files were too large to map.");
  await expect(page.getByRole("link", { name: "Continue", exact: true })).toHaveAttribute("href", "/setup/deep-analysis");
  expect(data.offers).toEqual([]);
});

test("K1 waits for every scan, advances once, and keeps keyboard focus through a late question", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const data = await fixture(page, [run(api, "running"), run(web, "running")]);
  await open(page, quick);
  await expect(page.getByRole("navigation", { name: "Setup steps" })).toHaveCount(0);
  const liveTicks = await card(page, api.name).locator('[role="status"]').allTextContents();
  expect(liveTicks.join(" ")).not.toContain("62");
  const continueLink = page.getByRole("link", { name: "Continue", exact: true });
  await expect(continueLink).toHaveCount(0);
  await page.reload();
  await expect(card(page, api.name)).toContainText("Running");
  data.runs = [run(api, "done"), run(web, "running")];
  await event(page);
  await expect(card(page, api.name).getByRole("status").filter({ hasText: /^Done$/u })).toBeVisible();
  await expect(continueLink).toHaveCount(0);
  expect(data.offers).toEqual([]);
  const visits: string[] = [];
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) visits.push(frame.url()); });
  data.runs = [run(api, "done"), run(web, "done")];
  await event(page);
  await event(page);
  await expect(page).toHaveURL(origin + "/setup/deep-analysis");
  await expect.poll(() => new Set(data.offers).size).toBe(2);
  expect(data.learning).toEqual([]);
  expect(visits.filter(url => url.endsWith("/setup/deep-analysis"))).toHaveLength(1);
  await expect(page.getByRole("link", { name: "Back", exact: true })).toHaveAttribute("href", quick);
  await page.getByRole("link", { name: "Back", exact: true }).click();
  await expect(page).toHaveURL(origin + quick);
  await expect(continueLink).toHaveAttribute("href", "/setup/deep-analysis");
  await page.reload();
  await expect(heading(page)).toHaveText("Local scan complete");
  await tabTo(page, continueLink);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(origin + "/setup/deep-analysis");
  expect(data.learning).toEqual([]);
  await expect(page.locator('a[href="/setup/choose"]')).toHaveCount(0);
  expect(data.answers).toEqual([]);

  await open(page, repoPath(api));
  const radio = page.getByRole("radio", { name: "pnpm test:unit" });
  await expect(radio).toBeVisible();
  await tabTo(page, radio);
  await expect(radio).toHaveAccessibleDescription("From AGENTS.md");
  await page.keyboard.press("Space");
  data.repos.set(api.id, setup(api, [first, late], "running"));
  await event(page);
  await expect(page.getByRole("group", { name: late.question })).toBeVisible();
  await expect(radio).toBeFocused();
  await expect(radio).toBeChecked();
  const save = page.getByRole("button", { name: "Save answers" });
  await tabTo(page, save);
  await page.keyboard.press("Enter");
  await expect(page.getByText("acme/api · Saved.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Setup questions", exact: true })).toBeFocused();

  await open(page, repoPath(web));
  await expect(card(page, web.name)).toBeVisible();
  await expect(page.getByRole("region", { name: "Setup questions" })).toHaveCount(0);
  data.repos.set(web.id, setup(web, [late], "queued"));
  await event(page);
  await page.getByRole("radio", { name: /Yes, it is/ }).check();
  data.fail = web.id;
  await save.click();
  await expect(page.getByText(/acme\/web · Check its current answer/)).toBeVisible();
  expect(data.answers.map(request => request.repoId)).toEqual([api.id, web.id]);
  data.fail = "";
  await save.click();
  await expect(page.getByText("acme/web · Saved.")).toBeVisible();
  expect(data.answers.map(request => request.repoId)).toEqual([api.id, web.id, web.id]);
});

test("old question links return to dashboard setup and skipping is explicit", async ({ page }) => {
  const data = await fixture(page);
  await open(page, questions);
  await expect(page).toHaveURL(origin + "/setup");
  await open(page, repoPath(api));
  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(page.getByText("acme/api · Skipped.")).toBeVisible();
  expect(data.answers).toEqual([{ repoId: api.id, request: { action: "skipAll", questions: [{ id: first.id, revision }] } }]);
  await open(page, quick);
  await expect(heading(page)).toHaveText("Scanning repositories");
  await expect(page.getByRole("link", { name: /Continue/ })).toHaveCount(0);
});

test("M4 Done shows approval only when Codex is detected and needs it, and never calls a failed repo set up", async ({ page }) => {
  const data = await fixture(page, [run(api, "done"), run(web, "doneWithGaps")]);
  await open(page, ready);
  await expect(heading(page)).toHaveText("Your workspace is ready");
  await expect(page.getByRole("list", { name: "Setup results" }).getByText("In progress", { exact: true })).toBeVisible();
  await expect(page.getByText("Queued · Starts automatically")).toBeVisible();
  await expect(page.getByRole("note")).toContainText("Review hooks");
  data.detected = false;
  await event(page);
  await expect(page.getByRole("note")).toBeHidden();
  data.detected = true;
  await event(page);
  await page.getByRole("note").getByRole("button", { name: "Check again" }).click();
  await expect(page.getByRole("note")).toContainText("Approval is still missing in this Codex profile");
  data.codex = "approved";
  await page.getByRole("note").getByRole("button", { name: "Check again" }).click();
  await expect(page.getByRole("note")).toBeHidden();
  await expect(page.getByText("Codex hooks approved for this profile.")).toBeVisible();
  data.runs = [run(api, "done"), run(web, "failed")];
  await event(page);
  await expect(heading(page)).toHaveText("Some repositories need attention");
  await expect(page.getByRole("note")).toBeHidden();
  await page.getByRole("link", { name: "Open dashboard" }).click();
  await expect(page).toHaveURL(origin + "/");
});

test("Q2 opens a live repo Setup page, links to a preselected folder, and explains a missing folder", async ({ page }) => {
  const data = await fixture(page);
  await open(page, repoPath(api));
  await expect(card(page, api.name)).toContainText("4 of 5 done");
  await expect(page.getByRole("radio", { name: "pnpm test:unit" })).toBeVisible();
  data.runs = [run(api, "done"), run(web, "queued")];
  await event(page);
  await expect(card(page, api.name).getByRole("status").filter({ hasText: /^Done$/u })).toBeVisible();
  await open(page, repoPath(unstarted));
  await page.getByRole("link", { name: "Set up now" }).click();
  await expect(page.getByRole("checkbox", { name: /acme\/new/ })).toBeChecked();
  await open(page, repoPath(moved));
  await expect(page.getByText(/The repo folder is missing/)).toContainText(moved.checkouts[0]!.path);
  await expect(page.getByRole("link", { name: "Choose a folder" })).toHaveAttribute("href", "/setup/choose");
  await open(page, "/setup");
  await expect(page.getByRole("link", { name: "Add repo" })).toHaveAttribute("href", "/setup/choose");
});

for (const [width, theme] of [[1440, "light"], [1440, "dark"], [360, "light"]] as const) {
  test(`E1 K1 K3 D7 renders every setup screen locally in ${theme} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => localStorage.setItem("mex-hub-theme", "system"));
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    const data = await fixture(page, [run(api, "running"), run(web, "running")]);
    await page.context().route(url => url.origin !== origin, route => route.abort("internetdisconnected"));
    for (const path of [quick, ready, repoPath(api)]) {
      data.runs = [run(api, path === ready ? "done" : "running"), run(web, "running")];
      await open(page, path);
      if (path === quick || path === repoPath(api)) await expect(card(page, api.name)).toBeVisible();
      if (path === repoPath(api)) {
        await page.getByRole("radio", { name: "pnpm test:unit" }).check();
        await expect(page.getByRole("button", { name: "Save answers" })).toBeEnabled();
      }
      if (path === ready) await expect(page.getByRole("note")).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await scan(page);
      await shot(page, screenName[path] + "-" + width + "-" + theme);
    }
    expect(data.external).toEqual([]);
    await open(page, quick);
    const toggle = page.getByRole("button", { name: /Theme: System/ });
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.keyboard.press("Enter");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.setViewportSize({ width: 720, height: 900 });
    await page.evaluate(() => { document.body.style.zoom = "2"; });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(720);
  });
}

test("shows repo names in the bundled interface font", async ({ page }) => {
  await fixture(page, [run(api, "running")]);
  await open(page, quick);
  await expect(card(page, api.name).getByRole("heading")).toHaveCSS("font-family", /^"?Inter"?/u);
});

test("captures the local scan states and the completion and repo recovery screens", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const data = await fixture(page);
  await open(page, quick);
  for (const [state, label] of [
    ["queued", "Queued"], ["running", "Running"], ["waiting", "Waiting"],
    ["needsYou", "Needs attention"], ["done", "Done"], ["doneWithGaps", "Done with gaps"], ["failed", "Failed"],
  ] as const) {
    data.runs = [run(api, "running"), run(web, state)];
    await event(page);
    await expect(card(page, web.name).getByRole("status").filter({ hasText: new RegExp("^" + label) })).toBeVisible();
    await shot(page, "quick-" + state + "-1440-light");
  }
  data.runs = [run(api, "done"), run(web, "waiting")];
  data.runs[1]!.problem = { message: "mex is busy, retrying…", actions: [] };
  await event(page);
  await expect(card(page, web.name)).toContainText("mex is busy, retrying…");
  await shot(page, "quick-busy-1440-light");
  data.runs = [run(api, "done"), run(web, "failed")];
  await open(page, ready);
  await expect(heading(page)).toHaveText("Some repositories need attention");
  await shot(page, "ready-failed-1440-light");
  data.codex = "approved";
  data.repos.set(api.id, setup(api, []));
  data.repos.set(web.id, setup(web, []));
  data.runs = [run(api, "done"), run(web, "done")];
  await event(page);
  await expect(page.getByRole("list", { name: "Setup results" }).getByText("Not started")).toHaveCount(2);
  await expect(page.getByRole("note")).toBeHidden();
  await shot(page, "ready-not-started-1440-light");
  for (const [repo, suffix, title] of [[unstarted, "not-started", /Setup hasn't run/], [moved, "missing", /The repo folder is missing/]] as const) {
    await open(page, repoPath(repo));
    await expect(page.getByText(title)).toBeVisible();
    await shot(page, "setup-page-" + suffix + "-1440-light");
  }
  data.runs = [];
  for (const path of [quick, ready]) {
    await open(page, path);
    await expect(page.getByText("No setup is in progress.")).toBeVisible();
    await shot(page, screenName[path] + "-empty-1440-light");
  }
});
