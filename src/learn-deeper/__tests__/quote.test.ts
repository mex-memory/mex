import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setCheckoutEnabled } from "../../controls/index.js";
import { recordedModelSpend } from "../../model-runner/consent.js";
import { openRecord, openRecordReadOnly } from "../../record/index.js";
import { enqueueJob, ownerId, registerJobKind, runOneBatch, type JobRow } from "../../record/jobs.js";
import { PinnedTree, readRemote } from "../git.js";
import { planHarvest } from "../harvest/index.js";
import { createLearnKind } from "../job.js";
import { LEARN_KIND, Plan, reviewWindow } from "../plan.js";
import { initialState } from "../pipeline.js";
import { prepareLearningQuote, UNSUPPORTED_ORIGIN } from "../quote.js";
import { selectReviewAccess } from "../review-read.js";
import { ForgeClient } from "../forge.js";
import { planWeekly, RefreshDeferred } from "../weekly.js";

let root: string, projectId: string, base: string;
const window = { since: "2025-06-01T00:00:00.000Z", until: "2026-12-01T00:00:00.000Z" };

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-learn-quote-")));
  root = join(base, "repo");
  mkdirSync(root);
  vi.stubEnv("MEX_HOME", base);
  vi.stubEnv("GH_TOKEN", "forge-fixture");
  vi.stubEnv("MEX_HOOK_BINARY", process.execPath);
  git("init", "-qb", "main");
  writeFileSync(join(root, "CONTRIBUTING.md"), "# Development\n\nYou must run tests before releasing.\n");
  git("add", "CONTRIBUTING.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Add contributor guide");
  const writer = openRecord({ isNetwork: () => false, projectPath: root });
  try {
    const checkout = setCheckoutEnabled(writer, root, true);
    root = checkout.path;
    projectId = checkout.project_id;
  } finally { writer.close(); }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  base = "";
});

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function github(options: {
  slug?: string;
  fork?: boolean;
  parent?: string;
  source?: string;
  renamed?: string;
  parentRenamed?: string;
  privateRepos?: Record<string, boolean>;
  counts?: Record<string, number | undefined>;
  countFailure?: boolean;
} = {}) {
  const slug = options.slug ?? "example/memory";
  const seen: string[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push(url + (init?.body ? " " + String(init.body) : ""));
    if (url.includes("/issues") || url.includes("/pulls") || /Harvest(?:People|Changes|Comment)/u.test(String(init?.body ?? ""))) {
      throw new Error("Quote fetched review content: " + url);
    }
    const repo = /\/repos\/([^/?]+\/[^/?]+)$/u.exec(url)?.[1];
    if (repo) {
      const fork = options.fork === true && repo === slug;
      return Response.json({
        full_name: options.renamed && repo === slug ? options.renamed
          : options.parentRenamed && repo === options.parent ? options.parentRenamed : repo,
        private: options.privateRepos?.[repo] === true, fork,
        ...(fork && options.parent ? { parent: { full_name: options.parent } } : {}),
        ...(fork && options.source ? { source: { full_name: options.source } } : {}),
      });
    }
    if (url === "https://api.github.com/graphql") {
      const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { q?: string } };
      expect(query).toContain("HarvestForkParent");
      if (options.countFailure) return Response.json({ data: { search: {} } });
      const counted = /repo:([^\s]+)/u.exec(variables.q ?? "")?.[1] ?? "";
      return Response.json({ data: { search: { issueCount: options.counts?.[counted] ?? 0 } } });
    }
    throw new Error("Unexpected forge request " + url);
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, seen };
}

async function quote() {
  const reader = openRecordReadOnly()!;
  try {
    return await prepareLearningQuote(reader, { root, projectId, agent: "codex", window });
  } finally { reader.close(); }
}

it("uses the immediate parent of a nested fork only when the fork has five closed pull requests and the parent has six", async () => {
  git("remote", "add", "origin", "https://github.com/example/fork.git");
  const seen = github({ slug: "example/fork", fork: true, parent: "example/mid", source: "root/upstream",
    counts: { "example/fork": 5, "example/mid": 6, "root/upstream": 90 } });
  const offered = await quote();
  expect(offered).toMatchObject({ state: "offered", plan: { source: { slug: "example/mid" }, origin: { slug: "example/fork" } },
    consent: { source: { slug: "example/mid", parent: true }, remote: { name: "origin", slug: "example/fork" },
      checkout: root, branch: "main", partial: true } });
  expect(seen.seen.some(line => line.includes("root/upstream"))).toBe(false);
  if (offered.state !== "offered") return;
  expect(offered.consent.cost).toMatch(/partial/u);
  expect(offered.consent.cost).not.toMatch(/tokens|ceiling|unlimited/iu);
  expect(offered.consent.limits).toMatch(/18 months/u);
});

