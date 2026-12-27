import type { Candidate } from "./harvest/types.js";
import type { Observation } from "./triage.js";

export interface DraftSupport {
  key: string;
  source: "review" | "docs" | "history";
  members: { candidate: Candidate }[];
  pulls: number[];
  reviewers: number;
  reviewerKeys: string[];
  support: number;
  commits: string[];
  observations: Observation[];
  earlier?: string;
  refused?: boolean;
}

export function localFix(candidate: Candidate | undefined): boolean {
  return !!candidate && (candidate.kind === "cause-commit" || candidate.kind === "revert")
    && !!candidate.related?.cause && !!candidate.code?.before && !!candidate.code.after;
}

// The git id is the fix or revert itself. Two fixes can share one code snapshot, so the
// snapshot commit must not collapse them. A rewritten observation id is a content hash:
// keep the snapshot commit then, and never store that hash as a git commit.
const namedCommit = /^(?:git:cause:|git:revert:)([a-f0-9]{40}|[a-f0-9]{64})$/u;

export function draftSupport(members: Candidate[], observations: Observation[], source: DraftSupport["source"], key: string): DraftSupport {
  const pulls = [...new Set(members.flatMap(candidate => candidate.pull === undefined ? [] : [candidate.pull]))];
  const commits = [...new Set(members.filter(candidate => candidate.kind === "revert" || candidate.kind === "cause-commit")
    .flatMap(candidate => namedCommit.exec(candidate.id)?.[1] ?? candidate.code?.after?.commit ?? []))];
  const reviewerKeys = [...new Set(members.flatMap(candidate => candidate.reviewers))];
  return { key, source, members: members.map(candidate => ({ candidate })), observations, pulls, commits,
    reviewers: reviewerKeys.length, reviewerKeys, support: pulls.length || commits.length };
}
