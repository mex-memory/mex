import spawn from "cross-spawn";
import { nativeBinary } from "../knowledge/check.js";
import { detectAgents } from "../model-runner/agents.js";
import type { RecordReader } from "../record/index.js";
import { recordLocation, type LocationOptions } from "../record/location.js";
import { knownHotPaths } from "./coverage.js";
import { ForgeClient, hostToken, SourceError } from "./forge.js";
import { readRemote, PinnedTree, revision } from "./git.js";
import { planHarvest, previewHarvest } from "./harvest/index.js";
import { deferredHarvest, preferredFolders } from "./offer-plan.js";
import { hosts } from "./hosts.js";
import { savedCursor } from "./harvest/cursor.js";
import { Plan, quoteCeiling, reviewWindow, type LearningPlan } from "./plan.js";
import { procedureEstimate } from "./procedures.js";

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
}

export type LearningQuote =
  | { state: "no-review-remote" }
  | { state: "unavailable"; reason: string }
  | { state: "offered"; plan: LearningPlan; sources: LearningSource[] };

type LearningSource = { kind: "reviews" | "docs" | "fixes" | "issues" | "history"; count?: number };

/** Prepare the same harvest plan the job accepts. GitHub reviews are read by the approved job. */
export async function prepareLearningQuote(reader: RecordReader, options: LearningQuoteOptions): Promise<LearningQuote> {
  const { root, projectId, agent, env } = options;
  const window = options.window ?? reviewWindow(new Date((options.now ?? Date.now)()));
  const remote = await readRemote(root);
  if (!remote.ok) return { state: "unavailable", reason: "Couldn’t read the Git remote. Check the folder and try again." };
  const repo = remote.repo;
  if (!repo) return { state: "no-review-remote" };
  if (!nativeBinary(env)) return { state: "unavailable", reason: "Reinstall MEX to restore the rule checker." };
  const head = await revision(root);
  const tree = head && await PinnedTree.open(root, head);
  if (!head || !tree) return { state: "unavailable", reason: "The current Git revision couldn't be read." };
  const client = new ForgeClient(repo, await hostToken(root, repo, env));
  try {
    const reviewRead = repo.host === "github.com";
    if (reviewRead && client.anonymous) throw new SourceError("login");
    const access = await hosts[repo.host].access(client);
    const issues = reader.setting(projectId, "learning.deep.issues") === "true";
    const procedures = reader.setting(projectId, "learning.procedures") === "true";
    const cursor = savedCursor(reader, projectId, access.source);
    const scan = await planHarvest({ checkout: root, head, source: access.source, agent, ...window, issues, recentDecisions: true }, { tree }, cursor);
    const harvest = reviewRead
      ? deferredHarvest(scan)
      : await previewHarvest(scan, { tree, knownPaths: await knownHotPaths(tree, scan.inventory.hotPaths,
        recordLocation({ ...options.location, create: false }).home, projectId) }, cursor);
    if (!reviewRead && !procedures && !harvest.census?.triageBatches && !harvest.census?.docBatches) {
      return { state: "unavailable", reason: "Deep analysis found no past fixes or contributor docs it can read in this repo." };
    }
    const extra = procedures ? procedureEstimate(agent) : 0;
    const estimate = Math.max(1, harvest.estimate + extra);
    const ceiling = Math.max(1, harvest.ceiling + quoteCeiling(extra));
    const plan = Plan.parse({ checkout: root, head, origin: repo, source: access.source, visibility: access.visibility, agent,
      setup: "mixed", ...window, preferred: preferredFolders(projectId, root, options.location), pulls: [], docs: [], sessions: [], refresh: true,
      gaps: reviewRead ? [] : harvest.gaps.map(gap => gap.slice(0, 180)).slice(0, 12),
      estimate, ceiling, harvest, ...(reviewRead ? { reviewRead: true } : {}), ...(procedures ? { procedures: true } : {}) });
    const { local, pulls } = harvest.inventory;
    const sources: LearningSource[] = [
      ...(reviewRead ? [{ kind: "reviews" as const, count: pulls?.length }] : []),
      { kind: "docs", count: local.adr.length + local.doc.length },
      { kind: "fixes", count: local.revert.length + local.cause.length },
      ...(issues ? [{ kind: "issues" as const }] : []),
      { kind: "history" },
    ];
    return { state: "offered", plan, sources };
  } finally { await client.close(); }
}
