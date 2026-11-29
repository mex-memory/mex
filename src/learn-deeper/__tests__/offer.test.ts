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
import { offerLearning } from "../offer.js";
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
    expect(reader.all("SELECT key FROM settings WHERE key LIKE 'learning.deep.v2.%'")).toEqual([]);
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
    "Deep analysis: reading review history · [s] skip",
    "Deep analysis not started · `mex learn` starts it any time",
  ]);
  expect(confirm).toHaveBeenCalledTimes(1);
  const [quote, details] = confirm.mock.calls[0]!;
  expect(quote[0]).toContain("5 pull requests with their reviews and discussions");
  expect(details.join("\n")).not.toMatch(/Usage:|tokens of your plan|token ceiling|% of your recorded/u);
  expect(details).toContain("What it found: Most of the rule language we counted was in contributor docs.");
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
    "Deep analysis: reading review history · [s] skip",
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
    "Deep analysis: reading review history · [s] skip",
    "Deep analysis not started · `mex learn` starts it any time",
  ]);
  expect(confirm).toHaveBeenCalledTimes(1);
  const gap = "Source gap: Review history requires an authenticated GitHub source.";
  expect(confirm.mock.calls[0]?.[1]).toContain(gap);

  vi.mocked(agents.detectAgents).mockReturnValue([]);
  vi.stubEnv("MEX_HOOK_BINARY", join(base, "absent"));
  const write = vi.fn();
  await offerLearning({ root, projectId, write, interactive: false, dryRun: true, explicit: true, confirm });
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(write.mock.calls.flat()).toEqual([
    "Deep analysis: reading review history · [s] skip",
    "Deep analysis dry run. Read local Git history. Spent no tokens.",
    "The estimate assumes Codex because no supported model runner is installed.",
    expect.stringMatching(/^(We found|Most of)/u),
    expect.stringMatching(/^Estimate [\d,]+ tokens · ceiling [\d,]+ tokens\.$/u),
    "Counted 0 merged or closed pull requests, 0 reverts and past fixes, and 1 doc or decision record.",
    gap,
  ]);
  assertNoLearningSaved();
});

const READING = "Deep analysis: reading review history · [s] skip";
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
    expect(stripVTControlCharacters(screen.join("\n"))).toContain("[Enter] start (recommended)   [s] skip   [d] details");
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
});

it("redraws the rich reading line with how many pull requests are done", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  const drawn: string[] = [];
  const block = new TerminalBlock(line => drawn.push(line));
  let seen = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (!seen) {
      seen = true;
      const text = stripVTControlCharacters(drawn.join("\n"));
      expect(text).toContain("reading review history");
      expect(text).toContain("[s]");
      expect(text).not.toMatch(/\d+ of [\d,]+ pull requests/u);
    }
    return githubResponse(url, init);
  }));
  await offerLearning({
    root, projectId, write: () => {}, interactive: true, explicit: true, rich: new Rich(), block,
    confirm: async () => false,
  });
  expect(stripVTControlCharacters(drawn.join("\n"))).toMatch(/reading review history · \d+ of [\d,]+ pull requests/u);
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

it("s during preparation saves the skip, aborts the read and queues nothing", async () => {
  git("remote", "add", "origin", "https://github.com/example/memory.git");
  let aborted = false;
  vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
    const stop = () => { aborted = true; reject(new DOMException("The operation was aborted.", "AbortError")); };
    if (init?.signal?.aborted) { stop(); return; }
    init?.signal?.addEventListener("abort", stop, { once: true });
  })));
  const confirm = vi.fn(async () => true);
  const write = vi.fn();
  await offerLearning({ root, projectId, write, interactive: true, explicit: true, confirm, prepareRead: async () => "s" });
  expect(aborted).toBe(true);
  expect(write.mock.calls.flat()).toEqual([READING, SKIPPED]);
  expect(skipValue()).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
  expect(confirm).not.toHaveBeenCalled();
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
