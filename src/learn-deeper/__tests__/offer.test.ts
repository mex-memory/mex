import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as agents from "../../model-runner/agents.js";
import { setCheckoutEnabled } from "../../controls/index.js";
import * as launcher from "../../hooks/shim/launcher.js";
import * as background from "../../record/background.js";
import { openRecord, openRecordReadOnly, type RecordWriter } from "../../record/index.js";
import * as forge from "../forge.js";
import { PinnedTree } from "../git.js";
import { CEILING_WAIT, recordedModelSpend } from "../../model-runner/consent.js";
import { claimModelBatch, enqueueModelBatch, recoverModelBatches } from "../../model-runner/budget-queue.js";
import { enqueueJob, ownerId, registerJobKind, runOneBatch, type JobRow } from "../../record/jobs.js";
import { ZERO } from "../../record/usage.js";
import { ForgeClient } from "../forge.js";
import { createLearnKind } from "../job.js";
import { readActivity } from "../activity.js";
import { LEARN_KIND, Plan, reviewWindow } from "../plan.js";
import { type ReviewResult, type ReviewRun } from "../review-read.js";
import { analysisRows, comingSoonAgent, COMING_SOON, OFFER_NOT_PREPARED, offerIntroduction, offerLearning, partialReadLine, runLearnCommand } from "../offer.js";
import { Gaps, groupLeftOut, leftOutLines, mergeGapLines, newCandidate } from "../harvest/evidence.js";
import * as harvest from "../harvest/index.js";
import type { HarvestPlan } from "../harvest/types.js";
import type { AgentStatus } from "../../model-runner/agents.js";
import { Rich } from "../../repo-start/rich.js";
import { renderAnalysisActivity, renderReviewProgress } from "../../repo-start/analysis-screen.js";
import { TerminalBlock } from "../../repo-start/select.js";
import * as record from "../../record/index.js";
import { CURSOR_KEY, initialState } from "../pipeline.js";
import { learningRunPrefix, reviewReadPrefix } from "../../record/learning-rows.js";
import { SCHEDULE, WEEKLY_KIND, saveWeeklySchedule } from "../weekly-schedule.js";
import { recentInput, recentReservation } from "../recent-decisions.js";
import { reviewUnits } from "../pr-units.js";
import { sourceDigest } from "../source.js";

let root: string, projectId: string, base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-learn-offer-")));
  root = join(base, "repo");
  mkdirSync(root);
  vi.stubEnv("MEX_HOME", base);
  vi.stubEnv("MEX_OFF", "");
  vi.stubEnv("MEX_BACKGROUND", "0");
  vi.stubEnv("MEX_SETUP_BACKGROUND_AGENTS", "0");
  vi.stubEnv("GH_TOKEN", "forge-fixture");
  vi.stubEnv("GITLAB_TOKEN", "forge-fixture");
  vi.stubEnv("MEX_HOOK_BINARY", process.execPath);
  const detect = agents.detectAgents;
  const bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, process.platform === "win32" ? "codex.cmd" : "codex"), "", { mode: 0o755 });
  vi.spyOn(agents, "detectAgents").mockImplementation(options => detect({ ...options, userHome: base, env: { PATH: bin } }));
  vi.spyOn(launcher, "writeLauncher").mockReturnValue(false);
  vi.spyOn(background, "ensureBackground");
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Unexpected forge request"); }));
  git("init", "-qb", "main");
  writeFileSync(join(root, "CONTRIBUTING.md"), "# Development\n\nYou must run tests before releasing.\n");
  git("add", "CONTRIBUTING.md");
  commitFixture("Add contributor guide");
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
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  base = "";
});

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function commitFixture(message: string, ...options: string[]): void {
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", ...options, "-qm", message);
}

it("names a failed tree listing after Git resolves the revision", async () => {
  vi.spyOn(PinnedTree, "open").mockResolvedValue(undefined);
  const lines: string[] = [];
  await offerLearning({ root, projectId, dryRun: true, interactive: false, write: line => lines.push(line),
    remote: { ok: true, repo: { host: "github.com", slug: "example/project" } } });
  expect(lines).toEqual(["Deep analysis later: Git couldn't list the files in the current revision."]);
});

it("refuses a backdated learning window before reading a newer checkout", async () => {
  const write = vi.fn();
  const open = vi.spyOn(PinnedTree, "open");
  const remote = { ok: true, repo: { host: "github.com" as const, slug: "example/project" } };
  const now = Date.now();
  try {
    vi.setSystemTime(now - 24 * 60 * 60_000);
    await offerLearning({ root, projectId, dryRun: true, interactive: false, write, remote });
  } finally { vi.useRealTimers(); }
  expect(write.mock.calls.flat()).toEqual([
    "Deep analysis later: the current Git commit is newer than the learning window. Use a checkout from within the window.",
  ]);
  expect(open).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  assertNoLearningSaved();
});

it("opens a checkout during a normal run even if the commit date is ahead of the clock", async () => {
  vi.stubEnv("GIT_COMMITTER_DATE", new Date(Date.now() + 24 * 60 * 60_000).toISOString());
  commitFixture("Record the next release", "--allow-empty");
  const open = vi.spyOn(PinnedTree, "open").mockResolvedValue(undefined);
  const write = vi.fn();
  await offerLearning({ root, projectId, dryRun: true, interactive: false, write,
    remote: { ok: true, repo: { host: "github.com", slug: "example/project" } } });
  expect(open).toHaveBeenCalledWith(root, git("rev-parse", "HEAD").trim());
  expect(write.mock.calls.flat()).toEqual(["Deep analysis later: Git couldn't list the files in the current revision."]);
});

function assertNoLearningSaved(): void {
  const reader = openRecordReadOnly()!;
  try {
    expect(reader.get("SELECT count(*) AS n FROM jobs")).toEqual({ n: 0 });
    expect(reader.setting(projectId, CURSOR_KEY)).toBeUndefined();
    expect(reader.setting(projectId, SCHEDULE)).toBeUndefined();
    expect(reader.setting(projectId, "learning.deep.skipped")).toBeUndefined();
    expect(reader.all("SELECT key FROM settings WHERE key LIKE 'learning.deep.v2.%'")).toEqual([]);
  } finally { reader.close(); }
  expect(background.ensureBackground).not.toHaveBeenCalled();
}

it("prints measured source counts without estimates through the non-interactive CLI", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const writer = openRecord();
  try { writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(projectId, "learning.deep.issues", "true"); }
  finally { writer.close(); }
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const response = githubReadFixture(url, init);
    if (response) return response;
    expect(url).toBe("https://api.github.com/graphql");
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string | null> };
    expect(query).toContain("HarvestSearch");

    const seen = new Set<string>();
    return Response.json({ data: Object.fromEntries(Object.entries(variables).flatMap(([key, term]) => {
      if (!term) return [];
      const lane = term.includes("is:issue") ? "issue" : term.includes("is:merged") ? "merged" : "closed";
      const issueCount = seen.has(lane) ? 0 : { merged: 3, closed: 2, issue: 10 }[lane];
      seen.add(lane);
      return [[`s${key.slice(1)}`, { issueCount, pageInfo: { hasNextPage: false } }]];
    })) });
  });
  vi.stubGlobal("fetch", fetch);
  const confirm = vi.fn(async (_quote: readonly string[], _details: readonly string[]) => false);
  const offer = vi.fn();
  await offerLearning({ root, projectId, write: offer, interactive: true, explicit: true, confirm });
  // A read that ends at once goes straight on without a reading line.
  expect(offer.mock.calls.flat().filter(line => line !== READING)).toEqual(["Deep analysis not started · `mex learn` starts it any time"]);
  expect(confirm).toHaveBeenCalledTimes(1);
  const [quote, details] = confirm.mock.calls[0]!;
  expect(quote[0]).not.toContain("can read");
  expect(quote[0]).toContain("MEX read 5 pull requests with comments or descriptions from people.");
  expect(quote[0]).toContain("MEX also checked 1 contributor doc and 10 closed issues.");
  expect(quote[0]).not.toContain("newest");
  expect(details.join("\n")).not.toMatch(/Usage:|tokens?|ceiling|estimat|% of your recorded/iu);
  expect(details.some(line => line.startsWith("Checkout: "))).toBe(true);
  expect(details.some(line => line.startsWith("Revision: main at "))).toBe(true);
  expect(details.some(line => line.startsWith("Source: github.com example/memory on remote origin"))).toBe(true);
  expect(details.some(line => line.startsWith("History: "))).toBe(true);
  expect(details.some(line => line.startsWith("Cost: ") && line.includes("mex does not bill you."))).toBe(true);
  expect(details.some(line => line.startsWith("Cost: ") && line.includes("subscription or by API usage"))).toBe(true);
  expect(quote.join("\n")).toContain("cannot tell whether this account is billed as a subscription or by API usage");
  // The fixture's pull requests now carry a reviewer's comment, so the census counts them too.
  expect(details.some(line => line.startsWith("What it found: "))).toBe(true);
  expect(details).toContain("Agent: Codex · uses your Codex account");
  expect(details.join("\n")).not.toMatch(/uses your ChatGPT plan|uses your Claude plan/u);
  expect(details.join("\n")).not.toMatch(/Source gap|Opus|Haiku|gpt-/u);
  expect(details).toContain("What it reads: 5 pull requests (reviews, discussions, descriptions), 1 contributor doc, 10 closed issues · last 18 months");
  expect(details.some(line => line.startsWith("Time:"))).toBe(false);
  expect(details.some(line => line.startsWith("Afterwards:"))).toBe(false);
  expect(details.join("\n")).not.toMatch(/7–14 days|--no-weekly/u);
  expect(details.some(line => line.startsWith("Stop it:"))).toBe(true);

  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const { program } = await import("../../cli.js");
  const original = process.cwd();
  try {
    process.chdir(root);
    await program.parseAsync(["learn", "--dry-run"], { from: "user" });
  } finally { process.chdir(original); }
  const preview = log.mock.calls.flat();
  expect(preview).toEqual([
    "Deep analysis dry run. Read review history and local Git history. No model calls were made.",
    "We found maintainer expectations in pull request discussions.",
    "Counted 5 merged or closed pull requests, 0 reverts and past fixes, and 1 doc or decision record.",
    "Counted 10 closed issues for the issues trial.",
    "Read 5 pull requests with comments or descriptions from people.",
    "What MEX left out",
    "  Couldn't check  who closed some changes",
  ]);
  expect(preview.join("\n")).not.toMatch(/tokens?|ceiling|estimate|about [\d,]+ min/iu);
  expect(fetch.mock.calls.length).toBeGreaterThan(4);
  expect(launcher.writeLauncher).not.toHaveBeenCalled();
  assertNoLearningSaved();
});

it("reports the same source gap in the offer and preview, even without a local runner or checker", async () => {
  git("remote", "add", "origin", "https://gitlab.com/example/memory.git");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    expect(decodeURIComponent(url)).toBe("https://gitlab.com/api/v4/projects/example/memory");
    return Response.json({ path_with_namespace: "example/memory", visibility: "public" });
  }));
  const drawn: string[] = [];
  const block = new TerminalBlock(text => drawn.push(text));
  const confirm = vi.fn(async (_quote: readonly string[], _details: readonly string[]) => false);
  const offer = vi.fn();
  await offerLearning({
    root, projectId, write: offer, interactive: true, explicit: true, confirm, rich: new Rich(), block,
  });
  expect(offer.mock.calls.flat()).toEqual([
    "Deep analysis not started · `mex learn` starts it any time",
  ]);
  const read = stripVTControlCharacters(drawn.join("\n"));
  expect(read).not.toContain("GitHub");
  expect(read).not.toContain("glab auth login");
  expect(read).not.toContain("0 pull requests");
  expect(confirm).toHaveBeenCalledTimes(1);
  const told = String(confirm.mock.calls[0]?.[0].join("\n"));
  expect(told).toContain("GitLab merge requests aren't read in this version.");
  expect(told).toContain("The existing GitLab sign-in is reused");
  expect(told).toContain("cannot see that sign-in's permissions");
  expect(told).not.toContain("GitHub");
  expect(told).not.toContain("0 pull requests");
  expect(told).not.toContain("glab auth login");
  expect(confirm.mock.calls[0]?.[1].join("\n")).not.toContain("Source gap");
  expect(confirm.mock.calls[0]?.[1].join("\n")).not.toContain("Afterwards");
  expect(confirm.mock.calls[0]?.[1].join("\n")).not.toContain("0 pull requests");
  expect(confirm.mock.calls[0]?.[1].join("\n")).not.toContain("GitHub");
  expect(confirm.mock.calls[0]?.[1].join("\n")).toContain("The existing GitLab sign-in is reused");

  vi.mocked(agents.detectAgents).mockReturnValue([]);
  vi.stubEnv("MEX_HOOK_BINARY", join(base, "absent"));
  const write = vi.fn();
  const rich = new Rich();
  await offerLearning({ root, projectId, write, interactive: false, dryRun: true, explicit: true, confirm, rich });
  expect(confirm).toHaveBeenCalledTimes(1);
  const lines = write.mock.calls.flat().map(String);
  const plain = lines.map(line => stripVTControlCharacters(line));
  const gapRow = `  ${"Not read".padEnd(16)}GitLab merge requests`;
  expect(plain).toEqual([
    "Deep analysis dry run. Read local Git history. No model calls were made.",
    "Install Codex or Claude Code to start analysis.",
    expect.stringMatching(/^(We found|Most of)/u),
    "GitLab merge requests aren't read in this version.",
    "Counted 0 reverts and past fixes, and 1 doc or decision record.",
    "What MEX left out",
    gapRow,
  ]);
  expect(plain.join("\n")).not.toContain("0 pull requests");
  expect(plain.join("\n")).not.toContain("GitHub");
  expect(plain.join("\n")).not.toContain("glab auth login");
  expect(lines.some(line => line.includes("\x1b"))).toBe(true);
  expect(lines.find(line => stripVTControlCharacters(line) === gapRow)).toContain(rich.dim("Not read".padEnd(16)));
  expect(plain.join("\n")).not.toContain("Source gap");
  assertNoLearningSaved();
});

it("uses the same grouped block when a checkout has nothing to learn", async () => {
  git("rm", "-q", "CONTRIBUTING.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Remove the guide");
  git("remote", "add", "origin", "https://gitlab.com/example/memory.git");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    expect(decodeURIComponent(url)).toBe("https://gitlab.com/api/v4/projects/example/memory");
    return Response.json({ path_with_namespace: "example/memory", visibility: "public" });
  }));
  const confirm = vi.fn(async () => false);
  const write = vi.fn();
  await offerLearning({ root, projectId, write, interactive: true, explicit: true, confirm });
  expect(confirm).not.toHaveBeenCalled();
  const text = write.mock.calls.flat().join("\n");
  expect(text).toContain("Deep analysis can't read GitLab merge requests in this version, so there is nothing to learn from here yet. Nothing was spent.");
  expect(text).not.toContain("0 pull requests");
  expect(text).not.toContain("GitHub");
  expect(text).not.toContain("glab auth login");
  expect(text).not.toContain("Source gap");
  assertNoLearningSaved();
});

it("prints an unmapped gap under Other and the dry run still finishes", async () => {
  git("remote", "add", "origin", "https://gitlab.com/example/memory.git");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    expect(decodeURIComponent(url)).toBe("https://gitlab.com/api/v4/projects/example/memory");
    return Response.json({ path_with_namespace: "example/memory", visibility: "public" });
  }));
  const unknown = "A source gap with no group.";
  const previewHarvest = harvest.previewHarvest;
  vi.spyOn(harvest, "previewHarvest").mockImplementation(async (plan, deps, cursor, capture) => {
    const result = await previewHarvest(plan, deps, cursor, capture);
    return { ...result, gaps: [...result.gaps, unknown, unknown] };
  });
  const write = vi.fn();
  const rich = new Rich();
  await offerLearning({ root, projectId, write, interactive: false, dryRun: true, explicit: true, rich });
  const lines = write.mock.calls.flat().map(String);
  const plain = lines.map(line => stripVTControlCharacters(line));
  const other = `  ${"Other".padEnd(16)}${unknown}`;
  expect(plain).toContain("Deep analysis dry run. Read local Git history. No model calls were made.");
  expect(plain).toContain(`  ${"Not read".padEnd(16)}GitLab merge requests`);
  expect(plain.join("\n")).not.toContain("GitHub");
  expect(plain.join("\n")).not.toContain("0 pull requests");
  expect(plain.filter(line => line === other)).toEqual([other]);
  expect(OFFER_NOT_PREPARED).toBe("it could not be prepared.");
  expect(OFFER_NOT_PREPARED).not.toMatch(/\bquote\b/iu);
  expect(plain.join("\n")).not.toContain(OFFER_NOT_PREPARED);
  expect(lines.find(line => stripVTControlCharacters(line) === other)).toContain(rich.dim("Other".padEnd(16)));
  assertNoLearningSaved();
});

