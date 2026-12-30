import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setCheckoutEnabled } from "../../controls/index.js";
import { recordedModelSpend } from "../../model-runner/consent.js";
import { openRecord } from "../../record/index.js";
import { enqueueJob, ownerId, registerJobKind, runOneBatch, type JobRow } from "../../record/jobs.js";
import { ForgeClient } from "../forge.js";
import { PinnedTree } from "../git.js";
import { planHarvest } from "../harvest/index.js";
import type { HarvestPlan } from "../harvest/types.js";
import { createLearnKind } from "../job.js";
import { LEARN_KIND, Plan, reviewWindow } from "../plan.js";
import { initialState } from "../pipeline.js";
import { saveWeeklySchedule, WEEKLY_KIND } from "../weekly-schedule.js";

const REAPPROVE = "This run needs approval again. Run mex learn to start it again.";
const WEEKLY_RESTART = "This run can't continue. Run mex learn to start it again.";
const githubOrigin = { host: "github.com" as const, slug: "example/memory" };
const gitlabOrigin = { host: "gitlab.com" as const, slug: "example/memory" };
const zWindow = { since: "2026-01-01T00:00:00Z", until: "2026-11-01T00:00:00Z" };

let root: string, projectId: string, base: string;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-learn-window-")));
  root = join(base, "repo");
  mkdirSync(root);
  vi.stubEnv("MEX_HOME", base);
  vi.stubEnv("MEX_OFF", "");
  vi.stubEnv("MEX_BACKGROUND", "0");
  vi.stubEnv("GH_TOKEN", "forge-fixture");
  vi.stubEnv("GITLAB_TOKEN", "forge-fixture");
  vi.stubEnv("MEX_HOOK_BINARY", process.execPath);
  git("init", "-qb", "main");
  writeFileSync(join(root, "CONTRIBUTING.md"), "# Development\n");
  git("add", "CONTRIBUTING.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Add guide");
  const writer = openRecord({ isNetwork: () => false, projectPath: root });
  try {
    const checkout = setCheckoutEnabled(writer, root, true);
    root = checkout.path;
    projectId = checkout.project_id;
  } finally { writer.close(); }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  registerJobKind(createLearnKind());
  registerJobKind(createLearnKind({}, true));
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  base = "";
});

async function plannedHarvest(source: typeof githubOrigin | typeof gitlabOrigin, window = zWindow, mode: HarvestPlan["mode"] = "backfill") {
  const head = git("rev-parse", "HEAD").trim();
  const tree = await PinnedTree.open(root, head);
  if (!tree) throw new Error("The fixture revision could not be opened.");
  const harvest = await planHarvest({
    checkout: root, head, defaultHead: head, source, agent: "codex", ...window, requestBudget: 0,
    ...(mode === "weekly" ? { mode, issues: false, recentDecisions: true } : { budget: "unlimited" }),
  }, { tree });
  return { head, harvest };
}

function learningPlan(harvest: HarvestPlan, extra: Record<string, unknown> = {}) {
  const origin = harvest.source.host === "gitlab.com" ? gitlabOrigin : githubOrigin;
  return Plan.parse({
    checkout: root, head: harvest.head, origin, source: harvest.source, visibility: "public",
    agent: "codex", setup: "mixed", since: harvest.since, until: harvest.until,
    preferred: [], pulls: [], docs: [], gaps: [], estimate: 100, ceiling: 150, harvest, ...extra,
  });
}

