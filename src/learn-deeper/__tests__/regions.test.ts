import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { Stopped } from "../forge.js";
import { Gaps } from "../harvest/evidence.js";
import { reviewedFiles } from "../harvest/forge.js";
import { commitRegions, RegionReader, reviewRegions, reviewSuggestion } from "../harvest/regions.js";
import { gitHistory } from "../prove.js";
import { PinnedTree } from "../git.js";
import { sourceDigest } from "../source.js";

const path = "src/transport.ts";
const original = "a".repeat(40), merge = "b".repeat(40), head = "c".repeat(40);
const gap = "Some merged review anchors could not be located uniquely.";

async function review(before: string[] | undefined, after: string[], first: number, options: {
  last?: number; current?: string[]; hunk?: string; body?: string;
} = {}) {
  const { last = first, current, body = "", hunk = `@@ -${first} +${first} @@\n ${before?.[first - 1]}` } = options;
  const reader = new RegionReader(".");
  const snapshots = new Map([[original, before], [merge, after], [head, current]]);
  vi.spyOn(reader, "read").mockImplementation(async commit => snapshots.get(commit));
  const gaps = new Gaps();
  const result = await reviewRegions({ path, original, merge, head: current ? head : merge, side: "RIGHT", first, last,
    hunk, changedPaths: [path], suggestion: reviewSuggestion(body) }, reader, gaps);
  return { ...result, gaps: gaps.list() };
}

it("uses the exact applied suggestion when the hunk has ambiguous whitespace-insensitive matches", async () => {
  const before = ['start("a b");', "legacyCall();", 'end("a b");'];
  const after = [before[0]!, "newCall();", before[2]!, 'start("ab");', "otherCall();", 'end("ab");'];
  const result = await review(undefined, after, 2, {
    hunk: "@@ -1,3 +1,3 @@\n " + before.join("\n "),
    body: "Use the checked call.\n\n```suggestion\nnewCall();\n```",
  });
  expect(result).toMatchObject({ actedOn: true, code: { anchor: before[1], after: region(merge, 1, after.slice(0, 5)) } });
});

it("does not credit a different change when the comment's suggestion was unapplied", async () => {
  const before = ["start();", "legacyCall();", "end();"];
  const result = await review(before, ["start();", "otherCall();", "end();", "newCall();"], 2, {
    body: "```suggestion\nnewCall();\n```",
  });
  expect(result.actedOn).toBe(false);
});

it("verifies a suggestion that replaces the entire reviewed file without code anchors", async () => {
  const result = await review(["legacyCall();"], ["newCall();"], 1, { body: "```suggestion\nnewCall();\n```" });
  expect(result).toMatchObject({ actedOn: true, code: { after: region(merge, 1, ["newCall();"]) } });
});

it("reads one complete suggestion outside other code fences", () => {
  const valid = "```suggestion\r\n  useNewCall();\r\n```";
  expect(reviewSuggestion(valid)).toEqual(["  useNewCall();"]);
  expect(reviewSuggestion("```suggestion\n```")).toEqual([]);
  expect(reviewSuggestion(valid + "\n\n" + valid)).toBeNull();
  expect(reviewSuggestion("```suggestion\nuseNewCall();")).toBeNull();
  expect(reviewSuggestion("````md\n" + valid + "\n````")).toBeUndefined();
});
function region(commit: string, start: number, lines: string[]) {
  const text = lines.join("\n");
  return { path, commit, start, end: start + lines.length - 1, text, hash: sourceDigest(text) };
}

it("recovers a replacement when the comment and both direct neighbours changed", async () => {
  const before = ["// test setup", "const suite = prepare();", "describe('authorization', () => {",
    "  it.only('Should authorize', checkOldToken);", "  recordOldMetrics();", "});", "// test teardown", "finalize();"];
  const after = [...before.slice(0, 2), "describe('session authorization', () => {",
    "  it('Should authorize', checkSession);", "  recordSessionMetrics();", ...before.slice(5)];

  const result = await review(before, after, 4);

  expect(result.actedOn).toBe(true);
  expect(result.code?.anchor).toBe(before[3]);
  expect(result.code?.after).toEqual(region(merge, 1, after.slice(0, 8)));
  expect(result.code?.head).toEqual(result.code?.after);
  expect(result.gaps).toEqual([]);
});