const READING = "Deep analysis: reading review history";
const SKIPPED = "Deep analysis skipped · nothing spent · `mex learn` starts it any time";
const SKIPPED_LATER = "Deep analysis: skipped · `mex learn` starts it any time";
const SKIPPED_FOR_NOW = "Deep analysis skipped for now · `mex learn` starts it any time";
const NOT_STARTED = "Deep analysis not started · `mex learn` starts it any time";

function skipValue(): string | undefined {
  const reader = openRecordReadOnly()!;
  try { return reader.setting(projectId, "learning.deep.skipped"); }
  finally { reader.close(); }
}

// One time for every request: a pull request whose time moves between its listing and its read counts as changed.
const PULL_AT = new Date(Date.now() - 30 * 86_400_000).toISOString().replace(/\.\d{3}Z$/u, "Z");

function githubReadFixture(url: string, init?: RequestInit,
  counts: { merged?: number; closed?: number } = { merged: 3, closed: 2 },
  ids?: number[], selected?: number[]): Response | undefined {
  if (url === "https://api.github.com/repos/example/memory") return Response.json({ full_name: "example/memory", private: false });
  const at = PULL_AT;
  const merged = counts.merged ?? 0, closed = counts.closed ?? 0;
  const numbers = ids ?? Array.from({ length: merged + closed }, (_, i) => i + 1);
  const people = selected ?? numbers;
  if (url.includes("/collaborators/")) return Response.json({ permission: "write" });
  if (url.includes("/issues?")) return Response.json(numbers.map((number, i) => ({
    number, pull_request: { merged_at: i < merged ? at : null }, closed_at: at, updated_at: at, user: { type: "User", login: "author" },
  })));
  const { query = "", variables = {} } = JSON.parse(String(init?.body ?? "{}")) as { query?: string; variables?: { ids?: string[] } };
  const pulls = [...query.matchAll(/(p\d+):pullRequest\(number:(\d+)\)/gu)].map(([, alias, key]) => [alias!, Number(key)] as const);
  const said = (number: number) => people.includes(number) ? [{ id: `IC_${number}`, author: { __typename: "User", login: "reviewer" }, updatedAt: at, createdAt: at }] : [];
  if (query.includes("HarvestPeople")) {
    return Response.json({ data: { repository: Object.fromEntries(pulls.map(([alias, number]) => [alias, {
      reviews: { totalCount: 0, nodes: [] }, comments: { totalCount: said(number).length, nodes: said(number) } }])) } });
  }
  if (query.includes("HarvestChanges")) {
    return Response.json({ data: { repository: Object.fromEntries(pulls.map(([alias, number]) => [alias, {
      number, mergedAt: numbers.indexOf(number) < merged ? at : null, closedAt: at, state: "CLOSED",
      reviews: { nodes: [] }, comments: { nodes: said(number) } }])) } });
  }
  if (query.includes("HarvestCommentText")) {
    return Response.json({ data: { nodes: (variables.ids ?? []).map(id => ({ id, updatedAt: at, body: "Please keep the options explicit." })) } });
  }
}

function stubGithub(counts: { merged?: number; closed?: number; issue?: number } = { merged: 3, closed: 2 }) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const response = githubReadFixture(url, init, counts);
    if (response) return response;
    if (url !== "https://api.github.com/graphql") throw new Error(`Unexpected forge request ${url}`);
    const { variables } = JSON.parse(String(init?.body)) as { variables: Record<string, string | null> };
    const seen = new Set<string>();
    return Response.json({ data: Object.fromEntries(Object.entries(variables).flatMap(([key, term]) => {
      if (!term) return [];
      const lane = term.includes("is:issue") ? "issue" : term.includes("is:merged") ? "merged" : "closed";
      const issueCount = seen.has(lane) ? 0 : counts[lane as "merged"] ?? 0;
      seen.add(lane);
      return [[`s${key.slice(1)}`, { issueCount, pageInfo: { hasNextPage: false } }]];
    })) });
  }));
}

function addRemote(): void {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  stubGithub();
}

it("s and S skip from the offer, in rich and plain, and no other key starts it", async () => {
  addRemote();
  for (const [key, rich] of [["s", new Rich()], ["S", undefined]] as const) {
    const screen: string[] = [];
    const write = vi.fn();
    const block = rich ? new TerminalBlock(line => screen.push(line)) : undefined;
    await offerLearning({
      root, projectId, write, interactive: true, explicit: true, agent: "codex", rich,
      screenWrite: line => screen.push(line), ...(block ? { block } : {}), read: async () => key,
    });
    expect(write.mock.calls.flat()).toEqual([SKIPPED]);
    expect(stripVTControlCharacters(screen.join("\n"))).toContain("[Enter] start (recommended)   [d] details   [s] skip");
    expect(stripVTControlCharacters(screen.join("\n"))).not.toContain("Which agent should run it?");
    expect(stripVTControlCharacters(screen.join("\n"))).toContain("recommended");
    expect(stripVTControlCharacters(screen.join("\n"))).not.toMatch(/tokens of your plan|token ceiling|% of your/u);
  }
  const ignored = ["x", "space", "quit"];
  const declined = vi.fn();
  await offerLearning({
    root, projectId, write: declined, interactive: true, explicit: true, agent: "codex",
    screenWrite: () => undefined, read: async () => ignored.shift() ?? "quit",
  });
  expect(ignored).toEqual([]);
  expect(declined.mock.calls.flat()).toEqual([NOT_STARTED]);
  expect(skipValue()).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
  const reader = openRecordReadOnly()!;
  try { expect(reader.get("SELECT count(*) AS n FROM jobs")).toEqual({ n: 0 }); }
  finally { reader.close(); }
  expect(background.ensureBackground).not.toHaveBeenCalled();
});

it("a saved skip is one quiet line on the next mex, and mex learn can start or skip again", async () => {
  addRemote();
  const first = vi.fn();
  await offerLearning({ root, projectId, write: first, interactive: true, explicit: true, confirm: async () => "skip" });
  expect(first.mock.calls.flat().filter(line => line !== READING)).toEqual([SKIPPED]);
  const saved = skipValue();
  expect(saved).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
  vi.stubEnv("MEX_SETUP_BACKGROUND_AGENTS", "");
  const read = vi.fn(async () => { throw new Error("read a key"); });
  const again = vi.fn();
  const fetch = vi.mocked(globalThis.fetch);
  const fetches = fetch.mock.calls.length;
  await offerLearning({ root, projectId, write: again, interactive: true, explicit: false, read });
  expect(again.mock.calls.flat()).toEqual([SKIPPED_LATER]);
  expect(read).not.toHaveBeenCalled();
  expect(fetch.mock.calls.length).toBe(fetches);
  const script = vi.fn();
  await offerLearning({ root, projectId, write: script, interactive: false, explicit: false });
  expect(script.mock.calls.flat()).toEqual([SKIPPED_LATER]);

  const offered = vi.fn(async () => "skip" as const);
  const repeat = vi.fn();
  await offerLearning({ root, projectId, write: repeat, interactive: true, explicit: true, confirm: offered });
  expect(offered).toHaveBeenCalledTimes(1);
  expect(repeat.mock.calls.flat()).toEqual([SKIPPED]);
  expect(skipValue()).not.toBe(saved);

  vi.mocked(background.ensureBackground).mockReturnValue({ started: false, reason: "disabled" });
  const started = vi.fn();
  await offerLearning({ root, projectId, write: started, interactive: true, explicit: true, confirm: async () => true });
  expect(started.mock.calls.flat().join("\n")).toContain("Deep analysis:");
  expect(skipValue()).toBeUndefined();
  const reader = openRecordReadOnly()!;
  try { expect(reader.get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE kind='learn-deeper'")!.n).toBe(1); }
  finally { reader.close(); }
});

it("says the skip is only for now when it cannot be saved", async () => {
  addRemote();
  const open = record.openRecord;
  let locked = false;
  vi.spyOn(record, "openRecord").mockImplementation(options => {
    if (locked) throw new Error("locked");
    return open(options);
  });
  const write = vi.fn();
  await offerLearning({ root, projectId, write, interactive: true, explicit: true, confirm: async () => { locked = true; return "skip"; } });
  expect(write.mock.calls.flat().filter(line => line !== READING)).toEqual([SKIPPED_FOR_NOW]);
  locked = false;
  expect(skipValue()).toBeUndefined();
  assertNoLearningSaved();
});

it("omits estimates from the offer and dry run when there is nothing to learn", async () => {
  git("rm", "-q", "CONTRIBUTING.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Remove the guide");
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  stubGithub({ merged: 0, closed: 0, issue: 0 });
  const confirm = vi.fn(async () => "start" as const);
  const write = vi.fn();
  await offerLearning({ root, projectId, write, interactive: true, explicit: true, confirm });
  expect(confirm).not.toHaveBeenCalled();
  const text = write.mock.calls.flat().join("\n");
  expect(text).toContain("Deep analysis found no sources to learn from here");
  expect(text).not.toMatch(/Estimate |ceiling|tokens of your plan|% of your/u);
  const preview = vi.fn();
  await offerLearning({ root, projectId, write: preview, interactive: false, dryRun: true, explicit: true });
  expect(preview.mock.calls.flat().join("\n")).not.toMatch(/tokens?|ceiling|estimate/iu);
  assertNoLearningSaved();
});

it("skips from the agent list before any job is queued", async () => {
  addRemote();
  const screen: string[] = [];
  const write = vi.fn();
  await offerLearning({
    root, projectId, write, interactive: true, explicit: true,
    screenWrite: line => screen.push(line), read: async () => "s",
  });
  expect(screen.join("\n")).toContain("[s] skip");
  expect(write.mock.calls.flat()).toEqual([SKIPPED]);
  expect(skipValue()).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
  const reader = openRecordReadOnly()!;
  try { expect(reader.get("SELECT count(*) AS n FROM jobs")).toEqual({ n: 0 }); }
  finally { reader.close(); }
  expect(background.ensureBackground).not.toHaveBeenCalled();
});

function githubResponse(url: string, init?: RequestInit): Response {
  const response = githubReadFixture(url, init);
  if (response) return response;
  if (url !== "https://api.github.com/graphql") throw new Error(`Unexpected forge request ${url}`);
  const { variables } = JSON.parse(String(init?.body)) as { variables: Record<string, string | null> };
  const seen = new Set<string>();
  return Response.json({ data: Object.fromEntries(Object.entries(variables).flatMap(([key, term]) => {
    if (!term) return [];
    const lane = term.includes("is:issue") ? "issue" : term.includes("is:merged") ? "merged" : "closed";
    const issueCount = seen.has(lane) ? 0 : lane === "merged" ? 3 : lane === "closed" ? 2 : 0;
    seen.add(lane);
    return [[`s${key.slice(1)}`, { issueCount, pageInfo: { hasNextPage: false } }]];
  })) });
}

it("prints that review history is being read before a request completes", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const lines: string[] = [];
  const reading = "Deep analysis: reading example/memory's review history";
  let seen = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (!seen && url.includes("/issues?")) {
      seen = true;
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(lines).toEqual([reading]);
    }
    return githubResponse(url, init);
  }));
  await offerLearning({ root, projectId, write: line => lines.push(line), interactive: true, explicit: true, confirm: async () => false });
  expect(lines.filter(line => line.includes("example/memory's review history"))).toEqual([reading]);
  expect(lines.join("\n")).not.toMatch(/\d+ of [\d,]+ pull requests/u);
  expect(lines.join("\n")).not.toContain("[s]");
});

it("keeps progress indeterminate during listing, then advances against one total", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const drawn: string[] = [];
  const block = new TerminalBlock(line => drawn.push(line));
  const numbers = Array.from({ length: 24 }, (_, i) => i + 1);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/issues?")) await new Promise(resolve => setTimeout(resolve, 400));
    const query = (JSON.parse(String(init?.body ?? "{}")) as { query?: string }).query ?? "";
    if (query.includes("HarvestChanges")) {
      await new Promise(resolve => setTimeout(resolve, query.includes("number:1)") ? 750 : 350));
    }
    const result = githubReadFixture(url, init, { merged: 24 }, numbers);
    if (!result) throw new Error("Unexpected forge request");
    return result;
  }));
  const confirm = vi.fn(async () => false);
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, rich: new Rich(), block, confirm });
  const text = stripVTControlCharacters(drawn.join("\n")).replace(/\s+/gu, " ");
  expect(confirm).toHaveBeenCalledOnce();
  expect(text).toContain("review history on GitHub");
  expect(text).toContain("reading pull requests");
  const frames = [...text.matchAll(/(\d+) of (\d+) pull requests/gu)];
  expect(frames.length).toBeGreaterThan(1);
  expect(frames.every(frame => frame[2] === "24")).toBe(true);
  expect(frames.some(frame => frame[1] === "0")).toBe(true);
  const counts = frames.map(frame => Number(frame[1]));
  expect(counts).toEqual([...counts].sort((a, b) => a - b));
  expect(renderReviewProgress({ listed: 24 }, { rich: new Rich() }).join(" ")).toContain("Checking 24 pull requests for comments or descriptions from people.");
});

it("only reads selected pull requests and explains what the others lacked", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const heavy = new Set<number>();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const query = (JSON.parse(String(init?.body ?? "{}")) as { query?: string }).query ?? "";
    if (query.includes("HarvestChanges")) {
      for (const match of query.matchAll(/pullRequest\(number:(\d+)\)/gu)) heavy.add(Number(match[1]));
    }
    const response = githubReadFixture(url, init, { merged: 5, closed: 2 }, [11, 12, 13, 14, 15, 21, 22], [11, 12, 15, 22]);
    if (!response) throw new Error("Unexpected forge request");
    return response;
  }));
  const confirm = vi.fn(async (_quote: readonly string[], _details: readonly string[]) => false);
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm });
  expect([...heavy].sort()).toEqual([11, 12, 15, 22]);
  const [quote, details] = confirm.mock.calls[0]!;
  expect(quote[0]).toContain("MEX read 4 pull requests with comments or descriptions from people; 3 more had only bot comments or nothing to read.");
  expect(quote[0]).not.toContain("weekly");
  expect(details).toContain("What it reads: 4 pull requests (reviews, discussions, descriptions), 1 contributor doc · last 18 months");
});

async function countWhileBlocked(rich: Rich | undefined): Promise<string[]> {
  addRemote();
  const real = harvest.planHarvest;
  vi.spyOn(harvest, "planHarvest").mockImplementation(async (...args) => {
    // Let the child spinner receive its line, then block the main thread the way doc classification does.
    await new Promise(resolve => setTimeout(resolve, 80));
    const start = Date.now();
    while (Date.now() - start < 400) { /* classifying docs does not yield */ }
    return real(...args);
  });
  const stop = new AbortController();
  const reviewRun = { window: { since: "2025-06-01T00:00:00.000Z", until: new Date().toISOString() }, signal: stop.signal, stop: () => stop.abort(),
    progress: { access: { source: { host: "github.com" as const, slug: "example/memory" }, visibility: "public" as const }, listed: 9000, total: 5000, done: 0 },
    result: new Promise<never>(() => {}) };
  const painted: string[] = [];
  const confirm = vi.fn(async () => false);
  await offerLearning({
    root, projectId, write: () => {}, screenWrite: line => { painted.push(String(line)); },
    interactive: true, explicit: true, confirm, reviewRun, captureStatus: true, ...(rich ? { rich } : {}),
  });
  expect(confirm).toHaveBeenCalled();
  return painted;
}