async function runQuoted(plan: ReturnType<typeof Plan.parse>, checkpoint: unknown, options: {
  weekly?: boolean; fetch?: typeof globalThis.fetch;
} = {}) {
  const writer = openRecord();
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const fetch = options.fetch ?? vi.fn(async () => { throw new Error("Unexpected forge request"); });
  const open = vi.spyOn(PinnedTree, "open");
  vi.stubGlobal("fetch", fetch);
  registerJobKind(createLearnKind({
    model, client: async current => new ForgeClient(current.origin, current.origin.host === "gitlab.com" ? undefined : "forge-fixture", fetch, 0),
  }, !!options.weekly));
  try {
    const due = Date.now() - 1;
    const weeklyParams = {
      checkout: plan.checkout, origin: plan.origin, source: plan.source, visibility: plan.visibility,
      agent: plan.agent, setup: plan.setup, preferred: plan.preferred, head: plan.head, since: plan.since, due,
    };
    const { job } = enqueueJob(writer, {
      kind: options.weekly ? WEEKLY_KIND : LEARN_KIND, projectId, params: options.weekly ? weeklyParams : plan,
    });
    if (options.weekly) saveWeeklySchedule(writer, projectId, weeklyParams);
    writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify(checkpoint), job.id);
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    const row = writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(job.id) as unknown as JobRow;
    const summary = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary?: string } | undefined;
    return { writer, job: row, summary: summary?.summary ?? "", model, fetch, open, close: () => writer.close() };
  } catch (error) {
    writer.close();
    throw error;
  }
}

function githubMetadata(): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "https://api.github.com/repos/example/memory") {
      return Response.json({ full_name: "example/memory", private: false });
    }
    throw new Error(`Unexpected forge request ${url}`);
  }) as unknown as typeof fetch;
}

function gitlabMetadata(): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.origin === "https://gitlab.com" && decodeURIComponent(url.pathname.replace(/^\/api\/v4\/projects\//u, "")) === gitlabOrigin.slug) {
      return Response.json({ path_with_namespace: gitlabOrigin.slug, visibility: "public" });
    }
    throw new Error(`Unexpected forge request ${url.pathname}`);
  }) as unknown as typeof fetch;
}

it("continues a local GitHub quote whose Z window matches harvest's normalized times", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const { harvest } = await plannedHarvest(githubOrigin);
  expect(harvest.since).toBe("2026-01-01T00:00:00.000Z");
  expect(harvest.until).toBe("2026-11-01T00:00:00.000Z");
  const plan = learningPlan(harvest, { ...zWindow, harvest });
  expect(plan.since).toBe(zWindow.since);
  expect(plan.harvest?.since).toBe(harvest.since);
  const ran = await runQuoted(plan, { gaps: [], v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 } }, { fetch: githubMetadata() });
  try {
    expect(ran.summary).not.toContain(REAPPROVE);
    expect(ran.open).toHaveBeenCalled();
    expect(ran.model).not.toHaveBeenCalled();
    expect(recordedModelSpend(ran.writer, ran.job.id)).toBe(0);
  } finally { ran.close(); }
});

it("continues a public GitLab local-only quote whose Z window matches harvest's normalized times", async () => {
  git("remote", "add", "origin", "https://gitlab.com/example/memory.git");
  const { harvest } = await plannedHarvest(gitlabOrigin);
  expect(harvest.since).toBe("2026-01-01T00:00:00.000Z");
  const plan = learningPlan(harvest, { origin: gitlabOrigin, source: gitlabOrigin, ...zWindow, harvest });
  const ran = await runQuoted(plan, { gaps: [], v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 } }, { fetch: gitlabMetadata() });
  try {
    expect(ran.summary).not.toContain(REAPPROVE);
    expect(ran.open).toHaveBeenCalled();
    expect(ran.model).not.toHaveBeenCalled();
    expect(recordedModelSpend(ran.writer, ran.job.id)).toBe(0);
  } finally { ran.close(); }
});

it("continues a public GitLab local-only run when prepared dates are equivalent offsets", async () => {
  git("remote", "add", "origin", "https://gitlab.com/example/memory.git");
  const { harvest } = await plannedHarvest(gitlabOrigin);
  const plan = learningPlan(harvest, { origin: gitlabOrigin, source: gitlabOrigin, ...zWindow, harvest });
  const prepared = Plan.parse({
    ...plan,
    since: "2026-01-01T05:30:00+05:30",
    until: "2026-11-01T00:00:00.000000Z",
    harvest: { ...harvest, since: "2025-12-31T19:00:00-05:00", until: "2026-11-01T00:00:00+00:00" },
  });
  const ran = await runQuoted(plan, {
    gaps: [], prepared, v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
  }, { fetch: gitlabMetadata() });
  try {
    expect(ran.summary).not.toContain(REAPPROVE);
    expect(ran.open).toHaveBeenCalled();
    expect(ran.model).not.toHaveBeenCalled();
    expect(recordedModelSpend(ran.writer, ran.job.id)).toBe(0);
  } finally { ran.close(); }
});

