import type { LearningPlan } from "../plan.js";
import type { ForgeClient } from "../forge.js";
import type { PinnedTree } from "../git.js";
import type { Repository, SourceWindow } from "../source.js";
import type { Census, CensusQuote } from "./estimate.js";
import type { RecentPull, RecentPullRef } from "../recent-decisions.js";

export type CandidateKind = "review-thread" | "conversation" | "review-summary" | "pr-text" | "closed-pr" | "revert" | "cause-commit" | "adr" | "doc" | "issue";
export type DiscussionRole = "maintainer" | "maintainer (PR author)" | "PR author" | "other user";
export interface DiscussionLine {
  id: string;
  role: DiscussionRole;
  writeVerified?: true;
  at: string;
  text: string;
  path?: string;
  hunk?: string;
  link?: string;
  reviewer?: string;
  hash?: string;
}
export interface Region { path: string; commit: string; start: number; end: number; text: string; hash: string; }
export interface Candidate {
  id: string;
  kind: CandidateKind;
  link: string;
  hash: string;
  nodeIds: string[];
  at: string;
  pull?: number;
  title?: string;
  /** For reverts whose text is the recorded reason, not the commit message. */
  commitSubject?: string;
  path?: string;
  text: string;
  prText?: string;
  code?: { before?: Region; after?: Region; head?: Region; anchor?: string };
  related?: { pulls?: number[]; commits?: string[]; cause?: string; reland?: { before: Region; after: Region } };
  reviewers: string[];
  weights: { actedOn: boolean; familiar: boolean; guidelineLink: boolean; generalising: boolean; smallPr: boolean; hotUnknown: boolean };
  signal: "strong" | "weak";
  /** Metadata needed for narrow scope, verbatim quotes, and per-node verification. */
  changedPaths?: string[];
  /** The forge may report a total beyond the paths it returned. */
  changedFileCount?: number;
  document?: { headings: string[]; consumerUsage: boolean };
  commentHashes?: Record<string, string>;
  prState?: "merged" | "closed";
  recentMessage?: string;
  /** Citeable lines in this candidate and context that cannot be cited. */
  lines?: DiscussionLine[];
  context?: DiscussionLine[];
}

