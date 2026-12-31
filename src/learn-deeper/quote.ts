import spawn from "cross-spawn";
import { nativeBinary } from "../knowledge/check.js";
import { detectAgents } from "../model-runner/agents.js";
import type { RecordReader } from "../record/index.js";
import { recordLocation, type LocationOptions } from "../record/location.js";
import { weeklyRefreshPreference } from "../settings/values.js";
import { knownHotPaths } from "./coverage.js";
import { ForgeClient, hostToken, SourceError } from "./forge.js";
import { checkoutRef, PinnedTree, readRemote } from "./git.js";
import { planHarvest, previewHarvest } from "./harvest/index.js";
import { deferredHarvest, preferredFolders } from "./offer-plan.js";
import { hosts } from "./hosts.js";
import { savedCursor } from "./harvest/cursor.js";
import { Plan, reviewWindow, type LearningPlan } from "./plan.js";
import { procedureEstimate } from "./procedures.js";
import { selectReviewAccess } from "./review-read.js";
import type { Repository } from "./source.js";

export type DeepAgent = "claude-code" | "codex";
export type DeepAgentStatus = { id: DeepAgent; name: "Claude Code" | "Codex"; reason?: string };

/** These status subcommands check the account without submitting a model request. */
export async function deepAgentStatus(env: NodeJS.ProcessEnv): Promise<DeepAgentStatus[]> {
  const agents = detectAgents({ env, includeSessions: false });
  const ids = ["claude-code", "codex"] as const;
  return Promise.all(ids.map(async id => {
    const name = id === "codex" ? "Codex" : "Claude Code";
    const cli = agents.find(agent => agent.id === id)?.cli;
    if (!cli) return { id, name, reason: `Install the ${name} command-line tool.` };
    // API-key accounts are also supported. The value never leaves the process.
    if (id === "codex" ? env.OPENAI_API_KEY : env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return { id, name };
    const signedIn = await new Promise<boolean>(resolve => {
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), 4_000);
      const child = spawn(cli, id === "codex" ? ["login", "status"] : ["auth", "status"], {
        env, windowsHide: true, stdio: "ignore", signal: stop.signal,
      });
      child.once("error", () => { clearTimeout(timer); resolve(false); });
      child.once("close", code => { clearTimeout(timer); resolve(code === 0); });
    });
    return { id, name, ...(!signedIn && { reason: `Sign in to ${name}, then check again.` }) };
  }));
}

interface LearningQuoteOptions {
  root: string;
  projectId: string;
  location?: LocationOptions;
  agent: DeepAgent;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  window?: ReturnType<typeof reviewWindow>;
  weekly?: boolean;
}

export type LearningQuote =
  | { state: "no-review-remote" }
  | { state: "unavailable"; reason: string }
  | { state: "offered"; plan: LearningPlan; sources: LearningSource[]; consent: LearningConsent };

type LearningSource = { kind: "reviews" | "docs" | "fixes" | "issues" | "history"; count?: number };

export type LearningConsent = {
  checkout: string;
  head: string;
  branch?: string;
  detached?: true;
  remote: { name: string; host: Repository["host"]; slug: string };
  source: { host: Repository["host"]; slug: string; parent: boolean };
  since: string;
  until: string;
  refresh: boolean;
  partial: boolean;
  limits: string;
  cost: string;
};

export const AMBIGUOUS_REMOTE = "More than one GitHub or GitLab remote is configured. Keep origin or a single review remote.";
export const UNSUPPORTED_ORIGIN = "origin is configured, but it is not a GitHub or GitLab remote. MEX will not use a different remote in its place. Point origin at GitHub or GitLab, or remove origin to use a single review remote.";
export const STALE_LEARNING = "The checkout, branch, revision, remote, or source changed. Request a new quote and review it before starting.";

function forgeName(host?: Repository["host"]): "GitHub" | "GitLab" | "GitHub or GitLab" {
  return host === "gitlab.com" ? "GitLab" : host === "github.com" ? "GitHub" : "GitHub or GitLab";
}

export function quoteCost(agent: DeepAgent, partial: boolean, host?: Repository["host"]): string {
  const account = agent === "codex" ? "Codex" : "Claude Code";
  const plan = agent === "codex" ? "ChatGPT" : "Claude";
  return [
    `mex cannot tell whether this ${account} account is billed as a ${plan} subscription or by API usage.`,
    "Usage depends on how much history mex reads.",
    partial ? "Review history is counted after you start, so this cost is partial." : "",
    `The existing ${forgeName(host)} sign-in is reused; mex cannot see that sign-in's permissions.`,
    "mex does not bill you.",
  ].filter(Boolean).join(" ");
}

export function quoteLimits(reviewRead: boolean, refresh: boolean): string {
  const history = "History covers the last 18 months.";
  const reviews = reviewRead ? " GitHub reviews are read after you start." : "";
  const weekly = refresh ? " Weekly refresh stays on after this run." : " This run does not schedule a weekly refresh.";
  return history + reviews + weekly;
}

