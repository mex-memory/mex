import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as agents from "../../model-runner/agents.js";
import { setCheckoutEnabled } from "../../controls/index.js";
import * as launcher from "../../hooks/shim/launcher.js";
import * as background from "../../record/background.js";
import { openRecord, openRecordReadOnly } from "../../record/index.js";
import * as forge from "../forge.js";
import { analysisRows, comingSoonAgent, COMING_SOON, offerIntroduction, offerLearning, partialReadLine } from "../offer.js";
import { Gaps, mergeGapLines } from "../harvest/evidence.js";
import type { AgentStatus } from "../../model-runner/agents.js";
import { Rich } from "../../repo-start/rich.js";
import { TerminalBlock } from "../../repo-start/select.js";
import * as record from "../../record/index.js";
import { CURSOR_KEY } from "../pipeline.js";
import { SCHEDULE } from "../weekly-schedule.js";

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
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Add contributor guide");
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
});

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function assertNoLearningSaved(): void {
  const reader = openRecordReadOnly()!;
  try {
    expect(reader.get("SELECT count(*) AS n FROM jobs")).toEqual({ n: 0 });
    expect(reader.setting(projectId, CURSOR_KEY)).toBeUndefined();
    expect(reader.setting(projectId, SCHEDULE)).toBeUndefined();
    expect(reader.setting(projectId, "learning.deep.skipped")).toBeUndefined();
  } finally { reader.close(); }
  expect(background.ensureBackground).not.toHaveBeenCalled();
}

it("prints the normal estimate and measured source counts through the non-interactive CLI", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const writer = openRecord();
  try { writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(projectId, "learning.deep.issues", "true"); }
  finally { writer.close(); }
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "https://api.github.com/repos/example/memory") return Response.json({ full_name: "example/memory", private: false });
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
  expect(offer.mock.calls.flat()).toEqual([
    "Deep analysis: reading review history",
    "Deep analysis not started · `mex learn` starts it any time",
  ]);
  expect(confirm).toHaveBeenCalledTimes(1);
  const [quote, details] = confirm.mock.calls[0]!;
  expect(quote[0]).not.toContain("can read");
  expect(quote[0]).toContain("MEX read repo's 5 pull requests, with their reviews and discussions, plus 1 contributor doc and 10 closed issues.");
  expect(quote[0]).toContain("Deep analysis turns them into the rules your team keeps repeating.");
  expect(quote[0]).not.toContain("newest");
  expect(details.join("\n")).not.toMatch(/Usage:|tokens of your plan|token ceiling|% of your recorded/u);
  expect(details).toContain("What it found: rule language in contributor docs");
  expect(details).toContain("Agent: Codex · uses your ChatGPT plan");
  expect(details.join("\n")).not.toMatch(/Source gap|Opus|Haiku|gpt-/u);
  expect(details).toContain("What it reads: 5 pull requests (reviews, discussions, descriptions), 1 contributor doc, 10 closed issues · last 18 months");
  expect(details.some(line => line.startsWith("Time:"))).toBe(true);
  expect(details.some(line => line.startsWith("Afterwards:"))).toBe(true);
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
    "Deep analysis: reading review history",
    "Deep analysis dry run. Read review history and local Git history. Spent no tokens.",
    "Most of the rule language we counted was in contributor docs.",
    expect.stringMatching(/^Estimate [\d,]+ tokens · ceiling [\d,]+ tokens\.$/u),
    "Counted 5 merged or closed pull requests, 0 reverts and past fixes, and 1 doc or decision record.",
    "Counted 10 closed issues for the issues trial.",
  ]);
  const amounts = [...String(preview.find(line => String(line).startsWith("Estimate "))).matchAll(/\d[\d,]+/gu)].map(match => Number(match[0].replaceAll(",", "")));
  expect(amounts[0]).toBeGreaterThan(0);
  expect(amounts[1]).toBeGreaterThan(Math.floor(1.5 * amounts[0]!));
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
  const confirm = vi.fn(async (_quote: readonly string[], _details: readonly string[]) => false);
  const offer = vi.fn();
  await offerLearning({ root, projectId, write: offer, interactive: true, explicit: true, confirm });
  expect(offer.mock.calls.flat()).toEqual([
    "Deep analysis: reading review history",
    "Deep analysis not started · `mex learn` starts it any time",
  ]);
  expect(confirm).toHaveBeenCalledTimes(1);
  const gap = "Source gap: Review history requires an authenticated GitHub source.";
  expect(confirm.mock.calls[0]?.[1].join("\n")).not.toContain("Source gap");

  vi.mocked(agents.detectAgents).mockReturnValue([]);
  vi.stubEnv("MEX_HOOK_BINARY", join(base, "absent"));
  const write = vi.fn();
  await offerLearning({ root, projectId, write, interactive: false, dryRun: true, explicit: true, confirm });
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(write.mock.calls.flat()).toEqual([
    "Deep analysis: reading review history",
    "Deep analysis dry run. Read local Git history. Spent no tokens.",
    "The estimate assumes Codex because no supported model runner is installed.",
    expect.stringMatching(/^(We found|Most of)/u),
    expect.stringMatching(/^Estimate [\d,]+ tokens · ceiling [\d,]+ tokens\.$/u),
    "Counted 0 merged or closed pull requests, 0 reverts and past fixes, and 1 doc or decision record.",
    gap,
  ]);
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