it("cuts three lines on each side of a deletion and maps that point to HEAD", async () => {
  const before = ["// startup", "initialize();", "validate();", "useLegacyFallback();", "legacyCleanup();",
    "connect();", "await ready();", "run();", "// end"];
  const after = [...before.slice(0, 3), ...before.slice(5)];
  const current = ["// new header", "configure();", ...after];

  const result = await review(before, after, 4, { last: 5, current,
    hunk: "@@ -4,2 +4,2 @@\n useLegacyFallback();\n legacyCleanup();" });

  expect(result.actedOn).toBe(true);
  expect(result.code?.after).toEqual(region(merge, 1, after.slice(0, 6)));
  expect(result.code?.head).toEqual(region(head, 3, after.slice(0, 6)));
});

it("maps unchanged lines when the same block occurs twice in the merged file", async () => {
  const block = ["  {", "    mode: Mode;", "    region: Region;", "    topic: string;",
    "    retries: number;", "    active: boolean;", "  };"];
  const before = ["type Incoming =", ...block, "// incoming ends", "// end of file", "// later move"];
  const after = ["// later move", ...before.slice(0, -2), "type Outgoing =", ...block, "// end of file"];

  const result = await review(before, after, 5, { last: 6,
    hunk: "@@ -5,2 +5,2 @@\n     topic: string;\n     retries: number;" });

  expect(result.actedOn).toBe(false);
  expect(result.code?.after).toEqual(region(merge, 3, after.slice(2, 10)));
  expect(result.gaps).toEqual([]);
});

it("maps a merged replacement through later insertions and changed neighbours", async () => {
  const before = ["openConnection();", "prepareOldOptions();", "connectInsecurely();",
    "useOldChannel();", "closeConnection();", "report();"];
  const after = ["openConnection();", "prepareOptions();", "connectSecurely();",
    "useChannel();", "closeConnection();", "report();"];
  const current = ["// transport settings", "const port = readPort();", "openConnection();",
    "prepareOptions(port);", "connectSecurely();", "useNewChannel();", "closeConnection();", "report();"];

  const result = await review(before, after, 3, { current });

  expect(result.actedOn).toBe(true);
  expect(result.code?.head).toEqual(region(head, 1, current));
});

it("keeps the anchor unchanged when whitespace and adjacent lines change", async () => {
  const before = ["openConnection();", "const port = readPort();", "connect(port);", "closeConnection();"];
  const after = [before[0]!, "const port  =  readPort();", "validatePort(port);", ...before.slice(2)];
  const result = await review(before, after, 2);

  expect(result.actedOn).toBe(false);
  expect(result.code?.after).toEqual(region(merge, 1, after));
});

it("keeps the gap when a file is rewritten", async () => {
  const before = ["{", "prepareTransport();", "connectLocally();", "closeTransport();", "}"];
  const after = ["{", "const endpoint = configuredUrl();", "await startServer(endpoint);", "await checkHealth();", "}"];
  const result = await review(before, after, 3, { current: before });

  expect(result.actedOn).toBe(false);
  expect(result.code?.before).toEqual(region(original, 1, before));
  expect(result.code?.after).toBeUndefined();
  expect(result.code?.head).toBeUndefined();
  expect(result.gaps).toEqual([gap]);
});

it("rejects a mapped gap wider than 60 merged lines", async () => {
  const before = ["openConnection();", "connectInsecurely();", "closeConnection();"];
  const result = await review(before, [before[0]!, ...Array<string>(60).fill("retry();"), before[2]!], 2);

  expect(result.code?.after).toBeUndefined();
  expect(result.gaps).toEqual([gap]);
});

it("rejects a bracket whose original flanks are too far from the comment", async () => {
  const before = ["openConnection();", ...Array<string>(60).fill("retry();"), "connectInsecurely();", "closeConnection();"];
  const result = await review(before, [before[0]!, "connectSecurely();", before.at(-1)!], 62);

  expect(result.code?.after).toBeUndefined();
  expect(result.gaps).toEqual([gap]);
});

