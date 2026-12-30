import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as agents from "../../model-runner/agents.js";
import { setCheckoutEnabled } from "../../controls/index.js";
import { serializeEntry } from "../../knowledge/entry.js";
import * as background from "../../record/background.js";
import { openRecord, type RecordWriter } from "../../record/index.js";
import { ownerId, registerJobKind, runOneBatch, type JobRow } from "../../record/jobs.js";
import { ForgeClient } from "../forge.js";
import { PinnedTree } from "../git.js";
import { Familiarity } from "../harvest/familiarity.js";
import { DEFAULT_HARVEST_BUDGET, estimateHarvest, forecastCounts, harvestBatch, planHarvest, previewHarvest,
  type Candidate, type HarvestBatch, type HarvestCursor, type HarvestOptions, type HarvestPlan } from "../harvest/index.js";
import * as harvestIndex from "../harvest/index.js";
import { productionPath } from "../harvest/local.js";
import { addHarvestEvidence, censusFor, emptyHarvestEvidence, estimateCensus, projectHarvestSpend } from "../harvest/estimate.js";
import { authored, decides, decisionsFirst, hasDecisionsSection } from "../harvest/description.js";
import { observeAuthors, readSpokenText, reviewedFiles, ReviewRead } from "../harvest/forge.js";
import { Gaps } from "../harvest/evidence.js";
import { align, hunkSpan, RegionReader, reviewRegions } from "../harvest/regions.js";
import { offerLearning } from "../offer.js";
import { createLearnKind } from "../job.js";
import { Plan } from "../plan.js";
import { CURSOR_KEY } from "../pipeline.js";
import { packUnits, prUnits, renderUnits } from "../pr-units.js";
import { FRESH_MS } from "../review-read.js";
import { sourceDigest } from "../source.js";
import { parseTriage, triagePrompt } from "../triage.js";
import { evidencePairs } from "../write.js";

const source = { host: "github.com", slug: "fiction/transports" } as const;
const window = { since: "2026-11-01T00:00:00.000Z", until: "2026-11-20T00:00:00.000Z" };
const reviewWindow = { since: "2026-11-12T00:00:00Z", until: "2026-11-15T00:00:00Z" };
const raw = readFileSync(new URL("fixtures/harvest/changes.json", import.meta.url), "utf8");
const fixture = JSON.parse(raw);
const forkFixture = JSON.parse(readFileSync(new URL("fixtures/harvest/reviewed-contents.json", import.meta.url), "utf8"));
// Git subprocesses on Windows can queue behind parallel workers. These timeouts guard hangs.
const GIT_FIXTURE_TIMEOUT = 45_000;
let checkout: string, head: string, original: string, merge: string, attempt: string, revert: string, reland: string,
  cause: string, discussionRevert: string, squash: string, bodyRevert: string, branchOnly: string;
let pinned: PinnedTree;

