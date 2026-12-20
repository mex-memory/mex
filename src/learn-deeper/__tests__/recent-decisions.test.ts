import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { Reviewers } from "../reviewers.js";
import { evidenceDigest, Gaps, newCandidate } from "../harvest/evidence.js";
import { networkObservations } from "../network.js";
import { readNetworkGroups } from "../network-proof.js";
import { captureChanges, changes, readSpokenText, recentPull, type Change } from "../harvest/forge.js";
import { finishRecentPulls } from "../harvest/index.js";
import { emptyHarvestEvidence } from "../harvest/estimate.js";
import type { HarvestCursor, HarvestPlan } from "../harvest/types.js";
import { newestRecentPulls, parseRecent, recentDiagnosis, recentInput, recentReservation, RECENT_PROMPT_BYTES, type RecentPull, type RecentSource } from "../recent-decisions.js";
import { recentProcess, recentProposal } from "../recent-publication.js";
import { duplicateMatcher } from "../existing-knowledge.js";
import type { LearningPlan } from "../plan.js";

const source = { host: "github.com" as const, slug: "example/renderer" };
const until = "2026-05-10T00:00:00.000Z";
const old = "2026-05-03T00:00:00.000Z";
const fresh = "2026-05-08T00:00:00.000Z";
const quote = "Do not patch display filters here.";
it("keeps the end of a recent decision and its reason together in new runs", () => {
  const instruction = "Keep the renderer cache enabled for incremental builds of the workspace preview. Use the existing key for layout, fonts and rendering mode. Reuse the cached display filters on repeated runs unless the asset manifest changed.";
  const why = "The renderer reads the cached filters during every preview update. Rebuilding all of them on each style change slows down interactive editing in large workspaces. A different asset manifest can introduce new fonts and affect the display even if the layout has stayed the same.";
  const { sources } = recentInput([pull(3, instruction, old, "merged")], [], until);
  const row = { ...finding("s2", instruction, instruction), why, kind: "decided" };
  const read = (for_agent: string, reason = why) => parseRecent(JSON.stringify({ findings: [
    { ...row, for_agent, why: reason },
  ] }), sources, () => false, true, true, true);
  expect(instruction.length).toBeGreaterThan(200);
  expect(why.length).toBeGreaterThan(240);
  expect(read(instruction)?.decisions[0]).toMatchObject({ for_agent: instruction, why });
  expect(read(instruction + " Use a clean preview after a project move.")?.decisions ?? []).toEqual([]);
  expect(read(instruction, why + why)?.decisions ?? []).toEqual([]);
});

const act = (body: string, opts: object = {}) => ({ id: "node1", body, createdAt: old, authorAssociation: "MEMBER",
  author: { __typename: "User", login: "reviewer" }, ...opts });
const change = (options: Partial<Change["row"]> = {}, point = old, source: "closed" | "merged" = "closed"): Change => ({
  item: { source, point: { id: "3", at: point } }, threads: [],
  row: { number: 3, title: "Patch display filters", author: { __typename: "User", login: "author" },
    state: "CLOSED", body: "Propose a patch.", ...options },
});
const captured = (value: Change) => recentPull(value, { source, until }, new Set(), new Reviewers(), new Gaps());
const pull = (id: number, text = quote, at = old, source: RecentPull["source"] = "closed"): RecentPull => ({
  source, point: { id: String(id), at }, paths: ["src/filter.ts"], title: "Discussion",
  texts: [{ at, cite: true, text, link: "https://github.com/example/renderer/pull/" + id, node: "team" + id }],
});
const finding = (source: string, quote: string, for_agent = quote) =>
  ({ headline: "Display filters", why: "The team chose the upstream fix.", kind: "ruled_out", evidence: [{ source, quote }], for_agent });
const parse = (input: ReturnType<typeof recentInput>, findings: object[], duplicate: Parameters<typeof parseRecent>[2] = () => false) =>
  parseRecent(JSON.stringify({ findings }), input.sources, duplicate);