it("uses the file boundary and a mapped flank for a deletion at EOF", async () => {
  const after = ["openConnection();", "connectSecurely();", "closeConnection();"];
  const result = await review([...after, "reopenConnection();"], after, 4);

  expect(result.actedOn).toBe(true);
  expect(result.code?.after).toEqual(region(merge, 1, after));
});

it("keeps alignment for hunk-only evidence", async () => {
  const after = ["// transport", "openConnection();", "connectSecurely();", "closeConnection();"];
  const result = await review(undefined, after, 2, {
    hunk: "@@ -1,3 +1,3 @@\n openConnection();\n-connect();\n+connectInsecurely();\n closeConnection();",
  });

  expect(result.actedOn).toBe(true);
  expect(result.code?.before?.start).toBe(1);
  expect(result.code?.after).toEqual(region(merge, 1, after));
});

it("falls back to alignment on files over 20,000 lines", async () => {
  const padding = Array<string>(20_000).fill("");
  const before = ["openConnection();", "connectInsecurely();", "closeConnection();", ...padding];
  const after = ["openConnection();", "connectSecurely();", "closeConnection();", ...padding];
  const result = await review(before, after, 2);

  expect(result.actedOn).toBe(true);
  expect(result.code?.after).toEqual(region(merge, 1, after.slice(0, 17)));
});

it("matches a single unchanged hunk with no flank, but never guesses between repeated copies", async () => {
  const hunk = "@@ -0,0 +1,1 @@\n+startAdapter();";
  const single = await review(undefined, ["setup();", "startAdapter();", "stop();"], 1, { hunk });
  expect(single.actedOn).toBe(false);
  expect(single.code?.after?.text).toContain("startAdapter();");
  expect(single.gaps).toEqual([]);
  const repeated = await review(undefined, ["startAdapter();", "startAdapter();"], 1, { hunk });
  expect(repeated.code?.after).toBeUndefined();
  expect(repeated.gaps).toEqual([gap]);
  const structural = await review(undefined, ["}"], 1, { hunk: "@@ -0,0 +1,1 @@\n+}" });
  expect(structural.code?.after).toBeUndefined();
});

it("uses the pinned first parent for an exact left-side hunk after a squash, never a guessed fork point", async () => {
  const parent = "d".repeat(40), reader = new RegionReader(".");
  const before = ["openAdapter();", "oldCall();", "closeAdapter();"];
  const after = ["// main branch", before[0]!, "newCall();", before[2]!];
  let current = ["// main branch", ...before];
  vi.spyOn(reader, "git").mockResolvedValue(undefined);
  vi.spyOn(reader, "read").mockImplementation(async commit => commit === parent ? current : commit === merge ? after : undefined);
  const where = { path, original, merge, mergeParent: parent, head: merge, side: "LEFT", first: 2, last: 2,
    hunk: "@@ -1,3 +1,3 @@\n openAdapter();\n-oldCall();\n+newCall();\n closeAdapter();", changedPaths: [path] };
  const gaps = new Gaps();
  const result = await reviewRegions(where, reader, gaps);
  expect(result).toMatchObject({ actedOn: true, code: { before: { commit: parent }, anchor: "oldCall();", after: { commit: merge } } });
  expect(gaps.list()).toEqual([]);
  current = [...before, ...before];
  expect((await reviewRegions(where, reader, gaps)).code).toBeUndefined();
  expect(gaps.list()).toContain("Some left-side review bases did not match the recorded hunk.");
  current = ["openAdapter();", "unrelatedCall();", "closeAdapter();"];
  expect((await reviewRegions(where, reader, gaps)).code).toBeUndefined();
  expect((await reviewRegions({ ...where, mergeParent: undefined }, reader, gaps)).code).toBeUndefined();
  expect(gaps.list()).toContain("Some left-side review bases could not be recovered.");
});