it("keeps a fork that already has six closed pull requests", async () => {
  git("remote", "add", "origin", "https://github.com/example/fork.git");
  const seen = github({ slug: "example/fork", fork: true, parent: "example/mid", source: "root/upstream",
    counts: { "example/fork": 6, "example/mid": 40, "root/upstream": 90 } });
  const offered = await quote();
  expect(offered).toMatchObject({ state: "offered", plan: { source: { slug: "example/fork" } },
    consent: { source: { slug: "example/fork", parent: false } } });
  expect(seen.seen.some(line => line.includes("root/upstream"))).toBe(false);
});

it("does not treat a parent with only five closed pull requests as the review source", async () => {
  git("remote", "add", "origin", "https://github.com/example/fork.git");
  github({ slug: "example/fork", fork: true, parent: "example/mid",
    counts: { "example/fork": 5, "example/mid": 5 } });
  expect(await quote()).toMatchObject({ state: "offered", plan: { source: { slug: "example/fork" } },
    consent: { source: { parent: false } } });
});

it("prefers a valid origin when another GitHub remote is also configured", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  git("remote", "add", "upstream", "https://github.com/example/other.git");
  github();
  expect(await readRemote(root)).toEqual({ ok: true, repo: { host: "github.com", slug: "example/memory" }, name: "origin" });
  expect(await quote()).toMatchObject({ state: "offered", consent: { remote: { name: "origin", slug: "example/memory" } } });
});

it("quotes a renamed remote, a detached revision, and refuses two review remotes", async () => {
  git("remote", "add", "github", "https://github.com/example/memory.git");
  github();
  expect(await readRemote(root)).toEqual({ ok: true, repo: { host: "github.com", slug: "example/memory" }, name: "github" });
  git("checkout", "-q", "--detach");
  const detached = await quote();
  expect(detached).toMatchObject({ state: "offered", consent: { detached: true, remote: { name: "github" },
    head: git("rev-parse", "HEAD") } });
  git("remote", "add", "upstream", "https://github.com/example/other.git");
  expect(await readRemote(root)).toEqual({ ok: true, ambiguous: true });
  expect(await quote()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("More than one GitHub or GitLab remote") });
});

it("selects the parent with search counts and never lists review content", async () => {
  const { seen } = github({ slug: "example/fork", fork: true, parent: "example/parent",
    counts: { "example/fork": 5, "example/parent": 6 } });
  const access = await selectReviewAccess(new ForgeClient({ host: "github.com", slug: "example/fork" }, "fixture"), reviewWindow(new Date(window.until)));
  expect(access).toMatchObject({ source: { slug: "example/parent" }, parent: true });
  expect(seen.join("\n")).not.toMatch(/\/issues|\/pulls|HarvestPeople|HarvestChanges/u);
});

it("keeps a private local warning when the selected parent is public", async () => {
  git("remote", "add", "origin", "https://github.com/example/fork.git");
  github({ slug: "example/fork", fork: true, parent: "example/parent",
    privateRepos: { "example/fork": true, "example/parent": false },
    counts: { "example/fork": 5, "example/parent": 6 } });
  expect(await quote()).toMatchObject({ state: "offered", plan: { source: { slug: "example/parent" }, visibility: "private" },
    consent: { source: { slug: "example/parent", parent: true } } });
});

it("does not accept a renamed GitHub source", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  github({ slug: "example/memory", renamed: "example/renamed" });
  await expect(quote()).rejects.toThrow();
});

it("does not treat a configured unsupported origin as missing", async () => {
  git("remote", "add", "origin", "https://git.internal.example/private/fork.git");
  git("remote", "add", "upstream", "https://github.com/example/memory.git");
  const seen = github();
  expect(await readRemote(root)).toEqual({ ok: true, unsupported: true });
  expect(await quote()).toEqual({ state: "unavailable", reason: UNSUPPORTED_ORIGIN });
  expect(seen.fetch).not.toHaveBeenCalled();
});