function stubGithub(counts: { merged?: number; closed?: number; issue?: number } = { merged: 3, closed: 2 }) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "https://api.github.com/repos/example/memory") return Response.json({ full_name: "example/memory", private: false });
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
  expect(first.mock.calls.flat()).toEqual([READING, SKIPPED]);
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
  expect(repeat.mock.calls.flat()).toEqual([READING, SKIPPED]);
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
  locked = true;
  const write = vi.fn();
  await offerLearning({ root, projectId, write, interactive: true, explicit: true, confirm: async () => "skip" });
  expect(write.mock.calls.flat()).toEqual([READING, SKIPPED_FOR_NOW]);
  locked = false;
  expect(skipValue()).toBeUndefined();
  assertNoLearningSaved();
});

it("prints no token estimate when there is nothing to learn, and still previews one", async () => {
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
  expect(preview.mock.calls.flat().join("\n")).toMatch(/Estimate [\d,]+ tokens · ceiling [\d,]+ tokens\./u);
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
  if (url === "https://api.github.com/repos/example/memory") return Response.json({ full_name: "example/memory", private: false });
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
  let seen = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (!seen) {
      seen = true;
      expect(lines).toEqual([READING]);
    }
    return githubResponse(url, init);
  }));
  await offerLearning({ root, projectId, write: line => lines.push(line), interactive: true, explicit: true, confirm: async () => false });
  expect(lines.filter(line => line.includes("reading review history"))).toEqual([READING]);
  expect(lines.join("\n")).not.toMatch(/\d+ of [\d,]+ pull requests/u);
  expect(lines.join("\n")).not.toContain("[s]");
});