it("matches a left-side comment with a renamed source file only when the source is unique", async () => {
  const parent = "e".repeat(40), reader = new RegionReader(".");
  const before = ["openAdapter();", "oldCall();", "closeAdapter();"];
  const after = ["openAdapter();", "newCall();", "closeAdapter();"];
  const sources = ["src/old.ts"];
  vi.spyOn(reader, "git").mockResolvedValue(parent);
  vi.spyOn(reader, "read").mockImplementation(async (commit, file) => commit === merge ? after : file === path ? undefined : before);
  vi.spyOn(reader, "absent").mockResolvedValue(true);
  vi.spyOn(reader, "paths").mockResolvedValue(sources);
  const where = { path, original, merge, mergeParent: parent, head: merge, side: "LEFT", first: 2, last: 2,
    hunk: "@@ -1,3 +1,3 @@\n openAdapter();\n-oldCall();\n+newCall();\n closeAdapter();", changedPaths: [path] };
  expect(await reviewRegions(where, reader, new Gaps())).toMatchObject({
    actedOn: true, code: { before: { path: "src/old.ts", commit: parent }, after: { path, commit: merge } },
  });
  sources.push("src/other.ts");
  expect((await reviewRegions(where, reader, new Gaps())).code).toBeUndefined();
});

it("checks renamed files beyond the first twelve and rejects a second match anywhere in the list", async () => {
  const reader = new RegionReader(".");
  const before = ["openAdapter();", "oldCall();", "closeAdapter();"];
  const after = [before[0]!, "newCall();", before[2]!];
  const changedPaths = Array.from({ length: 18 }, (_, index) => "src/file" + index + ".ts");
  const matches = new Set([changedPaths.at(-1)!]);
  vi.spyOn(reader, "read").mockImplementation(async (commit, file) =>
    commit === original ? before : file === path ? undefined : matches.has(file) ? after : ["somethingElse();"]);
  vi.spyOn(reader, "absent").mockResolvedValue(true);
  vi.spyOn(reader, "paths").mockResolvedValue([]);
  const where = { path, original, merge, head: merge, side: "RIGHT", first: 2, last: 2,
    hunk: "@@ -1,3 +1,3 @@\n " + before.join("\n "), changedPaths };
  const gaps = new Gaps();
  expect((await reviewRegions(where, reader, gaps)).code?.after?.path).toBe(changedPaths.at(-1));
  expect(gaps.list()).toEqual([]);
  matches.add(changedPaths[0]!);
  expect((await reviewRegions(where, reader, gaps)).code?.after).toBeUndefined();
  expect(gaps.list()).toContain("Some merged review files were unavailable and had no unique rename.");
});

it("evicts cached blobs without skipping later reads and stops on cancellation", async () => {
  const reader = new RegionReader(".");
  const read = vi.spyOn(reader, "git").mockResolvedValue("someCode();");
  for (let i = 0; i < 110; i++) expect(await reader.read(merge, "file" + i + ".ts")).toEqual(["someCode();"]);
  await reader.read(merge, "file0.ts");
  expect(read).toHaveBeenCalledTimes(111);
  const stop = new AbortController();
  stop.abort();
  await expect(new RegionReader(".", undefined, stop.signal).read(merge, path)).rejects.toBeInstanceOf(Stopped);
});