describe("recent decision evidence", () => {
  it("keeps a file named by a decision when a large pull would otherwise hide it", () => {
    const paths = [...Array.from({ length: 16 }, (_, i) => "src/part-" + i + ".ts"), "src/filter.ts"];
    const review = (body: string, files = paths) => captured(change({
      id: "pull1", body, authorAssociation: "MEMBER", files: { nodes: files.map(path => ({ path })) },
    }, old, "merged"))!;
    const instruction = "Keep rendering in filter.ts outside the request lock.";
    const record = review(instruction);
    expect(record.paths).toHaveLength(8);
    expect(record.paths).toContain("src/filter.ts");
    expect(review("Do not change other/filter.ts.").paths).toEqual(paths.slice(0, 8));
    expect(review("Do not change other\\filter.ts.").paths).toEqual(paths.slice(0, 8));
    expect(review(instruction, [...paths, "test/filter.ts"]).paths).toEqual(paths.slice(0, 8));
    expect(review("Keep `src/filter.ts` outside the request lock.", [...paths, "test/filter.ts"]).paths).toContain("src/filter.ts");

    const files = [...paths.slice(0, 7), "Makefile", "README.md"];
    expect(review("Keep `Makefile` in sync with `README.md`.", files).paths)
      .toEqual(["Makefile", "README.md", ...paths.slice(0, 6)]);
    const duplicates = [...paths, "Makefile", "test/Makefile"];
    expect(review("Check `Makefile`.", duplicates).paths).toEqual(paths.slice(0, 8));
    expect(review("Check ./Makefile.", duplicates).paths).toEqual(["Makefile", ...paths.slice(0, 7)]);
    expect(review("Check `test/Makefile`.", duplicates).paths).toEqual(["test/Makefile", ...paths.slice(0, 7)]);
    expect(review("Always run tests.", [...paths, "bin/run"]).paths).toEqual(paths.slice(0, 8));
    expect(review("Check ./filter.ts.", paths).paths).toEqual(paths.slice(0, 8));
    expect(review("Check `Dockerfile`.", [...paths, "ci/Dockerfile"]).paths[0]).toBe("ci/Dockerfile");

    // A second citation can put the named file beyond the combined limit again.
    const input = recentInput([pull(3)], [], until);
    const id = [...input.sources.values()].find(source => source.cite)!.id;
    const parsed = parse(input, [finding(id, quote)])!.decisions[0]!;
    const cited = parsed.citations[0]!;
    const item = { ...parsed, for_agent: instruction, citations: [
      { ...cited, source: { ...cited.source, paths: paths.slice(0, 8) } },
      { ...cited, source: { ...cited.source, paths: record.paths, pull: 4 } },
    ] };
    const scope = (exists: (path: string) => boolean) => recentProposal(item, { source } as LearningPlan,
      { id: "fixture", version: "fixture" }, exists)?.proposal.anchors?.scope;
    expect(scope(() => true)).toEqual(["src/filter.ts", ...paths.slice(0, 7)]);
    expect(scope(path => path !== "src/filter.ts")).toEqual(paths.slice(0, 8));
  });
  it("accepts merge identities only from merged forge records with an object ID", () => {
    const mergeCommit = { oid: "b".repeat(40) };
    expect(captured(change({ mergeCommit }, old, "merged"))?.merge).toBe(mergeCommit.oid);
    expect(captured(change({ mergeCommit }))?.merge).toBeUndefined();
    expect(captured(change({ mergeCommit: { oid: "HEAD" } }, old, "merged"))?.merge).toBeUndefined();
  });
  it("keeps earlier requests stable while narrowing the scope of decisions in new jobs", () => {
    const pulls = [pull(3, quote, old, "merged")];
    const prior = recentInput(pulls, [], until, true, true);
    const next = recentInput(pulls, [], until, true, true, true);
    expect(prior.prompt).toContain("Group repeated decisions.");
    expect(prior.prompt).not.toContain("same trigger");
    expect(next.prompt).toContain("same trigger calls for the same action for the same reason");
    expect(next.prompt).toContain("Keep a preference as a preference");
    expect(next.sources).toEqual(prior.sources);
    expect(next.prompt.slice(next.prompt.indexOf('{"id":"p3"'))).toBe(prior.prompt.slice(prior.prompt.indexOf('{"id":"p3"')));
  });
  it("binds write access to the reviewer of the cited closed PR comment", () => {
    const review = (login: string, allowed: boolean) => ({ author: { login }, authorCanPushToRepository: allowed });
    const input = captured(change({ comments: { nodes: [
      act(quote, { id: "yes", pullRequestReview: review("Reviewer", true) }),
      act(quote, { id: "association" }),
      act(quote, { id: "other", pullRequestReview: review("another", true) }),
      act(quote, { id: "denied", authorCanPushToRepository: false }),
    ] } }))!;
    expect(input.texts.filter(item => item.writeVerified).map(item => item.node)).toEqual(["yes"]);
    const checked = recentInput([input], [], until, true);
    expect([...checked.sources.values()].filter(item => item.cite).map(item => item.node)).toEqual(["yes"]);
    expect(checked.prompt).not.toContain("writeVerified");
    const association = [...checked.sources.values()].find(item => item.node === "association")!;
    expect(parse(checked, [finding(association.id, quote)])?.decisions).toEqual([]);
    const cached = recentPull(change({ comments: { nodes: [
      act(quote, { id: "known" }),
      act(quote, { id: "denied", authorCanPushToRepository: false }),
    ] } }), { source, until }, new Set(), new Reviewers(), new Gaps(), { knowsWriter: login => login === "reviewer" });
    expect(cached?.texts.filter(item => item.writeVerified).map(item => item.node)).toEqual(["known"]);
    expect([...recentInput([input], [], until, false).sources.values()].filter(item => item.cite)).toHaveLength(4);
  });

  it.each(["capture", "reread"])("keeps a decision in the third closed-thread comment on %s", async mode => {
    const decision = "Refactor accessibility snapshots during the alpha.";
    const replies = [
      act("Move accessibility results into a report.", { id: "suggestion" }),
      act("Can we keep the extension interface small?", { id: "question" }),
      act(decision, { id: "decision", authorAssociation: "COLLABORATOR",
        pullRequestReview: { author: { login: "reviewer" }, authorCanPushToRepository: true } }),
      act("Replace the proposed workaround.", { id: "lateEdit", lastEditedAt: until }),
      act("Keep the workaround in the extension.", { id: "fifth" }),
    ];
    const { item, row } = change({ closedAt: fresh }, fresh);
    const graphql = vi.fn(async (query: string, vars: Record<string, unknown>) => {
      if (query.includes("HarvestCommentText")) {
        return { nodes: (vars.ids as string[]).map(id => replies.find(reply => reply.id === id)) };
      }
      const limit = Number(/comments\(first:(\d+)\)/u.exec(query)?.[1]);
      expect(query).not.toContain("after:");
      const nodes = replies.slice(0, limit).map(reply =>
        mode === "capture" ? { ...reply, body: undefined, lastEditedAt: undefined } : reply);
      return { repository: { p0: { ...row, reviewThreads: { nodes: [{
        path: "src/filter.ts", comments: { nodes, pageInfo: { hasNextPage: limit < replies.length } },
      }] } } } };
    });
    const client = { repo: source, anonymous: false, graphql, get: vi.fn(async () => { throw new Error("Unexpected REST read"); }) };
    const capture = mode === "capture" ? await captureChanges(client, [item]) : undefined;
    if (capture) await readSpokenText(client, capture.spoken);
    const [loaded] = await changes(client, [item], new Gaps(), () => true, capture?.rows);
    const input = recentInput([captured(loaded!)!], [], until, true);
    const third = [...input.sources.values()].find(item => item.node === "decision");
    expect(third).toMatchObject({ text: decision, cite: true, writeVerified: true, path: "src/filter.ts" });
    expect([...input.sources.values()].find(item => item.node === "suggestion")?.cite).toBe(false);
    const result = finding(third!.id, decision);
    expect(parse(input, [{ ...result, scope: "files" }])?.decisions).toMatchObject([{ for_agent: decision, scope: "files" }]);
    expect(parse(input, [{ ...result, scope: "repo" }])?.decisions).toEqual([]);
    expect(input.prompt).not.toMatch(/Replace the proposed workaround|Keep the workaround in the extension/u);
    expect(graphql.mock.calls[0]?.[0]).toContain("comments(first:4)");
    expect(graphql).toHaveBeenCalledTimes(mode === "capture" ? 2 : 1);
    expect(client.get).not.toHaveBeenCalled();
  });

  it("asks for what the team turned down, at decision level, most valuable first", () => {
    // Measured on five repos: this wording kept catches and halved wrong lines against the earlier one.
    const { prompt } = recentInput([pull(1)], [], until);
    expect(prompt).toContain("could not tell from reading the code");
    expect(prompt).toContain("PRs closed without merging");
    expect(prompt).toContain("Too small (never)");
    expect(prompt).toContain("Too generic (never)");
    expect(prompt).toContain("most valuable first");
    expect(prompt).toContain("what to do instead");
  });

  it("admits only team comments before the cutoff and marks resolved or outdated review threads", () => {
    const value = change({ comments: { nodes: [
      act(quote),
      act("The author proposes another patch.", { id: "self", author: { __typename: "User", login: "AUTHOR" } }),
      act("An outsider proposes another patch.", { id: "outsider", authorAssociation: "CONTRIBUTOR" }),
      act("An app proposes another patch.", { id: "app", author: { __typename: "Bot", login: "app" } }),
      act("An automated review proposes another patch.", { id: "automated", isCopilotCodeReview: true }),
      act("The comment at the cutoff.", { id: "cutoff", createdAt: until }),
      act("A comment after the cutoff.", { id: "after", createdAt: "2026-05-11T00:00:00.000Z" }),
      act("A comment edited at the cutoff.", { id: "edit", updatedAt: until }),
    ] } });
    value.threads = [{ isResolved: true, path: "src/filter.ts", comments: { nodes: [
      act("Use the replacement filter.", { id: "thread", authorAssociation: "COLLABORATOR" }),
    ] } }];
    expect(captured(value)?.texts.map(({ node, cite, actedOn }) => [node, cite, actedOn])).toEqual([
      [undefined, false, undefined], ["node1", true, undefined], ["self", false, undefined], ["thread", true, true],
    ]);
    for (const state of ["closed", "merged"] as const) {
      expect(captured(change({}, until, state))).toBeUndefined();
      expect(captured(change({}, "2026-05-11T00:00:00.000Z", state))).toBeUndefined();
    }
    expect(captured(change({ mergedAt: old }))).toBeUndefined();
  });

  it("keeps a team author's comments on a closed PR as context only", () => {
    const remark = "The layoutlib crash stopped after re-recording the snapshots.";
    const author = { __typename: "User", login: "AUTHOR" };
    const own = { author, authorAssociation: "COLLABORATOR" };
    const row = {
      comments: { nodes: [
        act(remark, { ...own, id: "rerecord" }),
        act("A later result after re-recording.", { ...own, id: "late", createdAt: until }),
        act("A later edit after re-recording.", { ...own, id: "edited", lastEditedAt: "2026-05-11T00:00:00.000Z" }),
        act("A contributor's own conclusion.", { ...own, id: "outsider", authorAssociation: "CONTRIBUTOR" }),
      ] },
      reviews: { nodes: [act("An author review summary.", { ...own, id: "selfReview" })] },
    };
    const closed = change(row);
    closed.threads = [{ path: "src/filter.ts", comments: { nodes: [
      act("The re-recorded fixture passes locally.", { ...own, id: "selfThread" }),
    ] } }];
    const unit = captured(closed)!;
    expect(recentInput([unit], [], until).prompt).toBe("");
    const input = recentInput([unit, pull(4)], [], until);
    const context = [...input.sources.values()].find(item => item.node === "rerecord");
    expect(context).toMatchObject({ cite: false, where: "comment", text: remark });
    expect(input.prompt).toContain(remark);
    expect(input.prompt).toContain("The re-recorded fixture passes locally.");
    expect(input.prompt).not.toMatch(/A later|own conclusion|review summary/u);
    expect(parse(input, [finding(context!.id, remark, "Re-record snapshots after upgrading layoutlib.")])?.decisions).toEqual([]);
    const merged = { ...closed, item: { ...closed.item, source: "merged" as const } };
    expect(captured(merged)?.texts.some(item => item.node === "rerecord" || item.node === "selfThread")).toBe(false);
  });

  it("keeps the newest changes in each state and bounds UTF-8 prompt bytes", () => {
    const make = (count: number, source: RecentPull["source"], start: number) =>
      Array.from({ length: count }, (_, index) => {
        const item = pull(start + index, "é".repeat(1500), new Date(Date.parse(old) + index * 60_000).toISOString(), source);
        item.texts = Array.from({ length: 5 }, () => item.texts[0]!);
        return item;
      });
    const inputs = [...make(51, "closed", 100), ...make(52, "merged", 200)];
    const newest = newestRecentPulls(inputs, until);
    expect(newest.filter(row => row.source === "closed")).toHaveLength(25);
    expect(newest.filter(row => row.source === "merged")).toHaveLength(40);
    expect(newest[0]?.point.id).toBe("251");
    expect(newest.some(row => row.point.id === "200")).toBe(false);
    const { prompt, sources } = recentInput(inputs, [], until);
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(RECENT_PROMPT_BYTES);
    expect(prompt).toContain('"id":"p251"');
    expect(prompt).not.toContain('"id":"p200"');
    expect([...sources.values()].every(item => item.text.length <= 800)).toBe(true);
  });

  it("keeps discussion from older sampled PRs when newer discussions fill the prompt", () => {
    const pulls = Array.from({ length: 40 }, (_, index) => {
      const unit = pull(index + 1, quote, old, "merged");
      unit.texts = Array.from({ length: 24 }, () => ({ ...unit.texts[0]!, text: quote.repeat(30) }));
      return unit;
    });
    const { prompt, sources } = recentInput(pulls, [], until);
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(RECENT_PROMPT_BYTES);
    expect(new Set([...sources.values()].filter(item => item.cite).map(item => item.pull)).size).toBe(40);
    expect(prompt).toContain('"pr":"p1"');
  });

  it("keeps more than five team remarks, with inline code for context only", () => {
    const comments = Array.from({ length: 6 }, (_, index) => act("Use the upstream display filter for case " + index + ".", { id: "review" + index }));
    comments.push(act("A comment edited after the cutoff.", { id: "late", lastEditedAt: until }));
    const value = change({ comments: { nodes: comments } });
    value.threads = [{ path: "src/filter.ts", comments: { nodes: [
      act(quote, { id: "thread", diffHunk: "@@ -2 +2 @@\n+Call the local display filter." }),
      act("Keep font validation in the renderer.", { id: "private", diffHunk: "ghp_" + "a".repeat(30) }),
    ] } }];
    const unit = captured(value)!;
    const input = recentInput([unit], [], until);
    expect(unit.texts.filter(text => text.where === "comment")).toHaveLength(6);
    expect(input.prompt).toContain('"code":"+Call the local display filter."');
    expect(input.prompt).not.toMatch(/@@|ghp_|after the cutoff/u);
    const thread = [...input.sources.values()].find(item => item.node === "thread")!;
    expect(parse(input, [finding(thread.id, "Call the local display filter.")])?.decisions).toEqual([]);
    expect(captured(change({ author: { __typename: "Bot", login: "example[bot]" } }))).toBeUndefined();
  });

  it("rejects paraphrases, foreign citations, and quoted proposal descriptions", () => {
    const unit = pull(3);
    unit.texts.push({ at: old, cite: false, text: "Propose a patch." });
    const input = recentInput([unit], [], until);
    expect(parse(input, [finding("s2", quote)])?.decisions).toHaveLength(1);
    expect(parse(input, [finding("s2", "Never patch display filters here."), finding("s3", "Propose a patch."),
      finding("s999", quote)])?.decisions).toEqual([]);
  });

  it("takes revert evidence from the commit message and requires recent PR support", () => {
    const commit = "a".repeat(40);
    const candidate = newCandidate({ id: "git:revert:" + commit, kind: "revert", at: old,
      link: "https://github.com/example/renderer/commit/" + commit, hash: "capture",
      text: "Discussion from a separate pull request.", recentMessage: quote,
      changedPaths: ["src/filter.ts"], nodeIds: [], reviewers: [] });
    const input = recentInput([pull(3)], [candidate, { ...candidate, at: until, recentMessage: "After cutoff." }], until);
    expect(input.prompt).toContain(quote);
    expect(input.prompt).not.toMatch(/separate pull request|After cutoff/u);
    const revert = finding("s2", quote);
    expect(parse(input, [revert])?.decisions).toEqual([]);
    const item = parse(input, [{ ...revert, evidence: [...revert.evidence, { source: "s3", quote }] }])?.decisions[0];
    expect(item).toBeDefined();
    const plan = { source: { host: "gitlab.com", slug: source.slug } } as LearningPlan;
    expect(recentProposal(item!, plan, { id: "fixture", version: "fixture" }, () => true)?.links)
      .toContain("https://gitlab.com/example/renderer/-/commit/" + commit);
  });

  it("keeps one instruction with both PRs and requires every quote and independent support for repo scope", () => {
    const repair = "Fix display filters in the upstream renderer.";
    const input = recentInput([pull(3), pull(4, repair, fresh, "merged")], [], until);
    const first = [...input.sources.values()].find(source => source.pull === 3 && source.cite)!;
    const second = [...input.sources.values()].find(source => source.pull === 4 && source.cite)!;
    const instruction = "Fix display filter bugs in the upstream renderer and avoid local patches.";
    const row = { ...finding(first.id, quote, instruction), scope: "repo",
      evidence: [{ source: first.id, quote }, { source: second.id, quote: repair }] };
    const plan = { source, origin: source } as LearningPlan;
    const model = { id: "fixture", version: "fixture" };
    const checked = parse(input, [row])!.decisions[0]!;
    expect(checked).toMatchObject({ support: 2, for_agent: instruction, citations: [{ quote }, { quote: repair }] });
    expect(recentProposal(checked, plan, model, () => true)?.proposal).toMatchObject({
      oneLine: instruction, anchors: { scope: ["**"] }, evidence: [second.link, first.link],
    });
    expect(parse(input, [{ ...row, evidence: [row.evidence[0], row.evidence[0]] }])?.decisions).toEqual([]);
    expect(parse(input, [{ ...row, evidence: [row.evidence[0], { source: second.id, quote: "Use a new renderer." }] }])?.decisions).toEqual([]);
  });

  it("keeps each source check at maximum scope and reports changes to late evidence", async () => {
    const pulls = Array.from({ length: 24 }, (_, index) => {
      const item = pull(index + 1, quote);
      item.paths = ["src/filter" + index + ".ts"];
      Object.assign(item.texts[0]!, { hash: evidenceDigest([quote]), writeVerified: true, where: "comment" });
      return item;
    });
    const input = recentInput(pulls, [], until, true, true);
    expect(Buffer.byteLength(input.prompt)).toBeLessThanOrEqual(Buffer.byteLength(recentInput(pulls, [], until, true, false).prompt));
    const evidence = [...input.sources.values()].filter(item => item.cite).map(item => ({ source: item.id, quote }));
    const row = { ...finding(evidence[0]!.source, quote), scope: "files", evidence };
    const decision = parse(input, [row])!.decisions[0]!;
    const result = recentProposal(decision, { source, origin: source } as LearningPlan,
      { id: "fixture", version: "fixture" }, () => true)!;
    expect(result.proposal.checks).toHaveLength(32);
    const groups = readNetworkGroups(JSON.stringify(result.groups));
    expect(groups).toHaveLength(24);
    const graphql = vi.fn(async (_query: string, input: { ids: string[] }) => ({
      nodes: input.ids.map((id, index) => index === 21 ? {} : index === 22 ? null : { id, body: index === 23 ? "Edited" : quote }),
    }));
    const checks = await networkObservations({ graphql }, groups);
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(checks.map(item => item.state)).toEqual([...Array(21).fill("same"), "deleted", "edited"]);
  });

  it("accepts repeated rejections within the check budget and validates even the last quote before deduplication", () => {
    const second = "Send filter changes to the upstream renderer.";
    const pulls = Array.from({ length: 23 }, (_, index) => {
      const item = pull(index + 1, quote + " " + second);
      item.paths = ["src/filter" + index + ".ts"];
      Object.assign(item.texts[0]!, { hash: "sha256:" + "a".repeat(64), writeVerified: true, where: "comment" });
      return item;
    });
    const { prompt, sources } = recentInput(pulls, [], until, true, true);
    expect(prompt).toContain("at most 8 excerpts");
    expect(prompt).not.toContain("cite each of them");
    expect(recentInput(pulls, [], until, true, false).prompt).toContain("cite each of them");
    const evidence = [...sources.values()].filter(item => item.cite).map(item => ({ source: item.id, quote }));
    const first = evidence[0]!;
    const another = { ...first, quote: second };
    const read = (items: typeof evidence, repeated = true, scope = "files") =>
      parseRecent(JSON.stringify({ findings: [{ ...finding(first.source, quote), scope, evidence: items }] }),
        sources, () => false, true, repeated)?.decisions[0];
    expect(read(evidence, false)).toBeUndefined();
    const decision = read([...evidence, another])!;
    expect(decision.support).toBe(23);
    expect(decision.citations).toHaveLength(24);
    const proposal = recentProposal(decision, { source, origin: source } as LearningPlan,
      { id: "fixture", version: "fixture" }, () => true)!;
    expect(proposal.groups).toHaveLength(23);
    expect(proposal.proposal.checks).toHaveLength(31);
    expect(read([...evidence, another, first])).toBeUndefined();

    const repeated = [...evidence.slice(0, 9), first, { ...first, quote: "Do not  patch display filters here." }, another];
    const compact = read(repeated)!;
    expect(compact.evidence).toHaveLength(10);
    expect(compact.citations.map(item => item.quote)).toEqual([...Array(9).fill(quote), second]);
    expect(read(Array(8).fill(first), true, "repo")).toBeUndefined();
    expect(read(Array(8).fill(first))).toBeUndefined();
    expect(read([...repeated, { ...first, quote: "Never submit any changes." }])).toBeUndefined();
    expect(read([...repeated, { source: "s999", quote }])).toBeUndefined();
    const denied = evidence[8]!.source;
    sources.set(denied, { ...sources.get(denied)!, cite: false });
    expect(read(repeated)).toBeUndefined();
  });

  it("passes repeated submission evidence through the ordinary writer with each independent PR intact", () => {
    const policy = "Add a changelog fragment to every pull request.";
    const input = recentInput(Array.from({ length: 12 }, (_, i) => pull(i + 1, policy, old, "merged")), [], until, true);
    const evidence = [...input.sources.values()].filter(item => item.cite).map(item => ({ source: item.id, quote: policy }));
    const row = { ...finding(evidence[0]!.source, policy), kind: "process", evidence: [...evidence, evidence[0]] };
    const result = parse(input, [row])!;
    expect(result.decisions).toEqual([]);
    expect(result.process[0]?.support).toBe(12);
    const next = recentProcess(result.process);
    expect(next.observations).toHaveLength(12);
    expect(new Set(next.observations.map(item => item.pull)).size).toBe(12);
  });

  it("combines an objection from a reverted PR with current support and excludes its old description", () => {
    const reverted = { ...pull(3, quote, old, "merged"), reverted: true as const };
    reverted.texts = [
      { ...reverted.texts[0]!, where: "description", text: "Patch display filters in this repository." },
      { ...reverted.texts[0]!, where: "review" },
    ];
    const current = pull(4, quote, fresh);
    const input = recentInput([reverted, current], [], until);
    expect(input.prompt).toContain("When several PRs show the same decision, report it once and cite each of them.");
    expect(input.prompt).toContain("the same kind of proposal turned down more than once");
    expect(input.prompt).toContain("when a PR that was not reverted also supports it");
    const review = [...input.sources.values()].find(source => source.where === "review")!;
    const description = [...input.sources.values()].find(source => source.where === "description")!;
    const cite = [...input.sources.values()].find(source => source.pull === 4 && source.cite)!;
    expect(description.cite).toBe(false);
    expect(parse(input, [finding(review.id, quote)])?.decisions).toEqual([]);
    const both = { ...finding(review.id, quote), scope: "repo",
      evidence: [{ source: review.id, quote }, { source: cite.id, quote }] };
    expect(parse(input, [both])?.decisions).toMatchObject([{ support: 2, citations: [{ quote }, { quote }] }]);
  });

  it("leaves an old ADR on the document path and does not widen advice for a removed file", () => {
    const path = "docs/adr/0001.md";
    const adr = newCandidate({ id: "doc:" + path, kind: "adr", at: old, link: path, path,
      hash: "capture", text: quote, nodeIds: [], reviewers: [] });
    const input = recentInput([pull(3)], [adr], until);
    const adrId = [...input.sources.values()].find(source => source.kind === "adr")!.id;
    const prId = [...input.sources.values()].find(source => source.kind === "closed" && source.cite)!.id;
    expect(parse(input, [finding(adrId, quote)])?.decisions).toEqual([]);
    const scoped = parse(input, [finding(prId, quote)])!.decisions[0]!;
    const plan = { source } as LearningPlan;
    const model = { id: "fixture", version: "fixture" };
    expect(recentProposal(scoped, plan, model, () => true)?.proposal.anchors?.scope).toEqual(["src/filter.ts"]);
    expect(recentProposal(scoped, plan, model, () => false)).toBeUndefined();
    const long = { ...scoped, headline: "Support these file formats only in builds that enable the preview flag" };
    const current = recentProposal(long, plan, model, () => true)?.proposal;
    expect(current?.label).toBe("Learned, trial. Recent decision. PR #3");
    expect(current?.oneLine).toBe(scoped.for_agent);
    expect(recentProposal(long, plan, model, () => true, false)?.proposal.label)
      .toBe(("Learned, trial. Recent decision. " + long.headline).slice(0, 80).trimEnd());
  });

  it("drops an overlong instruction whose condition would be cut off", () => {
    const input = recentInput([pull(3)], [], until);
    const instruction = "Do not patch display filters " + "in the renderer ".repeat(13) + "unless its upstream support has ended.";
    expect(parse(input, [finding("s2", quote, instruction)])).toBeUndefined();
    const short = "Do not patch display filters here.";
    expect(parse(input, [finding("s2", quote, short + " " + "Display adapter detail. ".repeat(9))])?.decisions).toHaveLength(1);
  });

  it("passes a complete submission condition to the next writer and preserves the old checkpoint", () => {
    const input = recentInput([pull(3)], [], until);
    const prefix = "Add a change note for every user-facing pull request. ";
    const instruction = prefix + "Use a separate note for each change. ".repeat(3)
      + "Omit this step if no release entry is needed.";
    expect(instruction.length).toBeGreaterThan(200);
    const read = (text: string, wide = true) => parseRecent(JSON.stringify({ findings: [
      { ...finding("s2", quote, text), kind: "process" },
    ] }), input.sources, () => false, true, wide);
    expect(read(instruction)?.process[0]?.for_agent).toBe(instruction);
    expect(read(instruction, false)?.process[0]?.for_agent).not.toBe(instruction);
    expect(read(instruction.repeat(4))).toBeUndefined();
  });

  it("checks newer accepted changes for explicit reversals and verifies claimed contradiction citations", () => {
    const original = pull(3);
    const reversal = { ...pull(9, "Patch display filters.", fresh, "merged"), title: "fix: Patch display filters (#9)" };
    const input = recentInput([original, reversal], [], until);
    const id = [...input.sources.values()].find(item => item.cite && item.pull === 3)!.id;
    const policy = finding(id, quote);
    expect(parse(input, [policy])?.decisions).toEqual([]);
    const stillClosed = recentInput([original, { ...reversal, source: "closed" }], [], until);
    expect(parse(stillClosed, [policy])?.decisions).toHaveLength(1);
    const newDirection = recentInput([original, { ...reversal, title: "Correct the upstream integration", texts: [] }], [], until);
    const restated = finding([...newDirection.sources.values()].find(item => item.cite)!.id, quote);
    expect(parse(newDirection, [{ ...restated, superseded_by: [{ source: "p9", quote: "Correct the upstream integration" }] }])?.decisions).toEqual([]);
    expect(parse(newDirection, [{ ...restated, superseded_by: [{ source: "p9", quote: "An invented reversal" }] }])?.decisions).toHaveLength(1);
  });

  it("does not let an ADR edit hide a later merge that reverses the cited PR", () => {
    const path = "docs/adr/0001.md";
    const adr = newCandidate({ id: "doc:" + path, kind: "adr", at: "2026-05-09T00:00:00.000Z", link: path, path,
      hash: "capture", text: quote, nodeIds: [], reviewers: [] });
    const original = pull(3);
    const changed = { ...pull(9, "Patch display filters.", fresh, "merged"), title: "Patch display filters." };
    for (const source of ["closed", "merged"] as const) {
      const input = recentInput([original, { ...changed, source }], [adr], until);
      const evidence = [...input.sources.values()].filter(item => item.cite && item.text === quote)
        .map(item => ({ source: item.id, quote }));
      const result = parse(input, [{ ...finding("", quote), scope: "repo", evidence }])!;
      expect(result.decisions).toHaveLength(source === "closed" ? 1 : 0);
      expect(result.superseded.size).toBe(source === "closed" ? 0 : 1);
    }
  });

  it("routes a changelog policy to the ordinary writer and drops existing instructions", () => {
    const policy = "Write changelog entries as separate fragments.";
    const input = recentInput([pull(3, policy)], [], until);
    const result = parse(input, [finding("s2", policy)])!;
    expect(result.decisions).toEqual([]);
    expect(recentProcess(result.process).observations).toMatchObject([{ quote: policy, kind: "process", pull: 3 }]);
    expect(parse(input, [finding("s2", policy)], duplicateMatcher([policy]))?.process).toEqual([]);
  });

  it("routes branch targeting to the process writer if the reply calls it a technical decision", () => {
    const policy = "Target the oldest maintained branch for bug fixes.";
    const input = recentInput([pull(3, policy)], [], until);
    const result = parse(input, [finding("s2", policy)])!;
    expect(result.decisions).toEqual([]);
    expect(recentProcess(result.process).observations).toMatchObject([{ quote: policy, kind: "process", pull: 3 }]);
    const code = "Use an early return in the oldest handler branch.";
    const codeInput = recentInput([pull(3, code)], [], until);
    expect(parse(codeInput, [finding("s2", code)])?.decisions).toHaveLength(1);
  });

  it("keeps the reply's first eight distinct findings despite newer or better supported findings", () => {
    const subjects = ["renderer", "pipeline", "timer", "executor", "serializer", "listener", "middleware", "observer", "wrapper", "registry"];
    const claims = subjects.map(subject => "Switch the " + subject + " to asynchronous lifecycle callbacks.");
    const input = recentInput([...claims.map((text, i) => pull(i + 1, text, i === 1 ? fresh : old)), pull(20, claims[2]!)], [], until);
    const citations = (text: string) => [...input.sources.values()].filter(item => item.cite && item.text === text)
      .map(item => ({ source: item.id, quote: text }));
    const findings = claims.map(text => ({ ...finding("", text), evidence: citations(text) }));
    findings.splice(1, 0, { ...findings[0]!, headline: "Repeated renderer decision" });
    const kept = parse(input, findings)?.decisions;
    expect(kept).toHaveLength(8);
    expect(kept?.map(item => item.for_agent)).toEqual(claims.slice(0, 8));
    expect(kept?.[2]?.support).toBe(2);
  });

  it("reserves one call and prices the measured fixture input independently of the approval ceiling", () => {
    const input = recentInput([pull(3), pull(5, "Keep display adapters outside the rendering package.", fresh, "merged")], [], until);
    const compute = vi.fn(() => recentReservation("codex", input.prompt));
    expect(compute()).toMatchObject({ estimate: expect.any(Number), ceiling: recentReservation("codex").ceiling });
    expect(compute.mock.results[0]?.value.estimate).toBeLessThan(compute.mock.results[0]?.value.ceiling);
    console.info("Recent fixture", Buffer.byteLength(input.prompt), "prompt bytes", compute.mock.results[0]?.value);
  });

  it("reuses harvested rows and rereads only still-needed weekly references", async () => {
    const current = pull(7, quote, fresh);
    const older = pull(3);
    const atCutoff = pull(4, quote, until);
    const cursor: HarvestCursor = { sources: {}, recentPulls: [current],
      run: { id: "sample", requests: 0, evidence: emptyHarvestEvidence } };
    const plan = { checkout: "fixture", head: "head", source, until, requestBudget: 2,
      inventory: { revertLinks: {} } } as HarvestPlan;
    const graphql = vi.fn(async (query: string) => {
      expect(query).toContain("pullRequest(number:3)");
      expect(query).not.toContain("pullRequest(number:7)");
      const row = change({ comments: { nodes: [act(quote)] }, closedAt: old }).row;
      return { repository: { p0: row } };
    });
    const get = vi.fn(async () => { throw new Error("Unexpected REST read"); });
    const deps = { client: { repo: source, anonymous: false, graphql, get },
      tree: { root: plan.checkout, head: plan.head, paths: () => [] } as unknown as NonNullable<Parameters<typeof finishRecentPulls>[2]["tree"]> };
    await finishRecentPulls(plan, cursor, deps);
    expect(graphql).not.toHaveBeenCalled();
    cursor.recentRefs?.push(older, atCutoff);
    await finishRecentPulls(plan, cursor, deps);
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(cursor.recentPulls?.map(item => item.point.id)).toEqual(["7", "3"]);
    expect(cursor.recentRefs).toEqual([current, older].map(({ source, point }) => ({ source, point })));
  });
});

