import { expect, it, vi } from "vitest";
import { KNOWLEDGE_LIMITS } from "../../knowledge/contract.js";
import { ForgeClient, Stopped } from "../forge.js";
import { createNameScan, partitionKnownNames } from "../known-names.js";
import { githubRepositoryName, repositoryNameLookup, rewriteRepositoryNames } from "../repository-names.js";
import type { Repository } from "../source.js";

const current = { host: "github.com", slug: "BlueBubblesApp/bluebubbles-app" } as const;
const old = "BlueBubblesApp/BlueBubbles-Android-App";
const quote = `Fork the \`BlueBubbles-Android-App\` repository: https://github.com/${old}`;
const tree = { paths: () => ["CONTRIBUTING.md"], readMany: async () => [quote] };
const backtick = (value: string) => "`" + value + "`";

it("rewrites the slug, URL forms and the paired short name, and screens the result with the original evidence", async () => {
  const fetch = vi.fn(async (url: RequestInfo | URL) =>
    new URL(String(url)).pathname === `/repos/${old}`
      ? new Response(null, { status: 301, headers: { location: "/repositories/123" } })
      : Response.json({ full_name: current.slug }));
  const client = new ForgeClient(current, "fixture-token", fetch);
  const get = vi.spyOn(client, "get");
  const lookup = repositoryNameLookup(name => githubRepositoryName(client, name));
  const original = {
    label: "Learned, trial. Fork " + backtick(old),
    oneLine: "Use " + backtick("BlueBubbles-Android-App") + " for contribution branches.",
    text: "Fork " + old + ". Clone " + backtick("git@github.com:" + old.toUpperCase() + ".git")
      + " or see " + backtick("https://GitHub.com/" + old + "/pulls?sort=new#top") + ". Run " + backtick("verify-release") + ".",
    source: { quote, text: quote },
    checks: [{ kind: "quote", target: { exact: quote } }],
  };
  const { proposal, known } = await rewriteRepositoryNames(original, current, lookup);
  expect(proposal).toEqual({
    ...original,
    label: "Learned, trial. Fork " + backtick(current.slug) + ". Repository name updated.",
    oneLine: "Use `bluebubbles-app` for contribution branches.",
    text: "Fork " + current.slug + ". Clone " + backtick("git@github.com:" + current.slug + ".git")
      + " or see " + backtick("https://GitHub.com/" + current.slug + "/pulls?sort=new#top") + ". Run `verify-release`.",
  });
  expect(proposal.source).toBe(original.source);
  expect(proposal.checks).toBe(original.checks);
  expect(get).toHaveBeenCalledExactlyOnceWith(`/repos/${old}`, true, true);
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    `https://api.github.com/repos/${old}`, "https://api.github.com/repositories/123",
  ]);
  const acceptedNames = new Map([[proposal, known]]);
  expect(await partitionKnownNames(tree, [proposal], createNameScan(), () => "Use verify-release", acceptedNames))
    .toEqual({ kept: [proposal], dropped: [] });
  expect((await partitionKnownNames(tree, [proposal], createNameScan(), undefined, acceptedNames)).dropped[0].names)
    .toEqual(["verify-release"]);
});

it.each(["sibling fork", "missing", "offline", "anonymous", "GitLab", "no client", "foreign redirect"])(
  "keeps the cited name when repository lookup is %s", async mode => {
    const repo: Repository = { ...current, host: mode === "GitLab" ? "gitlab.com" : "github.com" };
    const request = vi.fn(async () => {
      if (mode === "offline") throw new TypeError("fetch failed", { cause: { code: "ENETUNREACH" } });
      if (mode === "missing") return new Response(null, { status: 404 });
      if (mode === "foreign redirect") return new Response(null, { status: 301, headers: { location: "https://example.invalid/repo" } });
      return Response.json({ full_name: "BlueBubblesApp/engine", fork: true, source: { full_name: current.slug } });
    });
    const client = new ForgeClient(repo, mode === "anonymous" ? undefined : "fixture-token", request);
    const lookup = mode === "no client" ? undefined : repositoryNameLookup(name => githubRepositoryName(client, name));
    const proposal = { text: "Clone " + backtick(old) + ".", source: { quote: "Clone " + old } };
    const rewritten = await rewriteRepositoryNames(proposal, repo, lookup);
    expect(rewritten.proposal).toBe(proposal);
    expect(request).toHaveBeenCalledTimes(["anonymous", "GitLab", "no client"].includes(mode) ? 0 : 1);
    expect((await partitionKnownNames(tree, [proposal], createNameScan())).kept).toEqual([proposal]);
  },
);

it("recognizes the current slug and ignores other owners, hosts, local paths and unpaired short names", async () => {
  const resolve = vi.fn(async () => current.slug);
  const unrelated = { text: [
    "OtherOrg/old", "https://gitlab.com/" + old, "https://example.invalid/" + old,
    "git@example.invalid:" + old, "git@github.com:" + old + "/local.ts", "xgit@github.com:" + old,
    "./" + old, old + "/local.ts", "BlueBubblesApp/file.ts",
    backtick("BlueBubbles-Android-App"),
  ].join(" ") };
  const lookup = repositoryNameLookup(resolve);
  expect((await rewriteRepositoryNames(unrelated, current, lookup, path => path === "BlueBubblesApp/file.ts")).proposal).toBe(unrelated);
  const { proposal, known } = await rewriteRepositoryNames({ text: "Fork " + backtick(current.slug.toUpperCase()) + "." }, current, lookup);
  expect((await partitionKnownNames(tree, [proposal], createNameScan(), undefined, new Map([[proposal, known]]))).kept).toEqual([proposal]);
  expect(resolve).not.toHaveBeenCalled();
});