it("keeps one moving line while it counts past fixes on a rich screen", async () => {
  const painted = await countWhileBlocked(new Rich());
  const line = painted.find(item => item.includes("Counting past fixes and contributor docs"));
  expect(line).toBeDefined();
  expect(line).not.toContain("\n");
  const marks = [...String(line).matchAll(/\r\x1b\[2K(.) /gu)].map(match => match[1]);
  expect(new Set(marks).size).toBeGreaterThan(1);
}, 20_000);

it("prints the counting line once on a plain screen and does not redraw it", async () => {
  const painted = await countWhileBlocked(undefined);
  const lines = painted.filter(item => item.includes("Counting past fixes and contributor docs"));
  expect(lines).toEqual(["Counting past fixes and contributor docs"]);
  expect(lines[0]).not.toMatch(/\r|\x1b/u);
}, 20_000);

it.each(["prompt", "pull", "adr", "revert", "doc", "header", "expired"] as const)(
  "checks recent decisions when there are no triage or doc batches (%s)", async kind => {
    git("rm", "-q", "CONTRIBUTING.md");
    commitFixture("Remove the guide");
    git("remote", "add", "origin", "https://github.com/example/memory.git");
    stubGithub({ merged: 0, closed: 0 });
    vi.mocked(agents.detectAgents).mockReturnValue([
      listedAgent("claude-code", "Claude Code", 4),
      listedAgent("codex", "Codex", 1),
    ]);
    const at = new Date(Date.now() - 86_400_000).toISOString();
    const point = { id: "7", at };
    const cursor: harvest.HarvestCursor = { sources: {} };
    if (kind === "prompt" || kind === "header") {
      cursor.recentPulls = [{ source: "merged", point, title: "Keep the wire format stable", paths: ["src/api.ts"],
        texts: kind === "header" ? [] : [{ at, cite: true, text: "Preserve the old field name because clients still depend on it." }] }];
    } else if (kind === "pull" || kind === "expired") {
      cursor.recentRefs = [{ source: "merged", point: kind === "pull" ? point : { id: "7", at: "2000-01-01T00:00:00.000Z" } }];
    } else cursor.recentLocal = [{ source: kind, point: { at, id: kind === "revert" ? "a".repeat(40) : "guide.md" } }];
    // Simulate the recent lane of a completed read, retaining real census and pricing.
    const preview = harvest.previewHarvest;
    vi.spyOn(harvest, "previewHarvest").mockImplementation((plan, deps, _, capture) => preview(plan, deps, cursor, capture));
    const keys = ["down", "enter", "enter"];
    const read = vi.fn(async () => keys.shift() ?? "quit");
    const write = vi.fn();
    await offerLearning({ root, projectId, write, interactive: true, explicit: true, screenWrite: () => {}, read });
    const reader = openRecordReadOnly()!;
    try {
      const job = reader.get<JobRow>("SELECT * FROM jobs WHERE kind=?", LEARN_KIND);
      if (kind === "header" || kind === "expired" || kind === "doc") {
        expect(read).not.toHaveBeenCalled();
        expect(job).toBeUndefined();
        expect(write.mock.calls.flat().join("\n")).toContain("no sources");
        return;
      }
      expect(job, write.mock.calls.flat().join("\n")).toBeDefined();
      const plan = Plan.parse(JSON.parse(job!.params));
      const prompt = recentInput(cursor.recentPulls ?? [], [], plan.until, true, true, true).prompt;
      expect(Boolean(prompt)).toBe(kind === "prompt");
      const reserve = recentReservation("codex", prompt || undefined);
      expect(plan).toMatchObject({ agent: "codex", estimate: reserve.estimate,
        harvest: { ...reserve, agent: "codex", census: { triageBatches: 0, docBatches: 0 } } });
    } finally { reader.close(); }
  }, 30_000,
);

it("retains the recent-decision allowance when switching agents during a deferred read", async () => {
  addRemote();
  vi.mocked(agents.detectAgents).mockReturnValue([
    listedAgent("claude-code", "Claude Code", 4),
    listedAgent("codex", "Codex", 1),
  ]);
  const controller = new AbortController();
  const reviewRun: ReviewRun = {
    window: reviewWindow(), signal: controller.signal, stop: () => controller.abort(),
    progress: { access: { source: { host: "github.com", slug: "example/memory" }, visibility: "public" },
      listed: 9000, total: 5000, done: 500 },
    result: new Promise<never>(() => {}),
  };
  const keys = ["down", "enter", "enter"];
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true,
    screenWrite: () => {}, read: async () => keys.shift() ?? "quit", reviewRun });
  const reader = openRecordReadOnly()!;
  try {
    const job = reader.get<JobRow>("SELECT * FROM jobs WHERE kind=?", LEARN_KIND)!;
    const reserve = recentReservation("codex");
    const params = JSON.parse(job.params);
    expect(params).toMatchObject({ agent: "codex", ceiling: "unlimited",
      harvest: { agent: "codex", budget: "unlimited", estimate: params.estimate } });
    expect(params.estimate).toBeGreaterThanOrEqual(reserve.estimate);
  } finally { reader.close(); }
}, 30_000);

it("hands a long read to the analysis: the agent list shows at once and the job finishes the read", async () => {
  addRemote();
  writeFileSync(join(root, "AGENTS.md"), "# Agent\n\nYou must run the tests.\n");
  git("add", "AGENTS.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture", "-c", "commit.gpgsign=false", "commit", "-qm", "Add agent notes");
  const stop = new AbortController();
  const reviewRun = { window: { since: "2025-06-01T00:00:00.000Z", until: new Date().toISOString() }, signal: stop.signal, stop: () => stop.abort(),
    progress: { access: { source: { host: "github.com" as const, slug: "example/memory" }, visibility: "public" as const }, listed: 9000, total: 5000, done: 500 },
    result: new Promise<never>(() => {}) };
  const confirm = vi.fn(async (_quote: readonly string[], _details: readonly string[]) => true);
  const began = Date.now();
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm, reviewRun });
  expect(Date.now() - began).toBeLessThan(15_000);
  const [quote, details] = confirm.mock.calls[0]!;
  expect(quote[0]).toBe("If you start deep analysis, MEX will finish reading the review history on GitHub in the background. Deep analysis will use what it reads to find your team's rules.");
  expect(details).toContain("What it reads: review history from the last 18 months, finishing the read first");
  expect(details.join("\n")).not.toMatch(/tokens/u);
  // The setup read stops so the job can take the saved read over.
  expect(stop.signal.aborted).toBe(true);
  const reader = openRecordReadOnly()!;
  try {
    const job = reader.get<JobRow>("SELECT * FROM jobs ORDER BY rowid DESC LIMIT 1")!;
    const params = JSON.parse(job.params) as { reviewRead?: boolean; source?: { slug?: string }; estimate?: number; harvest?: { census?: { agentFiles?: number } } };
    expect(params).toMatchObject({ reviewRead: true, source: { slug: "example/memory" } });
    expect(params).toMatchObject({ ceiling: "unlimited", harvest: { budget: "unlimited" } });
    expect(params.estimate).toBeGreaterThanOrEqual(recentReservation("codex").estimate);
    expect(params.harvest?.census?.agentFiles).toBe(0);
    const seeded = readActivity({}, job.id)!;
    expect(seeded.startedAt).toBe(job.created_at);
    expect(seeded.review).toMatchObject({ done: 500, total: 5000 });
  } finally { reader.close(); }
}, 30_000);

it.each([false, true])("keeps the approved source and ceiling when a deferred read finds a different repository (legacy=%s)", async legacy => {
  addRemote();
  const stop = new AbortController();
  const reviewRun: ReviewRun = {
    window: reviewWindow(), signal: stop.signal, stop: () => stop.abort(),
    progress: { access: { source: { host: "github.com", slug: "upstream/memory" }, visibility: "public" }, listed: 9000, total: 5000, done: 0 },
    result: new Promise<never>(() => {}),
  };
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: async () => true, reviewRun });
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const job = saved();
  const plan = JSON.parse(job.params);
  expect(plan.source.slug).toBe("upstream/memory");
  expect(plan).toMatchObject({ ceiling: "unlimited", harvest: { budget: "unlimited" } });
  if (legacy) {
    // The same deferred job, approved before the upgrade with numeric limits.
    plan.ceiling = 180_000;
    plan.harvest.budget = 120_000;
    writer.db.prepare("UPDATE jobs SET params=? WHERE id=?").run(JSON.stringify(plan), job.id);
  }
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    githubReadFixture(String(input), init) ?? Response.json({ data: {} })));
  registerJobKind(createLearnKind({ model: vi.fn(async () => { throw new Error("Unexpected model call"); }) }));
  try {
    for (let step = 0; step < 8 && !["done", "done with gaps", "failed"].includes(saved().state); step++) {
      expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    }
    expect(saved().state).toBe("done with gaps");
    expect(JSON.parse(saved().params)).toMatchObject({
      source: { slug: "upstream/memory" }, ceiling: plan.ceiling, harvest: { budget: plan.harvest.budget },
    });
    expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id))
      .toMatchObject({ summary: "Source access changed. Run mex learn to start it again." });
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
}, 30_000);

it("renders saved review counts while the worker is still reading", async () => {
  addRemote();
  const stop = new AbortController();
  const reviewRun: ReviewRun = {
    window: reviewWindow(), signal: stop.signal, stop: () => stop.abort(),
    progress: { access: { source: { host: "github.com", slug: "example/memory" }, visibility: "public" }, listed: 9000, total: 5000, done: 0 },
    result: new Promise<never>(() => {}),
  };
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: async () => true, reviewRun });
  const writer = openRecord();
  const job = writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const duringRead = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(init?.body).includes("HarvestCommentText")) {
      const activity = readActivity({ home: writer.location.home }, job.id)!;
      duringRead(activity?.review?.total);
      expect(renderAnalysisActivity(root, activity, { width: 80 }).join("\n")).toContain("Read 0 of 5 pull requests.");
    }
    return githubReadFixture(String(input), init) ?? Response.json({ data: {} });
  }));
  registerJobKind(createLearnKind({ model }));
  try {
    // Where one batch ends depends on machine speed now that sorting starts while reading continues.
    // Step the job until it reads comment text, as the background worker would. A slow machine needs
    // more batches, so stop on the read or when the job has no batch left, not after a fixed count.
    for (let step = 0; step < 200 && !duringRead.mock.calls.length; step++) {
      if (await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) }) !== "ran") break;
    }
    expect(duringRead).toHaveBeenCalledWith(5);
    const live = readActivity({ home: writer.location.home }, job.id);
    expect(live).toMatchObject({ startedAt: job.created_at });
    expect(live?.review).toBeUndefined();
    expect(model).not.toHaveBeenCalled();
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
}, 30_000);

it("writes one line for every review result, and still offers when the early read missed a GitHub repo", async () => {
  const run = (result: ReviewResult): ReviewRun => {
    const stop = new AbortController();
    return { window: reviewWindow(), signal: stop.signal, stop: () => stop.abort(), progress: {}, result: Promise.resolve(result) };
  };
  const noticed: Array<[ReviewResult, string]> = [
    [{ kind: "login" }, "gh auth login"],
    [{ kind: "private" }, "can't read this repository"],
    [{ kind: "offline" }, "next `mex` tries again"],
    [{ kind: "later", retryAt: Date.now() + 3_600_000 }, "continues the read"],
    [{ kind: "shared" }, "another MEX window"],
    [{ kind: "stopped" }, "stopped before the reviews"],
    [{ kind: "off" }, "mex on"],
  ];
  addRemote();
  for (const [result, needle] of noticed) {
    const lines: string[] = [];
    const confirm = vi.fn(async () => false);
    await offerLearning({
      root, projectId, write: line => lines.push(line), interactive: true, explicit: true, confirm, reviewRun: run(result),
    });
    expect(lines.join("\n"), result.kind).toContain(needle);
    expect(confirm, result.kind).not.toHaveBeenCalled();
  }
  for (const kind of ["none", "unread"] as const) {
    const lines: string[] = [];
    const confirm = vi.fn(async () => false);
    await offerLearning({
      root, projectId, write: line => lines.push(line), interactive: true, explicit: true, confirm, reviewRun: run({ kind }),
    });
    expect(confirm, kind).toHaveBeenCalled();
    expect(lines.join("\n"), kind).not.toContain("needs a GitHub remote");
  }
  const readyLines: string[] = [];
  const readyConfirm = vi.fn(async () => false);
  await offerLearning({
    root, projectId, write: line => readyLines.push(line), interactive: true, explicit: true, confirm: readyConfirm,
    reviewRun: run({
      kind: "ready",
      snapshot: {
        access: { source: { host: "github.com", slug: "example/memory" }, visibility: "public" },
        items: [], rows: new Map(), listed: 0, checkedAt: 1,
      },
    }),
  });
  expect(readyLines.join("\n")).toContain("no review history yet");
  expect(readyConfirm).toHaveBeenCalled();
  const missed: string[] = [];
  const missedConfirm = vi.fn(async () => false);
  await offerLearning({
    root, projectId, write: line => missed.push(line), interactive: true, explicit: true, confirm: missedConfirm,
    remote: { ok: false },
  });
  expect(missed.join("\n")).toContain("Deep analysis couldn't read the Git remote. Run `mex learn` to try again.");
  expect(missedConfirm).not.toHaveBeenCalled();
}, 60_000);

it("gives up a finished read's lock when the analysis starts, so the job does not wait behind setup", async () => {
  addRemote();
  const stop = new AbortController();
  const reviewRun: ReviewRun = {
    window: reviewWindow(), signal: stop.signal, stop: () => stop.abort(), progress: {},
    result: Promise.resolve({ kind: "ready", snapshot: {
      access: { source: { host: "github.com", slug: "example/memory" }, visibility: "public" },
      items: [], rows: new Map(), listed: 0, checkedAt: 1,
    } }),
  };
  const confirm = vi.fn(async () => true);
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm, reviewRun });
  expect(confirm).toHaveBeenCalled();
  // setup holds a finished read's lock while its screen is up; the job reads as soon as it starts.
  expect(stop.signal.aborted).toBe(true);
}, 60_000);

it("asks for GitHub sign-in without sending an anonymous request", async () => {
  vi.spyOn(forge, "hostToken").mockResolvedValue(undefined);
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const lines: string[] = [];
  const confirm = vi.fn(async () => false);
  await offerLearning({ root, projectId, write: line => lines.push(line), interactive: true, explicit: true, confirm });
  expect(lines).toEqual(["Deep analysis needs a GitHub sign-in to read your reviews. Run `gh auth login`, then `mex` again."]);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
});


it("s during preparation does not skip, and the read still reaches the offer", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => githubResponse(url, init)));
  let reads = 0;
  const confirm = vi.fn(async () => false);
  const write = vi.fn();
  await offerLearning({
    root, projectId, write, interactive: true, explicit: true, confirm,
    prepareRead: () => {
      reads++;
      return reads === 1 ? Promise.resolve("s") : new Promise(() => {});
    },
  });
  expect(reads).toBeGreaterThan(1);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(skipValue()).toBeUndefined();
  expect(write.mock.calls.flat().join("\n")).not.toContain("[s]");
  const reader = openRecordReadOnly()!;
  try { expect(reader.get("SELECT count(*) AS n FROM jobs")).toEqual({ n: 0 }); }
  finally { reader.close(); }
  expect(background.ensureBackground).not.toHaveBeenCalled();
});