it.each([
  ["harvest since", (plan: ReturnType<typeof Plan.parse>) => ({ harvest: { ...plan.harvest, since: "2020-01-01T00:00:00.000Z" } })],
  ["harvest until", (plan: ReturnType<typeof Plan.parse>) => ({ harvest: { ...plan.harvest, until: "2026-11-01T00:00:01.000Z" } })],
  ["sub-millisecond until", (plan: ReturnType<typeof Plan.parse>) => ({ harvest: { ...plan.harvest, until: "2026-11-01T00:00:00.0001Z" } })],
  ["prepared since", (plan: ReturnType<typeof Plan.parse>) => ({ since: "2020-01-01T00:00:00.000Z" })],
  ["prepared until", (plan: ReturnType<typeof Plan.parse>) => ({ until: "2026-10-31T23:59:59.000Z" })],
] as const)("asks for approval again when a %s window actually changes", async (_kind, change) => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const { harvest } = await plannedHarvest(githubOrigin);
  const plan = learningPlan(harvest, { ...zWindow, harvest });
  const stale = Plan.parse({ ...plan, ...change(plan) });
  const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
  const ran = await runQuoted(plan, {
    gaps: [], prepared: stale, v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
  }, { fetch });
  try {
    expect(ran.job.state).toBe("done with gaps");
    expect(ran.summary).toBe(REAPPROVE);
    expect(ran.model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(ran.open).not.toHaveBeenCalled();
    expect(recordedModelSpend(ran.writer, ran.job.id)).toBe(0);
  } finally { ran.close(); }
});

it.each([
  ["malformed", "yesterday"],
  ["date only", "2026-01-01"],
  ["no offset", "2026-01-01T00:00:00"],
  ["number", 1_767_225_600_000],
  ["object", { at: "2026-01-01T00:00:00Z" }],
] as const)("asks for approval again when harvest since is an invalid %s date", async (_kind, since) => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const { harvest } = await plannedHarvest(githubOrigin);
  const plan = learningPlan(harvest, { ...zWindow, harvest: { ...harvest, since } });
  const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
  const ran = await runQuoted(plan, {
    gaps: [], prepared: { ...plan, harvest: { ...plan.harvest, since } },
    v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
  }, { fetch });
  try {
    expect(ran.job.state).toBe("done with gaps");
    expect(ran.summary).toBe(REAPPROVE);
    expect(ran.model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(ran.open).not.toHaveBeenCalled();
    expect(recordedModelSpend(ran.writer, ran.job.id)).toBe(0);
  } finally { ran.close(); }
});

it.each([
  ["malformed", "yesterday"],
  ["number", 0],
] as const)("stops before paid work when prepared since is an invalid %s date", async (_kind, since) => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const { harvest } = await plannedHarvest(githubOrigin);
  const plan = learningPlan(harvest, { ...zWindow, harvest });
  const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
  const ran = await runQuoted(plan, {
    gaps: [], prepared: { ...plan, since },
    v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
  }, { fetch });
  try {
    expect(ran.summary).not.toMatch(/^Read /u);
    expect(ran.model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(ran.open).not.toHaveBeenCalled();
    expect(recordedModelSpend(ran.writer, ran.job.id)).toBe(0);
  } finally { ran.close(); }
});

