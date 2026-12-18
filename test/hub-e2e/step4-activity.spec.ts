import { AxeBuilder } from "@axe-core/playwright";
import {
  MachineAgentSessionDetailSchema, MachineAgentSessionPauseRequestSchema, MachineAgentSessionSchema, MachineAgentSessionsSchema,
  MachineChangeEventSchema, MachineDeepRunSchema, MachineHomeSchema, MachineJobsSchema, MachineProblemSchema,
  MachineProjectsSchema, MachineReviewCountsSchema, MachineSessionSchema, MachineSetupSnapshotSchema, MachineUsageSchema,
  type MachineAgentSession, type MachineAgentSessionStep, type MachineUsage,
} from "@mex/hub-contracts/machine";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";

const root = fileURLToPath(new URL("../../packages/hub-web/", import.meta.url));
const screenshots = fileURLToPath(new URL("../../test-results/step4/", import.meta.url));
const csrf = "activity-browser-test";
const now = Date.parse("2026-12-12T14:16:00Z");
const day = 86_400_000;
const stamp = (time: number) => new Date(time).toISOString();
const setUpAt = "2026-12-03T09:00:00.000Z";
const sessionsPath = "/activity/sessions";
const usagePath = "/activity/usage";
const activeId = "running:one/checkout";
const activePath = sessionsPath + "/" + encodeURIComponent(activeId);
const projects = MachineProjectsSchema.parse({ projects: ["web", "api"].map((name, index) => ({
  id: "g-" + String(index + 1).repeat(24), name: "acme/" + name, kind: "git", provisional: null, shared: false,
  checkouts: [{ path: "/work/acme/" + name, exists: true, state: "on", offUntil: null }],
})) }).projects;
const [web, api] = projects;
const claude = { id: "claude-code", name: "Claude Code" };
const codex = { id: "codex", name: "Codex" };
const cursor = { id: "cursor", name: "Cursor" };

function session(id: string, branch: string, at: string, options?: Partial<MachineAgentSession>): MachineAgentSession {
  return { id, branch, repoId: web.id, agent: claude, checkout: web.checkouts[0].path,
    startedAt: at, lastSeenAt: at, running: false, paused: false, gave: 0, heldBack: 0, problems: 0, ...options };
}

function step(id: string, at: string, moment: MachineAgentSessionStep["moment"], options?: Partial<MachineAgentSessionStep>) {
  return { id, at, moment, given: [], heldBack: [], ...options };
}

