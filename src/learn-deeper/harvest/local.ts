import { setTimeout as delay } from "node:timers/promises";
import { object, Stopped } from "../forge.js";
import { trivialDiscussion } from "../chatter.js";
import { command, GIT_METADATA_MS, historyPrefix, PinnedTree } from "../git.js";
import { isProductionPath } from "../production-path.js";
import { Reviewers } from "../reviewers.js";
import { sourceDigest, validAt } from "../source.js";
import { docKind, documentCandidates, documentPathKind } from "./documents.js";
import { cleanText, Gaps, newCandidate, safePath, safeRaw } from "./evidence.js";
import { commitRegions, oid, type RegionReader } from "./regions.js";
import { discussions, type ReviewRead } from "./forge.js";
import type { Candidate, HarvestOptions, HarvestPlan, HarvestPoint, HarvestSource } from "./types.js";
import { beforeRecentCutoff } from "../recent-decisions.js";

const HISTORY_PAGE = 2000;
const MAX_LOG = 16 << 20;
const cause = /\b(?:regression\s+(?:from|in|since)|caused\s+by|broken\s+by|reverts)\b/iu;
const causeRef = new RegExp(cause.source + String.raw`[\s:]+(?:commit\s+)?(?:[\x60"]([a-f\d]{7,64})[\x60"]|([a-f\d]{7,64})\b|"([^"\r\n]+)")`, "giu");
const revertSubject = /^Revert\s+"(.+)"(?:\s+\(#\d+\))?$/iu;
const revertsCommit = /^\s*This reverts commit ([a-f\d]{7,64})(?:[.,\s]|$)/imu;
// Conventional reverts name what they undo: "revert: <subject>", "revert(scope): <subject>",
// or the PR itself, as in "fix(context): revert PR #4707 (#4757)".
const conventionalRevert = /^revert(?:\([^)]*\))?!?:\s*(.+)$/iu;
const revertsPull = /\brevert(?:s|ed|ing)?\b[:\s]+(?:the\s+)?(?:(?:PR|pull\s+request)\s*)?#([1-9]\d*)\b/iu;

function revertedSubject(subject: string): string | undefined {
  return revertSubject.exec(subject)?.[1] ?? conventionalRevert.exec(subject)?.[1];
}

/** Pull requests a revert in the window undid and nothing re-landed. Their review threads are not what the code holds. */
export function revertedPulls(inventory: Pick<HarvestPlan["inventory"], "revertLinks">): Set<number> {
  return new Set(Object.values(inventory.revertLinks ?? {}).flatMap(link => link.pull !== undefined && !link.reland ? [link.pull] : []));
}

interface Commit { id: string; at: string; parent?: string; subject: string; body: string; paths: string[]; }
type LocalSource = keyof HarvestPlan["inventory"]["local"];

async function bodyRevertTarget(root: string, record: Commit, signal?: AbortSignal): Promise<string | undefined> {
  const target = revertsCommit.exec(record.body)?.[1]?.toLowerCase();
  if (!target || !record.parent) return undefined;
  // Check the branch as it stood before the revert, even when the object is
  // present on a side branch or the original precedes the inventory window.
  const ancestor = await command(root, "git", ["merge-base", "--is-ancestor", target, record.parent], undefined, 64 << 10, GIT_METADATA_MS, false, signal);
  if (signal?.aborted) throw new Stopped();
  return ancestor === undefined ? undefined : target;
}

export function productionPath(path: string): boolean {
  return safePath(path) && isProductionPath(path);
}

export function pullNumber(subject: string, body = ""): number | undefined {
  const digits = /\(#([1-9]\d*)\)\s*$/u.exec(subject)?.[1]
    ?? /^Merge pull request #([1-9]\d*)\b/u.exec(subject)?.[1]
    ?? /^Pull-Request: #([1-9]\d*)\s*$/imu.exec(body)?.[1];
  const number = Number(digits);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function subjectKey(text: string): string {
  return text.replace(/\s+\(#\d+\)\s*$/u, "").replace(/^re[ -]?land(?:ing)?\b[\s:!(-]*/iu, "")
    .replace(/^["']|["')]+$/gu, "").trim().toLowerCase();
}

function parseLog(raw: string, truncated = false): Commit[] {
  const records = raw.split(/\0(?=(?:[a-f0-9]{40}|[a-f0-9]{64})\0\d+\0)/u);
  if (truncated) records.pop();
  return records.flatMap(row => {
    const [id, time, parents, subject, body, firstPath, ...paths] = row.split("\0");
    if (!id || !oid.test(id) || !time || subject === undefined || body === undefined) return [];
    const date = new Date(Number(time) * 1000);
    if (!Number.isFinite(date.getTime())) return [];
    return [{ id, at: date.toISOString(), parent: parents?.split(" ")[0], subject, body,
      paths: [(firstPath ?? "").replace(/^\n/u, ""), ...paths].filter(safePath) }];
  });
}

async function history(options: HarvestOptions, head: string, gaps: Gaps, signal?: AbortSignal): Promise<Commit[]> {
  const records: Commit[] = [], seen = new Set<string>();
  let tip = head;
  // Follow the last complete commit's first parent. This also resumes a
  // page truncated in the middle of a file list without losing that commit.
  for (;;) {
    if (signal?.aborted) throw new Stopped();
    if (!oid.test(tip) || seen.has(tip)) break;
    const raw = await historyPrefix(options.checkout, ["log", "--first-parent", "--diff-merges=first-parent",
      "--name-only", "--no-renames", "-z", "--format=%x00%H%x00%ct%x00%P%x00%s%x00%b",
      "--since-as-filter=" + options.since, "--until=" + options.until, "-n", String(HISTORY_PAGE), tip, "--"],
      MAX_LOG, GIT_METADATA_MS, signal);
    if (signal?.aborted) throw new Stopped();
    if (!raw) break;
    const page = parseLog(raw.text, raw.truncated);
    if (page.some(commit => seen.has(commit.id))) break;
    for (const commit of page) {
      seen.add(commit.id);
      if (validAt(commit.at, options.since, options.until)) records.push(commit);
    }
    if (!raw.truncated && page.length < HISTORY_PAGE) return records;
    const parent = page.at(-1)?.parent;
    if (!parent) {
      if (!raw.truncated) return records;
      break;
    }
    tip = parent;
  }
  if (!records.length) gaps.messages.add("Local history could not be read within the work limit.");
  else if (records.length === 1) gaps.messages.add("Local history was limited to the newest commit.");
  else gaps.messages.add(`Local history was limited to the newest ${records.length} commits.`);
  return records;
}

export async function localInventory(options: HarvestOptions, defaultHead: string, tree: PinnedTree, gaps: Gaps, signal?: AbortSignal):
Promise<Omit<HarvestPlan["inventory"], "bands">> {
  if (signal?.aborted) throw new Stopped();
  const commits = await history(options, defaultHead, gaps, signal);
  const headHistory = tree.head === defaultHead ? commits : await history(options, tree.head, gaps, signal);
  const local: Record<LocalSource, HarvestPoint[]> = { revert: [], cause: [], adr: [], doc: [] };
  const revertLinks: HarvestPlan["inventory"]["revertLinks"] = {};
  const causeLinks: NonNullable<HarvestPlan["inventory"]["causeLinks"]> = {};
  const past: Commit[] = [];
  const bySubject = new Map<string, string>();
  const byPull = new Map<number, string>();
  const commitsById = new Map(commits.map(commit => [commit.id, commit]));
  const paths = new Map<string, { count: number; at: string }>();
  for (let index = commits.length - 1; index >= 0; index--) {
    if (index % 256 === 0 && signal) await delay(0);
    if (signal?.aborted) throw new Stopped();
    const commit = commits[index]!;
    const subject = revertedSubject(commit.subject);
    const named = Number(revertsPull.exec(commit.subject)?.[1] ?? NaN);
    const target = await bodyRevertTarget(options.checkout, commit, signal);
    if (subject || target || Number.isSafeInteger(named)) {
      local.revert.push({ id: commit.id, at: commit.at });
      const original = target ?? (subject && bySubject.get(subjectKey(subject))) ?? (Number.isSafeInteger(named) ? byPull.get(named) : undefined);
      const found = original ? commitsById.get(original) : undefined;
      const pull = found ? pullNumber(found.subject, found.body) : Number.isSafeInteger(named) ? named : undefined;
      revertLinks[commit.id] = { original: original || undefined, ...(pull !== undefined ? { pull } : {}) };
    } else {
      rememberSubject(commit, bySubject);
      const pull = pullNumber(commit.subject, commit.body);
      if (pull !== undefined) byPull.set(pull, commit.id);
      if (cause.test(commit.subject + "\n" + commit.body) && commit.paths.some(productionPath)) {
        local.cause.push({ id: commit.id, at: commit.at });
        for (const [, quotedId, bareId, subject] of (commit.subject + "\n" + commit.body).matchAll(causeRef)) {
          const id = (quotedId ?? bareId)?.toLowerCase();
          const targets = past.filter(item => id ? item.id.startsWith(id) : subjectKey(item.subject) === subjectKey(subject!));
          if (targets.length !== 1) continue;
          const original = targets[0]!;
          const common = commit.paths.filter(path => productionPath(path) && original.paths.includes(path));
          if (common.length) { causeLinks[commit.id] = { commit: original.id, paths: common.slice(0, 2) }; break; }
        }
      }
    }
    past.push(commit);
  }
  bySubject.clear();
  for (const commit of commits) {
    const link = revertLinks[commit.id];
    if (link) {
      const original = link.original;
      const subject = revertedSubject(commit.subject)
        ?? (original ? commitsById.get(original)?.subject : undefined);
      const reland = subject && bySubject.get(subjectKey(subject));
      if (reland) link.reland = reland;
    } else rememberSubject(commit, bySubject);
  }
  for (const commit of headHistory) for (const path of new Set(commit.paths)) {
    const seen = paths.get(path);
    if (!seen) paths.set(path, { count: 1, at: commit.at });
    else seen.count++;
  }
  const checkHeadings: HarvestPoint[] = [];
  // A guide can carry active policy even if nobody edited it in the review window.
  const documentPaths = options.mode === "weekly" ? paths.keys() : tree.paths();
  for (const path of documentPaths) {
    const kind = tree.has(path) && documentPathKind(path);
    const point = { id: path, at: paths.get(path)?.at ?? options.since };
    if (kind === "heading") checkHeadings.push(point);
    else if (kind) local[kind].push(point);
  }
  // Ambiguous docs share one git read. Classifying them is synchronous, so yield often enough to notice a stop.
  const bodies = await tree.readMany(checkHeadings.map(point => point.id));
  for (let i = 0; i < checkHeadings.length; i++) {
    if (i % 24 === 0) {
      if (signal?.aborted) throw new Stopped();
      await delay(0);
    }
    const kind = docKind(checkHeadings[i]!.id, bodies[i]);
    if (kind) local[kind].push(checkHeadings[i]!);
  }
  const hotPaths = [...paths].filter(([path, meta]) => meta.count >= 2 && productionPath(path) && tree.has(path))
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0], "en")).slice(0, 128).map(([path]) => path);
  return { local, hotPaths, revertLinks, causeLinks };
}

function rememberSubject(commit: Commit, subjects: Map<string, string>): void {
  const key = subjectKey(commit.subject);
  if (key) subjects.set(key, commit.id);
  if (/^Merge pull request #\d+\b/u.test(commit.subject)) {
    const mergedSubject = commit.body.trim().split("\n")[0];
    if (mergedSubject) subjects.set(subjectKey(mergedSubject), commit.id);
  }
}

async function commitAt(root: string, revision: string, signal?: AbortSignal): Promise<Commit | undefined> {
  if (!/^[a-f0-9]{7,64}$/u.test(revision)) return undefined;
  const data = await command(root, "git", ["show", "-s", "--format=%x00%H%x00%ct%x00%P%x00%s%x00%b%x00", revision, "--"], undefined, 256 << 10, GIT_METADATA_MS, false, signal);
  if (signal?.aborted) throw new Stopped();
  return parseLog(data ?? "")[0];
}

async function changedPaths(root: string, commit: Commit, signal?: AbortSignal): Promise<string[]> {
  if (!commit.parent) return [];
  const data = await command(root, "git", ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", commit.parent, commit.id, "--"],
    undefined, 2 << 20, GIT_METADATA_MS, false, signal);
  if (signal?.aborted) throw new Stopped();
  return (data ?? "").split("\0").filter(productionPath);
}

export interface RevertEvidence { record: Commit; original?: Commit; reland?: Commit; reason: string; pulls: number[]; reasonPulls: number[]; }

export async function readRevert(plan: HarvestPlan, point: HarvestPoint, signal?: AbortSignal): Promise<RevertEvidence | undefined> {
  if (signal?.aborted) throw new Stopped();
  const record = await commitAt(plan.checkout, point.id, signal);
  if (!record) return undefined;
  const subject = revertedSubject(record.subject);
  const target = await bodyRevertTarget(plan.checkout, record, signal);
  const link = plan.inventory.revertLinks[point.id];
  const named = Number(revertsPull.exec(record.subject)?.[1] ?? NaN);
  if (!subject && !target && !link?.original && !Number.isSafeInteger(named)) return undefined;
  const mentioned = revertsCommit.exec(record.body)?.[1]?.toLowerCase();
  const originalId = target ?? (link?.original !== mentioned ? link?.original : undefined);
  const original = originalId ? await commitAt(plan.checkout, originalId, signal) : undefined;
  const attempted = (original && pullNumber(original.subject, original.body)) ?? link?.pull
    ?? (Number.isSafeInteger(named) ? named : pullNumber(subject ?? ""));
  const revertPull = pullNumber(record.subject, record.body);
  const relandId = link?.reland;
  const reland = relandId ? await commitAt(plan.checkout, relandId, signal) : undefined;
  const relandPull = reland && pullNumber(reland.subject, reland.body);
  const reasonPulls = [...new Set([revertPull, attempted].filter((pull): pull is number => pull !== undefined))];
  const pulls = relandPull && !reasonPulls.includes(relandPull) ? [...reasonPulls, relandPull] : reasonPulls;
  // Remove generated metadata, not an explanation following the hash on the same line.
  const body = record.body
    .replace(/^[ \t]*This reverts commit [a-f\d]{7,64}\b(?:, reversing\s+changes made to [a-f\d]{7,64}\b)?[.,:]?[ \t]*/gimu, "")
    .replace(/^[ \t]*(?:co-authored-by|signed-off-by|pull-request):[^\n]*$/gimu, "").trim();
  const explicit = Number.isSafeInteger(named) && /\b(?:because|due to|to fix)\s+\S/iu.test(record.subject);
  const reason = hasRevertExplanation(body) ? body : explicit ? record.subject : "";
  return { record, original, reland, reason, pulls, reasonPulls };
}

function hasRevertExplanation(raw: string): boolean {
  const text = raw.replace(/<!--[\s\S]*?-->/gu, "").trim();
  if (!/[\p{L}\p{N}]/u.test(text) || trivialDiscussion(text)) return false;
  // The forge's generated “Reverts owner/repo#12” identifies a change, not a reason.
  const action = text.replace(/^(?:this\s+|(?:i|we)(?:['’]ll| will| have)\s+)?revert(?:s|ed|ing)?\b[.:\s]*/iu, "");
  if (action === text) return true;
  return !/^(?:(?:this|in|by|pr|pull request)\b\s*)*(?:(?:[\w.-]+\/[\w.-]+)?#\d+|https?:\/\/\S+|[a-f\d]{7,64})?[.!]*$/iu.test(action);
}

/** Only the PR which landed the revert can supply its own description and
 * pre-merge discussion. Earlier comments on the original PR must explicitly
 * mention a rollback and postdate the attempted change. All authors, dates,
 * private text, and source hashes go through the ordinary review checks. */
export async function revertReasonDiscussion(revert: RevertEvidence, related: ReadonlyMap<number, Record<string, unknown>>,
  read: ReviewRead, until: string) {
  for (const pull of revert.reasonPulls) {
    const pr = related.get(pull);
    if (!pr || pr.number !== undefined && pr.number !== pull) continue;
    const direct = object(pr.mergeCommit)?.oid === revert.record.id;
    const rows = discussions(pr);
    if (direct) rows.unshift(pr);
    const start = direct ? undefined : revert.original?.at ?? revert.record.at;
    const comments = await read.comments(rows, start, until);
    const evidence = comments.filter(({ at, raw }) => hasRevertExplanation(raw) &&
      (direct || at > revert.record.at || /\b(?:revert(?:s|ing|ed)?|roll(?:ing|ed)?\s*back)\b/iu.test(raw)));
    if (evidence.length) return read.discussion(evidence);
  }
}

/** Reread a bounded set of local evidence that is older than the incremental walk. */
export async function rereadRecentLocal(plan: HarvestPlan, tree: PinnedTree, source: "revert" | "doc" | "adr", point: HarvestPoint,
  signal?: AbortSignal): Promise<Candidate[]> {
  const reviewers = new Reviewers(), gaps = new Gaps();
  if (signal?.aborted) throw new Stopped();
  if (source !== "revert") {
    if (!tree.has(point.id)) return [];
    const text = await tree.read(point.id);
    return text ? documentCandidates(point, source, text, reviewers, gaps) : [];
  }
  if (!oid.test(point.id) || plan.inventory.revertLinks[point.id]?.reland ||
    await command(plan.checkout, "git", ["merge-base", "--is-ancestor", point.id, plan.defaultHead], undefined,
      1024, GIT_METADATA_MS, true, signal) === undefined) return [];
  const commit = await commitAt(plan.checkout, point.id, signal);
  if (!commit || !beforeRecentCutoff(commit.at, plan.until)) return [];
  const text = cleanText([commit.subject, commit.body.trim()].filter(Boolean).join("\n\n"), gaps, reviewers, 1600);
  const link = `https://${plan.source.host}/${plan.source.slug}/${plan.source.host === "gitlab.com" ? "-/" : ""}commit/${point.id}`;
  return text ? [newCandidate({ id: `git:revert:${point.id}`, kind: "revert", link,
    hash: sourceDigest(text), at: commit.at, text, recentMessage: text, nodeIds: [], reviewers: [],
    changedPaths: (await changedPaths(plan.checkout, commit, signal)).slice(0, 8) })] : [];
}

export async function localCandidates(plan: HarvestPlan, source: HarvestSource, point: HarvestPoint, tree: PinnedTree,
  reader: RegionReader, gaps: Gaps, reviewers: Reviewers, revert?: RevertEvidence, discussion?: {
    raw: string; reviewers: string[]; nodeIds: string[]; commentHashes: Record<string, string>;
  }): Promise<Candidate[]> {
  if (source === "adr" || source === "doc") {
    const changed = await tree.lastChanged(point.id);
    if (changed && changed > plan.until) return [];
    const body = changed ? await tree.read(point.id) : undefined;
    if (body === undefined) { gaps.messages.add("Some contributor documents were missing or exceeded the read limit."); return []; }
    return documentCandidates(point, source, body, reviewers, gaps);
  }
  if (source === "cause") {
    const record = await commitAt(plan.checkout, point.id, reader.signal);
    if (!record?.parent) return [];
    const raw = record.subject + (record.body.trim() ? "\n\n" + record.body.trim() : "");
    const text = cleanText(raw, gaps, reviewers);
    if (!text) return [];
    const paths = await changedPaths(plan.checkout, record, reader.signal);
    if (!paths.length) return [];
    const cause = plan.inventory.causeLinks?.[point.id];
    for (const path of [...new Set([...(cause?.paths ?? []), ...paths])]) {
      const code = await commitRegions(reader, path, record.parent, record.id, gaps);
      if (!code.before && !code.after) continue;
      const original = cause?.paths.includes(path) && cause.commit;
      return [newCandidate({ id: `git:cause:${point.id}`, kind: "cause-commit", link: `https://github.com/${plan.source.slug}/commit/${point.id}`,
        hash: sourceDigest(raw), at: point.at, path, text, nodeIds: [], reviewers: [], code, changedPaths: paths.slice(0, 12),
        ...(original ? { related: { cause: original, commits: [original] } } : {}) })];
    }
    gaps.messages.add("Some cause-naming commits had no readable production code region.");
    return [newCandidate({ id: `git:cause:${point.id}`, kind: "cause-commit", link: `https://github.com/${plan.source.slug}/commit/${point.id}`,
      hash: sourceDigest(raw), at: point.at, text, nodeIds: [], reviewers: [], changedPaths: paths.slice(0, 12) })];
  }
  if (source !== "revert" || !revert) return [];
  const { record, original, reland, reason, pulls } = revert;
  if (safeRaw(record.subject + "\n" + record.body) === undefined) { gaps.withheld(false); return []; }
  const raw = reason || discussion?.raw || record.subject;
  const text = cleanText(raw, gaps, reviewers);
  if (!text) return [];
  if (!reason && !discussion) gaps.messages.add("Some reverts had no recorded reason.");
  const paths = await changedPaths(plan.checkout, record, reader.signal);
  const path = paths[0];
  const code = path && record.parent ? await commitRegions(reader, path, record.parent, record.id, gaps) : undefined;
  const related: NonNullable<Candidate["related"]> = { pulls, commits: [original?.id, reland?.id].filter((id): id is string => !!id) };
  if (!pulls.length && path && original && validAt(original.at, plan.since, plan.until)
    && (await changedPaths(plan.checkout, original, reader.signal)).includes(path)) related.cause = original.id;
  if (original && reland) {
    const originalPaths = new Set(await changedPaths(plan.checkout, original, reader.signal));
    const shared = (await changedPaths(plan.checkout, reland, reader.signal)).filter(path => originalPaths.has(path));
    for (const path of shared) {
      const { before, after } = await commitRegions(reader, path, original.id, reland.id, gaps);
      if (before && after) { related.reland = { before, after }; break; }
    }
    if (!related.reland) gaps.messages.add("Some re-lands had no readable contrast on a common path.");
  }
  return [newCandidate({ id: `git:revert:${point.id}`, kind: "revert", link: `https://github.com/${plan.source.slug}/commit/${point.id}`, at: point.at,
    commitSubject: cleanText(record.subject, gaps, reviewers, 256),
    hash: sourceDigest(raw), text, related, path, code: code?.before || code?.after ? code : undefined, changedPaths: paths.slice(0, 12),
    ...(plan.recentDecisions ? { recentMessage: cleanText([record.subject, reason].filter(Boolean).join("\n\n"), gaps, reviewers, 1600) } : {}),
    ...(!reason && discussion
      ? { nodeIds: discussion.nodeIds, reviewers: discussion.reviewers, commentHashes: discussion.commentHashes }
      : { nodeIds: [], reviewers: [] }) })];
}