const fixtureText = (name: string) => readFileSync(new URL("./fixtures/" + name, import.meta.url), "utf8");
const paparazziSources = new Map((JSON.parse(fixtureText("recent-paparazzi-sources.json")) as RecentSource[]).map(source => [source.id, source]));
const cheapReply = fixtureText("recent-paparazzi-cheap.txt");
const bestReply = fixtureText("recent-paparazzi-best.txt");
const cheapHeadlines = [
  "Limit maintained framework integrations to JUnit 4 and 5",
  "Do not move accessibility rendering tests into the sample module",
  "Do not disable caching to mask the plugin test cache issue",
  "Do not add a Paparazzi main-dispatcher watchdog",
  "Keep instrumentation out of the proposed ByteBuddy migration",
  "The SystemProperties ASM transform was reverted",
  "Use version-based task inputs for version-determined layoutlib content",
  "Fail snapshot tests when exceptions occur during effects",
];
const headlines = (text: string) => parseRecent(text, paparazziSources, () => false)?.decisions.map(item => item.headline);

describe("recorded recent replies", () => {
  it("keeps the decisions in the recorded cheap reply, including the layoutlib version rule", () => {
    const parsed = parseRecent(cheapReply, paparazziSources, () => false)!;
    expect(parsed.decisions.map(item => item.headline)).toEqual(cheapHeadlines);
    for (const item of parsed.decisions) for (const citation of item.citations) expect(citation.source.text).toContain(citation.quote);
    const moved = parsed.decisions.find(item => item.headline.startsWith("Do not move accessibility"))!;
    const model = (JSON.parse(cheapReply) as { findings: { headline: string; evidence: { quote: string }[] }[] })
      .findings.find(item => item.headline === moved.headline)!.evidence[0]!.quote;
    // The reply collapsed a double space. The stored quote is the source text, which the reply itself is not.
    expect(moved.citations[0]!.source.text).toContain(moved.citations[0]!.quote);
    expect(moved.citations[0]!.source.text).not.toContain(model);
  });

  it("keeps decisions with full or recoverable quotes in the recorded best-tier reply", () => {
    expect(headlines(bestReply)).toEqual([
      "Maintain test integrations only for JUnit 4 and 5",
      "Use the Android KMP library plugin under AGP 9",
      "Scope Paparazzi to Android tests in KMP",
      "Leave main-dispatcher policing to consumers",
      "Fix cache inputs rather than disabling caching",
      "Keep the SystemProperties ASM transform reverted",
      "Do not migrate AGP ASM workarounds to Byte Buddy",
      "Track layoutlib by version, not by binary contents",
    ]);
  });

  it("reads the recorded reply from a fence or a sentence in front of it", () => {
    expect(headlines("Here is the result:\n```json\n" + cheapReply.trim() + "\n```\n")).toEqual(cheapHeadlines);
  });

  it("keeps the recorded reply when a finding carries an extra key", () => {
    const body = JSON.parse(cheapReply) as { findings: Record<string, unknown>[]; note?: string };
    body.note = "extra";
    for (const item of body.findings) {
      item.confidence = 0.5;
      (item.evidence as Record<string, unknown>[])[0]!.note = "extra";
    }
    expect(headlines(JSON.stringify(body))).toEqual(cheapHeadlines);
  });

  it("clamps a long headline, reason, and instruction instead of dropping the reply", () => {
    const body = JSON.parse(cheapReply) as { findings: { headline: string; why: string; for_agent: string }[] };
    body.findings.forEach((item, index) => {
      const extra = ` detail${index}`.repeat(40);
      item.headline += extra;
      item.why += extra;
      item.for_agent += extra;
    });
    const parsed = parseRecent(JSON.stringify(body), paparazziSources, () => false)!;
    expect(parsed.decisions).toHaveLength(cheapHeadlines.length);
    for (const original of cheapHeadlines) {
      const item = parsed.decisions.find(decision => decision.headline.startsWith(original));
      expect(item?.headline.length, original).toBeLessThanOrEqual(80);
      expect(item?.why.length, original).toBeLessThanOrEqual(240);
      expect(item?.for_agent.length, original).toBeLessThanOrEqual(200);
    }
  });

  it("drops one invented quote and keeps the other recorded decisions", () => {
    const body = JSON.parse(cheapReply) as { findings: { headline: string; evidence: { quote: string }[] }[] };
    const dropped = body.findings[0]!.headline;
    body.findings[0]!.evidence[0]!.quote = "This sentence was never written in the discussion.";
    const kept = headlines(JSON.stringify(body));
    expect(kept).not.toContain(dropped);
    expect(kept).toContain("Use version-based task inputs for version-determined layoutlib content");
  });

  it("shortens an unclipped quote and widens one that cuts a condition", () => {
    const passage = "Keep the cache enabled unless the task inputs have changed since the last successful run and the lockfile still matches the resolved versions exactly today with ordinary module names and fixture labels added here.";
    const input = recentInput([pull(3, passage)], [], until);
    const id = [...input.sources.values()].find(item => item.cite)!.id;
    const kept = parse(input, [finding(id, passage, "Keep the cache enabled unless the task inputs have changed.")])?.decisions[0];
    const excerpt = kept?.citations[0]?.quote ?? "";
    expect(excerpt.split(/\s+/u).filter(Boolean)).toHaveLength(25);
    expect(excerpt).toContain("unless the task inputs have changed");
    expect(passage.startsWith(excerpt)).toBe(true);
    expect(parse(input, [finding(id, "Keep the cache enabled", "Keep the cache enabled unless the task inputs have changed.")])
      ?.decisions[0]?.citations[0]?.quote).toBe(passage);
  });

  it.each([
    ["s139", "ASM factories might not be the right bandaid for Layoutlib bugs",
      "While I'm not strictly opposed to AI-driven development, I would like to know out of curiosity: what else was considered, because ASM factories might not be the right bandaid for Layoutlib bugs.",
      "Before adding an ASM visitor for a Layoutlib bug, check for an upstream fix."],
    ["s182", "alphas are the right window for that breaking change",
      "Let's use this moment to do the refactor since alphas are the right window for that breaking change, and it dissolves SHRINK, legend sizing, and the validateAccessibility situation in one go rather than one workaround at a time.",
      "Make the breaking accessibility refactor during the alpha."],
  ])("recovers the containing sentence in recorded source %s", (id, clipped, sentence, instruction) => {
    const input = recentInput([pull(3, sentence)], [], until);
    const source = [...input.sources.values()].find(item => item.cite)!;
    expect(parse(input, [finding(source.id, clipped, instruction)])?.decisions[0]?.citations[0]?.quote).toBe(sentence);
  });

  it("widens to the paragraph when the next sentence qualifies the first", () => {
    const sentence = "Keep the test cache enabled.";
    const paragraph = sentence + "\nOnly when the inputs match.";
    const input = recentInput([pull(3, paragraph + "\n\nLeave this paragraph separate.")], [], until);
    expect(parse(input, [finding("s2", sentence, "Keep the test cache enabled only when the inputs match.")])
      ?.decisions[0]?.citations[0]?.quote).toBe(paragraph);
  });

  it.each([
    ["Never enable forced mode.", "enable forced mode", "Enable forced mode."],
    ["Only enable forced mode with " + "fixture ".repeat(60) + "inputs.", "enable forced mode", "Enable forced mode for fixtures."],
    ["Only enable forced mode with ghp_" + "x".repeat(36) + ".", "enable forced mode", "Enable forced mode for fixtures."],
    ["Only enable forced mode with a \u200Bfixture.", "enable forced mode", "Enable forced mode for fixtures."],
    ["Only enable forced mode with [reviewer].", "enable forced mode", "Enable forced mode for fixtures."],
    ["Only enable forced mode with fixtures.", "enable invented mode", "Enable forced mode for fixtures."],
  ])("rejects a widening that cannot safely support the instruction (%#)", (passage, clipped, instruction) => {
    const input = recentInput([pull(3, passage)], [], until);
    expect(parse(input, [finding("s2", clipped, instruction)])?.decisions).toEqual([]);
  });

  it("keeps the first findings when the reply has more than the envelope holds", () => {
    const input = recentInput([pull(3)], [], until);
    const id = [...input.sources.values()].find(item => item.cite)!.id;
    const row = finding(id, quote);
    expect(parse(input, Array.from({ length: 33 }, () => ({ ...row, extra: true })))?.decisions).toHaveLength(1);
  });

  it("keeps lines before a secret and drops a reply that is only a secret", () => {
    const secret = "ghp_" + "b".repeat(24);
    expect(recentDiagnosis("The reply was prose.\n" + secret + "\nand more")).toBe("The reply was prose.\n");
    expect(recentDiagnosis(secret)).toBe("");
    expect(recentDiagnosis("a".repeat(20_100))).toHaveLength(20_000);
    const input = recentInput([pull(3)], [], until);
    const id = [...input.sources.values()].find(item => item.cite)!.id;
    const parsed = parse(input, [{ ...finding(id, quote), why: "Chosen. " + secret }]);
    expect(parsed?.decisions).toEqual([]);
    expect(JSON.stringify(parsed)).not.toContain(secret);
  });
});