it("Esc during preparation saves nothing and queues nothing", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
    const stop = () => reject(new DOMException("The operation was aborted.", "AbortError"));
    if (init?.signal?.aborted) { stop(); return; }
    init?.signal?.addEventListener("abort", stop, { once: true });
  })));
  const confirm = vi.fn(async () => true);
  const write = vi.fn();
  await offerLearning({ root, projectId, write, interactive: true, explicit: true, confirm, prepareRead: async () => "quit" });
  expect(write.mock.calls.flat().filter(line => line !== READING)).toEqual([NOT_STARTED]);
  expect(skipValue()).toBeUndefined();
  expect(confirm).not.toHaveBeenCalled();
  const reader = openRecordReadOnly()!;
  try { expect(reader.get("SELECT count(*) AS n FROM jobs")).toEqual({ n: 0 }); }
  finally { reader.close(); }
});

it("Enter during preparation does not start deep analysis", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => githubResponse(url, init)));
  let reads = 0;
  const confirm = vi.fn(async () => false);
  const write = vi.fn();
  await offerLearning({
    root, projectId, write, interactive: true, explicit: true, confirm,
    prepareRead: () => {
      reads++;
      return reads === 1 ? Promise.resolve("enter") : new Promise(() => {});
    },
  });
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(skipValue()).toBeUndefined();
  const reader = openRecordReadOnly()!;
  try { expect(reader.get("SELECT count(*) AS n FROM jobs")).toEqual({ n: 0 }); }
  finally { reader.close(); }
  expect(background.ensureBackground).not.toHaveBeenCalled();
});

it("says how many pull requests were read, and merges repeated gaps", () => {
  expect(offerIntroduction("novu", 4790, 1200, ["5 reverted fixes", "84 contributor docs"])).toBe(
    "MEX read the newest 1,200 of novu's pull requests, with their reviews and discussions, plus 5 reverted fixes and 84 contributor docs. The next `mex` continues the read. Deep analysis turns them into the rules your team keeps repeating, in the background with your agent.",
  );
  // The read stopped short: the count leaves out what bots opened, and says where the rest goes.
  expect(offerIntroduction("novu", 3377, 2189, ["5 reverted fixes"], { bots: 1438 })).toBe(
    "MEX read the newest 2,189 of novu's pull requests from people, with their reviews and discussions, plus 5 reverted fixes, and skipped 1,438 opened by bots. The next `mex` continues the read. Deep analysis turns them into the rules your team keeps repeating, in the background with your agent.",
  );
  expect(offerIntroduction("novu", 3377, 2189, [], { bots: 1438, weekly: false })).toBe(
    "MEX read the newest 2,189 of novu's pull requests from people, with their reviews and discussions, and skipped 1,438 opened by bots. The next `mex` continues the read. Deep analysis turns them into the rules your team keeps repeating, in the background with your agent.",
  );
  expect(offerIntroduction("hono", 1230, 1230, ["12 past fixes"], { bots: 1, weekly: false })).toBe(
    "MEX read hono's 1,230 pull requests from people (1 opened by a bot was skipped), with their reviews and discussions, plus 12 past fixes. Deep analysis turns them into the rules your team keeps repeating. It runs in the background with your agent, so you can keep working.",
  );
  expect(offerIntroduction("repo", 0, 0, ["1 contributor doc"], { bots: 3 })).toBe(
    "MEX read repo's history, plus 1 contributor doc, and skipped 3 pull requests opened by bots. Deep analysis turns them into the rules your team keeps repeating. It runs in the background with your agent, so you can keep working.",
  );
  for (const intro of [offerIntroduction("novu", 3377, 2189, ["5 reverted fixes"], { bots: 1438 }), offerIntroduction("hono", 1230, 1230, [], { bots: 4 })]) {
    expect(intro.split(/(?<=\.) (?=[A-Z])/u)).toHaveLength(3);
  }
  expect(offerIntroduction("repos", 4, 4, [])).toBe(
    "MEX read repos' 4 pull requests, with their reviews and discussions. Deep analysis turns them into the rules your team keeps repeating. It runs in the background with your agent, so you can keep working.",
  );
  expect(offerIntroduction("repo", 5, 0, ["1 contributor doc"])).not.toContain("newest");
  const coverage = "Analyses 1,060 of the 1,189 pull requests with comments from people (the newest); the rest would pass the run's limit.";
  const covered = offerIntroduction("novu", 1189, 1189, ["84 contributor docs"], { omitted: 3673, coverage });
  expect(covered).toContain(coverage);
  expect(covered).not.toContain("later pull requests");
  expect(covered).toContain("MEX read 1,189 pull requests with comments or descriptions from people");
  expect(partialReadLine(1200, 4790)).toBe("Read 1,200 pull requests. The next `mex` continues the read.");
  expect(partialReadLine(1200, 4790, false)).toBe("Read 1,200 pull requests. The next `mex` continues the read.");
  expect(partialReadLine(5, 5)).toBeUndefined();
  const one = new Gaps();
  one.withheld(false);
  one.withheld(true);
  expect(one.list()).toEqual([
    "Privacy checks withheld 1 source text.",
    "Privacy checks withheld 1 code region or hunk.",
  ]);
  const more = new Gaps();
  more.withheld(false);
  more.withheld(false);
  expect(mergeGapLines([...one.list(), ...more.list(), "Learning left out later pull requests to stay within its limit."])).toEqual([
    "Learning left out later pull requests to stay within its limit.",
    "Privacy checks withheld 3 source texts and 1 code region.",
  ]);
  expect(mergeGapLines(["Privacy checks withheld 1 code region or hunk."])).toEqual([
    "Privacy checks withheld 1 code region or hunk.",
  ]);
  expect(mergeGapLines([
    "Privacy checks withheld 1 code region or hunk.",
    "Privacy checks withheld 2 code regions or hunks.",
  ])).toEqual(["Privacy checks withheld 3 code regions or hunks."]);
});

const row = (label: string, text: string) => `  ${label.padEnd(16)}${text}`;

it("groups dry-run gaps by meaning, sums repeats, and prints nothing when nothing was left out", () => {
  expect(leftOutLines([])).toEqual([]);
  expect(groupLeftOut([])).toEqual([]);
  expect(leftOutLines([
    "Privacy checks withheld 1 source text.",
    "Privacy checks withheld 2 source texts.",
  ])).toEqual([
    "What MEX left out",
    row("Held back", "3 texts, by the privacy check"),
  ]);
  expect(leftOutLines(mergeGapLines([
    "Privacy checks withheld 1 source text.",
    "Privacy checks withheld 1 code region or hunk.",
    "Privacy checks withheld 2 source texts.",
  ]))).toEqual([
    "What MEX left out",
    row("Held back", "3 texts and 1 code region, by the privacy check"),
  ]);
  expect(groupLeftOut([
    "Some discussion comments or reviews exceeded the page limit.",
    "Some discussion comments or reviews exceeded the page limit.",
  ])).toEqual([{ label: "Cut short", text: "long discussions" }]);
  expect(groupLeftOut([
    "The thread page limit left 4 review threads unread.",
    "The thread page limit left 7 review threads unread.",
  ])).toEqual([{ label: "Cut short", text: "11 review threads past the page limit" }]);
  expect(leftOutLines([
    "Learning left out later pull requests to stay within its limit.",
    "Privacy checks withheld 2 source texts.",
    "Privacy checks withheld 1 source text.",
    "Privacy checks withheld 1 code region or hunk.",
    "Local history was limited to the newest 2000 commits.",
    "Review threads on changes the team later reverted were left out.",
    "Some discussion comments or reviews exceeded the page limit.",
    "Some thread replies exceeded the reply limit.",
    "Some changed paths exceeded the file page limit.",
    "Some authors' write access could not be verified.",
    "Some reverts had no recorded reason.",
    "Learning reached its forge request budget.",
    "Some reviewed files exceeded the forge request budget.",
  ])).toEqual([
    "What MEX left out",
    row("Not read", "history before the newest 2,000 commits · threads on changes the team later reverted"),
    row("Cut short", "long discussions · long reply chains · pull requests with many changed files"),
    row("Held back", "3 texts and 1 code region, by the privacy check"),
    row("Couldn't check", "write access for some authors · the reason for some reverts"),
    row("Stopped early", "later pull requests, so this run stays within its limit · the review read reached its request limit"),
  ]);
  const rich = new Rich();
  const gaps = ["Some reverts had no recorded reason."];
  const plain = leftOutLines(gaps);
  const coloured = leftOutLines(gaps, label => rich.dim(label));
  expect(coloured.map(line => stripVTControlCharacters(line))).toEqual(plain);
  expect(plain.join("")).not.toContain("\x1b");
  expect(coloured[1]).toContain(rich.dim("Couldn't check".padEnd(16)));
});

it("keeps an unknown gap line under Other, once", () => {
  const unknown = "A source gap with no group.";
  expect(groupLeftOut([
    unknown,
    "Learning left out later pull requests and contributor docs to stay within its limit.",
    unknown,
    "Another line nobody grouped.",
  ])).toEqual([
    { label: "Stopped early", text: "later pull requests and contributor docs, so this run stays within its limit" },
    { label: "Other", text: `${unknown} · Another line nobody grouped.` },
  ]);
  const rich = new Rich();
  const plain = leftOutLines([unknown, unknown]);
  const coloured = leftOutLines([unknown, unknown], label => rich.dim(label));
  expect(coloured.map(line => stripVTControlCharacters(line))).toEqual(plain);
  expect(plain).toEqual(["What MEX left out", row("Other", unknown)]);
  expect(plain.join("")).not.toContain("\x1b");
  expect(coloured[1]).toContain(rich.dim("Other".padEnd(16)));
});