function sample() {
  const sessions = [
    session(activeId, "fix/login-redirect", "2026-12-12T14:02:00Z", {
      lastSeenAt: stamp(now), running: true, gave: 12, heldBack: 1, problems: 1,
    }),
    session("codex-work", "main", "2026-12-12T11:40:00Z", { agent: codex, agentHome: "/config/codex-work", gave: 7 }),
    session("claude-rate", "feat/rate-limits", "2026-12-11T18:05:00Z", {
      gave: 21, heldBack: 2, repoId: api.id, checkout: api.checkouts[0].path,
    }),
    session("claude-rate-2", "feat/rate-limits", "2026-12-11T10:12:00Z", { gave: 16 }),
    session("codex-personal", "chore/deps", "2026-12-07T16:30:00Z", { agent: codex, agentHome: "/config/codex-personal", gave: 4 }),
    session("claude-previous", "main", "2026-12-07T09:51:00Z", { gave: 9, heldBack: 1 }),
  ];
  const steps = [
    step("brief", "2026-12-12T14:02:00Z", "start", { given: [{ id: "mx_naming01", title: "Use the repo’s public names." }] }),
    step("read", "2026-12-12T14:04:00Z", "read", {
      files: ["src/routes/auth.ts"],
      given: [{ id: "mx_schema01", title: "Validate request bodies with the schemas" }, { id: "mx_logging1", title: "Log with src/lib/log.ts" }],
    }),
    step("edit", "2026-12-12T14:09:00Z", "edit", {
      files: ["src/server.ts"], given: [{ id: "mx_errors01", title: "Use the public error format" }],
      heldBack: [{ id: "mx_port001", title: "The API listens on port 3000", reason: "The code now says 4000." }],
    }),
    step("timeout", "2026-12-12T14:11:00Z", "other", {
      problem: { code: "timeout", meaning: "One step ran out of time, so mex skipped it.", action: "Run mex doctor if this keeps happening." },
    }),
    step("send-back", stamp(now), "finish", {
      sentBack: [{ id: "mx_tests01", title: "Run pnpm test:unit", reason: "The agent changed code that has tests.", outcome: "followed" }],
    }),
  ];
  const usage: MachineUsage = {
    asOf: stamp(now), limitPercent: 3, percent: 1.2, estimated: false, speed: { usualMs: 4, slowMs: 40 },
    weeks: ["2026-11-13", "2026-11-20", "2026-11-27", "2026-12-04"].map((from, i) => ({
      from, percent: [0.6, 1.4, 1.9, 0.9][i],
    })),
    jobs: [
      { id: "deep", label: "Deep analysis · acme/web", repoId: web.id, jobId: "deep-web", running: true, agents: [claude], percent: 0.6 },
      { id: "checks", label: "Checks before your agent finishes", agents: [claude, codex], percent: 0.4 },
      { id: "weekly", label: "Weekly refresh · acme/api", repoId: api.id, agents: [claude], percent: 0.2 },
    ],
  };
  return {
    sessions, steps: new Map([[activeId, steps]]), usage,
    blocked: new Map<string, string>(), partial: new Set<string>(),
    reads: [] as Array<{ resource: string; params: Record<string, string>; rows?: number }>,
    writes: [] as Array<{ id: string; paused: boolean; key: string }>,
    errors: [] as unknown[], pauseGate: undefined as ReturnType<typeof gate> | undefined,
    listGate: undefined as ReturnType<typeof gate> | undefined,
  };
}

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { waiting, release };
}

let data: ReturnType<typeof sample>;
let dev: ViteDevServer;
let cache: string;
let origin: string;
const streams = new Set<ServerResponse>();

function send<T>(response: ServerResponse, schema: { parse(value: unknown): T }, value: unknown, status = 200) {
  const json = JSON.stringify(schema.parse(value));
  response.writeHead(status, { "content-type": "application/json" });
  response.end(json);
}

function notify(...topics: ReturnType<typeof MachineChangeEventSchema.parse>["topics"]) {
  const event = MachineChangeEventSchema.parse({ topics });
  for (const stream of streams) stream.write("event: change\ndata: " + JSON.stringify(event) + "\n\n");
}