it("keeps a supported origin after the remote named origin is renamed", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  git("remote", "rename", "origin", "github");
  github();
  expect(await readRemote(root)).toEqual({ ok: true, repo: { host: "github.com", slug: "example/memory" }, name: "github" });
  expect(await quote()).toMatchObject({ state: "offered", consent: { remote: { name: "github", slug: "example/memory" } } });
});

it("does not scan a long alternative remote list", async () => {
  for (let i = 0; i < 17; i++) git("remote", "add", `extra${i}`, `https://example.invalid/extra${i}.git`);
  git("remote", "add", "github", "https://github.com/example/memory.git");
  expect(await readRemote(root)).toEqual({ ok: true, ambiguous: true });
  expect(await quote()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("More than one GitHub or GitLab remote") });
});

it("does not follow a redirected parent onto a new slug", async () => {
  git("remote", "add", "origin", "https://github.com/example/fork.git");
  github({ slug: "example/fork", fork: true, parent: "example/parent", parentRenamed: "example/moved",
    counts: { "example/fork": 5, "example/parent": 6, "example/moved": 6 } });
  await expect(quote()).rejects.toThrow();
});

it("does not pick a source when the parent count cannot be read", async () => {
  git("remote", "add", "origin", "https://github.com/example/fork.git");
  github({ slug: "example/fork", fork: true, parent: "example/parent", countFailure: true });
  await expect(quote()).rejects.toThrow();
});

it("keeps weekly refresh off when that preference is saved, and when the quote is one-time", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  github();
  const writer = openRecord();
  try { writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(projectId, "learning.weekly", "off"); }
  finally { writer.close(); }
  expect(await quote()).toMatchObject({ state: "offered", plan: { refresh: false },
    consent: { refresh: false, limits: expect.stringContaining("does not schedule a weekly refresh") } });
  const reader = openRecordReadOnly()!;
  try {
    const once = await prepareLearningQuote(reader, { root, projectId, agent: "codex", window, weekly: false });
    expect(once).toMatchObject({ state: "offered", plan: { refresh: false }, consent: { refresh: false } });
  } finally { reader.close(); }
});

it("keeps the weekly harvest window incremental and freezes the 18-month selection window", async () => {
  git("remote", "add", "origin", "https://github.com/example/fork.git");
  const now = Date.parse("2026-12-01T00:00:00.000Z");
  const since = new Date(now - 8 * 86_400_000).toISOString();
  const selection = reviewWindow(new Date(now));
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const repo = /\/repos\/([^/?]+\/[^/?]+)$/u.exec(url)?.[1];
    if (repo === "example/fork") {
      return Response.json({ full_name: repo, private: false, fork: true, parent: { full_name: "example/parent" } });
    }
    if (repo === "example/parent") return Response.json({ full_name: repo, private: false, fork: false });
    if (url === "https://api.github.com/graphql") {
      const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string> };
      if (query.includes("HarvestForkParent")) {
        const counted = /repo:([^\s]+)/u.exec(variables.q ?? "")?.[1] ?? "";
        const closed = /closed:([^ ]+)\.\.([^ ]+)$/u.exec(variables.q ?? "");
        const span = closed ? Date.parse(closed[2]!) - Date.parse(closed[1]!) : 0;
        expect(span).toBeGreaterThan(60 * 86_400_000);
        return Response.json({ data: { search: { issueCount: counted === "example/parent" ? 6 : 5 } } });
      }
      expect(query).toContain("HarvestSearch");
      return Response.json({ data: Object.fromEntries(Object.keys(variables).filter(key => /^q\d+$/u.test(key))
        .map(key => [`s${key.slice(1)}`, { issueCount: 0, pageInfo: { hasNextPage: false } }])) });
    }
    throw new Error("Unexpected forge request " + url);
  });
  vi.stubGlobal("fetch", fetch);
  const head = git("rev-parse", "HEAD");
  const tree = await PinnedTree.open(root, head);
  expect(tree).toBeDefined();
  const client = new ForgeClient({ host: "github.com", slug: "example/fork" }, "fixture");
  try {
    const plan = await planWeekly(client, {
      checkout: root, origin: { host: "github.com", slug: "example/fork" },
      source: { host: "github.com", slug: "example/parent" }, visibility: "public",
      agent: "codex", setup: "mixed", preferred: [], head, since, due: now + 1,
    }, tree!, now, undefined, false);
    expect(plan.source.slug).toBe("example/parent");
    expect(plan.selection).toEqual(selection);
    expect(plan.since).toBe(since);
    expect(plan.until).toBe(selection.until);
    expect(plan.harvest).toMatchObject({ mode: "weekly", since, until: selection.until });
    expect(Date.parse(plan.since)).toBeGreaterThan(Date.parse(plan.selection!.since));
  } finally { await client.close(); }
});

