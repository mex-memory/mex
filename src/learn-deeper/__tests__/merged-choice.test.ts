import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { runModel } from "../../model-runner/index.js";
import { registerJobKind } from "../../record/jobs.js";
import { openRecord } from "../../record/index.js";
import { learningRunPrefix } from "../../record/learning-rows.js";
import { evidenceDigest } from "../harvest/evidence.js";
import { createLearnKind } from "../job.js";
import { networkProofKey, networkRowKey, readNetworkGroups } from "../network-proof.js";
import { accept, advance, commit, git, jobRow, mockGithub, notes, reply, repo, useLearningFixture } from "./fixtures/learning.js";
import { gateReply, isGatePrompt, isNormPrompt } from "./fixtures/gate.js";

useLearningFixture();

const file = "src/dispatch.ts";
const problem = "The old worker used `requestKey` as the `deliveryId`, merging retries.";
const fix = "For retry dispatch, use `attemptKey` instead of `requestKey` as the `deliveryId`.";
const exception = "Keep the original identity on the first dispatch.";

async function offer(body: string) {
  const before = git("rev-parse", "HEAD");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, file), "dispatch({ deliveryId: job.attemptKey });\n");
  const after = commit("Fix retry identity");
  const fixture = readFileSync(new URL("./fixtures/harvest/changes.json", import.meta.url), "utf8");
  const { merged } = JSON.parse(fixture.replaceAll("OID_ORIGINAL", before).replaceAll("OID_MERGE", after));
  const at = new Date(Date.now() - 86_400_000).toISOString();
  const pull = { ...merged, mergedAt: at, closedAt: at, authorCanPushToRepository: true, authorAssociation: "MEMBER", changedFiles: 1,
    title: "Separate retry deliveries", files: { nodes: [{ path: file }] },
    body, reviews: { nodes: [] }, comments: { nodes: [] },
    reviewThreads: { nodes: [], totalCount: 0 } };
  const fetches: string[] = [];
  vi.stubGlobal("fetch", mockGithub({ at, pull, fetches,
    listedDescription: { login: pull.author.login, body: pull.body, association: pull.authorAssociation } }));
  await accept();
  return { pull, fetches };
}

it.each(["keep", "missing"] as const)("publishes a merged choice only with an explicit keep (%s)", async verdict => {
  const { pull, fetches } = await offer(["## Decisions", problem, fix, exception].join("\n\n"));
  let requests = 0, checks = 0;
  const model = vi.fn<typeof runModel>(async ({ role, prompt }) => {
    if (prompt.startsWith("Read this repository's recent pull requests")) return reply({ findings: [] });
    if (role === "cheap") {
      const id = /^\[(i\d+)\] maintainer \(PR author\)/mu.exec(prompt)?.[1];
      return reply({ o: id ? [{ i: id, q: problem, n: fix, w: "merging retries", k: "pitfall", s: ["src/"], f: "decision", g: false, r: "unknown" }] : [] });
    }
    if (isNormPrompt(prompt)) {
      const line = prompt.split("\n").find(row => row.startsWith('{"id":"o') && row.includes('"local":'));
      if (!line) return reply({ norms: [] });
      requests++;
      const { id, local } = JSON.parse(line);
      expect(local.text).toContain(exception);
      expect(local.sites.map((site: {file: string}) => site.file)).toEqual([file]);
      return reply({ norms: [{ text: fix, localQuote: fix, kind: "pitfall", scope: [file], support: [id], patternable: false }] });
    }
    if (isGatePrompt(prompt)) {
      checks++;
      expect(prompt).toContain(exception);
      return reply(gateReply(prompt, () => verdict === "keep" ? { verdict } : undefined));
    }
    expect(prompt).toContain("You read the contributor documentation");
    return reply({ rules: [] });
  });
  registerJobKind(createLearnKind({ model }));
  const writer = openRecord();
  try {
    const job = jobRow(writer);
    const census = JSON.parse(writer.setting(job.project_id!, learningRunPrefix(job.id) + "screen.cand.0") ?? "[]");
    expect(census, JSON.stringify(fetches)).toContainEqual(expect.objectContaining({ kind: "pr-text", pull: pull.number }));
    const done = await advance(writer, job);
    expect(done.state, String(done.reason)).toBe("done");
    expect(requests).toBe(1);
    expect(checks).toBeGreaterThan(0);
    const entries = notes(writer, job);
    expect(entries).toHaveLength(verdict === "keep" ? 1 : 0);
    if (entries.length) {
      const entry = entries[0]!.mex;
      expect(entry).toMatchObject({
        status: "active", one_line: fix, scope: [file], source: { type: "review", quote: fix },
      });
      const project = job.project_id!;
      const groups = readNetworkGroups(writer.setting(project, networkProofKey(entry.id)) ?? "");
      const hash = evidenceDigest([pull.body]);
      expect(groups).toEqual([expect.objectContaining({ hash, nodes: [pull.id], complete: true })]);
      const { url } = groups[0]!;
      expect(url).toMatch(new RegExp("/pull/" + pull.number + "$"));
      const receipt = writer.setting(project, networkRowKey(url, hash));
      expect(JSON.parse(receipt ?? "{}")).toMatchObject({ state: "same", at: expect.any(String) });
    }
  } finally { writer.close(); }
}, 90_000);

it("keeps a blanket prohibition proposed when its merged description still gives conditional alternatives", async () => {
  const quote = "This update removes automatic replay.";
  const claim = "In `src/dispatch.ts`, do not retry a failed delivery.";
  await offer(["## Decisions", "The old worker retried every failed delivery.", quote,
    "A failed delivery still needs a retry policy. If the server is busy, retry later. Otherwise, send it to the operator."].join("\n\n"));
  let kept = 0;
  const model = vi.fn<typeof runModel>(async ({ role, prompt }) => {
    if (prompt.startsWith("Read this repository's recent pull requests")) return reply({ findings: [] });
    if (role === "cheap") {
      const id = /^\[(i\d+)\] maintainer \(PR author\)/mu.exec(prompt)?.[1];
      return reply({ o: id ? [{ i: id, q: quote, n: claim, w: "prevent duplicate delivery", k: "pitfall",
        s: [file], f: "decision", g: true, r: "unknown" }] : [] });
    }
    if (isNormPrompt(prompt)) {
      const line = prompt.split("\n").find(row => row.startsWith('{"id":"o') && row.includes(quote));
      return reply({ norms: line ? [{ text: claim, kind: "pitfall", scope: [file], support: [JSON.parse(line).id], patternable: false }] : [] });
    }
    if (isGatePrompt(prompt)) {
      kept++;
      return reply(gateReply(prompt, () => ({ verdict: "keep" })));
    }
    expect(prompt).toContain("You read the contributor documentation");
    return reply({ rules: [] });
  });
  registerJobKind(createLearnKind({ model }));
  const writer = openRecord();
  try {
    const job = jobRow(writer);
    const done = await advance(writer, job);
    expect(done.state, String(done.reason)).toBe("done");
    expect(kept).toBeGreaterThan(0);
    expect(notes(writer, job).map(entry => entry.mex)).toMatchObject([{
      status: "proposed", one_line: claim, scope: [file], source: { type: "review", quote },
    }]);
  } finally { writer.close(); }
}, 90_000);