async function serve(request: IncomingMessage, response: ServerResponse) {
  const url = new URL(request.url!, origin);
  const params = Object.fromEntries(url.searchParams);
  const resource = url.pathname.slice("/api/v1".length);
  if (resource === "/events") {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    streams.add(response);
    response.on("close", () => streams.delete(response));
    response.write("event: heartbeat\ndata: {}\n\n");
    return;
  }
  if (resource === "/session") return send(response, MachineSessionSchema, {
    csrfToken: csrf, expiresAt: "2031-01-01T00:00:00Z", version: "0.9.0-beta.2.1", mode: "background",
  });
  if (resource === "/session/heartbeat") { response.writeHead(204).end(); return; }
  if (resource === "/projects") return send(response, MachineProjectsSchema, { projects });
  if (resource === "/review") return send(response, MachineReviewCountsSchema, { total: 0, byRepo: {} });
  if (resource === "/jobs") return send(response, MachineJobsSchema, []);
  if (resource === "/setup") return send(response, MachineSetupSnapshotSchema, { repo: null });
  if (/^\/repos\/[^/]+\/deep-analysis$/u.test(resource)) return send(response, MachineDeepRunSchema, { run: null });
  if (resource === "/home") return send(response, MachineHomeSchema, {
    generatedAt: stamp(now), week: { percent: null, capPercent: 3 }, agents: [], byRepo: {}, needs: [], needsCount: {}, knowledge: {}, sessions: [],
    activity: Array.from({ length: 7 }, (_, index) => ({
      day: stamp(now - index * day).slice(0, 10), sessions: 0, gave: 0, heldBack: 0, replaced: 0,
    })),
  });
  if (resource === "/sessions") {
    expect(Object.keys(params).every(key => ["repo", "agent", "days", "limit", "before"].includes(key))).toBe(true);
    expect(params.days).toMatch(/^(7|30)$/u);
    expect(params.limit).toBe("30");
    const eligible = data.sessions.filter(row => (!params.repo || params.repo === row.repoId)
      && (!params.agent || params.agent === row.agent.id) && Date.parse(row.lastSeenAt) >= now - Number(params.days) * day);
    const offset = params.before ? Number(params.before.split("~")[1]) : 0;
    const sessions = eligible.slice(offset, offset + 30);
    data.reads.push({ resource, params, rows: sessions.length });
    await data.listGate?.waiting;
    return send(response, MachineAgentSessionsSchema, {
      sessions, setUpAt, next: eligible.length > offset + sessions.length ? stamp(now) + "~" + (offset + sessions.length) : undefined,
    });
  }
  if (resource === "/usage") {
    expect(Object.keys(params).every(key => key === "repo")).toBe(true);
    data.reads.push({ resource, params });
    const usage = data.usage;
    return send(response, MachineUsageSchema, params.repo ? {
      ...usage, percent: usage.percent === null ? null : 0.6, jobs: usage.jobs.filter(job => job.repoId === params.repo),
    } : usage);
  }
  const match = /^\/sessions\/([^/]+)(\/pause)?$/u.exec(resource);
  if (match) {
    const id = decodeURIComponent(match[1]);
    const session = data.sessions.find(row => row.id === id);
    if (session && match[2]) {
      expect(request.method).toBe("POST");
      expect(request.headers.origin).toBe(origin);
      expect(request.headers["x-mex-csrf"]).toBe(csrf);
      const key = request.headers["idempotency-key"];
      expect(key).toMatch(/^[a-f0-9-]{36}$/u);
      expect((session.running || session.paused) && !data.blocked.has(id)).toBe(true);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { paused } = MachineAgentSessionPauseRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString()));
      data.writes.push({ id, paused, key: String(key) });
      await data.pauseGate?.waiting;
      session.paused = paused;
      notify("sessions");
      return send(response, MachineAgentSessionSchema, session);
    }
    if (session) {
      expect(Object.keys(params).every(key => key === "before")).toBe(true);
      const eligible = (data.steps.get(id) ?? []).filter(step => !params.before || Date.parse(step.at) < Date.parse(params.before));
      const steps = eligible.slice(-50);
      data.reads.push({ resource, params, rows: steps.length });
      return send(response, MachineAgentSessionDetailSchema, {
        session, steps, next: eligible.length > steps.length ? steps[0].at : undefined, partial: data.partial.has(id),
        pauseBlocked: data.blocked.get(id) ?? (session.running || session.paused ? undefined : "This session has ended."),
      });
    }
  }
  return send(response, MachineProblemSchema, {
    code: "INVALID_REQUEST", title: "Not found", detail: "Open Activity again.", status: 404, requestId: "test",
  }, 404);
}

test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "mex-step4-activity-"));
  dev = await createServer({
    root, cacheDir: cache, server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null, hmr: false },
    plugins: [{
      name: "test-activity-api",
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          if (!request.url?.startsWith("/api/v1/")) return next();
          void serve(request, response).catch(error => {
            data.errors.push(error);
            if (!response.headersSent) response.writeHead(500);
            response.end();
          });
        });
      },
    }],
  });
  await dev.listen();
  origin = `http://127.0.0.1:${(dev.httpServer!.address() as AddressInfo).port}`;
});

test.beforeEach(async ({ page }) => {
  data = sample();
  await page.clock.setFixedTime(now);
});

test.afterEach(() => {
  data.pauseGate?.release();
  data.listGate?.release();
  for (const stream of streams) stream.end();
  streams.clear();
  expect(data.errors).toEqual([]);
});