const normalized = (value: string) => new Date(value).toISOString();
function git(args: string[], input?: string): string {
  return execFileSync("git", args, { cwd: checkout, input, encoding: "utf8", windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(checkout, "empty-gitconfig"), GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function gitData(text: string): string {
  return `data ${Buffer.byteLength(text)}\n${text}\n`;
}

function fixtureCommit(day: number, subject: string, files: Record<string, string | undefined> = {}, opts: {
  body?: string; parent?: string; branch?: string; mark?: number;
} = {}): string {
  const { body, parent, branch = "main", mark = day } = opts;
  const when = Date.UTC(2026, 10, day, 10) / 1000;
  const changes = Object.entries(files).map(([path, content]) => content === undefined
    ? `D ${path}\n` : `M 100644 inline ${path}\n${gitData(content + "\n")}`).join("");
  return `commit refs/heads/${branch}\nmark :${mark}\ncommitter Fixture Writer <fixture@example.invalid> ${when} +0000\n`
    + gitData(subject + (body ? "\n\n" + body : "") + "\n") + (parent ? `from ${parent}\n` : "") + changes + "\n";
}

const variant = (topic: string, call: string) => [
  `export function ${topic}Entry() {`, `  const label = ${topic}Name();`, `  return ${call}(label);`,
  `  ${topic}Audit(label);`, `  ${topic}Cleanup();`, "}",
].join("\n");

beforeAll(async () => {
  checkout = mkdtempSync(join(tmpdir(), "mex-harvest-"));
  git(["init", "--bare", "--initial-branch=main", "--template="]);
  const reviewed = fixture.originalLines.join("\n");
  const merged = reviewed.replace("fallback(label)", "stable(label)");
  // Import once per phase to avoid a separate staging, commit and ref lookup
  // for each fixture change. The revert body needs the first phase's real OID.
  git(["fast-import", "--quiet"], [
    fixtureCommit(1, "Write the deployment guide", {
      "docs/deployment-guide.md": "# Development\n\n## Rollout\n\n"
        + "Document each deployment step and record the verification from the running service. ".repeat(300),
    }),
    fixtureCommit(2, "Establish transports", {
      "aaa/generated/client.ts": "export const version = 1;",
      "aaa/transport.generated.ts": "export const version = 1;",
      "aaa/transport.test.ts": "expect(transport()).toBe(1);",
      "docs/html/topics/configuration.md": "# Configuration\n\nSet the port.\n\n## Development\n\nSee the repository.",
      "docs/html/development/architecture/overview.rst": "Overview\n========\n\nThe transport queues requests before dispatch.",
      "docs/working-on-transport.md": "# Maintaining the transport\n\nRun the smoke tests before changing the queue.",
      "package-lock.json": "{}",
      "CODEOWNERS": "/src/changed.ts @fern-owner\n/src/new-name.ts @fiction/transport",
      "packages/transport/package.json": '{"name":"transport"}',
      ".github/PULL_REQUEST_TEMPLATE.md": "## What\n\nWe decided every change says what it does.\n",
      "packages/transport/README.md": "# Transport\n\n## Usage\n\nCall the API.\n\n## Development\n\nBuild the test harness.",
      "docs/adr/001-transport.md": "# Transport\n\n## Considered options\n\nA second transport adds a deployment boundary.\n\n## Decision\n\nKeep the in-process transport.",
      "docs/AGENTS.md": "# Development\n\nDo not learn this rule file.",
      "docs/nested/.github/instructions/test.instructions.md": "# Development\n\nDo not learn this nested rule file.",
      ".cursor/rules/x.mdc": "# Development\n\nDo not learn this cursor rule file.",
      "docs/contributing.md": "# Contributing\n\n## Patches\n\nUse the smoke tests.",
      "src/retry.ts": "export const retried = 1;",
      "src/secondary.ts": "export const secondary = 1;",
      "src/state.ts": "export const state = 'pending';",
      "src/changed.ts": reviewed,
      "src/unchanged.ts": variant("unchanged", "stable"),
      "src/outdated.ts": variant("outdated", "stable"),
      "src/secret.ts": variant("secret", "fallback"),
      "src/old-name.ts": variant("renamed", "fallback"),
    }),
    fixtureCommit(4, "Tune retries (#14)", { "src/retry.ts": "export const retried = 2;", "src/secondary.ts": "export const secondary = 2;" }),
    fixtureCommit(5, "Try a queued transport", { "src/queue.ts": "export const enabled = false;" },
      { parent: ":4", branch: "proposal" }),
    "done\n",
  ].join(""));
  attempt = git(["rev-parse", "HEAD"]);
  branchOnly = git(["rev-parse", "refs/heads/proposal"]);
  git(["fast-import", "--quiet", "--export-marks=fixture-marks"], [
    fixtureCommit(6, 'Revert "Tune retries (#14)" (#15)', {
      "aaa/generated/client.ts": "export const version = 2;",
      "aaa/transport.generated.ts": "export const version = 2;",
      "aaa/transport.test.ts": "expect(transport()).toBe(2);",
      "docs/html/topics/configuration.md": "# Configuration\n\nSet the port and hostname.",
      "package-lock.json": '{"lockfileVersion":3}',
      "src/retry.ts": "export const retried = 1;",
    },
      { parent: attempt, body: `This reverts commit ${attempt}.\n\nThe extra retry can repeat delivery.` }),
    fixtureCommit(6, "Expand transport metadata (#23)", { "src/metadata.ts": "export const version = 1;" },
      { mark: 23, body: `* Revert "Try a queued transport"\n\nThis reverts commit ${branchOnly}.` }),
    fixtureCommit(7, "Enable the buffered queue (#21)", { "src/queue.ts": "export const enabled = true;" }),
    fixtureCommit(8, "Re-land: Tune retries (#16)", { "src/retry.ts": "export const retried = conditionalRetry();" }),
    fixtureCommit(9, "Stop repeated writes caused by a stale state flag", { "src/state.ts": "export const state = 'recorded';" }),
    fixtureCommit(10, "Test the regression from a stale state", { "test/transport.test.ts": "expect(run()).toBe('recorded');" }),
    fixtureCommit(10, "Restore the secondary retry limit", { "src/secondary.ts": "export const secondary = 1;" },
      { mark: 24, body: `This reverts commit ${attempt}.\n\nThe secondary limit must stay at one.` }),
    fixtureCommit(11, 'Revert "Enable the buffered queue (#21)" (#22)', { "src/queue.ts": "export const enabled = false;" }),
    fixtureCommit(11, "Prepare a reviewed transport branch", {}, { parent: ":11", branch: "reviewed", mark: 12 }),
    fixtureCommit(13, "Wire the adapters (#31)", {
      "src/changed.ts": merged, "src/outdated.ts": variant("outdated", "newStable"),
      "src/old-name.ts": undefined, "src/new-name.ts": variant("renamed", "stable"),
    }),
    fixtureCommit(14, "Use consistent spacing", {
      "src/unchanged.ts": variant("unchanged", "stable").replace("return stable", "return   stable"),
      "src/changed.ts": "// Current transport\n" + merged,
    }),
    "done\n",
  ].join(""));
  const marks = Object.fromEntries(readFileSync(join(checkout, "fixture-marks"), "utf8").trimEnd().split(/\r?\n/u)
    .map(line => line.split(" ")));
  [revert, reland, cause, discussionRevert, original, merge, head, squash, bodyRevert] =
    [6, 8, 9, 11, 12, 13, 14, 23, 24].map(mark => marks[`:${mark}`]!);
  pinned = (await PinnedTree.open(checkout, head))!;
}, GIT_FIXTURE_TIMEOUT);

afterAll(() => {
  // This private fixture contains only the files above and Git's own metadata.
  if (checkout) rmSync(checkout, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const CHOSEN = "We chose one adapter name rather than two.";

function forge({ paging = false, weekly = false, issue = false, reverts = false, textOnly = false, fork = false, mergedCount = 1, deep = false,
  bots = 0, merged: mergedRow = {}, closed: closedRow = {}, issueRow = {}, permissions = {}, hold, onQuery, refuseOver, gatewayOver, dropOnce }: {
    paging?: boolean; deep?: boolean; weekly?: boolean; issue?: boolean; reverts?: boolean; textOnly?: boolean; fork?: boolean; mergedCount?: number;
    /** Merged pull requests a bot opened, numbered from 71. People commented on them; nobody reviewed their lines. */
    bots?: number;
    merged?: object; closed?: object; issueRow?: object; permissions?: Record<string, string | null>; hold?: () => Promise<void>;
    onQuery?: (query: string, variables: Record<string, string>) => void;
    /** A HarvestChanges query with more pull requests than this answers with a timeout or a resource limit. */
    refuseOver?: number;
    /** A HarvestChanges query with more pull requests than this answers HTTP 504. */
    gatewayOver?: number;
    /** The first HarvestChanges fetch fails once, the way a dropped connection does. */
    dropOnce?: boolean;
  } = {}) {
  const captures: string[] = [];
  let limitRefusals = 0, gateways = 0, dropped = false;
  const data = JSON.parse(raw.replaceAll("OID_ORIGINAL", original).replaceAll("OID_MERGE", merge));
  if (fork) {
    data.merged.headRepository = forkFixture.headRepository;
    const rows = data.merged.reviewThreads.nodes;
    for (const review of forkFixture.reviews) {
      const row = rows.find((item: { id: string }) => item.id === review.id);
      Object.assign(row.comments.nodes[0], { originalCommit: { oid: forkFixture.commit }, diffHunk: review.shortHunk });
    }
    const repeated = structuredClone(rows[0]);
    repeated.id = "PRRT_fork_repeat";
    repeated.comments.nodes[0].id = "PRRC_fork_repeat";
    rows.push(repeated);
    data.merged.reviewThreads.totalCount = rows.length;
  }
  if (textOnly) {
    data.merged.reviewThreads.nodes = data.merged.reviewThreads.nodes.slice(0, 4);
    for (const thread of data.merged.reviewThreads.nodes) thread.comments.nodes[0].diffHunk = "";
  }
  Object.assign(data.merged, mergedRow);
  Object.assign(data.closed[0], closedRow);
  const merged = Array.from({ length: mergedCount }, (_, i) => {
    if (!i) return data.merged;
    const row = structuredClone(data.merged);
    row.number += i;
    for (const thread of row.reviewThreads.nodes) {
      thread.id += `_${i}`;
      for (const comment of thread.comments.nodes) comment.id += `_${i}`;
    }
    return row;
  });
  for (let i = 0; i < bots; i++) merged.push({ ...data.merged, number: 71 + i, mergedAt: `2026-11-14T1${i}:00:00Z`,
    author: { __typename: "Bot", login: "fern-deps" }, reviewThreads: { nodes: [], totalCount: 0 }, comments: { nodes: [], totalCount: 2 } });
  if (weekly) for (const [number, day] of [[51, 21], [52, 27]]) merged.push({ ...data.merged, number,
    mergedAt: `2026-11-${day}T10:00:00Z`, reviewThreads: { nodes: [] }, body: CHOSEN, author: data.closed[0].timelineItems.nodes[0].actor });
  const issues = issue ? [{ id: "I_fixture61", number: 61, title: "Do not support the older protocol",
    body: "Clients still need the handshake.", stateReason: "NOT_PLANNED", closedAt: "2026-11-19T10:00:00Z",
    comments: { nodes: [{ ...data.closed[0].comments.nodes[0], id: "IC_fixture61", body: "The older protocol has no version handshake." }] },
    ...issueRow }] : [];
  const request = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (hold) await hold();
    const requestUrl = new URL(String(url));
    const path = requestUrl.pathname;
    if (fork && path.startsWith("/repos/fern-fork/transports/contents/")) {
      const file = path.slice("/repos/fern-fork/transports/contents/".length);
      expect(requestUrl.searchParams.get("ref")).toBe(forkFixture.commit);
      captures.push("contents:" + file);
      const review = forkFixture.reviews.find((item: { contents: { path: string } }) => item.contents.path === file);
      return review ? Response.json(review.contents) : new Response(null, { status: 404 });
    }
    const collaborator = /\/collaborators\/((?:fern|cedar)-owner)\/permission$/u.exec(path)?.[1];
    if (collaborator) {
      captures.push("permission");
      const permission = permissions[collaborator];
      return permission === null ? new Response(null, { status: 403 }) : Response.json({ permission: permission ?? "write" });
    }
    type Row = Record<string, any>;
    const pulls: Row[] = [...merged, ...data.closed];
    // The review read at the start of `mex`: the pull request list, the "who spoke" probe and people's text by id.
    if (path === "/repos/fiction/transports/issues") {
      captures.push("list");
      return Response.json(requestUrl.searchParams.get("page") !== "1" ? [] : pulls.map(row => ({
        number: row.number, pull_request: { merged_at: row.mergedAt ?? null }, closed_at: row.closedAt ?? row.mergedAt,
        updated_at: row.mergedAt ?? row.closedAt, author_association: row.authorAssociation,
        user: { type: row.author?.__typename === "Bot" ? "Bot" : "User", login: row.author?.login }, body: row.body })));
    }
    expect(path).toBe("/graphql");
    const { query, variables }: { query: string; variables: Record<string, string> } = JSON.parse(String(init?.body));
    const nodesOf = (row: Row): Row[] => [...(row.comments?.nodes ?? []), ...(row.reviews?.nodes ?? []),
      ...(row.reviewThreads?.nodes ?? []).flatMap((thread: Row) => thread.comments?.nodes ?? [])];
    if (query.includes("HarvestPeople(")) {
      captures.push(query.split("(")[0]!);
      return Response.json({ data: { repository: Object.fromEntries([...query.matchAll(/p(\d+):pullRequest\(number:(\d+)\)/gu)].map(([, index, value]) => {
        const row = pulls.find(item => item.number === Number(value))!;
        const lines = (login: string) => (row.reviewThreads?.nodes ?? []).filter((thread: Row) => thread.comments?.nodes?.some((c: Row) => c.author?.login === login)).length;
        const reviewers = [...new Set((row.reviewThreads?.nodes ?? []).flatMap((thread: Row) => (thread.comments?.nodes ?? []).map((c: Row) => c.author?.login)))];
        return [`p${index}`, { author: row.author,
          reviews: { nodes: [...(row.reviews?.nodes ?? []).map((review: Row) => ({ author: review.author, body: review.body ?? "", comments: { totalCount: lines(review.author?.login) } })),
            ...reviewers.map(login => ({ author: (nodesOf(row).find(c => c.author?.login === login) ?? {}).author, body: "", comments: { totalCount: lines(login as string) } }))] },
          comments: { nodes: (row.comments?.nodes ?? []).map((c: Row) => ({ author: c.author })) } }];
      })) } });
    }
    if (query.includes("HarvestComment")) {
      captures.push(query.split("(")[0]!);
      const all = new Map([...pulls, ...issues].flatMap(row => nodesOf(row)).map(node => [node.id, node]));
      return Response.json({ data: { nodes: (variables as unknown as { ids: string[] }).ids.map(id => {
        const node = all.get(id);
        return node ? { id, body: node.body, diffHunk: node.diffHunk, isMinimized: node.isMinimized ?? false, updatedAt: node.updatedAt ?? node.createdAt } : null;
      }) } });
    }
    captures.push(query.split("(")[0]!);
    onQuery?.(query, variables);
    if (dropOnce && query.includes("HarvestChanges(") && !dropped) {
      dropped = true;
      throw new TypeError("fetch failed");
    }
    if (gatewayOver !== undefined && query.includes("HarvestChanges(")) {
      const count = [...query.matchAll(/pullRequest\(number:/gu)].length;
      if (count > gatewayOver) {
        gateways++;
        return new Response("gateway timeout", { status: 504 });
      }
    }
    if (refuseOver !== undefined && query.includes("HarvestChanges(")) {
      const count = [...query.matchAll(/pullRequest\(number:/gu)].length;
      if (count > refuseOver) {
        const shape = limitRefusals++ % 3;
        const error = shape === 0
          ? { type: "TIMEOUT", message: "Something went wrong while executing your query. This may be the result of a timeout." }
          : shape === 1 ? { type: "RESOURCE_LIMITS", message: "This query exceeded a resource limit." }
            : { message: "The node limit was exceeded." };
        return Response.json({ errors: [error] });
      }
    }
    if (query.includes("HarvestSearch(")) {
      const aliases = Object.entries(variables).filter(([key]) => key.startsWith("q"));
      return Response.json({ data: Object.fromEntries(aliases.map(([key, term]) => {
        const range = /(?:merged|closed):([^ ]+)\.\.([^ ]+)$/u.exec(term)!;
        const items = term.includes("is:issue") ? issues : term.includes("is:unmerged") ? data.closed : merged;
        const rows = items.filter((row: { closedAt: string; mergedAt?: string }) => {
          const date = normalized(row.mergedAt ?? row.closedAt);
          return date >= normalized(range[1]!) && date <= normalized(range[2]!);
        });
        return [`s${key.slice(1)}`, { issueCount: rows.length, ...(query.includes("first:1,") ? {} : { nodes: rows }),
          pageInfo: { hasNextPage: false, endCursor: null } }];
      })) });
    }
    if (query.includes("HarvestThreadPages(")) {
      const rest = data.merged.reviewThreads.nodes.slice(4);
      if (deep) {
        // The only extra human thread is on the final page, past the old five-page limit.
        const at = Number(/^page-(\d+)$/u.exec(variables.a0 ?? "")?.[1] ?? 1);
        const nodes = Array.from({ length: at === 8 ? 3 : 12 }, (_, index) => at === 8 && index === 2
          ? { ...data.merged.reviewThreads.nodes[0], id: "PRRT_fixture9" }
          : { id: `empty_${at}_${index}`, comments: { nodes: [] } });
        return Response.json({ data: { repository: { p0: { reviewThreads: { nodes, totalCount: 99,
          pageInfo: { hasNextPage: at < 8, endCursor: `page-${at + 1}` } } } } } });
      }
      expect(variables.a0).toBe("fixture-page");
      return Response.json({ data: { repository: { p0: { reviewThreads: { nodes: rest,
        totalCount: 13, pageInfo: { hasNextPage: false } } } } } });
    }
    if (query.includes("HarvestRevertDiscussion(")) {
      if (!reverts) return Response.json({ data: { repository: {} } });
      const repository = Object.fromEntries([...query.matchAll(/p(\d+):pullRequest\(number:\d+\)/gu)].map(([, pull]) =>
        [`p${pull}`, { reviews: { nodes: [
          { ...data.closed[0].reviews.nodes[0], id: "PRR_futureRevertReason",
            submittedAt: "2026-11-12T00:00:01Z", body: "The queue was disabled because it duplicated requests." },
          { ...data.closed[0].reviews.nodes[0], id: "PRR_revertReason",
            submittedAt: "2026-11-12T00:00:00Z", body: "The queue started before the handshake completed." },
        ] } }]));
      return Response.json({ data: { repository } });
    }
    if (query.includes("reviewThreads") && query.includes("mergeCommit{oid parents(")) {
      expect(query).toContain("pullRequestReview{authorCanPushToRepository author{login}}");
      expect(query).toContain("id path isOutdated line originalLine startLine originalStartLine diffSide");
    }
    if (query.includes("closedAt state")) {
      expect(query).toContain("reviewThreads(first:4)");
      expect(query).toContain("id path isOutdated isResolved");
    }
    // A merged change asks for its merge and head commits; a closed one only for its state.
    if (query.includes("pullRequest(number:")) expect(query).toMatch(/mergeCommit\{oid parents\(first:1\)\{nodes\{oid\}\}\} headRefOid|closedAt state/u);
    const repository = Object.fromEntries([...query.matchAll(/p(\d+):(?:pullRequest|issue)\(number:(\d+)\)/gu)].map(([, index, value]) => {
      const row = [...merged, ...data.closed, ...issues].find(row => row.number === Number(value));
      if (paging && row?.number === 31) {
        const nodes = row.reviewThreads.nodes.slice(0, 4);
        for (let i = 0; i < 8; i++) nodes.push({ ...nodes[0], id: `PRRT_decoy${i}`,
          comments: { nodes: [{ ...nodes[0].comments.nodes[0], isCopilotCodeReview: true }] } });
        return [`p${index}`, { ...row, reviewThreads: { nodes, totalCount: deep ? 99 : 13, pageInfo: { hasNextPage: true, endCursor: "fixture-page" } } }];
      }
      return [`p${index}`, row ?? null];
    }));
    return Response.json({ data: { repository } });
  });
  return { client: new ForgeClient(source, "fixture-token", request, 0), captures, request, limitRefusals: () => limitRefusals, gateways: () => gateways };
}

function options(overrides: Partial<HarvestOptions> = {}): HarvestOptions {
  return { ...window, checkout, head, defaultHead: head, source, agent: "claude", ...overrides };
}

async function serialCensus(plan: HarvestPlan, deps: ReturnType<typeof forge>) {
  let cursor: HarvestCursor | undefined;
  const candidates: Candidate[] = [];
  const gaps = new Set(plan.gaps);
  for (let i = 0; i < 40; i++) {
    const batch = await harvestBatch(plan, cursor, { ...deps, tree: pinned, censusOnly: true, included: candidates });
    candidates.push(...batch.candidates);
    for (const gap of batch.gaps) gaps.add(gap);
    if (batch.done) {
      const census = censusFor(candidates, pinned);
      const { total: estimate, ceiling } = estimateCensus(census, plan.agent);
      return { estimate, ceiling, census, gaps: [...gaps], inventory: plan.inventory };
    }
    cursor = JSON.parse(JSON.stringify(batch.cursor));
  }
  throw new Error("Serial census did not finish.");
}

async function drain(opts: HarvestOptions, deps: ReturnType<typeof forge>, cursor?: HarvestCursor) {
  const tree = opts.head === head ? pinned : await PinnedTree.open(opts.checkout, opts.head);
  const reads = { ...deps, tree };
  const plan = await planHarvest(opts, reads, cursor);
  const batches: HarvestBatch[] = [];
  const included: Candidate[] = [];
  for (let i = 0; i < 30; i++) {
    const batch = await harvestBatch(plan, cursor, { ...reads, included });
    included.push(...batch.candidates);
    batches.push(batch);
    // This exercises the serialized checkpoint used by the next worker.
    cursor = JSON.parse(JSON.stringify(batch.cursor));
    if (batch.done) return { plan, batches, cursor: batch.cursor, candidates: batches.flatMap(item => item.candidates),
      gaps: batches.flatMap(item => item.gaps), spent: batches.reduce((sum, item) => sum + item.spentEstimate, 0) };
  }
  throw new Error("Fixture harvest did not finish.");
}

const thread = (candidates: Candidate[], number: number) => candidates.find(candidate => candidate.id === `gh:thread:PRRT_fixture${number}`)!;

describe("harvest", () => {
  it("keeps the discussion at the end of the window and drops later edits", async () => {
    const row = fixture.closed[0].reviews.nodes[0];
    const inTime = { ...row, id: "PRR_boundary", submittedAt: reviewWindow.until, lastEditedAt: reviewWindow.until };
    const later = "2026-11-15T00:00:01Z";
    const merged = {
      comments: { nodes: [{ ...row, id: "IC_edited", createdAt: "2026-11-14T00:00:00Z", updatedAt: later }] },
      reviews: { nodes: [inTime, { ...row, id: "PRR_edited", submittedAt: "2026-11-14T00:00:00Z", lastEditedAt: later }] },
    };
    const queries: string[] = [];
    const { candidates } = await drain(options(reviewWindow), forge({ merged, onQuery: query => queries.push(query) }));
    expect(candidates.filter(item => item.kind === "conversation" || item.kind === "review-summary")
      .flatMap(item => item.nodeIds)).toEqual(["PRR_boundary"]);
    expect(queries.find(query => query.includes("HarvestChanges("))).toContain("body createdAt updatedAt lastEditedAt");
  }, GIT_FIXTURE_TIMEOUT);

  it("uses the edit timestamp from the compact text read with the returned text", async () => {
    const row = { ...fixture.closed[0].reviews.nodes[0], id: "PRR_compact", submittedAt: reviewWindow.until, body: undefined };
    const late = "2026-11-15T00:00:01Z";
    const body = "Use a separate name for each adapter.";
    const client = { repo: source, anonymous: false, get: async () => undefined, graphql: vi.fn(async (_query: string) => ({
      nodes: [{ id: row.id, body, updatedAt: reviewWindow.until, lastEditedAt: late }],
    })) };
    await readSpokenText(client, new Map([[row.id, row]]));
    const read = new ReviewRead(client, new Gaps(), {});
    expect(await read.comments([row], undefined, reviewWindow.until)).toEqual([]);
    expect(await read.comments([row], undefined, late)).toMatchObject([{ raw: body }]);
    expect(client.graphql.mock.calls[0]?.[0]).toContain("body updatedAt lastEditedAt");
  });
  it.each([["stable", true], ["deferred", false]])("requires the merged code to apply the %s suggestion", async (call, applied) => {
    const { reviewThreads } = JSON.parse(raw.replaceAll("OID_ORIGINAL", original).replaceAll("OID_MERGE", merge)).merged;
    reviewThreads.nodes[0].comments.nodes[0].body += "\n\n```suggestion\n  return " + call + "(label);\n```";
    const { candidates } = await drain(options(reviewWindow), forge({ merged: { reviewThreads } }));
    const candidate = thread(candidates, 1);
    expect(candidate.weights.actedOn).toBe(applied);
    const pairs = evidencePairs([{ candidate }], ["src/**"]);
    if (applied) {
      expect(pairs).toHaveLength(1);
      expect(pairs[0]?.before.text).toContain("return fallback(label);");
      expect(pairs[0]?.after.text).toContain("return stable(label);");
    } else expect(pairs).toEqual([]);
  }, GIT_FIXTURE_TIMEOUT);

  it("recovers after regions for the known acted-on fork threads", async () => {
    const deps = forge({ fork: true });
    const { candidates, cursor } = await drain(options({ ...reviewWindow, requestBudget: 6 }), deps);
    const cohort = [...forkFixture.reviews.map((review: { id: string }) => "gh:thread:" + review.id), "gh:thread:PRRT_fork_repeat"];
    const threads = candidates.filter(candidate => cohort.includes(candidate.id));
    expect(threads).toHaveLength(4);
    const after = threads.filter(candidate => candidate.code?.after);
    console.log(`Acted-on fork threads with an after region: ${after.length}/${cohort.length}`);
    expect(after).toHaveLength(4);
    for (const thread of threads) {
      expect(thread).toMatchObject({ weights: { actedOn: true }, code: { before: { commit: forkFixture.commit, start: 1, end: 18 } } });
      expect(thread.code?.before?.text).toContain("// reviewed tail 12");
    }
    expect(deps.captures.filter(call => call.startsWith("contents:"))).toEqual([
      "contents:src/changed.ts", "contents:src/outdated.ts", "contents:src/old-name.ts",
    ]);
    expect(cursor.run?.requests).toBe(6);
    expect(cursor.run?.requests).toBe(deps.captures.length);
  }, GIT_FIXTURE_TIMEOUT);

  it("anchors the reviewed side against a squash merge, follows a rename, and drops a secret hunk", async () => {
    const deps = forge({ paging: true });
    const { candidates, gaps } = await drain(options(reviewWindow), deps);
    expect(deps.captures).toContain("query HarvestThreadPages");
    expect(git(["merge-base", "--is-ancestor", merge, head])).toBe("");
    const changed = thread(candidates, 1);
    expect(changed).toMatchObject({ signal: "strong", nodeIds: ["PRRC_fixture1"], path: "src/changed.ts",
      code: { before: { commit: original }, after: { commit: merge }, head: { commit: head }, anchor: "  return fallback(label);" },
      weights: { actedOn: true, familiar: true, guidelineLink: true, generalising: true, smallPr: true, hotUnknown: true } });
    expect(changed.code!.after!.text).toContain("return stable(label);");
    expect(changed.text).toContain("[reviewer]");
    expect(changed.text).not.toContain("Fern Example");
    expect(changed.commentHashes?.PRRC_fixture1).toBe(sourceDigest(fixture.merged.reviewThreads.nodes[0].comments.nodes[0].body));
    expect(changed.reviewers).toEqual([expect.stringMatching(/^sha256:[a-f\d]{64}$/u)]);
    expect(thread(candidates, 2)).toMatchObject({ weights: { actedOn: false }, signal: "weak" });
    expect(thread(candidates, 3)).toMatchObject({ code: { anchor: "  return stable(label);" }, weights: { actedOn: true } });
    expect(thread(candidates, 4)).toMatchObject({ code: { before: { path: "src/old-name.ts" }, after: { path: "src/new-name.ts" } }, weights: { actedOn: true } });
    expect(thread(candidates, 5)).toBeUndefined();
    expect(gaps).toContain("Privacy checks withheld 1 code region or hunk.");
    expect(gaps.some(gap => gap.includes("threads unread"))).toBe(false);
  }, GIT_FIXTURE_TIMEOUT);

  it("keeps a maintainer closure, excludes both bot closures, and makes issues opt-in and last", async () => {
    const deps = forge({ issue: true });
    const bounds = { since: "2026-11-15T00:00:00Z" };
    const trial = await drain(options({ ...bounds, issues: true }), deps);
    const closures = trial.candidates.filter(candidate => candidate.kind === "closed-pr");
    expect(closures.map(candidate => candidate.id)).toEqual(["gh:closed:41"]);
    expect(closures[0]!.text).toMatch(/^We don't want two transport versions/u);
    expect(closures[0]!.text).toContain("This proposal uses a different transport.");
    expect(trial.candidates.at(-1)?.id).toBe("gh:issue:61");
    const standard = await planHarvest(options(bounds), { ...deps, tree: pinned });
    expect(standard.inventory.bands.some(band => band.source === "issue")).toBe(false);
  }, GIT_FIXTURE_TIMEOUT);

  it("joins a local revert to its PR and re-land, and compares regions on their common path", async () => {
    const { candidates, plan } = await drain(options({ since: "2026-11-03T00:00:00Z", until: "2026-11-09T00:00:00Z" }), forge());
    expect(git(["cat-file", "-t", branchOnly])).toBe("commit");
    expect(plan.inventory.local.revert.map(point => point.id)).toEqual([revert]);
    expect(candidates.some(candidate => candidate.id === `git:revert:${squash}`)).toBe(false);
    expect(candidates.find(candidate => candidate.id === `git:revert:${revert}`)).toMatchObject({
      id: `git:revert:${revert}`, path: "src/retry.ts", text: "The extra retry can repeat delivery.",
      code: { before: { commit: attempt, text: "export const retried = 2;" },
        after: { commit: revert, text: "export const retried = 1;" }, anchor: "export const retried = 2;" },
      related: { pulls: [15, 14, 16], commits: [attempt, reland],
        reland: { before: { commit: attempt, text: "export const retried = 2;" },
          after: { commit: reland, text: "export const retried = conditionalRetry();" } } },
    });
  }, GIT_FIXTURE_TIMEOUT);

  it("accepts a body-only revert of an ancestor outside the inventory window", async () => {
    const { candidates, plan } = await drain(options({ since: "2026-11-10T00:00:00Z", until: "2026-11-11T00:00:00Z" }), forge());
    expect(plan.inventory.revertLinks[bodyRevert]?.original).toBe(attempt);
    expect(candidates.find(candidate => candidate.kind === "revert")).toMatchObject({
      id: `git:revert:${bodyRevert}`, path: "src/secondary.ts", text: "The secondary limit must stay at one.",
      code: { before: { commit: git(["rev-parse", bodyRevert + "^"]), text: "export const secondary = 2;" },
        after: { commit: bodyRevert, text: "export const secondary = 1;" }, anchor: "export const secondary = 2;" },
      related: { commits: [attempt] },
    });
  }, GIT_FIXTURE_TIMEOUT);

  it("fetches related PR discussion once when a subject-only local revert lacks a reason", async () => {
    const deps = forge({ reverts: true });
    const { candidates } = await drain(options({ since: "2026-11-11T00:00:00Z", until: "2026-11-12T00:00:00Z" }), deps);
    expect(candidates.find(candidate => candidate.id === `git:revert:${discussionRevert}`)).toMatchObject({
      text: "The queue started before the handshake completed.", nodeIds: ["PRR_revertReason"], related: { pulls: [22, 21] },
      code: { before: { text: "export const enabled = true;" }, after: { text: "export const enabled = false;" },
        anchor: "export const enabled = true;" },
    });
    expect(deps.captures.filter(query => query === "query HarvestRevertDiscussion")).toHaveLength(1);
  }, GIT_FIXTURE_TIMEOUT);

  it("finds cause-phrase commits with production changes and skips tests-only changes", async () => {
    const { candidates, plan } = await drain(options({ since: "2026-11-09T00:00:00Z", until: "2026-11-11T00:00:00Z" }), forge());
    expect(plan.inventory.local.cause).toHaveLength(1);
    expect(candidates.find(candidate => candidate.kind === "cause-commit")).toMatchObject({
      id: `git:cause:${cause}`, path: "src/state.ts", code: { before: { text: "export const state = 'pending';" },
        after: { text: "export const state = 'recorded';" } },
    });
  }, GIT_FIXTURE_TIMEOUT);

  it("splits contributor headings, tags package usage and excludes nested rule files", async () => {
    const { candidates, plan } = await drain(options({ since: "2026-11-02T00:00:00Z", until: "2026-11-03T00:00:00Z" }), forge());
    expect(candidates.find(candidate => candidate.id.endsWith("#considered-options"))).toMatchObject({
      kind: "adr", document: { headings: ["Transport", "Considered options"], consumerUsage: false },
    });
    expect(candidates.find(candidate => candidate.id.endsWith("README.md#usage"))).toMatchObject({
      kind: "doc", document: { headings: ["Transport", "Usage"], consumerUsage: true },
    });
    expect(candidates.some(candidate => /AGENTS|instructions\.md|\.cursor/u.test(candidate.id))).toBe(false);
    const paths = plan.inventory.local.doc.map(point => point.id);
    expect(paths).not.toContain("docs/html/topics/configuration.md");
    expect(paths).toEqual(expect.arrayContaining(["docs/html/development/architecture/overview.rst", "docs/working-on-transport.md"]));
    expect(candidates.find(candidate => candidate.path === "docs/html/development/architecture/overview.rst")?.text)
      .toBe("The transport queues requests before dispatch.");
  }, GIT_FIXTURE_TIMEOUT);

  it("drops documents changed after the end of the window", async () => {
    const { candidates } = await drain(options({ until: "2026-11-01T10:00:00Z" }), forge());
    const paths = new Set(candidates.map(candidate => candidate.path));
    expect(paths).toContain("docs/deployment-guide.md");
    expect(paths).not.toContain("docs/working-on-transport.md");
    expect(paths).not.toContain("docs/adr/001-transport.md");
  }, GIT_FIXTURE_TIMEOUT);

  function savedReviews(count: number) {
    // One human review per pull request, newest first, without external calls.
    const pulls = Array.from({ length: count }, (_, i) => ({
      source: "merged" as const, point: { id: String(20_000 + count - i), at: new Date(Date.parse(reviewWindow.until) - i * 60_000).toISOString() },
    }));
    const body = Array.from({ length: 28 }, (_, i) =>
      `Adapter ${i} must preserve the original request identifier when retrying a failed connection.`).join(" ");
    const deps = {
      tree: pinned, client: forge().client, reviewItems: pulls,
      savedChange: (key: string) => {
        const number = Number(key.split(":")[1]);
        const at = pulls[20_000 + count - number]!.point.at;
        return {
          id: "PR_" + number, number, state: "MERGED", mergedAt: at, title: "Handle transport retries " + number,
          author: { __typename: "User", login: "iris-dev" },
          reviews: { nodes: [{ id: "PRR_" + number, submittedAt: at, body,
            author: { __typename: "User", login: "fern-owner" }, authorCanPushToRepository: true }] },
        };
      },
    };
    return { deps, pulls };
  }

  it("carries unfinished PRs across a rolling window without replaying accepted reviews", async () => {
    const { deps, pulls } = savedReviews(6);
    const plan = await planHarvest(options(reviewWindow), deps);
    const point = (index: number) => pulls[index]!.point;
    const source = "merged";
    // A batch accepted part of PR 2 and all of 4 before getting to PRs 1 and 3.
    const first = await harvestBatch(plan, undefined, deps);
    const accepted = first.candidates.find(item => item.pull === Number(point(2).id) && item.kind === "review-summary")!;
    const cursor: HarvestCursor = {
      sources: { merged: { newest: point(0), oldest: point(4) } },
      backfill: {
        window: { since: "2026-11-11T00:00:00.000Z", until: point(0).at }, head, next: 0,
        boundary: {}, totals: { merged: 6 }, completed: { merged: 2 },
        lanes: [{ source, ready: [point(1), point(5)], remaining: [] }],
        partial: [{ source, point: point(2), emitted: [accepted.id] }, { source, point: point(3), emitted: [] }],
      },
    };
    const batch = await harvestBatch(plan, cursor, deps);
    expect(batch.cursor.backfill?.totals.merged).toBe(4);
    const rest = await harvestBatch(plan, batch.cursor, deps);
    const reviews = [...batch.candidates, ...rest.candidates].filter(item => item.kind === "review-summary");
    expect(reviews.map(item => item.pull).sort()).toEqual([1, 3, 5].map(i => Number(point(i).id)).sort());
  }, GIT_FIXTURE_TIMEOUT);

  it("reads all 2,089 eligible pull requests on a new backfill, keeping the weekly allowance", async () => {
    const count = 2_089;
    const { deps, pulls } = savedReviews(count);
    const opts = options({ ...reviewWindow, agent: "codex" });
    const plan = await planHarvest(opts, deps);
    expect(plan.budget).toBe("unlimited");
    expect(plan.requestBudget).toBe("unlimited");
    expect(Number.isSafeInteger(plan.estimate)).toBe(true);
    expect(Number.isSafeInteger(plan.ceiling)).toBe(true);
    const capture: harvestIndex.HarvestCapture = {
      at: "", done: false, candidates: [], cursor: { sources: {} }, gaps: [], descriptions: { decisions: 0, plain: 0 },
    };
    const full = await previewHarvest(JSON.parse(JSON.stringify(plan)), deps, undefined, capture);
    const kept = capture.candidates.filter(candidate => candidate.kind === "review-summary").map(candidate => candidate.pull);
    expect(kept).toHaveLength(count);
    expect(kept.sort()).toEqual(pulls.map(pull => Number(pull.point.id)).sort());
    expect(capture.cursor.sources.merged?.oldest).toEqual(pulls.at(-1)!.point);
    expect(full.estimate).toBeGreaterThan(DEFAULT_HARVEST_BUDGET);
    expect(projectHarvestSpend(capture.cursor.run!.evidence, plan.agent)).toBeGreaterThan(DEFAULT_HARVEST_BUDGET * 3);
    expect(full.gaps.join("\n")).not.toMatch(/would pass the run's limit|to stay within its limit/u);

    const weekly = await planHarvest({ ...opts, mode: "weekly" }, deps);
    expect(weekly.budget).toBe(DEFAULT_HARVEST_BUDGET);
    expect(weekly.estimate).toBeLessThanOrEqual(DEFAULT_HARVEST_BUDGET);
    const limited = await previewHarvest(weekly, deps);
    expect(limited.census!.prUnits).toBeLessThan(count);
    expect(limited.gaps.join("\n")).toContain("would pass the run's limit");
  }, 120_000);

  it("keeps a supplied defaultHead when origin/HEAD later points at another revision", async () => {
    const restore = () => {
      try { git(["update-ref", "-d", "refs/remotes/origin/HEAD"]); } catch { /* absent */ }
      try { git(["update-ref", "-d", "refs/remotes/origin/main"]); } catch { /* absent */ }
    };
    restore();
    git(["update-ref", "refs/remotes/origin/main", attempt]);
    git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    try {
      const { defaultHead: _approved, ...unpinned } = options();
      const moved = await planHarvest(unpinned, { tree: pinned });
      expect(moved.defaultHead).toBe(attempt);
      expect(moved.defaultHead).not.toBe(head);
      const kept = await planHarvest(options({ defaultHead: head }), { tree: pinned });
      expect(kept.defaultHead).toBe(head);
      expect(kept.inventory.local).toEqual((await planHarvest(options(), { tree: pinned })).inventory.local);
      expect(kept.inventory.local.revert.map(point => point.id)).not.toEqual(moved.inventory.local.revert.map(point => point.id));
    } finally { restore(); }
  }, GIT_FIXTURE_TIMEOUT);

  it("rejects invalid allowances and unlimited weekly plans before reading or resuming", async () => {
    const plan = await planHarvest(options({ budget: 0 }), { tree: pinned });
    expect(plan.budget).toBe(0);
    for (const budget of [-1, 1.5, null, NaN, Infinity, "none", "960000"]) {
      const invalid = { ...plan, budget } as HarvestPlan;
      await expect(planHarvest(invalid)).rejects.toThrow("Invalid learning token budget");
      await expect(harvestBatch(invalid, undefined)).rejects.toThrow("Invalid learning token budget");
    }
    const weekly = { ...plan, mode: "weekly", budget: "unlimited" } as const;
    await expect(planHarvest(weekly)).rejects.toThrow("Invalid learning token budget");
    await expect(harvestBatch(weekly, undefined)).rejects.toThrow("Invalid learning token budget");
    await expect(harvestBatch({ ...plan, budget: undefined } as unknown as HarvestPlan, undefined))
      .rejects.toThrow("Invalid learning token budget");
  }, GIT_FIXTURE_TIMEOUT);

  it("stops at the run allowance, resumes without duplicate IDs, and reads weekly points strictly newer", async () => {
    const deps = forge({ textOnly: true });
    // The quote of the first evidence is about 56k and the whole fixture about 74k.
    // 37.5k sat under the old raw bound and now buys nothing: that quote counts stage overhead once.
    const budget = 60_000;
    const bounds = { since: "2026-11-12T00:00:00Z" };
    const first = await drain(options({ ...bounds, budget }), deps);
    expect(first.candidates.length).toBeGreaterThan(0);
    expect(first.spent).toBeLessThanOrEqual(budget);
    expect(projectHarvestSpend(first.cursor.run!.evidence, "claude")).toBeLessThanOrEqual(budget * 3);
    expect(first.gaps.some(gap => /to stay within its limit|would pass the run's limit/u.test(gap))).toBe(true);
    expect(first.gaps.join("\n")).not.toContain("reached its limit");
    expect(first.plan.budget).toBe(budget);
    const second = await drain(options(bounds), deps, first.cursor);
    expect(second.plan.budget).toBe("unlimited");
    expect([...first.batches, ...second.batches].reduce((sum, batch) => sum + batch.descriptions.plain, 0)).toBe(2);
    const joined = [...first.candidates, ...second.candidates].map(candidate => candidate.id);
    expect(new Set(joined).size).toBe(joined.length);
    const complete = await drain(options(bounds), forge({ textOnly: true }));
    expect(joined.sort()).toEqual(complete.candidates.map(item => item.id).sort());
    expect(joined).toContain("gh:closed:41");
    const weekly = await drain(options({ ...bounds, mode: "weekly", until: "2026-11-30T00:00:00Z" }), forge({ weekly: true }), second.cursor);
    expect(weekly.candidates.map(candidate => candidate.id).sort()).toEqual(["gh:pr:51", "gh:pr:52"]);
    expect(weekly.cursor.sources.merged?.newest.at).toBe("2026-11-27T10:00:00.000Z");
  }, GIT_FIXTURE_TIMEOUT);

  it("reads every contributor passage with reviews, without allocating a source share", async () => {
    const only = await drain(options(), forge({ mergedCount: 0 }));
    const both = await drain(options(), forge({ textOnly: true, mergedCount: 9 }));
    const docs = (run: typeof only) => run.candidates.filter(item => item.kind === "doc" || item.kind === "adr").map(item => item.id).sort();
    expect(docs(both)).toEqual(docs(only));
    expect(docs(both)).toContain("doc:.github/PULL_REQUEST_TEMPLATE.md#what");
    expect(docs(both).length).toBeGreaterThan(5);
    expect(both.candidates.filter(candidate => candidate.kind === "review-thread")).toHaveLength(36);
    expect(both.gaps.some(gap => gap.includes("share of the estimated token budget"))).toBe(false);
  }, GIT_FIXTURE_TIMEOUT);

  it("reads all of a long change's thread pages, including a final decision beyond the fifth", async () => {
    const deps = forge({ paging: true, deep: true });
    const { candidates, gaps } = await drain(options(reviewWindow), deps);
    expect(candidates.some(candidate => candidate.id === "gh:thread:PRRT_fixture9")).toBe(true);
    expect(deps.captures.filter(query => query === "query HarvestThreadPages")).toHaveLength(8);
    expect(gaps.some(gap => gap.includes("review threads unread") || gap.includes("incomplete list"))).toBe(false);
    // Nothing is asked for once the request budget is spent.
    const short = forge({ paging: true, deep: true });
    await drain(options({ ...reviewWindow, requestBudget: 4 }), short);
    expect(short.captures.filter(query => query === "query HarvestThreadPages").length).toBeLessThan(2);
  }, GIT_FIXTURE_TIMEOUT);

  it("reads the same sources for both agents when the total limit permits", async () => {
    const body = CHOSEN + " " + "The other name stays in the notes for readers. ".repeat(30);
    const read = async (agent: "claude" | "codex") => {
      const { candidates } = await drain(options({ agent, budget: 500_000 }), forge({ textOnly: true, mergedCount: 12, merged: { body, author: { __typename: "User", login: "cedar-owner" } } }));
      const count = (...kinds: string[]) => candidates.filter(candidate => kinds.includes(candidate.kind)).length;
      return [count("doc", "adr"), count("pr-text")];
    };
    const claude = await read("claude");
    expect(claude[0]).toBeGreaterThan(5);
    expect(claude[1]).toBe(12);
    expect(await read("codex")).toEqual(claude);
  }, GIT_FIXTURE_TIMEOUT);

  it("still reads closed PR evidence when there is no merged review", async () => {
    const { candidates, gaps } = await drain(options(), forge({ mergedCount: 0 }));
    expect(candidates.some(candidate => candidate.kind === "doc" || candidate.kind === "adr")).toBe(true);
    expect(candidates.some(candidate => candidate.kind === "closed-pr")).toBe(true);
    expect(gaps.some(gap => gap.includes("share of the estimated token budget"))).toBe(false);
  }, GIT_FIXTURE_TIMEOUT);

  it("keeps queued changes for a later run when the forge budget ends after search", async () => {
    const deps = forge({ textOnly: true });
    const blocked = await drain(options({ ...reviewWindow, requestBudget: 2 }), deps);
    expect(blocked.candidates).toEqual([]);
    expect(blocked.cursor.run?.requests).toBe(2);
    expect(blocked.gaps).toContain("Learning reached its forge request budget.");
    expect(deps.captures).toEqual(["query HarvestSearch", "query HarvestSearch"]);
    const resumed = await drain(options(reviewWindow), deps, blocked.cursor);
    expect(resumed.candidates.filter(item => item.kind === "review-thread")).toHaveLength(4);
  }, GIT_FIXTURE_TIMEOUT);

  it("recognizes verified CODEOWNERS teams and two distinct earlier PRs in the same package", async () => {
    const history = {};
    const familiarity = await Familiarity.open(source.slug, pinned, history, new Map([["plant-dev", ["fiction/transport"]]]));
    expect(familiarity.knows("plant-dev", "src/new-name.ts", 3, "2026-11-04")).toBe(true);
    expect(familiarity.knows("another-dev", "src/new-name.ts", 3, "2026-11-04")).toBe(false);
    familiarity.observe("plant-dev", "packages/transport/src/a.ts", 1, "2026-11-02");
    familiarity.observe("plant-dev", "packages/transport/src/a.ts", 2, "2026-11-03");
    expect(familiarity.knows("plant-dev", "packages/transport/src/b.ts", 3, "2026-11-04")).toBe(true);
    expect(familiarity.knows("plant-dev", "packages/transport/src/b.ts", 2, "2026-11-03")).toBe(false);
    expect(JSON.stringify(history)).not.toContain("plant-dev");
  }, GIT_FIXTURE_TIMEOUT);
});

it.each([["src/server.go", true], ["src/server_test.go", false], ["src/config.ts", false],
  ["src/server.test.ts", false], ["docs/example.js", false], [".github/scripts/setup.sh", false],
  ["src/transport.py", true], ["packages/transport/package.json", false]])("classifies production path %s", (path, expected) => {
  expect(productionPath(path)).toBe(expected);
});

it("uses matched context, never treats hunk age or ambiguous repetitions as a change", () => {
  const span = hunkSpan("@@ -1,4 +1,4 @@\n prepare();\n-old();\n+bad();\n audit();\n cleanup();", "RIGHT", 2, 2)!;
  const merged = ["// new header", "prepare();", "good();", "audit();", "cleanup();"];
  expect(align(span, merged)).toMatchObject({ first: 2, last: 3 });
  expect(align(span, [...merged, ...merged])).toBeUndefined();
  expect(align(span, ["prepare();", "audit();", "cleanup();"])).toMatchObject({ first: 1, last: 1 });
});

it("recovers context when the reviewed object is missing and GitHub ends the hunk at the anchor", async () => {
  const [first, next, anchor] = fixture.originalLines;
  const location = await reviewRegions({ path: "src/changed.ts", side: "RIGHT", first: 3, last: 3,
    hunk: `@@ -1,3 +1,3 @@\n ${first}\n ${next}\n ${anchor}`, original: "a".repeat(40),
    merge, head, changedPaths: [] }, new RegionReader(checkout), new Gaps());
  expect(location).toMatchObject({ actedOn: true, code: { before: { end: 3 }, after: { commit: merge }, anchor } });
}, GIT_FIXTURE_TIMEOUT);

it("counts presentation characters and charges review pairs and document input to their stages", () => {
  const bare = addHarvestEvidence(emptyHarvestEvidence, { text: "設定" });
  const region = { path: "src/example.ts", commit: "a".repeat(40), start: 1, end: 1, text: "const answer = 42;", hash: "" };
  const longer = addHarvestEvidence(emptyHarvestEvidence, { text: "設定", prText: "See the rollout.",
    code: { before: region, after: region } });
  const doc = addHarvestEvidence(emptyHarvestEvidence, { kind: "doc", text: "Use the release checklist.".repeat(100) });
  expect(longer.triageTokens).toBeGreaterThan(bare.triageTokens);
  expect(longer.largestWriterTokens).toBe(1);
  expect(doc.triageTokens).toBe(0);
  expect(projectHarvestSpend(longer, "claude")).toBeGreaterThan(projectHarvestSpend(bare, "claude"));
});

it("reads every distinct reviewed file in a batch and caches missing files", async () => {
  const gaps = new Gaps();
  const get = vi.fn(async (_path: string) => undefined);
  const read = reviewedFiles({ repo: source, get }, () => true, gaps);
  const commit = "b".repeat(40);
  await read(commit, "src/first.ts");
  await read(commit, "src/first.ts");
  for (let i = 0; i < 8; i++) await read(commit, `src/example-${i}.ts`);
  expect(get).toHaveBeenCalledTimes(9);
  expect(get.mock.calls.filter(([path]) => path.includes("first.ts"))).toHaveLength(1);
  expect(gaps.list()).toEqual(["Some reviewed files could not be read from GitHub."]);
});

it("estimates each v2.2 stage and has no baseline spend for an empty run", () => {
  const details = estimateHarvest(forecastCounts({ merged: 48, doc: 17 }), "claude");
  const empty = estimateHarvest({}, "codex");
  expect(Object.values(empty).every(value => value === 0)).toBe(true);
  expect([details.triage, details.writer, details.documents, details.pattern, details.patternRepair, details.gate].every(value => value > 0)).toBe(true);
  expect(details.total).toBe(details.triage + details.writer + details.documents + details.pattern + details.patternRepair + details.gate);
  expect(details.ceiling).toBe(Math.floor(details.total * 1.5));
  expect(details.total).toBeLessThan(DEFAULT_HARVEST_BUDGET);
});

describe("PR descriptions", () => {
  it.each([
    ["a template's hidden help", "Mine.\n<!-- Say why. We never merge without it. -->\nAlso mine.", "Mine.\n\nAlso mine."],
    ["a hidden comment left open", "Mine.\n<!-- template\nAlways link the issue.", "Mine."],
    ["a comment's opening quoted in a line", "Escape `<!--` in the body.", "Escape `<!--` in the body."],
    ["ticked and empty boxes, with their wrapped lines", "Mine.\n- [x] I read [CONTRIBUTING](docs/CONTRIBUTING.md)\n  and agree\n* [ ] Never skip tests\n\nAlso mine.", "Mine.\n\nAlso mine."],
    ["boxes shown as code", "```md\n- [ ] an example\n```", "```md\n- [ ] an example\n```"],
    ["the repository's template", "Please describe your change.\nMine.\n  please  DESCRIBE your change.", "Mine."],
    ["headings left empty", "## What\nMine.\n## Screenshots\n\n### Phone\n## Why\nBecause.\n## Notes", "## What\nMine.\n\n## Why\nBecause."],
    ["a block a program put there", "Mine.\n<!-- review_summary -->\nAlways use the adapter.\n<!-- /review_summary -->\nAlso mine.", "Mine.\n\nAlso mine."],
    ["a block with other markers inside it", "Mine.\n<!-- This is an auto-generated comment: notes -->\nA\n<!-- part_start -->B<!-- part_end -->\nC\n<!-- end of auto-generated comment: notes -->\nAlso mine.", "Mine.\n\nAlso mine."],
    ["a block that never ends", "Mine.\n<!-- BODY_BEGIN -->\nNever do this.", "Mine."],
    ["a formatter's marker", "<!-- prettier-ignore -->\n| a |\nMine.", "| a |\nMine."],
  ])("keeps only what its author wrote: %s", (_what, body, kept) => {
    expect(authored(body, new Set(["please describe your change."]))).toBe(kept);
  });

  it("cleans a hostile body in linear time", () => {
    const started = performance.now();
    for (const body of ["<!--".repeat(16_000), "<!-- a_b -->".repeat(5_000), "<!-- a_start --><!-- a_end -->".repeat(2_000), "- [ ] a\n".repeat(8_000)]) authored(body);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it.each([
    ["We chose one adapter name rather than two.", true], ["Kept the old name on purpose.", true], ["Handlers never read the body twice.", true],
    ["## Decisions\n- The cache stays.", true], ["Adds the export and updates the docs.", false], ["Fixes #12 because the parser failed.", false],
  ])("tells a choice from a list of changes: %s", (text, expected) => { expect(decides(text)).toBe(expected); });

  const owner = { __typename: "User", login: "fern-owner", name: "Fern Example" };
  const author = { __typename: "User", login: "cedar-owner", name: "Cedar Example" };
  it("omits edited descriptions and keeps the rest of each change", async () => {
    const lastEditedAt = "2026-11-20T00:00:01Z";
    const queries: string[] = [];
    const deps = () => forge({ issue: true, textOnly: true, merged: { author, body: CHOSEN, lastEditedAt },
      closed: { lastEditedAt }, issueRow: { lastEditedAt }, onQuery: query => queries.push(query) });
    const bounded = (await drain(options({ issues: true }), deps())).candidates;
    expect(bounded.find(item => item.kind === "pr-text")).toBeUndefined();
    for (const kind of ["review-thread", "closed-pr", "issue"]) {
      const items = bounded.filter(item => item.kind === kind);
      expect(items.length).toBeGreaterThan(0);
      expect(items.every(item => item.prText === undefined)).toBe(true);
    }
    expect(bounded.find(item => item.kind === "closed-pr")?.nodeIds).toEqual(["IC_fixture41"]);
    expect(bounded.find(item => item.kind === "issue")?.nodeIds).toEqual(["IC_fixture61"]);
    expect(bounded.find(item => item.kind === "issue")?.lines?.[0]?.writeVerified).toBe(true);
    expect(queries.join("\n")).toMatch(/:pullRequest\(number:\d+\)\{id number title body lastEditedAt/u);
    expect(queries.join("\n")).toMatch(/:issue\(number:\d+\)\{id number title body lastEditedAt/u);

    const current = (await drain(options({ issues: true, until: new Date().toISOString() }), deps())).candidates;
    expect(current.find(item => item.kind === "pr-text")?.text).toBe(CHOSEN);
    expect(current.find(item => item.kind === "closed-pr")?.text).toContain(fixture.closed[0].body);
    expect(current.find(item => item.kind === "issue")?.text).toContain("Clients still need the handshake.");
  }, GIT_FIXTURE_TIMEOUT);

  it.each([
    ["a writer's choice", { body: CHOSEN, author }, "weak"],
    ["a writer's Decisions section", { body: "## Decisions\n- Keep one adapter.", author }, "strong"],
    ["a writer's link to a guideline", { body: CHOSEN + " See [the guide](docs/CONTRIBUTING.md).", author }, "weak"],
    ["the template's own words", { body: "## What\nWe decided every change says what it does.\nUnify the adapter names.", author }, undefined],
    ["a writer's list of changes", { body: "Unify the adapter names.", author }, undefined],
    ["an outsider's choice", { body: CHOSEN, authorAssociation: "CONTRIBUTOR" }, undefined],
    ["a bot's choice", { body: CHOSEN, author: { ...author, __typename: "Bot" } }, undefined],
    ["a program's choice in a writer's description", { body: "Unify the names.\n<!-- review_summary -->\n" + CHOSEN, author }, undefined],
    ["a description with a private part", { body: CHOSEN + "\n<!-- <private>the client</private> -->", author }, undefined],
  ] as const)("is evidence on its own only when a writer decides something: %s", async (_what, merged, signal) => {
    const deps = forge({ textOnly: true, merged });
    const { candidates } = await drain(options(reviewWindow), deps);
    expect(candidates.filter(candidate => candidate.kind === "pr-text").map(candidate => [candidate.id, candidate.signal]))
      .toEqual(signal ? [["gh:pr:31", signal]] : []);
    expect(candidates.filter(candidate => candidate.kind === "review-thread")).toHaveLength(4);
  }, GIT_FIXTURE_TIMEOUT);

  it("counts the descriptions read, whether or not they are evidence", async () => {
    const told = async (body: string) => (await drain(options(reviewWindow), forge({ textOnly: true, merged: { body, author } }))).batches
      .reduce((sum, { descriptions }) => [sum[0]! + descriptions.decisions, sum[1]! + descriptions.plain], [0, 0]);
    expect(await told("Unify the adapter names.")).toEqual([0, 1]);
    expect(await told("## Decisions\n- Keep one adapter.")).toEqual([1, 0]);
    expect(await told("- [x] I read [CONTRIBUTING](docs/CONTRIBUTING.md)")).toEqual([0, 0]);
  }, GIT_FIXTURE_TIMEOUT);

  it("never fetches a change nobody discussed, and still reads the ones beside it", async () => {
    const row = JSON.parse(raw);
    const read = async (kind: "merged" | "closed", change: object) => {
      const deps = forge({ textOnly: true, [kind]: change });
      const { candidates, cursor } = await drain(options(kind === "merged" ? reviewWindow : { since: "2026-11-15T00:00:00Z", until: "2026-11-17T00:00:00Z" }), deps);
      // A change that isn't read counts as done: the next run starts after it.
      expect(cursor.sources[kind]?.newest.at).toBeDefined();
      return { detail: deps.captures.filter(query => query === "query HarvestChanges").length, found: candidates.filter(item => item.id.startsWith("gh:")).length, kinds: candidates.filter(item => item.id.startsWith("gh:")).map(item => item.kind).sort() };
    };
    const zero = { nodes: [], totalCount: 0 };
    const quiet = { reviewThreads: zero, comments: zero, reviews: zero };
    expect((await read("merged", { ...quiet, authorAssociation: "CONTRIBUTOR" })).detail).toBe(0);
    expect((await read("merged", { ...quiet, comments: { nodes: [], totalCount: 1 }, authorAssociation: "CONTRIBUTOR" })).detail).toBe(1);
    expect((await read("merged", { ...quiet, comments: { nodes: [] }, authorAssociation: "CONTRIBUTOR" })).detail).toBe(1);
    expect((await read("merged", { ...quiet, author: { __typename: "Bot", login: "fern-bot" } })).detail).toBe(0);
    // A writer may have described a decision, a reply may be missing from the counts, and anyone's change may be reviewed.
    expect((await read("merged", { ...quiet, authorAssociation: "MEMBER", author, body: CHOSEN }))).toEqual({ detail: 1, found: 1, kinds: ["pr-text"] });
    expect((await read("merged", { authorAssociation: "CONTRIBUTOR", reviewThreads: { ...row.merged.reviewThreads, totalCount: undefined } })).detail).toBe(1);
    expect((await read("merged", { authorAssociation: "CONTRIBUTOR" })).found).toBe(4);
    const nothing = { nodes: [], totalCount: 0 };
    expect((await read("closed", {})).kinds).toEqual(["closed-pr", "review-summary"]);
    expect((await read("closed", { comments: nothing })).kinds).toEqual(["review-summary"]);
    expect((await read("closed", { comments: nothing, reviews: nothing })).found).toBe(0);
  }, GIT_FIXTURE_TIMEOUT);

  it("skips a pull request a bot opened before the full read, unless someone reviewed its lines", async () => {
    const zero = { nodes: [], totalCount: 0 };
    const talked = { nodes: [], totalCount: 3 };
    const app = { __typename: "Bot", login: "fern-deps" };
    const appLogin = { __typename: "User", login: "fern-deps[bot]" };
    const person = { __typename: "User", login: "iris-dev" };
    const closedWindow = { since: "2026-11-15T00:00:00Z", until: "2026-11-17T00:00:00Z" };
    type Progress = { done: number; total: number; bots?: number };
    const read = async (kind: "merged" | "closed", change: object) => {
      const progress: Progress[] = [];
      const deps = { ...forge({ textOnly: true, [kind]: change }), onProgress: (item: Progress) => progress.push(item) };
      const { cursor } = await drain(options(kind === "merged" ? reviewWindow : closedWindow), deps);
      // A skipped change counts as done, so the job and the next run start after it.
      expect(cursor.sources[kind]?.newest.at).toBeDefined();
      const last = progress.at(-1)!;
      return { detail: deps.captures.filter(query => query === "query HarvestChanges").length, total: last.total, bots: last.bots };
    };
    // People talked on it, but nobody reviewed its lines: a dependency update, say.
    expect(await read("merged", { author: app, reviewThreads: zero, comments: talked, reviews: talked })).toEqual({ detail: 0, total: 0, bots: 1 });
    expect(await read("merged", { author: appLogin, reviewThreads: zero, comments: talked, reviews: talked })).toEqual({ detail: 0, total: 0, bots: 1 });
    // An agent's change that people reviewed line by line is read.
    expect(await read("merged", { author: app })).toEqual({ detail: 1, total: 1, bots: 0 });
    expect(await read("merged", { author: person, authorAssociation: "MEMBER", reviewThreads: zero, comments: talked, reviews: talked }))
      .toEqual({ detail: 1, total: 1, bots: 0 });
    expect(await read("closed", { author: app, reviewThreads: zero })).toEqual({ detail: 0, total: 0, bots: 1 });
    expect(await read("closed", { author: appLogin, reviewThreads: zero })).toEqual({ detail: 0, total: 0, bots: 1 });
    expect(await read("closed", { author: app, reviewThreads: { totalCount: 2 } })).toEqual({ detail: 1, total: 1, bots: 0 });
    expect(await read("closed", { author: person, reviewThreads: zero })).toEqual({ detail: 1, total: 1, bots: 0 });
  }, GIT_FIXTURE_TIMEOUT);

  it("asks the search who opened each pull request and whether its lines were reviewed", async () => {
    const queries: string[] = [];
    await drain(options(), forge({ onQuery: query => { if (query.includes("HarvestSearch(") && !query.includes("first:1,")) queries.push(query); } }));
    const text = queries.join("\n");
    expect(text).toMatch(/mergedAt authorAssociation\s+author\{__typename login\} reviewThreads\{totalCount\}/u);
    expect(text).toMatch(/closedAt\s+author\{__typename login\} reviewThreads\{totalCount\}/u);
  }, GIT_FIXTURE_TIMEOUT);

  it("redacts closed thread reviewers before extracting a PR without granting write access", () => {
    const read = new ReviewRead({ repo: source } as ForgeClient, new Gaps());
    observeAuthors(read, [{
      item: { source: "closed", point: { id: "41", at: "2026-11-15T11:00:00Z" } }, row: {},
      threads: [{ comments: { nodes: [{ author, authorCanPushToRepository: true }] } }],
    }], new Map());
    expect(read.reviewers.redact("@cedar-owner and Cedar Example", "all")).toBe("[reviewer] and [reviewer]");
    expect(read.knowsWriter("cedar-owner")).toBe(false);
  });

  it("remembers who may push for the whole run, and a review outranks an earlier refusal", async () => {
    const lookups: string[] = [];
    const client = { repo: source, anonymous: false, graphql: async () => ({}),
      get: async (path: string) => { lookups.push(path); return undefined; } } as unknown as ForgeClient;
    const access = {};
    const reader = () => new ReviewRead(client, new Gaps(), access);
    const comment = { id: "IC_1", body: "Keep one adapter.", createdAt: "2026-11-12T00:00:00Z", author: owner };
    expect(await reader().comments([comment])).toEqual([]);
    expect(await reader().comments([comment])).toEqual([]);
    expect(await reader().canWrite({ authorAssociation: "MEMBER" }, "fern-owner")).toBe(false);
    expect(lookups).toHaveLength(1);
    reader().observe({ author: owner, authorCanPushToRepository: true });
    expect(await reader().comments([comment])).toHaveLength(1);
    // An outsider's comment costs no lookup.
    expect(await reader().comments([{ ...comment, author: { ...owner, login: "iris-dev" }, authorAssociation: "CONTRIBUTOR" }])).toEqual([]);
    expect(await reader().comments([{ ...comment, author: { ...owner, login: "iris-dev" }, authorAssociation: "CONTRIBUTOR", authorCanPushToRepository: true }])).toHaveLength(1);
    // Known from a review, whatever the forge calls them.
    expect(await reader().canWrite({ authorAssociation: "CONTRIBUTOR" }, "fern-owner")).toBe(true);
    expect(await reader().canWrite({ authorAssociation: "CONTRIBUTOR" }, "iris-dev")).toBe(false);
    expect(lookups).toHaveLength(1);
    expect(JSON.stringify(access)).not.toContain("fern");
    // The batches of one run share it, through the saved cursor.
    const { cursor } = await drain(options(reviewWindow), forge({ textOnly: true }));
    expect(Object.values(cursor.run?.access ?? {})).toContain(true);
  });

  const closeWindow = { since: "2026-11-15T00:00:00Z", until: "2026-11-17T00:00:00Z" };
  const closedCase = async (body: string, comment: string, createdAt?: string) => {
    const row = JSON.parse(raw).closed[0];
    const note = row.comments.nodes[0];
    const { candidates } = await drain(options(closeWindow), forge({ closed: { body,
      comments: { ...row.comments, nodes: [{ ...note, body: comment, createdAt: createdAt ?? note.createdAt }] }, reviews: { ...row.reviews, nodes: [] } } }));
    return candidates.find(candidate => candidate.id === "gh:closed:41");
  };
  it("takes a closed change's signal from the maintainer's words, not from the description beside them", async () => {
    expect((await closedCase("We always use two transports. See [the guide](docs/CONTRIBUTING.md).", "A second one is not needed."))?.signal).toBe("weak");
    expect((await closedCase("Use two transports.", "We never run two transports here."))?.signal).toBe("strong");
  }, GIT_FIXTURE_TIMEOUT);

  it.each([
    ["Superseded by #12.", false], ["This PR was superseded by #12. Thanks!", false], ["Duplicate of #12.", false],
    ["Closing this in favour of the other change.", false], ["Closing this as stale.", false], ["Thanks! Please rebase.", false],
    ["The transport design is still being discussed. Agree on the interface before posting a patch.", true],
    ["It does not fix the issue.", true],
    ["We can’t accept a second transport.", true], ["This is unnecessary: the adapter already retries.", true], ["That should not live here.", true], ["I'd prefer one transport.", true],
  ])("includes a nearby explanation and filters closure boilerplate: %s", async (comment, read) => {
    expect(!!await closedCase("We decided to use two transports instead.", comment)).toBe(read);
  }, GIT_FIXTURE_TIMEOUT);

  it("requires older remarks to have their own decision signal", async () => {
    const earlier = "2026-11-13T10:00:00Z";
    expect(await closedCase("Try a second transport.", "There's a design meeting tomorrow.", earlier)).toBeUndefined();
    expect(await closedCase("Try a second transport.", "We never run two transports here.", earlier)).toBeDefined();
  }, GIT_FIXTURE_TIMEOUT);

  it.each([
    ["write", "2026-11-15T11:00:00Z", true, true],
    [null, "2026-11-15T11:00:00Z", true, true],
    ["read", "2026-11-15T11:00:00Z", true, false],
    [null, "2026-11-13T11:00:00Z", true, false],
    [null, "2026-11-15T11:00:00Z", false, false],
  ])("uses association only for an unavailable permission near a verified maintainer close (%s, %s, %s)", async (permission, at, verified, included) => {
    const row = fixture.closed[0];
    const reason = "Agree on the transport design before submitting an implementation.";
    const { candidates, cursor } = await drain(options({ ...closeWindow, recentDecisions: true }), forge({
      permissions: { "cedar-owner": permission },
      closed: { comments: { ...row.comments, nodes: [{ ...row.comments.nodes[0], author, authorAssociation: "MEMBER", body: reason, createdAt: at }] },
        reviews: verified ? row.reviews : { nodes: [] } },
    }));
    const text = renderUnits(prUnits(candidates)).text;
    const candidate = candidates.find(item => item.kind === "closed-pr");
    expect(Boolean(candidate)).toBe(included);
    expect(!!candidate?.lines?.[0]?.writeVerified).toBe(permission === "write");
    const recent = cursor.recentPulls?.find(pull => pull.point.id === "41")?.texts.find(item => item.text === reason);
    expect(recent?.node).toBe(row.comments.nodes[0].id);
    expect(!!recent?.writeVerified).toBe(permission === "write");
    if (included) expect(text).toContain("maintainer: " + reason);
    else expect(text).not.toContain("maintainer: " + reason);
  }, GIT_FIXTURE_TIMEOUT);

  it("uses a separate maintainer's reason when the author closes the PR", async () => {
    const row = fixture.closed[0];
    const own = { ...row.comments.nodes[0], body: "We will not use this change." };
    const reason = { ...own, id: "IC_independent", body: "The transport already handles this retry for callers.", author };
    const closed = async (notes: object[]) => (await drain(options(closeWindow), forge({
      closed: { author: owner, comments: { ...row.comments, nodes: notes } },
    }))).candidates.filter(candidate => candidate.pull === 41);
    expect(await closed([own])).toEqual([]);
    const candidates = await closed([own, reason]);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.lines?.map(line => [line.id, line.role])).toEqual([["IC_independent", "maintainer"]]);
  }, GIT_FIXTURE_TIMEOUT);

  it("packs short, citeable closure reasons and keeps the triage quote and reason checks", async () => {
    const row = fixture.closed[0];
    const reason = "Agree on the transport design before submitting an implementation.";
    const first = { ...row.comments.nodes[0], body: reason + " " + "A longer discussion followed. ".repeat(80) };
    const second = { ...first, id: "IC_second", body: "The design discussion is still open.", author };
    const older = { ...second, id: "IC_third", body: "A third close discussion comment.", createdAt: "2026-11-16T09:00:00Z" };
    const { candidates } = await drain(options(closeWindow), forge({
      closed: { comments: { ...row.comments, nodes: [first, second, older] }, reviews: { nodes: [] }, changedFiles: 31,
        files: { nodes: [{ path: "src/transport.ts" }], pageInfo: { hasNextPage: true } } },
    }));
    const closure = candidates.find(candidate => candidate.kind === "closed-pr")!;
    expect(closure.lines?.map(line => line.id)).toEqual([first.id, second.id]);
    expect(Buffer.byteLength(closure.lines![0]!.text)).toBeLessThanOrEqual(800);
    const units = packUnits(prUnits(candidates))[0]!;
    const prompt = triagePrompt(units);
    expect(prompt).toContain("consider a maintainer's reason for declining the change");
    expect(prompt).toContain("maintainer: " + reason);
    expect(prompt).toContain("\nFiles (31): src/transport.ts and 30 more\n");
    expect(prompt).toContain("Description: This proposal uses a different transport.");
    expect(prompt).not.toContain(older.body);
    const item = [...renderUnits(units).lines.values()].find(line => line.line.id === first.id)!.id;
    const reply = { item, quote: reason, norm: reason, why: "The transport design is still being discussed.", kind: "process",
      scope: "repo", form: "decision", stated_as_rule: false, response: "unknown" };
    const parse = (row: object) => parseTriage(JSON.stringify({ observations: [row] }), units, new Map([[closure.id, closure]]), 24);
    expect(parse(reply).observations[0]).toMatchObject({ sourceKind: "closed-pr", pull: 41, writeVerified: true,
      quote: reason, source: { node: first.id, hash: sourceDigest(first.body) } });
    expect(parse({ ...reply, why: "" }).drops).toEqual({ "no-policy-reason": 1 });
    expect(parse({ ...reply, quote: "The model invented this quote." }).drops).toEqual({ "quote-not-found": 1 });
  }, GIT_FIXTURE_TIMEOUT);

  const threadCase = async (author: string, said: Array<[login: string, body: string]>) => {
    const row = JSON.parse(raw.replaceAll("OID_ORIGINAL", original).replaceAll("OID_MERGE", merge)).merged;
    const first = row.reviewThreads.nodes[0], root = first.comments.nodes[0];
    const person = (login: string) => ({ __typename: "User", login, name: login });
    first.comments.nodes = said.map(([login, body], i) => ({ ...root, id: `PRRC_said${i}`, body, author: person(login),
      pullRequestReview: { authorCanPushToRepository: true, author: { login } } }));
    const { candidates } = await drain(options(reviewWindow), forge({ merged: { author: person(author),
      reviewThreads: { ...row.reviewThreads, nodes: [first], totalCount: 1 } } }));
    return candidates.find(candidate => candidate.kind === "review-thread");
  };
  const ASK = "Prefer the stable adapter over the fallback.";
  it("counts people who reviewed the change, not its author's replies", async () => {
    const alone = await threadCase("iris-dev", [["fern-owner", ASK]]);
    expect(alone?.reviewers).toHaveLength(1);
    const replied = await threadCase("iris-dev", [["fern-owner", ASK], ["iris-dev", "Done, thanks."]]);
    expect(replied?.reviewers).toEqual(alone?.reviewers);
    expect(replied?.text).toBe(ASK + "\n\nDone, thanks.");
    expect((await threadCase("iris-dev", [["fern-owner", ASK], ["cedar-owner", "Agreed."]]))?.reviewers).toHaveLength(2);
    // The author asked and a reviewer answered.
    expect((await threadCase("iris-dev", [["iris-dev", "Adapter or fallback?"], ["fern-owner", ASK]]))?.reviewers).toEqual(alone?.reviewers);
    // Only a reviewer's wording can be a rule for everyone.
    expect((await threadCase("iris-dev", [["fern-owner", "Why this one?"], ["iris-dev", "We never use the fallback."]]))?.weights.generalising).toBe(false);
  }, GIT_FIXTURE_TIMEOUT);

  it("treats an author's note on their own lines like their description", async () => {
    expect((await threadCase("fern-owner", [["fern-owner", "Moved this up a bit."]]))?.reviewers).toEqual([]);
    const decided = await threadCase("fern-owner", [["fern-owner", "We chose the stable adapter over the fallback. See [why](docs/CONTRIBUTING.md)."]]);
    expect(decided).toMatchObject({ signal: "weak", reviewers: [], weights: { actedOn: false, familiar: false, guidelineLink: false, generalising: false } });
    // The same words from a reviewer are an objection the author acted on.
    expect(await threadCase("iris-dev", [["fern-owner", "Moved this up a bit."]])).toMatchObject({ weights: { actedOn: true } });
  }, GIT_FIXTURE_TIMEOUT);

  it("keeps only the start of what a closed change proposed", async () => {
    const candidate = (await closedCase("Adds a second transport. ".repeat(50), "A second one is not needed."))!;
    expect(candidate.text.startsWith("A second one is not needed.\n\nAdds a second transport.")).toBe(true);
    expect(Buffer.byteLength(candidate.text)).toBeLessThan(600);
    expect(candidate.text).toContain(candidate.prText);
  }, GIT_FIXTURE_TIMEOUT);

  it("keeps eligible PR descriptions throughout the bounded run", async () => {
    const body = CHOSEN + " " + "The other name stays in the notes for readers. ".repeat(30);
    const { candidates, gaps } = await drain(options(reviewWindow), forge({ textOnly: true, mergedCount: 24, merged: { body, author } }));
    expect(candidates.filter(candidate => candidate.kind === "pr-text")).toHaveLength(24);
    expect(candidates.filter(candidate => candidate.kind === "review-thread")).toHaveLength(96);
    expect(gaps.some(gap => gap.includes("share of the estimated token budget"))).toBe(false);
  }, GIT_FIXTURE_TIMEOUT);

  it("uses the description line as evidence and otherwise carries the description as context", () => {
    const candidate = { id: "gh:pr:31", kind: "pr-text", link: "https://github.com/fiction/transports/pull/31", at: "2026-11-12T00:00:00Z", title: "Unify", pull: 31,
      text: CHOSEN, prText: CHOSEN, hash: "", nodeIds: [], reviewers: [], weights: {}, signal: "strong" } as unknown as Candidate;
    const prompt = (own: Candidate) => renderUnits(prUnits([own])).text;
    expect(prompt(candidate).split(CHOSEN)).toHaveLength(2);
    expect(prompt({ ...candidate, kind: "review-thread", text: "Keep it.", prText: CHOSEN })).toContain("Description: " + CHOSEN);
  });

  it("keeps the same quote when the preview reads pages together", async () => {
    const deps = forge({ textOnly: true, mergedCount: 8 });
    const plan = await planHarvest(options(), { ...deps, tree: pinned });
    const serial = await serialCensus(structuredClone(plan), deps);
    const paced = await previewHarvest(structuredClone(plan), { client: forge({ textOnly: true, mergedCount: 8 }).client, tree: pinned });
    expect(paced.estimate).toBe(serial.estimate);
    expect(paced.ceiling).toBe(serial.ceiling);
    expect(paced.census).toEqual(serial.census);
    expect(paced.gaps).toEqual(serial.gaps);
    expect(paced.inventory).toEqual(serial.inventory);
  }, GIT_FIXTURE_TIMEOUT);

  it("reads the same pull requests in larger preview queries, and a query GitHub will not finish is split", async () => {
    const asked = () => {
      const changes: number[][] = [];
      const pages: string[] = [];
      return {
        changes, pages,
        onQuery(query: string, variables: Record<string, string>) {
          const pulls = [...query.matchAll(/pullRequest\(number:(\d+)\)/gu)].map(match => Number(match[1]));
          if (query.includes("HarvestChanges(")) changes.push(pulls);
          if (query.includes("HarvestThreadPages(")) pages.push(JSON.stringify({ pulls, after: Object.values(variables).sort() }));
        },
      };
    };
    const pulls = (batches: number[][]) => [...new Set(batches.flat())].sort((a, b) => a - b);
    const serialWatch = asked();
    const serialDeps = forge({ textOnly: true, paging: true, mergedCount: 12, onQuery: serialWatch.onQuery });
    const plan = await planHarvest(options(), { ...serialDeps, tree: pinned });
    const serial = await serialCensus(structuredClone(plan), serialDeps);
    expect(serialWatch.changes.length).toBeGreaterThan(0);
    expect(Math.max(...serialWatch.changes.map(batch => batch.length))).toBeLessThanOrEqual(4);
    const previewWatch = asked();
    const previewDeps = forge({ textOnly: true, paging: true, mergedCount: 12, onQuery: previewWatch.onQuery });
    const paced = await previewHarvest(structuredClone(plan), { client: previewDeps.client, tree: pinned });
    expect(paced.estimate).toBe(serial.estimate);
    expect(paced.ceiling).toBe(serial.ceiling);
    expect(paced.census).toEqual(serial.census);
    expect(paced.gaps).toEqual(serial.gaps);
    expect(paced.inventory).toEqual(serial.inventory);
    expect(Math.max(...previewWatch.changes.map(batch => batch.length))).toBeGreaterThan(4);
    expect(pulls(previewWatch.changes)).toEqual(pulls(serialWatch.changes));
    expect(previewWatch.pages.slice().sort()).toEqual(serialWatch.pages.slice().sort());
    const limitedWatch = asked();
    const limited = forge({ textOnly: true, paging: true, mergedCount: 12, refuseOver: 4, onQuery: limitedWatch.onQuery });
    const split = await previewHarvest(structuredClone(plan), { client: limited.client, tree: pinned });
    expect(limited.limitRefusals()).toBeGreaterThan(0);
    expect(split.census).toEqual(serial.census);
    expect(split.gaps).toEqual(serial.gaps);
    expect(pulls(limitedWatch.changes.filter(batch => batch.length <= 4))).toEqual(pulls(serialWatch.changes));
    const stuck = forge({ textOnly: true, mergedCount: 4, refuseOver: 0 });
    await expect(previewHarvest(structuredClone(plan), { client: stuck.client, tree: pinned })).rejects.toMatchObject({ problem: "limit" });
    const gatewayWatch = asked();
    const gateway = forge({ textOnly: true, paging: true, mergedCount: 12, gatewayOver: 4, onQuery: gatewayWatch.onQuery });
    const recovered = await previewHarvest(structuredClone(plan), { client: gateway.client, tree: pinned });
    expect(gateway.gateways()).toBeGreaterThan(0);
    expect(recovered.census).toEqual(serial.census);
    expect(recovered.gaps).toEqual(serial.gaps);
    expect(pulls(gatewayWatch.changes.filter(batch => batch.length <= 4))).toEqual(pulls(serialWatch.changes));
  }, GIT_FIXTURE_TIMEOUT);

  it("counts a retried read once and keeps the same checkpoint", async () => {
    const clean = forge({ textOnly: true, mergedCount: 2 });
    const first = await drain(options(), clean);
    const flaky = forge({ textOnly: true, mergedCount: 2, dropOnce: true });
    const again = await drain(options(), flaky);
    expect(flaky.request.mock.calls.length).toBe(clean.request.mock.calls.length + 1);
    expect(again.cursor.run?.requests).toBe(first.cursor.run?.requests);
    expect(again.candidates.map(candidate => candidate.id).sort()).toEqual(first.candidates.map(candidate => candidate.id).sort());
    expect(again.cursor.sources).toEqual(first.cursor.sources);
  }, GIT_FIXTURE_TIMEOUT);

  it("retries one dropped pull request and then reports the host as unreachable", async () => {
    const dropped = forge({ textOnly: true, mergedCount: 1, gatewayOver: 0 });
    const plan = await planHarvest(options(), { client: dropped.client, tree: pinned });
    await expect(previewHarvest(plan, { client: dropped.client, tree: pinned })).rejects.toMatchObject({ problem: "offline" });
    const bodies = dropped.request.mock.calls
      .map(call => String((call[1] as RequestInit | undefined)?.body ?? ""))
      .filter(body => body.includes("HarvestChanges("));
    const counts = new Map<string, number>();
    for (const body of bodies) counts.set(body, (counts.get(body) ?? 0) + 1);
    expect(Math.max(...counts.values())).toBe(3);
  }, GIT_FIXTURE_TIMEOUT);

  it("reads a few review pages at once and never more than four", async () => {
    let active = 0, max = 0;
    // One preview query holds many pull requests, so a second query is what runs beside the first.
    const deps = forge({ textOnly: true, mergedCount: 24, hold: async () => {
      active++;
      max = Math.max(max, active);
      await new Promise(resolve => setTimeout(resolve, 30));
      active--;
    } });
    await previewHarvest(await planHarvest(options(), { ...deps, tree: pinned }), { ...deps, tree: pinned });
    expect(max).toBeGreaterThan(1);
    expect(max).toBeLessThanOrEqual(4);
  }, GIT_FIXTURE_TIMEOUT);

  it("reads a Decisions section first, so a long description's excerpt keeps it", () => {
    const body = "Adds the export.\n\n## Testing\nRan the suite.\n\n## Decisions\n- Chose streaming over buffering: large exports ran out of memory.\n\n## Notes\nNone.";
    expect(decisionsFirst(body).startsWith("## Decisions\n- Chose streaming over buffering")).toBe(true);
    expect(decisionsFirst(body)).toContain("## Testing\nRan the suite.");
    expect(decisionsFirst("No sections here.")).toBe("No sections here.");
    expect(decisionsFirst("**Decisions**\nKeep the cache.\n")).toBe("**Decisions**\nKeep the cache.\n");
    expect(hasDecisionsSection(decisionsFirst(body))).toBe(true);
    expect(hasDecisionsSection("## Decisions\n\n## Tests\nRan unit tests.")).toBe(false);
  });
});

const OFFER_TIMEOUT = 120_000;

function stableCandidates(candidates: Candidate[]): Candidate[] {
  return (JSON.parse(JSON.stringify(candidates)) as Candidate[]).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function stableUnits(candidates: Candidate[]) {
  return prUnits(candidates).map(unit => ({
    header: unit.header,
    lines: unit.lines.map(line => JSON.parse(JSON.stringify(line)) as { candidate: string }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  })).sort((a, b) => a.header.localeCompare(b.header));
}

/**
 * A page of the review read: the list, the probe, the pull request rows and people's text. The job still makes its
 * own small checks (write access, revert reasons), as a fresh read does.
 */
function pageKey(url: string, init?: RequestInit): string | undefined {
  const parsed = new URL(url);
  if (parsed.pathname === "/graphql") {
    const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string; variables?: unknown };
    if (!/Harvest(?:People|Changes|ThreadPages|Comment)/u.test(body.query ?? "")) return undefined;
    return `graphql\n${body.query ?? ""}\n${JSON.stringify(body.variables ?? {})}`;
  }
  if (parsed.pathname.endsWith("/issues")) return `list\n${parsed.search}`;
  return undefined;
}

async function freshRead(plan: HarvestPlan, knownPaths?: ReadonlySet<string>): Promise<Candidate[]> {
  const deps = forge();
  const tree = await PinnedTree.open(checkout, plan.head);
  if (!tree) throw new Error("The fixture revision could not be opened.");
  let cursor: HarvestCursor | undefined;
  const candidates: Candidate[] = [];
  for (let i = 0; i < 40; i++) {
    const batch = await harvestBatch(plan, cursor, { client: deps.client, tree, knownPaths, included: candidates });
    candidates.push(...batch.candidates);
    if (batch.done) return candidates;
    cursor = JSON.parse(JSON.stringify(batch.cursor)) as HarvestCursor;
  }
  throw new Error("The fresh read did not finish.");
}

describe("screen read reused by the job", () => {
  let home = "";
  const gate = { record: false, arm: false, count: false, seen: new Set<string>(), jobPages: 0 };

  function installFetch(bots = 0): void {
    const inner = forge({ bots }).request;
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      const path = new URL(href).pathname;
      if (path === "/repos/fiction/transports") return Response.json({ full_name: "fiction/transports", private: false });
      const key = pageKey(href, init);
      if (gate.arm && key && gate.seen.has(key)) throw new Error("Job reread a page the quote already read");
      if (gate.count && key) gate.jobPages++;
      const response = await inner(url, init);
      if (gate.record && key) gate.seen.add(key);
      return response;
    }));
  }

  function prepare(bots = 0): { projectId: string; root: string } {
    home = mkdtempSync(join(tmpdir(), "mex-screen-read-"));
    mkdirSync(join(home, "bin"));
    mkdirSync(join(home, "tmp"), { recursive: true });
    mkdirSync(join(home, "AppData"), { recursive: true });
    // Off Windows a command on PATH counts only when it is executable.
    writeFileSync(join(home, "bin", process.platform === "win32" ? "codex.cmd" : "codex"), "", { mode: 0o755 });
    vi.stubEnv("MEX_HOME", home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("LOCALAPPDATA", join(home, "AppData"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "claude"));
    vi.stubEnv("CODEX_HOME", join(home, "codex"));
    vi.stubEnv("TEMP", join(home, "tmp"));
    vi.stubEnv("TMP", join(home, "tmp"));
    vi.stubEnv("MEX_OFF", "");
    vi.stubEnv("MEX_BACKGROUND", "0");
    vi.stubEnv("MEX_SETUP_BACKGROUND_AGENTS", "0");
    vi.stubEnv("GH_TOKEN", "fixture-token");
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("MEX_HOOK_BINARY", process.execPath);
    const detect = agents.detectAgents;
    vi.spyOn(agents, "detectAgents").mockImplementation(options => detect({ ...options, userHome: home, env: { PATH: join(home, "bin") } }));
    vi.spyOn(background, "ensureBackground").mockReturnValue({ started: false, reason: "disabled" });
    if (git(["remote"]).split(/\s+/u).includes("origin")) git(["remote", "remove", "origin"]);
    git(["remote", "add", "origin", "https://github.com/fiction/transports.git"]);
    gate.record = false;
    gate.arm = false;
    gate.count = false;
    gate.seen = new Set();
    gate.jobPages = 0;
    installFetch(bots);
    const writer = openRecord({ projectPath: checkout, isNetwork: () => false });
    try {
      const registered = setCheckoutEnabled(writer, checkout, true);
      return { projectId: registered.project_id, root: registered.path };
    } finally { writer.close(); }
  }

  function finish(): void {
    if (git(["remote"]).split(/\s+/u).includes("origin")) git(["remote", "remove", "origin"]);
    try { git(["update-ref", "HEAD", head]); } catch { /* the fixture ref is unchanged */ }
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    registerJobKind(createLearnKind());
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    home = "";
  }

  function writer(): RecordWriter {
    return openRecord({ isNetwork: () => false });
  }

  function jobOf(open: RecordWriter): JobRow {
    const rows = open.db.prepare("SELECT * FROM jobs").all() as unknown as JobRow[];
    expect(rows, JSON.stringify(rows)).toHaveLength(1);
    return rows[0]!;
  }

  function storedCandidates(open: RecordWriter, projectId: string, jobId: string): Candidate[] {
    const prefix = `learning.deep.v2.${jobId}.cand.`;
    const rows = open.db.prepare("SELECT key, value FROM settings WHERE scope=? AND key LIKE ?").all(projectId, `${prefix}%`) as { key: string; value: string }[];
    rows.sort((a, b) => Number(a.key.slice(prefix.length)) - Number(b.key.slice(prefix.length)));
    return rows.flatMap(row => JSON.parse(row.value) as Candidate[]);
  }

  async function offer(projectId: string, root: string, confirm: (lines: readonly string[]) => Promise<boolean | "skip" | "start" | "closed">, record = false): Promise<string[]> {
    gate.record = record;
    const lines: string[] = [];
    await offerLearning({
      root, projectId, write: line => lines.push(line), interactive: true, explicit: true, agent: "codex", confirm,
    });
    gate.record = false;
    return lines;
  }

  it("the job starts from the review read the offer made and does not request those pages again", async () => {
    const { projectId, root } = prepare();
    try {
      const notes = join(home, ".mex", "projects", projectId, "notes");
      mkdirSync(notes, { recursive: true });
      const known = "src/changed.ts", unknown = "src/unchanged.ts";
      for (const [id, scope, status] of [
        ["mx_deepcovered1", ["src/change*.ts"], "active"], ["mx_deepcovered2", [unknown], "proposed"],
        ["mx_deepcovered3", ["**"], "active"],
      ] as const) {
        const text = "Keep adapter retry limits explicit.";
        writeFileSync(join(notes, id + ".md"), serializeEntry({ mex: {
          id, kind: "rule", scope: [...scope], status, one_line: text, created: "2026-11-12",
          checks: [], evidence: "review", source: { type: "review", producer: "learn-deeper", ref: "Fixture" },
        }, text }));
      }
      const lines = await offer(projectId, root, async () => true, true);
      expect(lines.join("\n"), lines.join("\n")).toContain("Deep analysis: queued");
      const open = writer();
      try {
        const job = jobOf(open);
        expect(Plan.parse(JSON.parse(job.params)).reviewRead).toBe(true);
        const saved = open.db.prepare("SELECT count(*) AS n FROM settings WHERE scope=? AND key GLOB 'learning.review-read.change.*'").get(projectId) as { n: number };
        expect(saved.n).toBeGreaterThan(0);
        gate.count = true;
        gate.arm = true;
        gate.jobPages = 0;
        for (let i = 0; i < 6 && !storedCandidates(open, projectId, job.id).length; i++) {
          expect(await runOneBatch(open, ownerId("foreground"), { only: new Set([job.id]) }), JSON.stringify(jobOf(open))).toBe("ran");
        }
        const ran = jobOf(open);
        expect(ran.state).not.toBe("failed");
        expect(gate.jobPages).toBe(0);
        const kept = storedCandidates(open, projectId, job.id);
        expect(kept.length).toBeGreaterThan(0);
        const fresh = await freshRead(Plan.parse(JSON.parse(ran.params)).harvest as unknown as HarvestPlan, new Set([known]));
        expect(thread(kept, 1)).toMatchObject({ path: known, weights: { hotUnknown: false } });
        expect(thread(kept, 2)).toMatchObject({ path: unknown, weights: { hotUnknown: true } });
        expect(kept.indexOf(thread(kept, 2))).toBeLessThan(kept.indexOf(thread(kept, 1)));
        expect(stableCandidates(kept).filter(item => item.id.startsWith("gh:"))).toEqual(stableCandidates(fresh).filter(item => item.id.startsWith("gh:")));
      } finally { open.close(); }
    } finally { finish(); }
  }, OFFER_TIMEOUT);

  it("continues an explicit learning offer without opening PRs past its saved cursor", async () => {
    const { projectId, root } = prepare();
    const open = writer();
    try {
      const point = { id: "31", at: normalized(fixture.merged.mergedAt) };
      open.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(projectId, CURSOR_KEY,
        JSON.stringify({ sources: { merged: { oldest: point, newest: point } } }));
      const lines = await offer(projectId, root, async () => false, true);
      expect(lines.join("\n")).toContain("Deep analysis not started");
      const queried = [...gate.seen].filter(key => key.startsWith("graphql\n")).join("\n");
      expect(queried).toContain("pullRequest(number:41)");
      expect(queried).not.toContain("pullRequest(number:31)");
      expect(open.db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
    } finally { open.close(); finish(); }
  }, OFFER_TIMEOUT);

  it("never reads the pull requests bots opened, on screen or in the job", async () => {
    const { projectId, root } = prepare(2);
    const asked = new Set<number>();
    const inner = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const query = typeof init?.body === "string" ? (JSON.parse(init.body) as { query?: string }).query ?? "" : "";
      if (!query.includes("HarvestPeople")) for (const [, number] of query.matchAll(/pullRequest\(number:(\d+)\)/gu)) asked.add(Number(number));
      return inner(url, init);
    });
    try {
      let intro = "";
      const lines = await offer(projectId, root, async quote => { intro = quote[0] ?? ""; return true; }, true);
      expect(lines.join("\n"), lines.join("\n")).toContain("Deep analysis: queued");
      expect(intro).toContain("2 more had only bot comments or nothing to read");
      expect(asked.has(31)).toBe(true);
      expect(asked.has(71) || asked.has(72)).toBe(false);
      const open = writer();
      try {
        const job = jobOf(open);
        gate.count = true;
        gate.arm = true;
        gate.jobPages = 0;
        expect(await runOneBatch(open, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
        expect(gate.jobPages).toBe(0);
        expect(asked.has(71) || asked.has(72)).toBe(false);
        expect(storedCandidates(open, projectId, job.id).some(candidate => candidate.pull === 71 || candidate.pull === 72)).toBe(false);
      } finally { open.close(); }
    } finally { finish(); }
  }, OFFER_TIMEOUT);

  it("queues nothing when the offer is skipped or closed, and keeps the read for the next run", async () => {
    const { projectId, root } = prepare();
    try {
      const closed = await offer(projectId, root, async () => false);
      expect(closed.join("\n")).toContain("Deep analysis not started");
      const open = writer();
      try {
        expect(open.db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
        expect(open.db.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'learning.deep.v2.%'").get()).toEqual({ n: 0 });
        const read: string[] = [];
        const inner = vi.mocked(fetch).getMockImplementation()!;
        vi.mocked(fetch).mockImplementation(async (url, init) => {
          const query = typeof init?.body === "string" ? (JSON.parse(init.body) as { query: string }).query : "";
          if (new URL(String(url)).pathname.endsWith("/issues") || /Harvest(?:People|Changes|Comment)/u.test(query)) read.push(String(url));
          return inner(url, init);
        });
        const skipped = await offer(projectId, root, async () => "skip");
        expect(skipped.join("\n")).toContain("Deep analysis skipped");
        // The second offer used the saved read: no list, probe, row or text request.
        expect(read).toEqual([]);
        expect(open.db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
        expect(open.db.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'learning.deep.v2.%'").get()).toEqual({ n: 0 });
      } finally { open.close(); }
    } finally { finish(); }
  }, OFFER_TIMEOUT);

  it("tops up a read older than 15 minutes in the job, and the finished job deletes the saved read", async () => {
    const { projectId, root } = prepare();
    try {
      const lines = await offer(projectId, root, async () => true, true);
      expect(lines.join("\n"), lines.join("\n")).toContain("Deep analysis: queued");
      registerJobKind(createLearnKind({ now: () => Date.now() + FRESH_MS + 60_000 }));
      const open = writer();
      try {
        const job = jobOf(open);
        const asked: string[] = [];
        const inner = vi.mocked(fetch).getMockImplementation()!;
        vi.mocked(fetch).mockImplementation(async (url, init) => {
          const href = new URL(String(url));
          if (href.pathname.endsWith("/issues")) asked.push("since " + href.searchParams.get("since"));
          if (typeof init?.body === "string") asked.push((JSON.parse(init.body) as { query: string }).query.split("(")[0]!);
          return inner(url, init);
        });
        expect(await runOneBatch(open, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
        // Only what changed since the read: the list from its end, and a check that the saved text still exists.
        const plan = Plan.parse(JSON.parse(job.params));
        expect(asked.filter(item => item.startsWith("since ")).every(item => item > "since " + plan.since.slice(0, 10))).toBe(true);
        expect(asked).toContain("query HarvestCommentStatus");
        expect(asked).not.toContain("query HarvestChanges");
        for (let i = 0; i < 30 && !["done", "done with gaps", "failed"].includes(jobOf(open).state); i++) {
          if (await runOneBatch(open, ownerId("foreground"), { only: new Set([job.id]) }) !== "ran") break;
        }
        if (["done", "done with gaps"].includes(jobOf(open).state)) {
          expect(open.db.prepare("SELECT count(*) AS n FROM settings WHERE key GLOB 'learning.review-read.*'").get()).toEqual({ n: 0 });
        }
      } finally { open.close(); }
    } finally { finish(); }
  }, OFFER_TIMEOUT);

  it("resumes a harvest crash without reading the offer's pages again", async () => {
    const { projectId, root } = prepare();
    const spy = vi.spyOn(harvestIndex, "harvestBatch");
    try {
      const lines = await offer(projectId, root, async () => true, true);
      expect(lines.join("\n"), lines.join("\n")).toContain("Deep analysis: queued");
      spy.mockRejectedValueOnce(new Error("Fixture harvest stopped"));
      const open = writer();
      try {
        const job = jobOf(open);
        expect(await runOneBatch(open, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
        expect(jobOf(open)).toMatchObject({ state: "queued", failures: 1, reason: "Fixture harvest stopped" });
        gate.count = true;
        gate.arm = true;
        gate.jobPages = 0;
        for (let i = 0; i < 6 && !storedCandidates(open, projectId, job.id).length; i++) {
          expect(await runOneBatch(open, ownerId("foreground"), { only: new Set([job.id]) }), JSON.stringify(jobOf(open))).toBe("ran");
        }
        expect(gate.jobPages).toBe(0);
        expect(storedCandidates(open, projectId, job.id).length).toBeGreaterThan(0);
      } finally { open.close(); }
    } finally { spy.mockRestore(); finish(); }
  }, OFFER_TIMEOUT);
});