/** Arguments of `.messages.add(…)`, including a sentence that has parentheses. */
function addedArguments(source: string): string[] {
  const args: string[] = [];
  const needle = ".messages.add(";
  let from = 0;
  while (from < source.length) {
    const start = source.indexOf(needle, from);
    if (start < 0) break;
    let i = start + needle.length;
    let depth = 1;
    while (i < source.length && depth > 0) {
      const ch = source[i]!;
      if (ch === "'" || ch === '"') {
        i++;
        while (i < source.length && source[i] !== ch) i += source[i] === "\\" ? 2 : 1;
        i++;
        continue;
      }
      if (ch === "`") {
        i++;
        while (i < source.length && source[i] !== "`") {
          if (source[i] === "\\") { i += 2; continue; }
          if (source[i] === "$" && source[i + 1] === "{") {
            i += 2;
            let inner = 1;
            while (i < source.length && inner > 0) {
              if (source[i] === "{") inner++;
              else if (source[i] === "}") inner--;
              i++;
            }
            continue;
          }
          i++;
        }
        i++;
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      i++;
    }
    args.push(source.slice(start + needle.length, i - 1));
    from = i;
  }
  return args;
}

function harvestGapMessages(): string[] {
  const root = fileURLToPath(new URL("../harvest/", import.meta.url));
  const files = readdirSync(root).filter(name => name.endsWith(".ts")).map(name => join(root, name));
  const messages: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const constants = new Map<string, string>();
    for (const match of source.matchAll(/^(?:export )?const ([A-Z][A-Z0-9_]*) = "([^"\\]*)";/gm)) constants.set(match[1]!, match[2]!);
    for (const arg of addedArguments(source)) {
      const quoted = [...arg.matchAll(/"([^"\\]*)"/g)].map(item => item[1]!);
      const templates = [...arg.matchAll(/`([^`]*)`/g)].map(item => item[1]!.replace(/\$\{[^}]+\}/g, "2000"));
      messages.push(...quoted, ...templates);
      if (quoted.length || templates.length) continue;
      // `gap` only forwards a line already recorded. Any other name must be a string constant in this file.
      const names = [...arg.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)].map(item => item[1]!).filter(name => name !== "gap");
      if (!names.length) continue;
      for (const name of names) {
        const value = constants.get(name);
        if (!value) throw new Error(`${file} passes ${name} to a gap with no string in that file`);
        messages.push(value);
      }
    }
  }
  return [...new Set(messages)];
}

it("maps every harvest gap message, so a new one cannot disappear", () => {
  const messages = harvestGapMessages();
  expect(messages.length).toBeGreaterThan(20);
  expect(messages).toContain("Review history requires an authenticated GitHub source.");
  expect(messages).toContain("Local history was limited to the newest 2000 commits.");
  expect(messages).toContain("GitHub returned an incomplete list of thread replies.");
  expect(messages).toContain("Review threads on changes the team later reverted were left out.");
  for (const message of messages) {
    const rows = groupLeftOut([message]);
    expect(rows.length, message).toBeGreaterThan(0);
    expect(rows, message).not.toContainEqual({ label: "Other", text: message });
  }
  expect(groupLeftOut(["A source gap with no group."])).toEqual([
    { label: "Other", text: "A source gap with no group." },
  ]);
});

function listedAgent(id: AgentStatus["id"], name: string, sessions: number, ok = true, reason = "not signed in"): AgentStatus {
  return {
    id, name, installed: true, cli: "tool", hooks: "supported", sessions7d: sessions,
    runner: ok
      ? { ok: true, best: null, cheap: null, usage: "reported", models: "Opus writes the rules, Haiku checks them" }
      : { ok: false, reason },
  };
}

it("offers only Claude Code and Codex, then confirms before anything starts", async () => {
  addRemote();
  vi.mocked(agents.detectAgents).mockReturnValue([
    listedAgent("claude-code", "Claude Code", 4),
    listedAgent("codex", "Codex", 1),
    listedAgent("cursor", "Cursor", 9, false, "can't be limited to reading yet: its hooks can still run commands"),
    listedAgent("gemini", "Gemini CLI", 3),
  ]);
  const screen: string[] = [];
  const keys = ["d", "down", "d", "enter", "s", "d", "x", "b", "enter", "quit", "enter", "enter"];
  const write = vi.fn();
  await offerLearning({
    root, projectId, write, interactive: true, explicit: true,
    screenWrite: line => screen.push(line), read: async () => keys.shift() ?? "quit",
  });
  const text = screen.join("\n");
  const flat = text.replace(/\s+/g, " ");
  expect(text).toContain("[Enter] start (recommended)   [d] details   [s] skip");
  expect(text).toContain("you use it most");
  expect(text).toContain("uses your Claude Code account");
  expect(text).toContain("uses your Codex account");
  expect(text).not.toContain("uses your Claude plan");
  expect(text).not.toContain("uses your ChatGPT plan");
  expect(text).toContain("What it reads:");
  expect(text).toContain("What it found:");
  expect(text).not.toContain("Source gap");
  expect(text).not.toContain("Opus");
  expect(text).not.toContain("gpt-");
  expect(text).not.toContain("MEX also supports");
  expect(flat).toContain(COMING_SOON);
  expect(text).not.toContain("Cursor  (");
  const question = text.lastIndexOf("Start deep analysis with Codex?");
  expect(question).toBeGreaterThan(0);
  const confirm = text.slice(question);
  expect(confirm.replace(/\s+/g, " ")).toContain("It uses your Codex account and runs in the background.");
  expect(confirm.replace(/\s+/g, " ")).toContain("Subscription or usage billing depends on the client and is unknown.");
  expect(confirm.replace(/\s+/g, " ")).toContain("Usage depends on how much history mex reads.");
  expect(confirm.replace(/\s+/g, " ")).not.toMatch(/uses your ChatGPT plan|uses your Claude plan|guaranteed/iu);
  expect(confirm.replace(/\s+/g, " ")).toContain("cannot tell whether this account is billed as a subscription or by API usage");
  expect(confirm.replace(/\s+/g, " ")).toContain("cannot see that sign-in's permissions");
  expect(confirm).toContain("[Enter] start   [b] go back");
  expect(confirm).not.toContain("[s]");
  expect(confirm).not.toContain("[d]");
  expect(keys).toEqual([]);
  expect(write.mock.calls.flat().join("\n")).toMatch(/Deep analysis: (started with Codex|queued)/u);
  const reader = openRecordReadOnly()!;
  try { expect(reader.setting(projectId, "learning.agent")).toBe("codex"); }
  finally { reader.close(); }
});

it("goes back from the confirm without starting, and Esc on the list saves nothing", async () => {
  addRemote();
  const screen: string[] = [];
  const keys = ["enter", "b", "enter", "quit", "quit"];
  const write = vi.fn();
  await offerLearning({
    root, projectId, write, interactive: true, explicit: true,
    screenWrite: line => screen.push(line), read: async () => keys.shift() ?? "quit",
  });
  const text = screen.join("\n");
  expect(text).toContain("Start deep analysis with Codex?");
  expect(text.lastIndexOf("[Enter] start (recommended)")).toBeGreaterThan(text.indexOf("Start deep analysis with Codex?"));
  expect(keys).toEqual([]);
  expect(write.mock.calls.flat()).toEqual([NOT_STARTED]);
  expect(skipValue()).toBeUndefined();
  const reader = openRecordReadOnly()!;
  try { expect(reader.get("SELECT count(*) AS n FROM jobs")).toEqual({ n: 0 }); }
  finally { reader.close(); }
  expect(background.ensureBackground).not.toHaveBeenCalled();
});

it("says deep analysis is coming soon for an agent this beta does not run", async () => {
  expect(comingSoonAgent("cursor")).toBe(true);
  expect(comingSoonAgent("gemini")).toBe(true);
  expect(comingSoonAgent("copilot")).toBe(true);
  expect(comingSoonAgent("codex")).toBe(false);
  expect(analysisRows([
    listedAgent("claude-code", "Claude Code", 1),
    listedAgent("codex", "Codex", 0, false, "sign in to Codex"),
    listedAgent("cursor", "Cursor", 4, false, "can't be limited to reading yet"),
    listedAgent("gemini", "Gemini CLI", 2),
  ]).map(row => row.disabled ? `${row.name} ${row.note}` : `${row.name} ${row.note}`)).toEqual([
    "Claude Code uses your Claude Code account · you use it most",
    "Codex sign in to Codex",
  ]);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const { program } = await import("../../cli.js");
  const original = process.cwd();
  const code = process.exitCode;
  try {
    process.chdir(root);
    await program.parseAsync(["learn", "--agent", "cursor"], { from: "user" });
    expect(log.mock.calls.flat()).toEqual([COMING_SOON]);
    expect(error).not.toHaveBeenCalled();
    const reader = openRecordReadOnly()!;
    try { expect(reader.setting(projectId, "learning.agent")).toBeUndefined(); }
    finally { reader.close(); }
    log.mockClear();
    await program.parseAsync(["learn", "--agent", "gemini"], { from: "user" });
    expect(log.mock.calls.flat()).toEqual([COMING_SOON]);
  } finally {
    process.chdir(original);
    process.exitCode = code;
  }
});

const ALONE = "Use --raise-ceiling by itself to approve a higher limit for the waiting job.";
const START_AGAIN = "The checkout registration changed. Run `mex learn` to start it again.";

async function inRepo(run: () => Promise<void>): Promise<void> {
  const cwd = process.cwd();
  process.chdir(root);
  try { await run(); } finally { process.chdir(cwd); }
}

function queueCeilingWait(): string {
  const head = git("rev-parse", "HEAD").trim();
  const origin = { host: "github.com" as const, slug: "example/memory" };
  const params = Plan.parse({
    checkout: root, head, origin, source: origin, visibility: "public", agent: "codex", setup: "mixed",
    since: "2026-01-01T00:00:00.000Z", until: "2026-11-01T00:00:00.000Z",
    preferred: [], pulls: [], docs: [], gaps: [], estimate: 100, ceiling: 150,
  });
  const writer = openRecord();
  try {
    const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId, params });
    writer.db.prepare("UPDATE jobs SET state='waiting', reason=? WHERE id=?").run(CEILING_WAIT, job.id);
    return job.id;
  } finally { writer.close(); }
}

it("rejects extra flags on --raise-ceiling without calling the waiting job a quote", async () => {
  await inRepo(async () => {
    await expect(runLearnCommand({ raiseCeiling: true, dryRun: true })).rejects.toThrow(ALONE);
    await expect(runLearnCommand({ raiseCeiling: true, sessions: true })).rejects.toThrow(ALONE);
    await expect(runLearnCommand({ raiseCeiling: true, weekly: false })).rejects.toThrow(ALONE);
    await expect(runLearnCommand({ raiseCeiling: true, agent: "codex" })).rejects.toThrow(ALONE);
  });
  expect(ALONE).not.toMatch(/\bquote\b/iu);
  const reader = openRecordReadOnly()!;
  try { expect(reader.get("SELECT count(*) AS n FROM jobs")).toEqual({ n: 0 }); }
  finally { reader.close(); }
  expect(background.ensureBackground).not.toHaveBeenCalled();
});

it("shows the ceiling question, and tells you to start again when the checkout changes", async () => {
  const id = queueCeilingWait();
  const seen: string[] = [];
  await inRepo(async () => {
    await runLearnCommand({
      raiseCeiling: true,
      approveCeiling: async (lines, details) => {
        seen.push(...lines);
        expect(details).toEqual([]);
        return false;
      },
    });
  });
  expect(seen.join("\n")).toContain("Allow Deep analysis to use more of your");
  expect(seen.join("\n")).toContain("another allowance");
  expect(seen.join("\n")).not.toMatch(/tokens?|estimate/iu);
  expect(seen.join("\n")).not.toMatch(/\bquote\b/iu);
  const waiting = openRecord();
  try {
    expect(waiting.db.prepare("SELECT state,reason FROM jobs WHERE id=?").get(id)).toEqual({ state: "waiting", reason: CEILING_WAIT });
  } finally { waiting.close(); }
  expect(background.ensureBackground).not.toHaveBeenCalled();

  await inRepo(async () => {
    await expect(runLearnCommand({
      raiseCeiling: true,
      approveCeiling: async () => {
        const writer = openRecord();
        try { writer.db.prepare("DELETE FROM checkouts WHERE path=?").run(root); }
        finally { writer.close(); }
        return true;
      },
    })).rejects.toThrow(START_AGAIN);
  });
  expect(START_AGAIN).not.toMatch(/\bquote\b/iu);
  const unchanged = openRecord();
  try {
    expect(unchanged.db.prepare("SELECT state,reason FROM jobs WHERE id=?").get(id)).toEqual({ state: "waiting", reason: CEILING_WAIT });
  } finally { unchanged.close(); }
  expect(background.ensureBackground).not.toHaveBeenCalled();
});

const REAPPROVE = "This run needs approval again. Run mex learn to start it again.";
const FINITE_BUDGET = 120_000;
const FINITE_CEILING = 180_000;

async function queueFiniteReviewedCeilingWait(writer: RecordWriter, preparedCeiling = FINITE_CEILING) {
  addRemote();
  const head = git("rev-parse", "HEAD").trim();
  const tree = await PinnedTree.open(root, head);
  if (!tree) throw new Error("The fixture revision could not be opened.");
  const origin = { host: "github.com" as const, slug: "example/memory" };
  const window = reviewWindow();
  const planned = await harvest.planHarvest({
    checkout: root, head, defaultHead: head, source: origin, agent: "codex", ...window, budget: FINITE_BUDGET,
  }, { tree });
  const harvestPlan = { ...planned, budget: FINITE_BUDGET, estimate: Math.max(1, planned.estimate), ceiling: FINITE_CEILING };
  const plan = Plan.parse({
    checkout: root, head, origin, source: origin, visibility: "public", agent: "codex", setup: "mixed",
    branch: "main", remoteName: "origin", ...window, preferred: [], pulls: [], docs: [], gaps: [],
    estimate: harvestPlan.estimate, ceiling: FINITE_CEILING, harvest: harvestPlan, reviewRead: true,
  });
  expect(plan.ceiling).toBe(FINITE_CEILING);
  expect(plan.harvest).toMatchObject({ budget: FINITE_BUDGET, ceiling: FINITE_CEILING, mode: "backfill" });
  expect(plan.reviewRead).toBe(true);
  const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId, params: plan });
  const at = window.until;
  const text = "Please keep the options explicit.";
  const candidate = newCandidate({
    id: "gh:conversation:IC_ceiling_raise", kind: "conversation",
    link: "https://github.com/example/memory/pull/1#issuecomment-1",
    pull: 1, at, hash: sourceDigest(text), text, nodeIds: ["IC_ceiling_raise"],
    reviewers: [sourceDigest("reviewer")], changedPaths: ["CONTRIBUTING.md"],
  });
  const progress = {
    ...initialState(), phase: "triage" as const, chunks: 1, batches: 1, harvestDone: true, early: true,
    counts: { "harvested.conversation": 1, "covered-sources": 3 },
  };
  const prepared = Plan.parse({ ...plan, ceiling: preparedCeiling });
  writer.db.prepare("UPDATE jobs SET checkpoint=?, progress=? WHERE id=?").run(JSON.stringify({
    gaps: [], prepared, v2: progress,
  }), "Sorted 0 batches of source units", job.id);
  const put = writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)");
  put.run(projectId, learningRunPrefix(job.id) + "cand.0", JSON.stringify([candidate]));
  put.run(projectId, learningRunPrefix(job.id) + "triage.units.0", JSON.stringify(reviewUnits([candidate], progress.version)));
  put.run(projectId, reviewReadPrefix + "state", JSON.stringify({
    version: 4, origin: "example/memory", coveredSince: plan.since, window: { since: plan.since, until: plan.until },
    floor: plan.since, access: { source: plan.source, visibility: plan.visibility }, forkChecked: true, completeAt: Date.now(),
  }));
  const spend = enqueueModelBatch(writer, {
    agent: "codex", model: "gpt-6.1-sol", projectPath: root,
    consented: { estimate: { ...ZERO, input: FINITE_CEILING }, ceiling: FINITE_CEILING },
    job: { jobId: job.id, batch: job.batch, projectId, recordHome: writer.location.home },
  });
  expect(claimModelBatch(writer, spend)).toBeUndefined();
  recoverModelBatches(writer, Date.now(), () => false);
  expect(recordedModelSpend(writer, job.id)).toBe(FINITE_CEILING);
  writer.db.prepare("UPDATE jobs SET state='waiting', reason=? WHERE id=?").run(CEILING_WAIT, job.id);
  return { job, plan, harvestId: String(harvestPlan.id) };
}

function finiteJobCeiling(row: JobRow): number {
  const ceiling = (JSON.parse(row.params) as { ceiling?: unknown }).ceiling;
  if (typeof ceiling !== "number" || !Number.isSafeInteger(ceiling) || ceiling <= 0) {
    throw new Error("A finite ceiling is required.");
  }
  return ceiling;
}

type CeilingCheckpoint = {
  gaps?: string[];
  prepared?: {
    ceiling?: number | "unlimited";
    reviewRead?: boolean;
    harvest?: { id?: string; budget?: unknown; ceiling?: unknown };
  } & Record<string, unknown>;
  v2?: {
    phase?: string; harvestDone?: boolean; chunks?: number; triaged?: number; counts?: Record<string, number>;
  };
};

function readCeilingCheckpoint(row: JobRow): CeilingCheckpoint {
  return JSON.parse(row.checkpoint ?? "null") as CeilingCheckpoint;
}

it("resumes a prepared finite reviewed GitHub job after an accepted ceiling raise", async () => {
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  try {
    const { job, harvestId } = await queueFiniteReviewedCeilingWait(writer);
    const before = readCeilingCheckpoint(saved());
    expect(before.prepared).toMatchObject({
      ceiling: FINITE_CEILING, reviewRead: true, harvest: { id: harvestId, budget: FINITE_BUDGET },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await inRepo(async () => {
      await runLearnCommand({
        raiseCeiling: true,
        approveCeiling: async (lines, details) => {
          expect(lines.join("\n")).toContain("Allow Deep analysis to use more of your");
          expect(details).toEqual([]);
          return true;
        },
      });
    });
    expect(log.mock.calls.flat().join("\n")).toContain("Ceiling approved. See `mex jobs` for progress.");
    expect(saved()).toMatchObject({ id: job.id, state: "queued", reason: null });
    const raised = finiteJobCeiling(saved());
    expect(raised).toBeGreaterThan(FINITE_CEILING);
    expect(JSON.parse(saved().params)).toMatchObject({
      ceiling: raised, reviewRead: true, harvest: { id: harvestId, budget: FINITE_BUDGET, ceiling: FINITE_CEILING },
    });
    const approved = readCeilingCheckpoint(saved());
    expect(approved.prepared?.ceiling).toBe(raised);
    expect(approved.prepared?.harvest).toEqual(before.prepared?.harvest);
    expect(approved.v2).toEqual(before.v2);
    expect(approved.gaps).toEqual(before.gaps);
    expect({ ...approved.prepared, ceiling: FINITE_CEILING }).toEqual(before.prepared);
    const model = vi.fn(async (request: { consented?: { ceiling?: number | "unlimited" } }) => {
      expect(request.consented?.ceiling).toBe(raised);
      return {
        text: JSON.stringify({ o: [] }), selectedModel: "fixture",
        usage: { ...ZERO, model: "fixture", estimated: false },
      };
    });
    registerJobKind(createLearnKind({ model }));
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    const summary = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary?: string } | undefined;
    expect(summary?.summary ?? "").not.toBe(REAPPROVE);
    expect(saved().state, String(saved().reason)).toBe("queued");
    expect(saved().reason).not.toBe(CEILING_WAIT);
    expect(model).toHaveBeenCalled();
    expect(model.mock.calls.map(([request]) => request.consented?.ceiling)).toEqual(model.mock.calls.map(() => raised));
    const checkpoint = readCeilingCheckpoint(saved());
    expect(checkpoint.gaps ?? []).not.toContain(REAPPROVE);
    expect(checkpoint.v2).toMatchObject({
      phase: "write", harvestDone: true, chunks: 1, triaged: 1,
      counts: { "harvested.conversation": 1, "covered-sources": 3 },
    });
    expect(checkpoint.prepared?.harvest?.id).toBe(harvestId);
    expect(checkpoint.prepared?.ceiling).toBe(raised);
    expect(JSON.parse(writer.setting(projectId, learningRunPrefix(job.id) + "cand.0")!)).toEqual([
      expect.objectContaining({ id: "gh:conversation:IC_ceiling_raise", pull: 1 }),
    ]);
    expect(finiteJobCeiling(saved())).toBe(raised);
    expect(recordedModelSpend(writer, job.id)).toBe(FINITE_CEILING);
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
}, 30_000);

it("does not silently normalize a mismatching prepared ceiling after a ceiling raise", async () => {
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const mismatch = FINITE_CEILING + 1;
  try {
    const { job, harvestId } = await queueFiniteReviewedCeilingWait(writer, mismatch);
    const beforeCheckpoint = saved().checkpoint;
    expect(readCeilingCheckpoint(saved()).prepared?.ceiling).toBe(mismatch);
    expect(mismatch).not.toBe(FINITE_CEILING);
    await inRepo(async () => {
      await runLearnCommand({ raiseCeiling: true, approveCeiling: async () => true });
    });
    const raised = finiteJobCeiling(saved());
    expect(raised).toBeGreaterThan(FINITE_CEILING);
    expect(mismatch).not.toBe(raised);
    expect(saved().checkpoint).toBe(beforeCheckpoint);
    expect(readCeilingCheckpoint(saved()).prepared).toMatchObject({
      ceiling: mismatch, harvest: { id: harvestId, budget: FINITE_BUDGET },
    });
    const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
    const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
    const open = vi.spyOn(PinnedTree, "open");
    vi.stubGlobal("fetch", fetch);
    registerJobKind(createLearnKind({ model }));
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    expect(saved().state).toBe("done with gaps");
    expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id))
      .toMatchObject({ summary: REAPPROVE });
    const checkpoint = readCeilingCheckpoint(saved());
    expect(checkpoint.prepared).toBeUndefined();
    expect(checkpoint.gaps).toEqual(expect.arrayContaining([REAPPROVE]));
    expect(finiteJobCeiling(saved())).toBe(raised);
    expect(model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
}, 30_000);

it("leaves a waiting ceiling job unchanged when its checkpoint moves during approval", async () => {
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  try {
    const { job } = await queueFiniteReviewedCeilingWait(writer);
    const params = saved().params;
    const checkpoint = saved().checkpoint;
    await inRepo(async () => {
      await expect(runLearnCommand({
        raiseCeiling: true,
        approveCeiling: async () => {
          const next = JSON.parse(checkpoint ?? "{}") as Record<string, unknown>;
          writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({ ...next, recovered: 1 }), job.id);
          return true;
        },
      })).rejects.toThrow("The learning job changed. Review a new ceiling.");
    });
    expect(saved()).toMatchObject({ id: job.id, state: "waiting", reason: CEILING_WAIT, params });
    expect(JSON.parse(saved().checkpoint ?? "{}")).toMatchObject({ recovered: 1, prepared: { ceiling: FINITE_CEILING } });
    expect(finiteJobCeiling(saved())).toBe(FINITE_CEILING);
    expect(background.ensureBackground).not.toHaveBeenCalled();
  } finally { writer.close(); }
});

it("refuses to start when the branch is detached at the same commit after the quote", async () => {
  addRemote();
  const write = vi.fn();
  await offerLearning({
    root, projectId, write, interactive: true, explicit: true,
    confirm: async () => {
      git("checkout", "-q", "--detach");
      return true;
    },
  });
  expect(write.mock.calls.flat().join("\n")).toContain("Request a new quote and review it before starting.");
  const reader = openRecordReadOnly()!;
  try { expect(reader.get("SELECT count(*) AS n FROM jobs WHERE kind=?", LEARN_KIND)).toEqual({ n: 0 }); }
  finally { reader.close(); }
});

it("keeps a pinned revision after HEAD moves, and does not reuse prepared work from another source", async () => {
  addRemote();
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: async () => true });
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const job = saved();
  const plan = JSON.parse(job.params);
  git("checkout", "-qb", "later");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Move HEAD");
  writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({
    gaps: [], prepared: { ...plan, source: { host: "github.com", slug: "example/other" } },
  }), job.id);
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  registerJobKind(createLearnKind({ model }));
  try {
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    const summary = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary?: string } | undefined;
    expect(summary?.summary ?? "").not.toContain("The approved Git revision is no longer readable in this checkout.");
    expect(JSON.parse(saved().checkpoint ?? "{}").prepared?.source?.slug).not.toBe("example/other");
    expect(JSON.parse(saved().checkpoint ?? "{}").prepared).toBeUndefined();
    expect(summary?.summary).toBe("This run needs approval again. Run mex learn to start it again.");
    expect(model).not.toHaveBeenCalled();
    expect(recordedModelSpend(writer, job.id)).toBe(0);
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
});

it.each([
  ["runner", "agent"],
  ["head", "head"],
  ["checkout", "checkout"],
  ["setup", "best-only"],
] as const)("stops a prepared job whose %s no longer matches the quote, even with the same source", async (kind, value) => {
  addRemote();
  writeFileSync(join(base, "bin", process.platform === "win32" ? "claude.cmd" : "claude"), "", { mode: 0o755 });
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: async () => true });
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const job = saved();
  const plan = JSON.parse(job.params);
  git("checkout", "-qb", "later");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Move HEAD");
  const moved = git("rev-parse", "HEAD").trim();
  const otherCheckout = join(base, "other-checkout");
  mkdirSync(otherCheckout);
  expect(plan.agent === "claude-code" || plan.agent === "codex").toBe(true);
  const otherRunner = plan.agent === "claude-code" ? "codex" : "claude-code";
  expect(otherRunner).not.toBe(plan.agent);
  expect(otherRunner === "claude-code" || otherRunner === "codex").toBe(true);
  const stale = kind === "runner" ? { ...plan, agent: otherRunner, harvest: { ...plan.harvest, agent: otherRunner } }
    : kind === "head" ? { ...plan, head: moved, harvest: { ...plan.harvest, head: moved } }
    : kind === "checkout" ? { ...plan, checkout: otherCheckout, harvest: { ...plan.harvest, checkout: otherCheckout } }
    : { ...plan, setup: value };
  if (kind === "runner") {
    expect(plan.harvest.agent).toBe(plan.agent);
    expect(stale.agent).not.toBe(plan.agent);
    expect(stale.harvest.agent).toBe(otherRunner);
    expect(stale.harvest.agent).not.toBe(plan.harvest.agent);
  }
  writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({
    gaps: [],
    prepared: stale,
    v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
    finish: true,
    retryAt: Date.now() - 1,
    launchRetry: { failures: 1, retryAt: Date.now() - 1 },
  }), job.id);
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const open = vi.spyOn(PinnedTree, "open");
  registerJobKind(createLearnKind({ model }));
  try {
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    expect(saved().state).toBe("done with gaps");
    expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id))
      .toMatchObject({ summary: "This run needs approval again. Run mex learn to start it again." });
    const checkpoint = JSON.parse(saved().checkpoint ?? "{}") as Record<string, unknown>;
    expect(checkpoint.prepared).toBeUndefined();
    expect(checkpoint.v2).toBeUndefined();
    expect(checkpoint.finish).toBeUndefined();
    expect(checkpoint.retryAt).toBeUndefined();
    expect(checkpoint.launchRetry).toBeUndefined();
    expect(checkpoint.gaps).toEqual(expect.arrayContaining(["This run needs approval again. Run mex learn to start it again."]));
    expect(model).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(recordedModelSpend(writer, job.id)).toBe(0);
    expect(plan.source).toEqual(stale.source);
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
});

it("continues a pinned revision after HEAD moves when the approved source is unchanged", async () => {
  addRemote();
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: async () => true });
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const job = saved();
  git("checkout", "-qb", "later");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Move HEAD");
  registerJobKind(createLearnKind({ model: vi.fn(async () => { throw new Error("Unexpected model call"); }) }));
  try {
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    const summary = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary?: string } | undefined;
    expect(summary?.summary ?? "").not.toContain("The approved Git revision is no longer readable in this checkout.");
    expect(summary?.summary ?? "").not.toContain("This run needs approval again.");
    expect(JSON.parse(saved().params).head).toBe(JSON.parse(job.params).head);
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
});

it.each([
  ["prepared", { phase: "harvest" as const }],
  ["interrupted", { phase: "write" as const }],
  ["batched", { phase: "triage" as const }],
])("stops a %s job with a substituted fork before reading pipeline data", async (_kind, pipeline) => {
  addRemote();
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: async () => true });
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const job = saved();
  const plan = JSON.parse(job.params);
  const fork = { host: "github.com", slug: "example/fork" };
  const v2 = { ...initialState(), phase: pipeline.phase, harvestDone: pipeline.phase !== "harvest", chunks: pipeline.phase === "harvest" ? 0 : 1 };
  writer.db.prepare("UPDATE jobs SET params=?, checkpoint=?, progress=? WHERE id=?").run(
    JSON.stringify({ ...plan, source: fork, harvest: { ...plan.harvest, source: fork } }),
    JSON.stringify({
      gaps: [],
      prepared: { ...plan, source: plan.source },
      v2,
    }),
    pipeline.phase === "harvest" ? null : "Reading sources",
    job.id,
  );
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
    .run(projectId, reviewReadPrefix + "state", JSON.stringify({
      version: 4, origin: "example/memory", coveredSince: plan.since, window: { since: plan.since, until: plan.until },
      floor: plan.since, access: { source: plan.source, visibility: plan.visibility }, forkChecked: true, completeAt: Date.now(),
    }));
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
  vi.stubGlobal("fetch", fetch);
  registerJobKind(createLearnKind({ model }));
  try {
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    expect(saved().state).toBe("done with gaps");
    expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id))
      .toMatchObject({ summary: "This run needs approval again. Run mex learn to start it again." });
    expect(model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(recordedModelSpend(writer, job.id)).toBe(0);
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
});

it("refuses an unsupported private origin instead of quoting a public alternative", async () => {
  git("remote", "add", "origin", "https://git.internal.example/private/fork.git");
  git("remote", "add", "upstream", "https://github.com/example/memory.git");
  const confirm = vi.fn(async () => true);
  const write = vi.fn();
  await offerLearning({ root, projectId, write, interactive: true, explicit: true, confirm });
  expect(write.mock.calls.flat().join("\n")).toContain("will not use a different remote");
  expect(confirm).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  assertNoLearningSaved();
});

function compactWrapped(text: string): string {
  return text.replace(/\r/gu, "").replace(/\s+/gu, "");
}

it("shows checkout, revision, source and refresh before accepting, including weekly off", async () => {
  addRemote();
  const head = git("rev-parse", "HEAD").trim();
  const confirm = vi.fn(async (_quote: readonly string[], _details: readonly string[]) => false);
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm, weekly: false });
  const [quote, details] = confirm.mock.calls[0]!;
  expect(quote.join("\n")).toContain(`Checkout: ${root}`);
  expect(quote.join("\n")).toContain(`Revision: main at ${head}`);
  expect(quote.join("\n")).toContain("Source: github.com example/memory on remote origin");
  expect(quote.join("\n")).toContain("Refresh: This run does not schedule a weekly refresh.");
  expect(details).toContain(`Checkout: ${root}`);
  expect(details).toContain(`Revision: main at ${head}`);
  expect(details).toContain("Source: github.com example/memory on remote origin");
  expect(details).toContain("Refresh: This run does not schedule a weekly refresh.");
  const writer = openRecord();
  try { writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(projectId, "learning.weekly", "off"); }
  finally { writer.close(); }
  const persisted = vi.fn(async (_quote: readonly string[], _details: readonly string[]) => false);
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: persisted });
  expect(persisted.mock.calls[0]![0].join("\n")).toContain(`Checkout: ${root}`);
  expect(persisted.mock.calls[0]![0].join("\n")).toContain(`Revision: main at ${head}`);
  expect(persisted.mock.calls[0]![0].join("\n")).toContain("Source: github.com example/memory on remote origin");
  expect(persisted.mock.calls[0]![0].join("\n")).toContain("Refresh: Weekly refresh is off for this repository.");
  expect(persisted.mock.calls[0]![1]).toContain(`Checkout: ${root}`);
  expect(persisted.mock.calls[0]![1]).toContain(`Revision: main at ${head}`);
  expect(persisted.mock.calls[0]![1]).toContain("Source: github.com example/memory on remote origin");
  expect(persisted.mock.calls[0]![1]).toContain("Refresh: Weekly refresh is off for this repository.");
  const screen: string[] = [];
  const keys = ["enter", "quit"];
  await offerLearning({
    root, projectId, write: () => {}, interactive: true, explicit: true,
    screenWrite: line => screen.push(line), read: async () => keys.shift() ?? "quit",
  });
  const shown = screen.join("\n");
  const wrapped = compactWrapped(shown);
  expect(wrapped).toContain(compactWrapped(`Checkout: ${root}`));
  expect(wrapped).toContain(compactWrapped(`Revision: main at ${head}`));
  expect(wrapped).toContain(compactWrapped("Source: github.com example/memory on remote origin"));
  expect(wrapped).toContain(compactWrapped("Refresh: Weekly refresh is off for this repository."));
  expect(wrapped.indexOf(compactWrapped("Refresh: Weekly refresh is off for this repository.")))
    .toBeLessThan(wrapped.lastIndexOf(compactWrapped("[Enter] start   [b] go back")));
  assertNoLearningSaved();
});

it("does not save the chosen agent when the checkout changes before approval finishes", async () => {
  addRemote();
  const keys = ["enter", "enter"];
  const write = vi.fn();
  await offerLearning({
    root, projectId, write, interactive: true, explicit: true,
    screenWrite: () => {},
    read: async () => {
      const key = keys.shift() ?? "quit";
      if (!keys.length) git("remote", "set-url", "origin", "https://github.com/example/other.git");
      return key;
    },
  });
  expect(write.mock.calls.flat().join("\n")).toContain("changed");
  const reader = openRecordReadOnly()!;
  try { expect(reader.setting(projectId, "learning.agent")).toBeUndefined(); }
  finally { reader.close(); }
  assertNoLearningSaved();
});

const gitlabOrigin = { host: "gitlab.com" as const, slug: "example/memory" };
const gitlabFork = { host: "gitlab.com" as const, slug: "fork-user/memory" };
const ACCESS_CHANGED = "Source access changed. Run mex learn to start it again.";

async function gitlabHarvest(source = gitlabOrigin, mode: HarvestPlan["mode"] = "backfill") {
  const head = git("rev-parse", "HEAD").trim();
  const tree = await PinnedTree.open(root, head);
  if (!tree) throw new Error("The fixture revision could not be opened.");
  const window = { since: "2025-01-01T00:00:00.000Z", until: new Date().toISOString() };
  const planned = await harvest.planHarvest({
    checkout: root, head, defaultHead: head, source, agent: "codex", ...window,
    ...(mode === "weekly" ? { mode, issues: false, recentDecisions: true } : { budget: "unlimited" }),
  }, { tree });
  return { head, window, harvest: planned };
}

function gitlabPlan(harvestPlan: HarvestPlan, extra: Record<string, unknown> = {}) {
  return Plan.parse({
    checkout: root, head: harvestPlan.head, origin: gitlabOrigin, source: gitlabOrigin, visibility: "public",
    agent: "codex", setup: "mixed", since: harvestPlan.since, until: harvestPlan.until,
    preferred: [], pulls: [], docs: [], gaps: [], estimate: 100, ceiling: 150, harvest: harvestPlan, ...extra,
  });
}

function gitlabFetch(reply: (slug: string) => Record<string, unknown> | undefined) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://gitlab.com");
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    const slug = decodeURIComponent(url.pathname.replace(/^\/api\/v4\/projects\//u, ""));
    const body = reply(slug);
    if (!body) throw new Error(`Unexpected forge request ${url.pathname}`);
    return Response.json(body);
  });
}

async function runGitlabJob(plan: ReturnType<typeof Plan.parse>, checkpoint: unknown, fetch: typeof globalThis.fetch, weekly = false) {
  const writer = openRecord();
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  registerJobKind(createLearnKind({
    model, client: async current => new ForgeClient(current.origin, undefined, fetch, 0),
  }, weekly));
  try {
    const due = Date.now() - 1;
    const weeklyParams = {
      checkout: plan.checkout, origin: plan.origin, source: plan.source, visibility: plan.visibility,
      agent: plan.agent, setup: plan.setup, preferred: plan.preferred, head: plan.head, since: plan.since, due,
    };
    const { job } = enqueueJob(writer, { kind: weekly ? WEEKLY_KIND : LEARN_KIND, projectId, params: weekly ? weeklyParams : plan });
    if (weekly) saveWeeklySchedule(writer, projectId, weeklyParams);
    writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify(checkpoint), job.id);
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    const row = writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(job.id) as unknown as JobRow;
    const summary = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary?: string } | undefined;
    return { writer, job: row, summary: summary?.summary, model, close: () => { registerJobKind(createLearnKind()); registerJobKind(createLearnKind({}, true)); writer.close(); } };
  } catch (error) {
    registerJobKind(createLearnKind());
    registerJobKind(createLearnKind({}, true));
    writer.close();
    throw error;
  }
}

it.each([
  ["visibility", { phase: "triage" as const, harvestDone: true }],
  ["source", { phase: "write" as const, harvestDone: true }],
  ["parent", { phase: "triage" as const, harvestDone: true }],
] as const)("stops a public GitLab local-only run after harvest when %s changes", async (kind, pipeline) => {
  const origin = kind === "parent" ? gitlabFork : gitlabOrigin;
  git("remote", "add", "origin", `https://gitlab.com/${origin.slug}.git`);
  const { harvest: planned } = await gitlabHarvest();
  expect(planned.inventory.bands).toEqual([]);
  const plan = gitlabPlan(planned, {
    origin, source: gitlabOrigin, harvest: { ...planned, source: gitlabOrigin },
  });
  const fetch = gitlabFetch(slug => {
    if (kind === "parent") {
      if (slug === gitlabFork.slug) return { path_with_namespace: gitlabFork.slug, visibility: "public" };
      return undefined;
    }
    if (slug !== gitlabOrigin.slug) return undefined;
    if (kind === "visibility") return { path_with_namespace: gitlabOrigin.slug, visibility: "private" };
    return { path_with_namespace: "example/other", visibility: "public" };
  });
  vi.stubGlobal("fetch", fetch);
  const v2 = { ...initialState(), phase: pipeline.phase, harvestDone: pipeline.harvestDone, chunks: pipeline.harvestDone ? 1 : 0 };
  const ran = await runGitlabJob(plan, { gaps: [], v2 }, fetch);
  try {
    expect(ran.job.state, String(ran.job.reason)).toBe("done with gaps");
    expect(ran.summary).toBe(ACCESS_CHANGED);
    expect(ran.model).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalled();
    expect(recordedModelSpend(ran.writer, ran.job.id)).toBe(0);
  } finally { ran.close(); }
}, 30_000);

it("rechecks public GitLab metadata after a streamed harvest finishes", async () => {
  git("remote", "add", "origin", "https://gitlab.com/example/memory.git");
  const { harvest: planned } = await gitlabHarvest();
  const plan = gitlabPlan(planned);
  const fetch = gitlabFetch(slug => slug === gitlabOrigin.slug
    ? { path_with_namespace: gitlabOrigin.slug, visibility: "private" } : undefined);
  vi.stubGlobal("fetch", fetch);
  const writer = openRecord();
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  registerJobKind(createLearnKind({
    model, client: async current => new ForgeClient(current.origin, undefined, fetch, 0),
  }));
  try {
    const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId, params: plan });
    const v2 = { ...initialState(), phase: "harvest" as const, harvestDone: false };
    writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({ gaps: [], v2 }), job.id);
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(projectId,
      learningRunPrefix(job.id) + "stream." + job.batch,
      JSON.stringify({ state: { ...v2, phase: "triage", harvestDone: true, chunks: 1 }, gaps: [] }));
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    expect((writer.db.prepare("SELECT state FROM jobs WHERE id=?").get(job.id) as { state: string }).state).toBe("done with gaps");
    expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id))
      .toMatchObject({ summary: ACCESS_CHANGED });
    expect(model).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalled();
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
}, 30_000);