export function learningConfirm(host?: Repository["host"], weekly = true): string {
  return [
    "mex cannot tell whether this account is billed as a subscription or by API usage.",
    "Usage depends on how much history mex reads.",
    weekly ? "Weekly refresh stays on after this run unless it was turned off." : "This run does not schedule a weekly refresh.",
    `The existing ${forgeName(host)} sign-in is reused; mex cannot see that sign-in's permissions.`,
    "mex does not bill you.",
  ].join(" ");
}

export const LEARNING_CONFIRM = learningConfirm();

/** Prepare the same harvest plan the job accepts. GitHub reviews are read by the approved job. */
export async function prepareLearningQuote(reader: RecordReader, options: LearningQuoteOptions): Promise<LearningQuote> {
  const { root, projectId, agent, env } = options;
  const window = options.window ?? reviewWindow(new Date((options.now ?? Date.now)()));
  const remote = await readRemote(root);
  if (!remote.ok) return { state: "unavailable", reason: "Couldn’t read the Git remote. Check the folder and try again." };
  if (remote.ambiguous) return { state: "unavailable", reason: AMBIGUOUS_REMOTE };
  if (remote.unsupported) return { state: "unavailable", reason: UNSUPPORTED_ORIGIN };
  const repo = remote.repo;
  if (!repo || !remote.name) return { state: "no-review-remote" };
  if (!nativeBinary(env)) return { state: "unavailable", reason: "Reinstall MEX to restore the rule checker." };
  const current = await checkoutRef(root);
  const tree = current && await PinnedTree.open(root, current.head);
  if (!current || !tree) return { state: "unavailable", reason: "The current Git revision couldn't be read." };
  const client = new ForgeClient(repo, await hostToken(root, repo, env));
  try {
    const reviewRead = repo.host === "github.com";
    if (reviewRead && client.anonymous) throw new SourceError("login");
    const access = reviewRead ? await selectReviewAccess(client, window) : await hosts[repo.host].access(client);
    const issues = reader.setting(projectId, "learning.deep.issues") === "true";
    const procedures = reader.setting(projectId, "learning.procedures") === "true";
    const cursor = savedCursor(reader, projectId, access.source);
    const scan = await planHarvest({ checkout: root, head: current.head, source: access.source, agent, ...window, issues, recentDecisions: true, budget: "unlimited", remoteName: remote.name }, { tree }, cursor);
    const harvest = reviewRead
      ? deferredHarvest(scan)
      : await previewHarvest(scan, { tree, knownPaths: await knownHotPaths(tree, scan.inventory.hotPaths,
        recordLocation({ ...options.location, create: false }).home, projectId) }, cursor);
    if (!reviewRead && !procedures && !harvest.census?.triageBatches && !harvest.census?.docBatches) {
      return { state: "unavailable", reason: "Deep analysis found no past fixes or contributor docs it can read in this repo." };
    }
    const extra = procedures ? procedureEstimate(agent) : 0;
    const estimate = Math.max(1, harvest.estimate + extra);
    const refresh = options.weekly !== false && weeklyRefreshPreference(reader, projectId) === "on";
    const plan = Plan.parse({ checkout: root, head: current.head, origin: repo, source: access.source, visibility: access.visibility, agent,
      ...(current.branch ? { branch: current.branch } : { detached: true as const }), remoteName: remote.name,
      setup: "mixed", ...window, preferred: preferredFolders(projectId, root, options.location), pulls: [], docs: [], sessions: [], refresh,
      gaps: reviewRead ? [] : harvest.gaps.map(gap => gap.slice(0, 180)).slice(0, 12),
      estimate, ceiling: "unlimited", harvest, ...(reviewRead ? { reviewRead: true } : {}), ...(procedures ? { procedures: true } : {}) });
    const { local, pulls } = harvest.inventory;
    const sources: LearningSource[] = [
      ...(reviewRead ? [{ kind: "reviews" as const, count: pulls?.length }] : []),
      { kind: "docs", count: local.adr.length + local.doc.length },
      { kind: "fixes", count: local.revert.length + local.cause.length },
      ...(issues ? [{ kind: "issues" as const }] : []),
      { kind: "history" },
    ];
    const parent = "parent" in access && access.parent === true;
    const consent: LearningConsent = {
      checkout: root, head: current.head, ...(current.branch ? { branch: current.branch } : { detached: true as const }),
      remote: { name: remote.name, host: repo.host, slug: repo.slug },
      source: { host: access.source.host, slug: access.source.slug, parent },
      since: window.since, until: window.until, refresh, partial: reviewRead,
      limits: quoteLimits(reviewRead, refresh), cost: quoteCost(agent, reviewRead, repo.host),
    };
    return { state: "offered", plan, sources, consent };
  } finally { await client.close(); }
}