export type HarvestSource = "merged" | "closed" | "revert" | "cause" | "adr" | "doc" | "issue";
export type ForgeSource = Extract<HarvestSource, "merged" | "closed" | "issue">;
export interface HarvestPoint { id: string; at: string; }
export interface SourceRead { oldest: HarvestPoint; newest: HarvestPoint; }
export interface SearchPage { window: SourceWindow; after?: string; }
export interface HarvestLane {
  source: HarvestSource;
  remaining: SearchPage[];
  ready: HarvestPoint[];
}
export interface HarvestScan {
  window: SourceWindow;
  head: string;
  lanes: HarvestLane[];
  next: number;
  partial: { source: HarvestSource; point: HarvestPoint; emitted: string[] }[];
  boundary: Partial<Record<HarvestSource, HarvestPoint>>;
  completed: Partial<Record<HarvestSource, number>>;
  totals: Partial<Record<ForgeSource, number>>;
  /** Of `completed`: pull requests skipped before the full read, and of those, the ones a bot opened. */
  skipped?: Partial<Record<ForgeSource, number>>;
  bots?: Partial<Record<ForgeSource, number>>;
}
export interface HarvestCursor {
  repository?: Repository;
  sources: Partial<Record<HarvestSource, SourceRead>>;
  backfill?: HarvestScan;
  weekly?: HarvestScan;
  /** Review text lives only in the offer and the run's disposable settings. */
  recentPulls?: RecentPull[];
  recentRefs?: RecentPullRef[];
  recentLocal?: Array<{ source: "revert" | "doc" | "adr"; point: HarvestPoint }>;
  /** `access`: who may push, by hashed login. Null means the permission lookup was unavailable. */
  run?: { id: string; evidence: HarvestEvidenceSize; requests: number; access?: Record<string, boolean | null> };
  /** Hashed reviewer/path-or-package pairs and the dates of their two earliest observed PRs. */
  familiarity?: Record<string, Array<{ pull: number; at: string }>>;
}
export type CandidateCounts = Partial<Record<CandidateKind, number>>;
/** Aggregates for resuming the spend projection without retaining source text. */
export interface HarvestEvidenceSize {
  candidates: number;
  triageTokens: number;
  writerTokens: number;
  largestWriterTokens: number;
}
export interface HarvestBatch {
  candidates: Candidate[]; cursor: HarvestCursor; gaps: string[]; done: boolean;
  /** Increment of the allowance quote, or the raw evidence projection for an unlimited walk. */
  spentEstimate: number;
  /** Pull request descriptions read, with and without a Decisions section. */
  descriptions: { decisions: number; plain: number };
}
/** References into the saved GitHub rows, in the same groups the census read. */
export type ReviewFillGroup = Array<{ point: HarvestPoint; threads: Array<{
  id: string; comments: string[]; locate?: "kept" | "read";
}> }>;
export type ReviewFillEvidence = {
  code?: Candidate["code"]; actedOn: boolean; familiar: boolean; hotUnknown: boolean;
};
/** A serializable choice. Saved numeric plans retain their original allowance. */
export type HarvestBudget = number | "unlimited";
export interface HarvestOptions extends SourceWindow {
  recentDecisions?: true;
  checkout: string;
  head: string;
  source: Repository;
  agent: LearningPlan["agent"];
  mode?: "backfill" | "weekly";
  budget?: HarvestBudget;
  /** An explicit caller limit, if any. Normal reads follow the forge's own paging and retry signals. */
  requestBudget?: HarvestBudget;
  issues?: boolean;
  /** Pinned upstream default branch when it differs from the checkout's HEAD. */
  defaultHead?: string;
  /**
   * Selected git remote name. Harvest reads `refs/remotes/<name>/HEAD`, including names with slashes.
   * Legacy callers omit this and keep `origin`.
   */
  remoteName?: string;
}
export interface HarvestPlan extends Omit<HarvestOptions, "mode" | "budget" | "requestBudget" | "defaultHead" | "remoteName"> {
  id: string;
  mode: "backfill" | "weekly";
  budget: HarvestBudget;
  requestBudget: HarvestBudget;
  defaultHead: string;
  estimate: number;
  ceiling: number;
  census?: Census;
  inventory: {
    bands: Array<SourceWindow & { source: ForgeSource; count: number }>;
    pulls?: Array<{ source: "merged" | "closed"; point: HarvestPoint }>;
    local: Record<"revert" | "cause" | "adr" | "doc", HarvestPoint[]>;
    hotPaths: string[];
    causeLinks?: Record<string, { commit: string; paths: string[] }>;
    revertLinks: Record<string, { original?: string; reland?: string; pull?: number }>;
  };
  gaps: string[];
}
export interface HarvestDeps {
  client?: Pick<ForgeClient, "repo" | "anonymous" | "graphql" | "get">;
  reviewItems?: NonNullable<HarvestPlan["inventory"]["pulls"]>;
  recentHeaders?: readonly RecentPull[];
  savedChange?: (key: string) => Record<string, unknown> | null | undefined;
  /** Reuse a tree already opened by setup or by the worker. */
  tree?: PinnedTree;
  knownPaths?: ReadonlySet<string>;
  /** Verified team membership keyed by lower-case login. CODEOWNERS alone cannot establish it. */
  teams?: ReadonlyMap<string, readonly string[]>;
  /** Skip code locations and reviewer familiarity for the GitHub offer and weekly planning. */
  censusOnly?: boolean;
  /** Keep the census's review work for a worker that can open the same saved rows. */
  reviewFill?: ReviewFillGroup[];
  /** The offer already finished this walk. Keep the cursor, and do not fetch another group. */
  quoteDone?: boolean;
  /**
   * Candidates already accepted in this walk. The stop prices these plus the next ones.
   * The pipeline passes the saved set so a resumed batch still prices the whole run.
   */
  included?: readonly Candidate[];
  /**
   * Quote already priced for `included`. Probes price only the candidates they add.
   * The preview holds one for the whole walk; a batch without one prices its own included set.
   */
  quote?: CensusQuote;
  /** Authenticated preview: independent pages share a pace and a cache. The job's own batches do not. */
  pace?: { run<T>(task: () => Promise<T>, signal?: AbortSignal, heavy?: boolean): Promise<T> };
  requestCache?: Map<string, Promise<Record<string, unknown>>>;
  /**
   * Preview only. One large change query fills this, and later groups of the same walk read it.
   * The job leaves it unset, so each checkpoint still queries its own four pull requests.
   * `width` is how many pull requests the next preview query asks for.
   */
  changeRows?: { rows: Map<string, Record<string, unknown> | null>; flights: Map<string, Promise<void>>; width?: number };
  /** Skip or close during preparation. */
  signal?: AbortSignal;
  /**
   * How many pull requests of this walk have been read, once the total is known. `total` leaves out the ones skipped
   * so far; `bots` is how many of those a bot opened.
   */
  onProgress?: (progress: { done: number; total: number; bots?: number; reading?: "reviews" | "past fixes" | "docs" }) => void;
}