it("lets an unchanged public GitLab local-only plan continue without sign-in", async () => {
  git("remote", "add", "origin", "https://gitlab.com/example/memory.git");
  const { harvest: planned } = await gitlabHarvest();
  const plan = gitlabPlan(planned);
  const fetch = gitlabFetch(slug => slug === gitlabOrigin.slug
    ? { path_with_namespace: gitlabOrigin.slug, visibility: "public" } : undefined);
  vi.stubGlobal("fetch", fetch);
  const v2 = { ...initialState(), phase: "triage" as const, harvestDone: true, chunks: 1 };
  const ran = await runGitlabJob(plan, { gaps: [], v2 }, fetch);
  try {
    expect(ran.summary ?? "").not.toBe(ACCESS_CHANGED);
    expect(ran.job.reason ?? "").not.toMatch(/sign in/iu);
    expect(ran.job.state).not.toBe("waiting");
    expect(fetch).toHaveBeenCalled();
    for (const [, init] of fetch.mock.calls) expect(new Headers(init?.headers).get("authorization")).toBeNull();
  } finally { ran.close(); }
}, 30_000);

it("still requires sign-in for weekly GitLab and for a GitLab plan with forge bands", async () => {
  git("remote", "add", "origin", "https://gitlab.com/example/memory.git");
  const { harvest: planned } = await gitlabHarvest();
  const { harvest: weeklyHarvest } = await gitlabHarvest(gitlabOrigin, "weekly");
  const weeklyPlan = gitlabPlan(weeklyHarvest);
  const fetch = vi.fn(async () => { throw new Error("Unexpected anonymous fetch"); });
  vi.stubGlobal("fetch", fetch);
  expect(weeklyPlan.harvest).toMatchObject({ mode: "weekly" });
  const weekly = await runGitlabJob(weeklyPlan, { gaps: [], weeklyPlan }, fetch, true);
  try {
    expect(weekly.job.state, String(weekly.job.reason)).toBe("done with gaps");
    expect(weekly.summary).toBe("Sign in to the source host before learning can continue.");
    expect(weekly.model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally { weekly.close(); }
  const bands: HarvestPlan["inventory"]["bands"] = [
    { since: planned.since, until: planned.until, source: "merged", count: 1 },
  ];
  const banded = gitlabPlan({ ...planned, inventory: { ...planned.inventory, bands } });
  const forged = await runGitlabJob(banded, { gaps: [], v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 } }, fetch);
  try {
    expect(forged.job.state).toBe("waiting");
    expect(forged.job.reason).toBe("Sign in to the source host before learning can continue.");
    expect(forged.model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally { forged.close(); }
}, 30_000);

it("keeps the approved defaultHead when deferred GitHub preparation runs after origin/HEAD moves", async () => {
  addRemote();
  const head = git("rev-parse", "HEAD").trim();
  const tree = await PinnedTree.open(root, head);
  if (!tree) throw new Error("The fixture revision could not be opened.");
  const origin = { host: "github.com" as const, slug: "example/memory" };
  const window = reviewWindow();
  const planned = await harvest.planHarvest({
    checkout: root, head, defaultHead: head, source: origin, agent: "codex", ...window, budget: "unlimited",
  }, { tree });
  const plan = Plan.parse({
    checkout: root, head, origin, source: origin, visibility: "public", agent: "codex", setup: "mixed",
    ...window, preferred: [], pulls: [], docs: [], gaps: [], estimate: Math.max(1, planned.estimate),
    ceiling: "unlimited", harvest: planned, reviewRead: true,
  });
  git("checkout", "-qb", "later");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Move default");
  const moved = git("rev-parse", "HEAD").trim();
  git("update-ref", "refs/remotes/origin/main", moved);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    githubReadFixture(String(input), init) ?? Response.json({ data: {} })));
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  registerJobKind(createLearnKind({ model: vi.fn(async () => { throw new Error("Unexpected model call"); }) }));
  try {
    const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId, params: plan });
    for (let step = 0; step < 20 && !JSON.parse(saved().checkpoint ?? "{}").prepared && !["done", "done with gaps", "failed"].includes(saved().state); step++) {
      if (await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) }) !== "ran") break;
    }
    const prepared = JSON.parse(saved().checkpoint ?? "{}").prepared as { harvest?: { defaultHead?: string } } | undefined;
    expect(prepared, JSON.stringify({ state: saved().state, reason: saved().reason, checkpoint: saved().checkpoint })).toBeDefined();
    expect(prepared!.harvest?.defaultHead).toBe(head);
    expect(prepared!.harvest?.defaultHead).not.toBe(moved);
    expect(JSON.parse(saved().params).head).toBe(head);
    expect(job.id).toBe(saved().id);
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
}, 30_000);