it("draws the review read as a deep analysis block and moves the counter as pages are read", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const drawn: string[] = [];
  const block = new TerminalBlock(line => drawn.push(line));
  let pulls = 0;
  let movedDuringSearch = false;
  const seenCount = () => {
    const text = stripVTControlCharacters(drawn.join("\n"));
    return [...text.matchAll(/(\d[\d,]*) of [\d,]+ pull requests/gu)]
      .reduce((max, match) => Math.max(max, Number(match[1]!.replaceAll(",", ""))), 0);
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "https://api.github.com/repos/example/memory") return Response.json({ full_name: "example/memory", private: false });
    if (url !== "https://api.github.com/graphql") throw new Error(`Unexpected forge request ${url}`);
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string | null> };
    const preview = query.includes("on PullRequest");
    if (preview) pulls++;
    const counted = new Set<string>();
    return Response.json({ data: Object.fromEntries(Object.entries(variables).flatMap(([key, term]) => {
      if (!term) return [];
      const lane = term.includes("is:issue") ? "issue" : term.includes("is:merged") ? "merged" : "closed";
      const range = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\.\.(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)/u.exec(term);
      // A couple of splits is enough to prove the counter moves before a window is kept.
      const wide = !!range && Date.parse(range[2]!) - Date.parse(range[1]!) > 30 * 86_400_000;
      if (preview && wide && seenCount() > 0) movedDuringSearch = true;
      const at = range?.[1] ?? "2026-01-01T00:00:00Z";
      const number = 100 + pulls * 10 + (lane === "closed" ? 1 : 0);
      const node = lane === "merged"
        ? { number, mergedAt: at, authorAssociation: "NONE", author: { __typename: "User" }, reviewThreads: { totalCount: 0 }, comments: { totalCount: 0 }, reviews: { totalCount: 0 } }
        : { number, closedAt: at, comments: { totalCount: 0 }, reviews: { totalCount: 0 } };
      const issueCount = !preview && counted.has(lane) ? 0 : lane === "merged" ? 3 : lane === "closed" ? 2 : 0;
      counted.add(lane);
      return [[`s${key.slice(1)}`, {
        issueCount, pageInfo: { hasNextPage: preview && wide, endCursor: preview && wide ? `p${pulls}` : null },
        ...(preview && lane !== "issue" ? { nodes: [node] } : {}),
      }]];
    })) });
  }));
  let opened = false;
  await offerLearning({
    root, projectId, write: () => {}, interactive: true, explicit: true, rich: new Rich(), block,
    confirm: async () => { opened = true; return false; },
  });
  const text = stripVTControlCharacters(drawn.join("\n")).replace(/\s+/g, " ");
  expect(opened).toBe(true);
  expect(text).toContain("DEEP ANALYSIS");
  expect(text).toContain("nothing is sent to an agent yet");
  expect(text).toContain("▱");
  expect(text).toContain("▰");
  expect(text).not.toContain("[s]");
  expect(movedDuringSearch).toBe(true);
  const counts = [...text.matchAll(/(\d[\d,]*) of [\d,]+ pull requests/gu)].map(match => Number(match[1]!.replaceAll(",", "")));
  expect(counts).toContain(0);
  expect(Math.max(...counts)).toBeGreaterThan(0);
  expect(counts.slice(1).every((count, i) => count >= counts[i]!)).toBe(true);
});

it("says a login would be faster before the slow read, and again on the confirm screen", async () => {
  vi.spyOn(forge, "hostToken").mockResolvedValue(undefined);
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const lines: string[] = [];
  const notice = "Fetching slowly without a GitHub login. Sign in with `gh auth login` to speed it up.";
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    expect(lines[0]).toBe(notice);
    expect(lines[1]).toBe(READING);
    expect(url).toBe("https://api.github.com/repos/example/memory");
    return Response.json({ full_name: "example/memory", private: false });
  }));
  const confirm = vi.fn(async (quote: readonly string[]) => { void quote; return false; });
  await offerLearning({ root, projectId, write: line => lines.push(line), interactive: true, explicit: true, confirm });
  expect(confirm.mock.calls[0]?.[0]?.join("\n")).toContain(notice);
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
  expect(write.mock.calls.flat()[0]).toBe(READING);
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
  expect(write.mock.calls.flat()).toEqual([READING, NOT_STARTED]);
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
    "MEX read the newest 1,200 of novu's 4,790 pull requests, with their reviews and discussions, plus 5 reverted fixes and 84 contributor docs. Deep analysis turns them into the rules your team keeps repeating. It runs in the background with your agent, so you can keep working.",
  );
  expect(offerIntroduction("repos", 4, 4, [])).toBe(
    "MEX read repos' 4 pull requests, with their reviews and discussions. Deep analysis turns them into the rules your team keeps repeating. It runs in the background with your agent, so you can keep working.",
  );
  expect(offerIntroduction("repo", 5, 0, ["1 contributor doc"])).not.toContain("newest");
  expect(partialReadLine(1200, 4790)).toBe("Read the newest 1,200 of 4,790 pull requests; the rest is read in later weekly runs.");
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
  expect(mergeGapLines([...one.list(), ...more.list(), "Learning reached its request budget."])).toEqual([
    "Learning reached its request budget.",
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
  expect(text).toContain("uses your Claude plan");
  expect(text).toContain("uses your ChatGPT plan");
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
  expect(confirm.replace(/\s+/g, " ")).toContain("It uses your ChatGPT plan and runs in the background.");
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
    "Claude Code uses your Claude plan · you use it most",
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