it("reserves at most ten lookups and reuses positive and failed answers across publication batches", async () => {
  const resolve = vi.fn(async slug => {
    if (slug.endsWith("old0")) throw new Error("Unavailable");
    return current.slug;
  });
  let saved: Array<[string, string | null]> = [];
  const runLookup = () => repositoryNameLookup(resolve, saved, rows => { saved = rows; });
  const names = Array.from({ length: 12 }, (_, i) => "BlueBubblesApp/old" + i);
  const first = await rewriteRepositoryNames({ text: names.slice(0, 6).join(" ") }, current, runLookup());
  expect(first.proposal.text).toContain(names[0]);
  expect(saved[0]).toEqual([names[0].toLowerCase(), null]);
  const second = await rewriteRepositoryNames({ text: [names[0].toLowerCase(), names[1].toUpperCase(), ...names.slice(6)].join(" ") },
    current, runLookup());
  expect(second.proposal.text).toBe([names[0].toLowerCase(), ...Array<string>(5).fill(current.slug), ...names.slice(10)].join(" "));
  expect(resolve.mock.calls.flat()).toEqual(names.slice(0, 10));
  expect(second.candidates.get(names[10])).toBeUndefined();
  expect(await repositoryNameLookup(resolve)(names[10])).toBe(current.slug);
  expect(resolve).toHaveBeenLastCalledWith(names[10]);
});

it("keeps the trial and recent-decision markers when the source label is already full", async () => {
  const prefix = "Learned, trial. Recent decision. ";
  const label = prefix + "Keep the test coverage on both conversion paths";
  expect(label.length).toBe(80);
  const text = "Fork " + backtick("BlueBubblesApp/old") + ".";
  const { proposal } = await rewriteRepositoryNames({ label, text }, current, repositoryNameLookup(async () => current.slug));
  expect(proposal.label).toMatch(/^Learned, trial\. Recent decision\. .+\. Repository name updated\.$/u);
  expect(proposal.label!.length).toBeLessThanOrEqual(80);
});

it.each([["oneLine", KNOWLEDGE_LIMITS.oneLineCharacters], ["text", KNOWLEDGE_LIMITS.textCharacters]] as const)(
  "keeps the original rule when the longer slug would exceed the %s limit", async (field, max) => {
    const slug = "BlueBubblesApp/old";
    const suffix = " in " + backtick(slug) + ".";
    const original = { text: "Fork " + backtick(slug), [field]: "a".repeat(max - suffix.length) + suffix };
    const { proposal } = await rewriteRepositoryNames(original, current, repositoryNameLookup(async () => current.slug));
    expect(proposal).toBe(original);
  },
);

it("names the previous repository when the source label has room", async () => {
  const repo = { host: "github.com", slug: "Acme/app" } as const;
  const { proposal } = await rewriteRepositoryNames({ label: "Docs", text: "Fork " + backtick("Acme/old") + "." }, repo,
    repositoryNameLookup(async () => repo.slug));
  expect(proposal).toMatchObject({
    text: "Fork " + backtick(repo.slug) + ".",
    label: "Docs. Repository name updated from Acme/old.",
  });
  expect(proposal.label).toBe(proposal.label!.trim());
  expect(proposal.label!.length).toBeLessThanOrEqual(80);
});

it("keeps a clipped source label a trimmed phrase", async () => {
  const room = 80 - "Repository name updated.".length - 2;
  const head = "Learned, trial. ";
  const label = head + "x".repeat(room - head.length - 2) + " . more";
  expect(label.slice(0, room)).toMatch(/ \.$/u);
  const { proposal } = await rewriteRepositoryNames({ label, text: "Fork " + backtick("BlueBubblesApp/old") + "." }, current,
    repositoryNameLookup(async () => current.slug));
  expect(proposal.label).toMatch(/^Learned, trial\. x+\. Repository name updated\.$/u);
  expect(proposal.label).toBe(proposal.label!.trim());
  expect(proposal.label).not.toMatch(/ \./u);
  expect(proposal.label!.length).toBeLessThanOrEqual(80);
});

it("lets a cancelled lookup be tried again and does not rewrite on that pass", async () => {
  const controller = new AbortController();
  controller.abort();
  const request = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    return Response.json({ full_name: current.slug });
  });
  const client = new ForgeClient(current, "fixture-token", request);
  client.signal = controller.signal;
  let saved: Array<[string, string | null]> = [];
  const lookup = repositoryNameLookup(name => githubRepositoryName(client, name), saved, rows => { saved = rows; });
  const original = { text: "Fork " + backtick(old) + "." };
  await expect(rewriteRepositoryNames(original, current, lookup)).rejects.toBeInstanceOf(Stopped);
  expect(saved).toEqual([]);
  const again = repositoryNameLookup(async () => current.slug, saved);
  const { proposal } = await rewriteRepositoryNames(original, current, again);
  expect(proposal.text).toBe("Fork " + backtick(current.slug) + ".");
});