async function deferredGithubPlan(extra: {
  requestBudget?: number | "unlimited";
  budget?: number | "unlimited";
  ceiling?: number | "unlimited";
  remoteName?: string;
  omitRequestBudget?: boolean;
  issues?: boolean;
} = {}) {
  const head = git("rev-parse", "HEAD").trim();
  const tree = await PinnedTree.open(root, head);
  if (!tree) throw new Error("The fixture revision could not be opened.");
  const origin = { host: "github.com" as const, slug: "example/memory" };
  const window = reviewWindow();
  const budget = extra.budget ?? "unlimited";
  const planned = await harvest.planHarvest({
    checkout: root, head, defaultHead: head, source: origin, agent: "codex", ...window, budget,
    ...(extra.requestBudget !== undefined ? { requestBudget: extra.requestBudget } : {}),
    ...(extra.remoteName ? { remoteName: extra.remoteName } : {}),
    ...(extra.issues ? { issues: true } : {}),
  }, { tree });
  const harvestPlan = extra.omitRequestBudget
    ? (({ requestBudget: _quoted, ...rest }) => rest)(planned)
    : planned;
  const ceiling = extra.ceiling ?? (budget === "unlimited" ? "unlimited" : Math.max(1, planned.ceiling));
  return Plan.parse({
    checkout: root, head, origin, source: origin, visibility: "public", agent: "codex", setup: "mixed",
    ...window, preferred: [], pulls: [], docs: [], gaps: [], estimate: Math.max(1, planned.estimate),
    ceiling, harvest: harvestPlan, reviewRead: true, remoteName: extra.remoteName ?? "origin",
  });
}

function githubJobFetch(counts: { merged?: number; closed?: number } = { merged: 3, closed: 2 }) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const response = githubReadFixture(url, init, counts);
    if (response) return response;
    if (url !== "https://api.github.com/graphql") throw new Error(`Unexpected forge request ${url}`);
    const { query = "", variables = {} } = JSON.parse(String(init?.body ?? "{}")) as {
      query?: string; variables: Record<string, string | null>;
    };
    if (query.includes("HarvestSearch")) {
      const seen = new Set<string>();
      return Response.json({ data: Object.fromEntries(Object.entries(variables).flatMap(([key, term]) => {
        if (!term) return [];
        const lane = term.includes("is:issue") ? "issue" : term.includes("is:merged") ? "merged" : "closed";
        const issueCount = seen.has(lane) ? 0 : counts[lane as "merged" | "closed"] ?? 0;
        seen.add(lane);
        return [[`s${key.slice(1)}`, { issueCount, pageInfo: { hasNextPage: false } }]];
      })) });
    }
    return Response.json({ data: {} });
  });
}

function harvestQueries(fetch: ReturnType<typeof githubJobFetch>, from = 0, until = fetch.mock.calls.length): string[] {
  return fetch.mock.calls.slice(from, until).flatMap(([input, init]) => {
    const url = String(input);
    if (url !== "https://api.github.com/graphql") return [];
    const query = (JSON.parse(String(init?.body ?? "{}")) as { query?: string }).query ?? "";
    return query.includes("HarvestSearch") || query.includes("HarvestChanges") || query.includes("HarvestCommentText")
      ? [query] : [];
  });
}

it.each([0, 4] as const)("keeps a quoted requestBudget of %s during deferred GitHub preparation", async requestBudget => {
  addRemote();
  const plan = await deferredGithubPlan({ requestBudget, remoteName: "origin", issues: true });
  expect(plan.harvest).toMatchObject({ requestBudget, budget: "unlimited", defaultHead: plan.head, issues: true });
  expect(plan.remoteName).toBe("origin");
  const fetch = githubJobFetch();
  vi.stubGlobal("fetch", fetch);
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  registerJobKind(createLearnKind({ model }));
  const realPlanHarvest = harvest.planHarvest;
  let harvestFrom: number | undefined;
  vi.spyOn(harvest, "planHarvest").mockImplementation(async (...args) => {
    harvestFrom ??= fetch.mock.calls.length;
    return realPlanHarvest(...args);
  });
  try {
    const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId, params: plan });
    for (let step = 0; step < 20 && !JSON.parse(saved().checkpoint ?? "{}").prepared && !["done", "done with gaps", "failed"].includes(saved().state); step++) {
      if (await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) }) !== "ran") break;
    }
    const prepared = JSON.parse(saved().checkpoint ?? "{}").prepared as {
      harvest?: { requestBudget?: unknown; budget?: unknown; defaultHead?: string; issues?: unknown };
      remoteName?: string;
    } | undefined;
    expect(prepared, JSON.stringify({ state: saved().state, reason: saved().reason, checkpoint: saved().checkpoint })).toBeDefined();
    expect(prepared!.harvest?.requestBudget).toBe(requestBudget);
    expect(prepared!.harvest?.budget).toBe(plan.harvest?.budget);
    expect(prepared!.harvest?.defaultHead).toBe(plan.harvest?.defaultHead);
    expect(prepared!.harvest?.issues).toBe(true);
    expect(prepared!.remoteName ?? plan.remoteName).toBe("origin");
    expect(harvestFrom).toBeGreaterThan(0);
    const harvestStarted = harvestFrom!;
    const reviewQueries = harvestQueries(fetch, 0, harvestStarted);
    const harvestPhaseQueries = harvestQueries(fetch, harvestStarted);
    expect(reviewQueries.some(query => query.includes("HarvestChanges"))).toBe(true);
    expect(harvestQueries(fetch)).toHaveLength(reviewQueries.length + harvestPhaseQueries.length);
    const assertHarvestBudgetQueries = () => {
      const queries = harvestQueries(fetch, harvestStarted);
      if (requestBudget === 0) {
        expect(queries.some(query => query.includes("HarvestSearch"))).toBe(false);
        expect(queries.some(query => query.includes("HarvestChanges") || query.includes("HarvestCommentText"))).toBe(false);
      } else {
        expect(queries.some(query => query.includes("HarvestSearch"))).toBe(true);
      }
    };
    assertHarvestBudgetQueries();
    const harvestRequests = () => {
      const cursor = (JSON.parse(saved().checkpoint ?? "{}").v2 as { cursor?: { run?: { requests?: number } } } | undefined)?.cursor;
      if (typeof cursor?.run?.requests === "number") expect(cursor.run.requests).toBeLessThanOrEqual(requestBudget);
    };
    harvestRequests();
    if (!["done", "done with gaps", "failed"].includes(saved().state)) {
      expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    }
    const summary = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary?: string } | undefined;
    expect(summary?.summary ?? "").not.toContain("This run needs approval again.");
    const continued = JSON.parse(saved().checkpoint ?? "{}").prepared as { harvest?: { requestBudget?: unknown } } | undefined;
    expect(continued?.harvest?.requestBudget ?? requestBudget).toBe(requestBudget);
    expect(JSON.parse(saved().params).harvest.requestBudget).toBe(requestBudget);
    harvestRequests();
    assertHarvestBudgetQueries();
    expect(model).not.toHaveBeenCalled();
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
}, 30_000);

it("keeps the original harvest request default when a deferred quote omitted requestBudget", async () => {
  addRemote();
  const plan = await deferredGithubPlan({ omitRequestBudget: true, remoteName: "origin" });
  expect(plan.harvest?.requestBudget).toBeUndefined();
  const fetch = githubJobFetch();
  vi.stubGlobal("fetch", fetch);
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  registerJobKind(createLearnKind({ model: vi.fn(async () => { throw new Error("Unexpected model call"); }) }));
  try {
    const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId, params: plan });
    for (let step = 0; step < 20 && !JSON.parse(saved().checkpoint ?? "{}").prepared && !["done", "done with gaps", "failed"].includes(saved().state); step++) {
      if (await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) }) !== "ran") break;
    }
    const prepared = JSON.parse(saved().checkpoint ?? "{}").prepared as { harvest?: { requestBudget?: unknown; budget?: unknown } } | undefined;
    expect(prepared, JSON.stringify({ state: saved().state, reason: saved().reason, checkpoint: saved().checkpoint })).toBeDefined();
    expect(prepared!.harvest?.requestBudget).toBe("unlimited");
    expect(prepared!.harvest?.budget).toBe(plan.harvest?.budget);
    if (!["done", "done with gaps", "failed"].includes(saved().state)) {
      expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    }
    const summary = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary?: string } | undefined;
    expect(summary?.summary ?? "").not.toContain("This run needs approval again.");
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
}, 30_000);

it("keeps a finite approved harvest budget during deferred preparation even when the quote recorded it", async () => {
  addRemote();
  const plan = await deferredGithubPlan({ budget: FINITE_BUDGET, ceiling: FINITE_CEILING, requestBudget: 4, remoteName: "origin" });
  expect(plan).toMatchObject({ ceiling: FINITE_CEILING, harvest: { budget: FINITE_BUDGET, requestBudget: 4 } });
  const fetch = githubJobFetch();
  vi.stubGlobal("fetch", fetch);
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  registerJobKind(createLearnKind({ model: vi.fn(async () => { throw new Error("Unexpected model call"); }) }));
  try {
    const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId, params: plan });
    for (let step = 0; step < 20 && !JSON.parse(saved().checkpoint ?? "{}").prepared && !["done", "done with gaps", "failed"].includes(saved().state); step++) {
      if (await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) }) !== "ran") break;
    }
    const prepared = JSON.parse(saved().checkpoint ?? "{}").prepared as { harvest?: { budget?: unknown; requestBudget?: unknown } } | undefined;
    expect(prepared, JSON.stringify({ state: saved().state, reason: saved().reason, checkpoint: saved().checkpoint })).toBeDefined();
    expect(prepared!.harvest?.budget).toBe(FINITE_BUDGET);
    expect(prepared!.harvest?.requestBudget).toBe(4);
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
}, 30_000);