test.afterAll(async () => {
  try { await dev?.close(); }
  finally { if (cache) rmSync(cache, { recursive: true, force: true }); }
});

const open = (page: Page, path: string) => page.goto(origin + path);
const scoped = (repo: typeof web, path: string) => "/repos/" + repo.id + path;
const tabBar = (page: Page) => page.getByRole("navigation", { name: "Activity", exact: true });
const table = (page: Page) => page.getByRole("table", { name: "Sessions", exact: true });
const selected = (page: Page) => page.getByRole("complementary", { name: "Selected session" });
const detailHeading = (page: Page) => selected(page).getByRole("heading");
const pause = (page: Page) => page.getByRole("button", { name: "Pause mex for this session" });
const resume = (page: Page) => page.getByRole("button", { name: "Resume mex for this session" });

async function tabTo(page: Page, target: Locator) {
  for (let index = 0; index < 30; index++) {
    if (await target.evaluate(node => node === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}

async function shot(page: Page, name: string) {
  if (process.env.MEX_STEP4_SCREENSHOTS !== "1") return;
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.screenshot({ path: join(screenshots, name + ".png"), fullPage: true, animations: "disabled", caret: "hide" });
}

async function scan(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target) }))).toEqual([]);
}

test("F1 pages a large session list without leaving the current row or load button", async ({ page }) => {
  data.sessions.push(...Array.from({ length: 10_000 }, (_, index) => session("bulk:" + index, "branch-" + index,
    stamp(now - day - index * 1000), { gave: index === 0 ? 100_000 : 2 })));
  await open(page, sessionsPath);
  await expect(table(page).getByRole("row")).toHaveCount(31);
  const reads = () => data.reads.filter(read => read.resource === "/sessions");
  expect(reads().every(read => !read.params.before && read.rows === 30)).toBe(true);
  await expect(table(page).getByRole("cell", { name: "100,000", exact: true })).toBeVisible();
  const more = page.getByRole("button", { name: "Load more sessions" });
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(table(page).getByRole("row")).toHaveCount(61);
  expect(reads().filter(read => read.params.before).map(read => read.params.before)).toContain(stamp(now) + "~30");
  await expect(more).toBeFocused();
  const first = table(page).getByRole("link", { name: /fix\/login-redirect/u });
  await first.click();
  await expect(detailHeading(page)).toBeFocused();
  await selected(page).getByRole("link", { name: "Back to sessions" }).click();
  await expect(first).toBeFocused();
  await expect(table(page).getByRole("row")).toHaveCount(61);
});

test("F2 loads older steps on demand and expands size without opening replaced output", async ({ page }) => {
  const bulk = Array.from({ length: 220 }, (_, index) => step("bulk-" + index, stamp(now - (221 - index) * 1000), "read", {
    files: ["src/step-" + index + ".ts"],
  }));
  bulk[219].shortened = { bytes: 640_000 };
  data.steps.set(activeId, bulk);
  data.partial.add(activeId);
  await open(page, activePath);
  const timeline = page.getByRole("list", { name: "Session steps" });
  await expect(timeline.getByRole("listitem")).toHaveCount(50);
  await expect(selected(page)).toContainText("Some older steps aren’t shown.");
  const more = page.getByRole("button", { name: "Load earlier steps" });
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(timeline.getByRole("listitem")).toHaveCount(100);
  await expect(timeline.getByRole("listitem").first()).toContainText("src/step-120.ts");
  await expect(more).toBeFocused();
  const reads = data.reads.filter(read => read.resource.startsWith("/sessions/"));
  expect(reads.every(read => read.rows === 50)).toBe(true);
  expect(reads.some(read => read.params.before === bulk[170].at)).toBe(true);
  const summary = page.getByText("mex shortened the output (640,000 bytes)", { exact: true });
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(summary).toBeFocused();
  await expect(page.getByText("Original size: 640,000 bytes.")).toBeVisible();
  expect(data.reads.some(read => read.resource.includes("output"))).toBe(false);
});