it("asks for approval again when a prepared harvest changes source, host, agent, revision or limits", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const { harvest } = await plannedHarvest(githubOrigin);
  const plan = learningPlan(harvest, { ...zWindow, harvest });
  const otherHead = "a".repeat(40);
  for (const prepared of [
    Plan.parse({ ...plan, source: { host: "github.com", slug: "example/other" }, harvest: { ...harvest, source: { host: "github.com", slug: "example/other" } } }),
    Plan.parse({ ...plan, origin: { host: "gitlab.com", slug: "example/memory" } }),
    Plan.parse({ ...plan, agent: "claude-code", harvest: { ...harvest, agent: "claude-code" } }),
    Plan.parse({ ...plan, head: otherHead, harvest: { ...harvest, head: otherHead } }),
    Plan.parse({ ...plan, ceiling: 1 }),
    Plan.parse({ ...plan, harvest: { ...harvest, budget: 1 } }),
  ]) {
    const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
    const ran = await runQuoted(plan, {
      gaps: [], prepared, v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
    }, { fetch });
    try {
      expect(ran.summary).toBe(REAPPROVE);
      expect(ran.model).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(ran.open).not.toHaveBeenCalled();
    } finally { ran.close(); }
  }
});

async function weeklyPlan(window = zWindow) {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const { head, harvest } = await plannedHarvest(githubOrigin, window, "weekly");
  const selection = reviewWindow(new Date(window.until));
  return Plan.parse({
    checkout: root, origin: githubOrigin, source: githubOrigin, visibility: "public", agent: "codex", setup: "mixed",
    preferred: [], head, ...window, selection, pulls: [], docs: [], gaps: harvest.gaps.slice(0, 12),
    estimate: Math.max(1, harvest.estimate), ceiling: Math.max(1, harvest.ceiling), harvest,
  });
}

it("continues a weekly plan whose Z window matches harvest's normalized times", async () => {
  const plan = await weeklyPlan();
  expect(plan.harvest?.since).toBe("2026-01-01T00:00:00.000Z");
  expect(plan.since).toBe(zWindow.since);
  const ran = await runQuoted(plan, { gaps: [], weeklyPlan: plan }, { weekly: true, fetch: githubMetadata() });
  try {
    expect(ran.summary).not.toBe(WEEKLY_RESTART);
    expect(ran.summary).not.toContain(REAPPROVE);
    expect(ran.open).toHaveBeenCalled();
    expect(ran.model).not.toHaveBeenCalled();
    expect(recordedModelSpend(ran.writer, ran.job.id)).toBe(0);
  } finally { ran.close(); }
});

it.each([
  ["changed", { since: "2020-01-01T00:00:00.000Z" }],
  ["sub-millisecond", { until: "2026-11-01T00:00:00.0001Z" }],
  ["invalid", { since: "2026-01-01" }],
] as const)("stops a weekly batch whose harvest window is %s", async (_kind, change) => {
  const plan = await weeklyPlan();
  const weeklyPlanSaved = Plan.parse({ ...plan, harvest: { ...plan.harvest, ...change } });
  const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
  const ran = await runQuoted(plan, { gaps: [], weeklyPlan: weeklyPlanSaved }, { weekly: true, fetch });
  try {
    expect(ran.job.state).toBe("done with gaps");
    expect(ran.summary).toBe(WEEKLY_RESTART);
    expect(ran.model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(ran.open).not.toHaveBeenCalled();
    expect(recordedModelSpend(ran.writer, ran.job.id)).toBe(0);
  } finally { ran.close(); }
});

it("continues a weekly plan when selection dates use equivalent ISO spellings", async () => {
  const plan = await weeklyPlan();
  const weeklyPlanSaved = Plan.parse({
    ...plan,
    since: "2026-01-01T00:00:00.000Z",
    until: "2026-11-01T05:30:00+05:30",
    selection: plan.selection && {
      since: plan.selection.since.replace(/\.000Z$/u, "Z"),
      until: plan.selection.until.replace(/\.000Z$/u, "+00:00"),
    },
    harvest: { ...plan.harvest, since: "2026-01-01T00:00:00Z", until: "2026-11-01T00:00:00.000000Z" },
  });
  const ran = await runQuoted(plan, { gaps: [], weeklyPlan: weeklyPlanSaved }, { weekly: true, fetch: githubMetadata() });
  try {
    expect(ran.summary).not.toBe(WEEKLY_RESTART);
    expect(ran.open).toHaveBeenCalled();
    expect(ran.model).not.toHaveBeenCalled();
  } finally { ran.close(); }
});