it("stops a GitHub job when origin metadata names a different repository slug", async () => {
  addRemote();
  const plan = await deferredGithubPlan({ remoteName: "origin" });
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "https://api.github.com/repos/example/memory") {
      return Response.json({ full_name: "example/renamed", private: false });
    }
    throw new Error(`Unexpected forge request ${url}`);
  });
  vi.stubGlobal("fetch", fetch);
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  registerJobKind(createLearnKind({ model }));
  try {
    const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId, params: plan });
    for (let step = 0; step < 8 && !["done", "done with gaps", "failed"].includes(saved().state); step++) {
      if (await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) }) !== "ran") break;
    }
    expect(saved().state, String(saved().reason)).toBe("done with gaps");
    const summary = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary?: string } | undefined;
    expect(summary?.summary ?? "").toMatch(/Source access changed|The repository moved/u);
    expect(model).not.toHaveBeenCalled();
    expect(recordedModelSpend(writer, job.id)).toBe(0);
    expect(fetch.mock.calls.every(([input]) => String(input) === "https://api.github.com/repos/example/memory")).toBe(true);
    expect(fetch.mock.calls.some(([input]) => String(input).includes("example/renamed") || String(input).includes("/issues") || String(input).includes("graphql"))).toBe(false);
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
}, 30_000);

it("asks for approval again when a prepared harvest changes defaultHead", async () => {
  addRemote();
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: async () => true });
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const job = saved();
  const plan = JSON.parse(job.params);
  git("checkout", "-qb", "later");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Move HEAD");
  const moved = git("rev-parse", "HEAD").trim();
  writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({
    gaps: [],
    prepared: { ...plan, harvest: { ...plan.harvest, defaultHead: moved } },
    v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
  }), job.id);
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
  vi.stubGlobal("fetch", fetch);
  registerJobKind(createLearnKind({ model }));
  try {
    expect(plan.harvest.defaultHead).toBeTruthy();
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    expect(saved().state).toBe("done with gaps");
    expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id))
      .toMatchObject({ summary: "This run needs approval again. Run mex learn to start it again." });
    expect(model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
});

it("resumes a prepared harvest that never recorded defaultHead", async () => {
  addRemote();
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: async () => true });
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const job = saved();
  const plan = JSON.parse(job.params);
  const { defaultHead: _quoted, ...quotedHarvest } = plan.harvest;
  const legacy = { ...plan, harvest: quotedHarvest };
  writer.db.prepare("UPDATE jobs SET params=?, checkpoint=? WHERE id=?").run(JSON.stringify(legacy), JSON.stringify({
    gaps: [],
    prepared: { ...legacy, harvest: { ...quotedHarvest } },
    v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
  }), job.id);
  registerJobKind(createLearnKind({ model: vi.fn(async () => { throw new Error("Unexpected model call"); }) }));
  try {
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    const summary = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary?: string } | undefined;
    expect(summary?.summary ?? "").not.toContain("This run needs approval again.");
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
});

it.each([
  ["source", (plan: { harvest: Record<string, unknown> }) => ({ harvest: { ...plan.harvest, source: { host: "github.com", slug: "example/other" } } })],
  ["window", (plan: { harvest: Record<string, unknown> }) => ({ harvest: { ...plan.harvest, since: "2020-01-01T00:00:00.000Z" } })],
  ["issues", (plan: { harvest: Record<string, unknown> }) => ({ harvest: { ...plan.harvest, issues: plan.harvest.issues !== true } })],
  ["recent decisions", (plan: { harvest: Record<string, unknown> }) => ({ harvest: { ...plan.harvest, recentDecisions: plan.harvest.recentDecisions !== true } })],
  ["ceiling", () => ({ ceiling: 1 })],
] as const)("asks for approval again when a prepared %s no longer matches the quote", async (_kind, change) => {
  addRemote();
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: async () => true });
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const job = saved();
  const plan = JSON.parse(job.params);
  writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({
    gaps: [],
    prepared: { ...plan, ...change(plan) },
    v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
  }), job.id);
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
  const open = vi.spyOn(PinnedTree, "open");
  vi.stubGlobal("fetch", fetch);
  registerJobKind(createLearnKind({ model }));
  try {
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    expect(saved().state).toBe("done with gaps");
    expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id))
      .toMatchObject({ summary: "This run needs approval again. Run mex learn to start it again." });
    expect(model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(recordedModelSpend(writer, job.id)).toBe(0);
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
});

it("asks for approval again when a prepared harvest budget no longer matches the quote", async () => {
  addRemote();
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: async () => true });
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const job = saved();
  const plan = JSON.parse(job.params);
  plan.ceiling = 180_000;
  plan.harvest.budget = 120_000;
  writer.db.prepare("UPDATE jobs SET params=?, checkpoint=? WHERE id=?").run(JSON.stringify(plan), JSON.stringify({
    gaps: [],
    prepared: { ...plan, harvest: { ...plan.harvest, budget: 1 } },
    v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
  }), job.id);
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
  const open = vi.spyOn(PinnedTree, "open");
  vi.stubGlobal("fetch", fetch);
  registerJobKind(createLearnKind({ model }));
  try {
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    expect(saved().state).toBe("done with gaps");
    expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id))
      .toMatchObject({ summary: "This run needs approval again. Run mex learn to start it again." });
    expect(model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(recordedModelSpend(writer, job.id)).toBe(0);
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
});

it("asks for approval again when the quoted harvest source no longer matches the quote", async () => {
  addRemote();
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: async () => true });
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const job = saved();
  const plan = JSON.parse(job.params);
  const other = { host: "github.com", slug: "example/other" };
  writer.db.prepare("UPDATE jobs SET params=?, checkpoint=? WHERE id=?").run(
    JSON.stringify({ ...plan, harvest: { ...plan.harvest, source: other } }),
    JSON.stringify({
      gaps: [],
      prepared: { ...plan, harvest: { ...plan.harvest, source: other } },
      v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
    }),
    job.id,
  );
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
  vi.stubGlobal("fetch", fetch);
  registerJobKind(createLearnKind({ model }));
  try {
    expect(plan.source.slug).not.toBe("example/other");
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    expect(saved().state).toBe("done with gaps");
    expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id))
      .toMatchObject({ summary: "This run needs approval again. Run mex learn to start it again." });
    expect(model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(recordedModelSpend(writer, job.id)).toBe(0);
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
});

it("asks for approval again when a continued review read used a different source", async () => {
  addRemote();
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: async () => true });
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const job = saved();
  const plan = JSON.parse(job.params);
  writer.db.prepare("UPDATE jobs SET checkpoint=?, progress=? WHERE id=?").run(JSON.stringify({
    gaps: [],
    prepared: plan,
    v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
  }), "Reading sources", job.id);
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
    .run(projectId, reviewReadPrefix + "state", JSON.stringify({
      version: 4, origin: "example/memory", coveredSince: plan.since, window: { since: plan.since, until: plan.until },
      floor: plan.since, access: { source: { host: "github.com", slug: "example/other" }, visibility: plan.visibility },
      forkChecked: true, completeAt: Date.now(),
    }));
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
  vi.stubGlobal("fetch", fetch);
  registerJobKind(createLearnKind({ model }));
  try {
    expect(plan.reviewRead).toBe(true);
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    expect(saved().state).toBe("done with gaps");
    expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id))
      .toMatchObject({ summary: "This run needs approval again. Run mex learn to start it again." });
    expect(model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(recordedModelSpend(writer, job.id)).toBe(0);
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
});

it.each([
  ["origin", (plan: Record<string, unknown>) => ({ ...plan, origin: { host: "github.com", slug: "example/other" } })],
  ["visibility", (plan: Record<string, unknown>) => ({ ...plan, visibility: "private" })],
  ["since", (plan: Record<string, unknown>) => ({ ...plan, since: "2020-01-01T00:00:00.000Z" })],
  ["until", (plan: Record<string, unknown>) => ({ ...plan, until: new Date(Date.parse(String(plan.until)) - 1_000).toISOString() })],
  ["refresh", (plan: Record<string, unknown>) => ({ ...plan, refresh: plan.refresh !== true })],
  ["selection", (plan: Record<string, unknown>) => ({ ...plan, selection: reviewWindow() })],
  ["branch", (plan: Record<string, unknown>) => ({ ...plan, branch: "other" })],
  ["remote", (plan: Record<string, unknown>) => ({ ...plan, remoteName: "upstream" })],
  ["review read", (plan: Record<string, unknown>) => {
    const { reviewRead: _quoted, ...rest } = plan;
    return rest;
  }],
  ["procedures", (plan: Record<string, unknown>) => ({ ...plan, procedures: true })],
  ["detached", (plan: Record<string, unknown>) => {
    const { branch: _branch, ...rest } = plan;
    return { ...rest, detached: true };
  }],
] as const)("asks for approval again when a prepared %s no longer matches the quote", async (_kind, change) => {
  addRemote();
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm: async () => true });
  const writer = openRecord();
  const saved = () => writer.db.prepare("SELECT * FROM jobs WHERE kind=?").get(LEARN_KIND) as unknown as JobRow;
  const job = saved();
  const plan = JSON.parse(job.params);
  const stale = Plan.parse(change(plan));
  writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({
    gaps: [],
    prepared: stale,
    v2: { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 },
  }), job.id);
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
  const open = vi.spyOn(PinnedTree, "open");
  vi.stubGlobal("fetch", fetch);
  registerJobKind(createLearnKind({ model }));
  try {
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    expect(saved().state).toBe("done with gaps");
    expect(writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id))
      .toMatchObject({ summary: "This run needs approval again. Run mex learn to start it again." });
    expect(model).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(recordedModelSpend(writer, job.id)).toBe(0);
  } finally {
    registerJobKind(createLearnKind());
    writer.close();
  }
});

async function weeklyQuotedPlan() {
  const head = git("rev-parse", "HEAD").trim();
  const tree = await PinnedTree.open(root, head);
  if (!tree) throw new Error("The fixture revision could not be opened.");
  const origin = { host: "github.com" as const, slug: "example/memory" };
  const now = Date.now();
  const selection = reviewWindow(new Date(now));
  const since = new Date(Math.max(Date.parse(selection.since), now - 8 * 86_400_000)).toISOString();
  const window = { since, until: selection.until };
  const planned = await harvest.planHarvest({
    checkout: root, head, defaultHead: head, source: origin, agent: "codex",
    ...window, mode: "weekly", issues: false, recentDecisions: true,
  }, { tree });
  const plan = Plan.parse({
    checkout: root, origin, source: origin, visibility: "public", agent: "codex", setup: "mixed",
    preferred: [], head, ...window, selection, pulls: [], docs: [], gaps: planned.gaps.slice(0, 12),
    estimate: Math.max(1, planned.estimate), ceiling: Math.max(1, planned.ceiling), harvest: planned,
  });
  expect(plan.harvest).toMatchObject({ mode: "weekly", since, until: window.until });
  expect(plan.selection).toEqual(selection);
  expect(Date.parse(plan.since)).toBeGreaterThan(Date.parse(plan.selection!.since));
  return plan;
}

async function runWeeklyPlan(plan: ReturnType<typeof Plan.parse>, weeklyPlan: ReturnType<typeof Plan.parse>) {
  const writer = openRecord();
  const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
  const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
  const open = vi.spyOn(PinnedTree, "open");
  vi.stubGlobal("fetch", fetch);
  registerJobKind(createLearnKind({ model }, true));
  try {
    const due = Date.now() - 1;
    const schedule = {
      checkout: plan.checkout, origin: plan.origin, source: plan.source, visibility: plan.visibility,
      agent: plan.agent, setup: plan.setup, preferred: plan.preferred, head: plan.head, since: plan.since, due,
    };
    const { job } = enqueueJob(writer, { kind: WEEKLY_KIND, projectId, params: schedule });
    saveWeeklySchedule(writer, projectId, schedule);
    writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify({ gaps: [], weeklyPlan }), job.id);
    expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
    const row = writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(job.id) as unknown as JobRow;
    const summary = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary?: string } | undefined;
    return { writer, job: row, summary: summary?.summary, model, fetch, open, close: () => {
      registerJobKind(createLearnKind());
      registerJobKind(createLearnKind({}, true));
      writer.close();
    } };
  } catch (error) {
    registerJobKind(createLearnKind());
    registerJobKind(createLearnKind({}, true));
    writer.close();
    throw error;
  }
}

it("stops a weekly batch whose saved agent no longer matches the schedule", async () => {
  addRemote();
  const plan = await weeklyQuotedPlan();
  const other = plan.agent === "claude-code" ? "codex" : "claude-code";
  expect(other).not.toBe(plan.agent);
  expect(plan.harvest?.agent).toBe(plan.agent);
  const weeklyPlan = Plan.parse({
    ...plan, agent: other, harvest: { ...plan.harvest, agent: other },
  });
  expect(weeklyPlan.agent).not.toBe(plan.agent);
  expect(weeklyPlan.harvest?.agent).not.toBe(plan.harvest?.agent);
  const ran = await runWeeklyPlan(plan, weeklyPlan);
  try {
    expect(ran.job.state, String(ran.job.reason)).toBe("done with gaps");
    expect(ran.summary).toBe("This run can't continue. Run mex learn to start it again.");
    expect(ran.model).not.toHaveBeenCalled();
    expect(ran.fetch).not.toHaveBeenCalled();
    expect(ran.open).not.toHaveBeenCalled();
    expect(recordedModelSpend(ran.writer, ran.job.id)).toBe(0);
  } finally { ran.close(); }
});

it("stops a weekly batch whose saved source no longer matches the schedule", async () => {
  addRemote();
  const plan = await weeklyQuotedPlan();
  const source = { host: "github.com" as const, slug: "example/other" };
  expect(plan.source.slug).not.toBe(source.slug);
  expect(plan.harvest?.source).toEqual(plan.source);
  const weeklyPlan = Plan.parse({
    ...plan, source, harvest: { ...plan.harvest, source },
  });
  expect(weeklyPlan.source).toEqual(source);
  expect(weeklyPlan.harvest?.source).toEqual(source);
  const ran = await runWeeklyPlan(plan, weeklyPlan);
  try {
    expect(ran.job.state, String(ran.job.reason)).toBe("done with gaps");
    expect(ran.summary).toBe("Source access changed. Run mex learn before weekly learning continues.");
    expect(ran.model).not.toHaveBeenCalled();
    expect(ran.fetch).not.toHaveBeenCalled();
    expect(ran.open).not.toHaveBeenCalled();
    expect(recordedModelSpend(ran.writer, ran.job.id)).toBe(0);
  } finally { ran.close(); }
});

it("stops a weekly batch whose saved harvest mode is not weekly", async () => {
  addRemote();
  const plan = await weeklyQuotedPlan();
  expect(plan.harvest?.mode).toBe("weekly");
  const weeklyPlan = Plan.parse({
    ...plan, harvest: { ...plan.harvest, mode: "backfill" },
  });
  expect(weeklyPlan.harvest?.mode).toBe("backfill");
  expect(weeklyPlan.agent).toBe(plan.agent);
  expect(weeklyPlan.source).toEqual(plan.source);
  expect(weeklyPlan.harvest?.source).toEqual(plan.source);
  expect(weeklyPlan.harvest?.head).toBe(plan.head);
  expect(weeklyPlan.harvest?.since).toBe(plan.since);
  expect(weeklyPlan.harvest?.until).toBe(plan.until);
  const ran = await runWeeklyPlan(plan, weeklyPlan);
  try {
    expect(ran.job.state, String(ran.job.reason)).toBe("done with gaps");
    expect(ran.summary).toBe("This run can't continue. Run mex learn to start it again.");
    expect(ran.model).not.toHaveBeenCalled();
    expect(ran.fetch).not.toHaveBeenCalled();
    expect(ran.open).not.toHaveBeenCalled();
    expect(recordedModelSpend(ran.writer, ran.job.id)).toBe(0);
  } finally { ran.close(); }
});