test("G5 G6 pauses once on double activation and keeps two tabs in agreement", async ({ page, context }) => {
  const other = await context.newPage();
  await other.clock.setFixedTime(now);
  await Promise.all([open(page, activePath), open(other, activePath)]);
  await expect(pause(page)).toBeVisible();
  await expect(pause(other)).toBeVisible();
  await expect.poll(() => streams.size).toBe(2);
  const pending = data.pauseGate = gate();
  await pause(page).focus();
  await pause(page).evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(pause(page)).toBeDisabled();
  await expect(pause(page)).toHaveAccessibleDescription("Saving the change…");
  await expect.poll(() => data.writes.length).toBe(1);
  pending.release();
  await expect(resume(page)).toBeFocused();
  await expect(resume(other)).toBeVisible();
  await expect(selected(other)).toContainText("mex paused");
  expect(data.writes[0]).toMatchObject({ id: activeId, paused: true });
  await resume(other).click();
  await expect(pause(page)).toBeVisible();
  await expect(pause(other)).toBeFocused();
  expect(data.writes.map(write => write.paused)).toEqual([true, false]);
});

test("M3 M7 distinguishes empty and filtered lists and explains disabled pause", async ({ page }) => {
  data.sessions = [];
  await open(page, scoped(web, sessionsPath));
  await expect(page.getByText("No recorded sessions in the last 30 days.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Check agent connections" })).toHaveAttribute("href", "/settings/agents");
  await page.getByRole("combobox", { name: "Agent", exact: true }).selectOption("codex");
  await expect(page.getByText("No sessions match these filters. Try another agent or time range.")).toBeVisible();
  data.sessions = sample().sessions;
  data.blocked.set(activeId, "mex is off here. Turn it on in Settings for this repo.");
  await open(page, scoped(web, activePath));
  await expect(pause(page)).toBeDisabled();
  await expect(pause(page)).toHaveAccessibleDescription(data.blocked.get(activeId)!);
  await pause(page).evaluate((button: HTMLButtonElement) => button.click());
  expect(data.writes).toEqual([]);
  await open(page, scoped(web, sessionsPath + "/codex-work"));
  await expect(detailHeading(page)).toHaveText("Codex · not active");
  await expect(selected(page).getByRole("button", { name: /mex for this session/u })).toHaveCount(0);
  data.sessions = [session("older", "older-run", stamp(now - 20 * day), { agent: codex })];
  await open(page, scoped(web, sessionsPath));
  await expect(page.getByText("No sessions in the last 7 days. Earlier sessions are available.")).toBeVisible();
  await page.getByRole("button", { name: "Show the last 30 days" }).click();
  await expect(page.getByRole("combobox", { name: "When", exact: true })).toHaveValue("30");
  await expect(table(page)).toContainText("older-run");
});

test("M5 K1 keeps the last good activity and keyboard focus during a quiet live refresh", async ({ page }) => {
  await open(page, activePath);
  await expect(pause(page)).toBeVisible();
  await expect.poll(() => streams.size).toBe(1);
  const before = await page.locator('[role="status"], [aria-live]').allTextContents();
  const waiting = data.listGate = gate();
  await pause(page).focus();
  data.sessions[0].gave = 14;
  data.steps.get(activeId)!.push(step("new-step", stamp(now + 1000), "read", { files: ["src/new.ts"] }));
  notify("sessions");
  await expect(table(page).getByRole("cell", { name: "12", exact: true })).toBeVisible();
  await expect(page.getByText("src/new.ts")).toBeVisible();
  await expect(pause(page)).toBeFocused();
  waiting.release();
  await expect(table(page).getByRole("cell", { name: "14", exact: true })).toBeVisible();
  await expect(pause(page)).toBeFocused();
  expect(await page.locator('[role="status"], [aria-live]').allTextContents()).toEqual(before);
});