it.each(["github.com", "gitlab.com"] as const)("recovers missing blobs on %s beyond eight requests while honoring explicit request limits", async host => {
  const dir = mkdtempSync(join(tmpdir(), "mex-review-blobs-"));
  const partial = join(dir, "partial");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: "pipe", env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
  try {
    git(dir, "init", "-q");
    const files = Array.from({ length: 9 }, (_, i) => `file-${i}.ts`);
    const store = new Map<string, string>();
    const write = (path: string, text: string) => {
      writeFileSync(join(dir, path), text);
      store.set(git(dir, "hash-object", path), text);
    };
    const commit = (title: string) => {
      git(dir, "add", "-A", "--", ".");
      git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", title);
      return git(dir, "rev-parse", "HEAD");
    };
    const originalText = "openConnection();\nconnectInsecurely();\ncloseConnection();\n";
    for (const file of files) write(file, originalText);
    const original = commit("Review");
    for (const [i, file] of files.entries()) write(file, originalText.replace("connectInsecurely();", `connectSecurely(${i});`));
    const merged = commit("Merge");
    const renamed = "renamed.ts";
    git(dir, "mv", "--", files[0]!, renamed);
    const renamedMerge = commit("Rename");
    git(dir, "config", "uploadpack.allowFilter", "true");
    git(dir, "-c", "protocol.file.allow=always", "clone", "-q", "--no-checkout", "--filter=blob:none", pathToFileURL(dir).href, partial);
    git(partial, "remote", "set-url", "origin", pathToFileURL(join(dir, "no-remote")).href);
    expect(git(partial, "cat-file", "-t", merged)).toBe("commit");
    expect(() => git(partial, "cat-file", "-e", `${merged}:${files[0]}`)).toThrow();
    const pinned = await PinnedTree.open(partial, merged);
    expect(pinned).toBeDefined();
    await expect(gitHistory(pinned!)(["."], "2000-01-01")).resolves.toBeUndefined();

    const slug = "fixtures/review";
    const endpoint = host === "github.com" ? `/repos/${slug}/git/blobs/` : "/projects/fixtures%2Freview/repository/blobs/";
    const get = vi.fn(async (url: string) => {
      expect(url.startsWith(endpoint)).toBe(true);
      const body = store.get(url.slice(endpoint.length))!;
      return { value: { size: Buffer.byteLength(body), encoding: "base64", content: Buffer.from(body).toString("base64") }, more: false };
    });
    const gaps = new Gaps();
    const reader = new RegionReader(partial, reviewedFiles({ repo: { host, slug }, get }, () => true, gaps));
    const where = {
      original, merge: merged, head: merged, side: "RIGHT", first: 2, last: 2,
      hunk: "@@ -1,3 +1,3 @@\n openConnection();\n connectInsecurely();\n closeConnection();", changedPaths: files,
    };
    const reviewFile = (path: string) => reviewRegions({ ...where, path }, reader, gaps);
    for (const [i, file] of files.slice(0, -1).entries()) {
      const result = await reviewFile(file);
      expect(result.actedOn).toBe(true);
      expect(result.code?.after?.text).toContain(`connectSecurely(${i});`);
    }
    expect(get).toHaveBeenCalledTimes(9); // One shared original blob and eight merged blobs.
    const last = await reviewFile(files.at(-1)!);
    expect(last.code?.after?.text).toContain("connectSecurely(8);");
    expect(last.actedOn).toBe(true);
    expect(gaps.list()).toEqual([]);
    expect(get).toHaveBeenCalledTimes(10);

    const blocked = new RegionReader(partial, reviewedFiles({ repo: { host, slug }, get }, () => false, gaps));
    const unread = await reviewRegions({ ...where, path: files.at(-1)! }, blocked, gaps);
    expect(unread.code?.before).toBeDefined();
    expect(unread.actedOn).toBe(false);
    expect(unread.code?.after).toBeUndefined();
    expect(gaps.list()).toContain("Some reviewed files exceeded the forge request budget.");
    expect(gaps.list()).toContain("Some merged review files were unavailable and had no unique rename.");
    expect(get).toHaveBeenCalledTimes(10);

    const commitReader = new RegionReader(partial, reviewedFiles({ repo: { host, slug }, get }, () => true, gaps));
    const change = await commitRegions(commitReader, files[0]!, original, merged, gaps);
    expect(change).toMatchObject({ anchor: "connectInsecurely();", after: { commit: merged, text: expect.stringContaining("connectSecurely(0);") } });

    const renameLocation = { ...where, path: files[0]!, merge: renamedMerge, head: renamedMerge, changedPaths: [renamed] };
    const renamedResult = await reviewRegions({ ...renameLocation, changedPaths: [] }, commitReader, new Gaps());
    expect(renamedResult).toMatchObject({ actedOn: true, code: { after: { path: renamed } } });
    const unknownBlob = git(dir, "rev-parse", `${renamedMerge}:${files[1]}`);
    const incomplete = new RegionReader(partial, reviewedFiles({
      repo: { host, slug }, get: url => url.endsWith(unknownBlob) ? Promise.resolve(undefined) : get(url),
    }, () => true, gaps));
    const unknownRename = await reviewRegions({ ...renameLocation, changedPaths: [renamed, files[1]!] }, incomplete, gaps);
    expect(unknownRename.code?.after).toBeUndefined();

    expect(() => git(partial, "cat-file", "-e", `${merged}:${files[0]}`)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