it("requires new consent when weekly refresh would change the approved fork source", async () => {
  git("remote", "add", "origin", "https://github.com/example/fork.git");
  github({ slug: "example/fork", fork: true, parent: "example/parent", source: "root/upstream",
    counts: { "example/fork": 6, "example/parent": 40, "root/upstream": 90 } });
  const head = git("rev-parse", "HEAD");
  const tree = await PinnedTree.open(root, head);
  expect(tree).toBeDefined();
  const client = new ForgeClient({ host: "github.com", slug: "example/fork" }, "fixture");
  try {
    await expect(planWeekly(client, {
      checkout: root, origin: { host: "github.com", slug: "example/fork" },
      source: { host: "github.com", slug: "example/parent" }, visibility: "public",
      agent: "codex", setup: "mixed", preferred: [], head, since: window.since, due: Date.now() + 1,
    }, tree!, Date.now(), undefined, false)).rejects.toBeInstanceOf(RefreshDeferred);
  } finally { await client.close(); }
});

it("does not put a credentialed remote URL into the quote", async () => {
  git("remote", "add", "origin", "https://user:secret@github.com/example/memory.git");
  github();
  const offered = await quote();
  expect(JSON.stringify(offered)).not.toMatch(/secret|user:secret|https:\/\//u);
});

it("pins default-branch history to slash remote team/fork and ignores a divergent local ref", async () => {
  const commit = (message: string) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-qm", message);
  const base = git("rev-parse", "HEAD");
  git("checkout", "-qb", "team/fork", base);
  writeFileSync(join(root, "local-fork.txt"), "divergent local team/fork branch\n");
  git("add", "local-fork.txt");
  commit("Local team/fork branch");
  const local = git("rev-parse", "HEAD");
  git("checkout", "-qb", "stale", base);
  writeFileSync(join(root, "stale.txt"), "stale origin tracking\n");
  git("add", "stale.txt");
  commit("Stale origin default");
  const stale = git("rev-parse", "HEAD");
  git("checkout", "-qb", "feature", base);
  writeFileSync(join(root, "feature.txt"), "divergent feature work\n");
  git("add", "feature.txt");
  commit("Feature branch work");
  const feature = git("rev-parse", "HEAD");
  expect(new Set([base, local, stale, feature]).size).toBe(4);
  git("remote", "add", "team/fork", "https://github.com/example/memory.git");
  git("update-ref", "refs/remotes/team/fork/main", base);
  git("symbolic-ref", "refs/remotes/team/fork/HEAD", "refs/remotes/team/fork/main");
  git("update-ref", "refs/remotes/origin/main", stale);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  expect(git("rev-parse", "team/fork")).toBe(local);
  github();
  const offered = await quote();
  expect(offered).toMatchObject({ state: "offered",
    consent: { branch: "feature", remote: { name: "team/fork" } },
    plan: { harvest: { defaultHead: base, head: feature } } });
  if (offered.state !== "offered") return;
  expect(offered.plan.harvest).toMatchObject({ defaultHead: base });
  expect(offered.plan.harvest).not.toMatchObject({ defaultHead: local });
  expect(offered.plan.harvest).not.toMatchObject({ defaultHead: stale });
  expect(offered.plan.harvest).not.toMatchObject({ defaultHead: feature });
});

it("pins local default-branch history to the selected non-origin remote on a feature branch", async () => {
  const commit = (message: string) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-qm", message);
  const base = git("rev-parse", "HEAD");
  git("checkout", "-qb", "stale");
  writeFileSync(join(root, "stale.txt"), "stale origin tracking\n");
  git("add", "stale.txt");
  commit("Stale origin default");
  const stale = git("rev-parse", "HEAD");
  git("checkout", "-qb", "feature", base);
  writeFileSync(join(root, "feature.txt"), "divergent feature work\n");
  git("add", "feature.txt");
  commit("Feature branch work");
  const feature = git("rev-parse", "HEAD");
  expect(new Set([base, stale, feature]).size).toBe(3);
  git("remote", "add", "upstream", "https://github.com/example/fork.git");
  git("update-ref", "refs/remotes/upstream/main", base);
  git("symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/main");
  git("update-ref", "refs/remotes/origin/main", stale);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  github({ slug: "example/fork", fork: true, parent: "example/parent",
    counts: { "example/fork": 5, "example/parent": 6 } });
  const offered = await quote();
  expect(offered).toMatchObject({ state: "offered",
    consent: { branch: "feature", remote: { name: "upstream" }, source: { slug: "example/parent", parent: true } },
    plan: { harvest: { defaultHead: base, head: feature } } });
  if (offered.state !== "offered") return;
  expect(offered.plan.harvest).toMatchObject({ defaultHead: base });
  expect(offered.plan.harvest).not.toMatchObject({ defaultHead: stale });
  expect(offered.plan.harvest).not.toMatchObject({ defaultHead: feature });

  git("remote", "add", "origin", "https://github.com/example/memory.git");
  git("update-ref", "refs/remotes/origin/main", stale);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  github();
  const control = await quote();
  expect(control).toMatchObject({ state: "offered", consent: { remote: { name: "origin" } },
    plan: { harvest: { defaultHead: stale, head: feature } } });
});

it("states unknown billing, refresh, and sign-in permissions without promising a subscription", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  github();
  const offered = await quote();
  expect(offered).toMatchObject({ state: "offered" });
  if (offered.state !== "offered") return;
  expect(offered.consent.cost).toMatch(/subscription or by API usage/u);
  expect(offered.consent.cost).toMatch(/existing GitHub sign-in/u);
  expect(offered.consent.cost).toMatch(/cannot see that sign-in's permissions/u);
  expect(offered.consent.cost).not.toMatch(/GitLab/u);
  expect(offered.consent.cost).toMatch(/mex does not bill you/u);
  expect(offered.consent.cost).not.toMatch(/Uses your ChatGPT plan/u);
  expect(offered.consent.limits).toMatch(/Weekly refresh stays on/u);
  expect(offered.consent.cost.length).toBeLessThanOrEqual(512);
});

it("asks for approval again when a window uses an invalid timezone offset", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  vi.stubEnv("MEX_OFF", "");
  vi.stubEnv("MEX_BACKGROUND", "0");
  const head = git("rev-parse", "HEAD");
  const tree = await PinnedTree.open(root, head);
  expect(tree).toBeDefined();
  const source = { host: "github.com" as const, slug: "example/memory" };
  const harvest = await planHarvest({
    checkout: root, head, defaultHead: head, source, agent: "codex",
    since: "2026-01-01T00:00:00Z", until: "2026-11-01T00:00:00Z", requestBudget: 0, budget: "unlimited",
  }, { tree: tree! });
  const invalid = "2026-01-01T00:00:00+99:99";
  const plan = Plan.parse({
    checkout: root, head, origin: source, source, visibility: "public",
    agent: "codex", setup: "mixed", since: invalid, until: harvest.until,
    preferred: [], pulls: [], docs: [], gaps: [], estimate: 100, ceiling: 150,
    harvest: { ...harvest, since: invalid },
  });
  const writer = openRecord();
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
  const open = vi.spyOn(PinnedTree, "open");
  vi.stubGlobal("fetch", fetch);
  registerJobKind(createLearnKind({
    model, client: async current => new ForgeClient(current.origin, "forge-fixture", fetch, 0),
  }));
  try {
    const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId, params: plan });
    writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({
      gaps: [], prepared: plan, v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
    }), job.id);
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    const row = writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(job.id) as unknown as JobRow;
    const summary = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary?: string } | undefined;
    expect(row.state).toBe("done with gaps");
    expect(summary?.summary).toBe("This run needs approval again. Run mex learn to start it again.");
    expect(model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(recordedModelSpend(writer, job.id)).toBe(0);
  } finally {
    open.mockRestore();
    registerJobKind(createLearnKind());
    registerJobKind(createLearnKind({}, true));
    writer.close();
  }
});