test("O1 O2 filters by agent, time and repo and shows each recorded settings home", async ({ page }) => {
  data.sessions.push(session("cursor", "other-agent", stamp(now - 6 * day), { agent: cursor }),
    session("older", "older-run", stamp(now - 20 * day), { agent: codex }));
  await open(page, "/activity");
  await expect(page).toHaveURL(origin + sessionsPath);
  await expect(table(page).getByText("acme/api")).toBeVisible();
  const agents = page.getByRole("combobox", { name: "Agent", exact: true });
  await agents.selectOption("cursor");
  await expect(table(page).getByRole("row")).toHaveCount(2);
  await expect(table(page)).toContainText("other-agent");
  await agents.selectOption("codex");
  await expect(table(page).getByRole("row")).toHaveCount(3);
  await page.getByLabel("When").selectOption("30");
  await expect(table(page)).toContainText("older-run");
  await table(page).getByRole("link", { name: /chore\/deps/u }).click();
  await expect(selected(page)).toContainText("/config/codex-personal");
  await expect(selected(page)).not.toContainText("/config/codex-work");
  await table(page).getByRole("link", { name: /Codex session.* · main ·/u }).click();
  await expect(selected(page)).toContainText("/config/codex-work");
  await expect(selected(page)).not.toContainText("/config/codex-personal");
  await open(page, scoped(api, sessionsPath));
  await expect(table(page).getByRole("row")).toHaveCount(2);
  await expect(table(page)).not.toContainText("acme/api");
  await expect(selected(page)).toHaveCount(0);
  await open(page, scoped(api, activePath));
  await expect(selected(page)).toContainText("This session belongs to another repo.");
  await expect(pause(page)).toHaveCount(0);
  await open(page, activePath);
  await expect(selected(page)).toContainText("running now");
  await expect(selected(page)).not.toContainText("Agent settings");
  await tabBar(page).getByRole("link", { name: "Usage" }).click();
  const jobs = page.getByRole("table", { name: "By job, last 4 weeks" });
  await expect(jobs).toContainText("Claude Code, Codex");
  await open(page, scoped(web, usagePath));
  await expect(jobs).toContainText("Deep analysis · acme/web");
  await expect(jobs).not.toContainText("acme/api");
  expect(data.reads.filter(read => read.resource === "/usage").map(read => read.params.repo)).toContain(web.id);
});

test("preserves scoped Activity tabs, old Jobs links and the Deep analysis route", async ({ page }) => {
  await open(page, scoped(web, "/jobs") + "#job-deep-web");
  await expect(page).toHaveURL(origin + scoped(web, "/activity/jobs") + "#job-deep-web");
  await expect(tabBar(page).getByRole("link", { name: "Jobs" })).toHaveAttribute("aria-current", "page");
  await open(page, scoped(web, "/activity/deep-analysis"));
  await expect(tabBar(page).getByRole("link")).toHaveText(["Sessions", "Jobs", "Usage"]);
  await tabBar(page).getByRole("link", { name: "Sessions" }).click();
  await expect(page).toHaveURL(origin + scoped(web, sessionsPath));
  await tabBar(page).getByRole("link", { name: "Usage" }).click();
  await expect(page).toHaveURL(origin + scoped(web, usagePath));
  await expect(page.getByRole("link", { name: "Change the limit" })).toHaveAttribute("href", "/settings/general#ai-use");
});

test("K1 K2 K4 opens sessions and plain step details with keyboard only", async ({ page }) => {
  await open(page, sessionsPath);
  const agent = page.getByRole("combobox", { name: "Agent", exact: true });
  await tabTo(page, agent);
  await expect(agent).toHaveValue("");
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("When")).toBeFocused();
  await page.keyboard.press("Tab");
  const first = table(page).getByRole("link", { name: /fix\/login-redirect/u });
  await expect(first).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(detailHeading(page)).toBeFocused();
  await expect(selected(page)).toContainText("Agent opened src/routes/auth.ts. Gave 2 rules.");
  await expect(selected(page)).toContainText("The code now says 4000.");
  await expect(selected(page)).toContainText("Your agent kept working.");
  await expect(selected(page)).toContainText("The agent did what mex asked.");
  const item = selected(page).getByRole("link", { name: "Validate request bodies with the schemas" });
  await expect(item).toHaveAttribute("href", scoped(web, "/knowledge/items?q=Validate+request+bodies+with+the+schemas"));
  const explanation = page.getByText("What this means", { exact: true });
  await tabTo(page, explanation);
  await page.keyboard.press("Enter");
  await expect(selected(page)).toContainText("Run mex doctor if this keeps happening.");
  await expect(page.getByText("timeout", { exact: true })).toBeVisible();
  await expect(explanation).toBeFocused();
  expect(await page.getByRole("main").innerText()).not.toMatch(/\b(?:Hub|lease|verdict|receipt|daemon|lane)\b/u);
});

for (const [width, theme] of [[1440, "light"], [1440, "dark"], [360, "light"], [360, "dark"]] as const) {
  test(`K1 K2 K3 K4 Activity layouts pass axe in ${theme} at ${width}px`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width, height: 1000 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.addInitScript(() => localStorage.setItem("mex-hub-theme", "system"));
    const external: string[] = [];
    page.on("request", request => { if (new URL(request.url()).origin !== origin) external.push(request.url()); });
    await page.context().route(url => url.origin !== origin, route => route.abort("internetdisconnected"));
    const capture = async (name: string) => {
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await shot(page, name + "-" + width + "-" + theme);
    };
    await open(page, sessionsPath);
    await expect(table(page)).toBeVisible();
    await scan(page);
    await capture("sessions-list");
    await open(page, activePath);
    await expect(pause(page)).toBeVisible();
    if (width === 360) {
      // On a phone an open session takes the place of the list until Back.
      await expect(table(page)).toBeHidden();
    }
    await scan(page);
    await capture("sessions-open");
    await page.getByText("What this means", { exact: true }).click();
    await capture("sessions-problem");
    await pause(page).click();
    await expect(resume(page)).toBeFocused();
    await capture("sessions-paused");
    data.sessions = [];
    await open(page, scoped(web, sessionsPath));
    await expect(page.getByText("No recorded sessions in the last 30 days.")).toBeVisible();
    await capture("sessions-empty");

    await open(page, usagePath);
    const showTable = page.getByRole("button", { name: "Show as table" });
    await expect(showTable).toBeVisible();
    await expect(page.getByRole("heading", { name: "Automatic work · 3% limit across all repos" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Speed" })).toBeVisible();
    await expect(page.getByText("(running)", { exact: true })).toBeVisible();
    await scan(page);
    await capture("usage-chart");
    await tabTo(page, showTable);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Show chart" })).toBeFocused();
    await expect(page.getByRole("table", { name: "Weekly share of your agents’ use" }).getByRole("row")).toHaveCount(5);
    await scan(page);
    await capture("usage-table");

    data.usage = { ...data.usage, percent: null, speed: undefined, jobs: [],
      weeks: data.usage.weeks.map(week => ({ ...week, percent: null })) };
    await open(page, usagePath);
    await expect(page.getByText(/couldn’t read your agents’ own usage/u)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Speed" })).toHaveCount(0);
    await expect(showTable).toHaveCount(0);
    await capture("usage-unknown");

    data.usage = { ...sample().usage, estimated: true };
    notify("usage");
    await expect(page.getByText(/These shares are approximate/u)).toBeVisible();
    expect(await page.getByRole("main").innerText()).not.toMatch(/\b(?:tokens?|price|savings?|Hub|lease|verdict|receipt|daemon|lane)\b|\$/u);
    expect(external).toEqual([]);

    await page.setViewportSize({ width: 720, height: 900 });
    await page.evaluate(() => { document.body.style.zoom = "2"; });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(720);
    data.sessions = sample().sessions;
    await open(page, activePath);
    await expect(pause(page)).toBeVisible();
    await page.evaluate(() => { document.body.style.zoom = "2"; });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(720);
    await page.getByRole("button", { name: "Open menu" }).click();
    const themeToggle = page.getByRole("button", { name: /Theme: System/u });
    await themeToggle.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.keyboard.press("Enter");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  });
}
