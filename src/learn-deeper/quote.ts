import { nativeBinary } from "../knowledge/check.js";
import { detectAgents, runnableAgents } from "../model-runner/agents.js";
import type { RecordReader } from "../record/index.js";
import type { LocationOptions } from "../record/location.js";
import { ForgeClient, hostToken, SourceError } from "./forge.js";
import { origin, PinnedTree, revision } from "./git.js";
import { DEFAULT_HARVEST_BUDGET, planHarvest, previewHarvest } from "./harvest/index.js";
import { emptyCensus } from "./harvest/estimate.js";
import { hosts } from "./hosts.js";
import { savedCursor } from "./pipeline.js";
import { estimateMinutes, Plan, quoteCeiling, reviewWindow, type LearningPlan } from "./plan.js";
import { procedureEstimate } from "./procedures.js";

interface LearningQuoteOptions {
  root: string;
  projectId: string;
  location?: LocationOptions;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  window?: ReturnType<typeof reviewWindow>;
}

export type LearningQuote =
  | { state: "no-review-remote" }
  | { state: "unavailable"; reason: string }
  | { state: "offered"; plan: LearningPlan; minutes: number };

/** Prepare the same harvest plan the job accepts. GitHub reviews are read by the approved job. */
export async function prepareLearningQuote(reader: RecordReader, options: LearningQuoteOptions): Promise<LearningQuote> {
  const { root, projectId, location, env } = options;
  const window = options.window ?? reviewWindow(new Date((options.now ?? Date.now)()));
  const repo = await origin(root);
  if (!repo) return { state: "no-review-remote" };
  const available = runnableAgents(detectAgents({ env, location }))
    .filter(status => status.id === "claude-code" || status.id === "codex");
  const selected = reader.setting(projectId, "learning.agent") ?? reader.setting("global", "learning.agent");
  const agent = (available.find(status => status.id === selected) ?? available[0])?.id;
  if (!agent) return { state: "unavailable", reason: "Claude Code or Codex is needed on PATH. Then run `mex learn`." };
  if (!nativeBinary(env)) return { state: "unavailable", reason: "MEX's native checker isn't installed, so learned rules can't be checked. Reinstall MEX, then run `mex learn`." };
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
    const cursor = savedCursor(reader, projectId);
    const scan = await planHarvest({ checkout: root, head, source: access.source, agent, ...window, issues }, { tree }, cursor);
    const harvest = reviewRead
      ? { ...scan, census: emptyCensus(), estimate: DEFAULT_HARVEST_BUDGET, ceiling: quoteCeiling(DEFAULT_HARVEST_BUDGET) }
      : await previewHarvest(scan, { tree }, cursor);
    if (!reviewRead && !procedures && !harvest.census?.triageBatches && !harvest.census?.docBatches) {
      return { state: "unavailable", reason: "Learn deeper found no eligible past fixes or docs in its source window." };
    }
    const extra = procedures ? procedureEstimate(agent) : 0;
    const estimate = Math.max(1, harvest.estimate + extra);
    const ceiling = Math.max(1, harvest.ceiling + quoteCeiling(extra));
    const plan = Plan.parse({ checkout: root, head, origin: repo, source: access.source, visibility: access.visibility, agent,
      setup: "mixed", ...window, preferred: [], pulls: [], docs: [], sessions: [], refresh: true,
      gaps: reviewRead ? [] : harvest.gaps.map(gap => gap.slice(0, 180)).slice(0, 12),
      estimate, ceiling, harvest, ...(reviewRead ? { reviewRead: true } : {}), ...(procedures ? { procedures: true } : {}) });
    return { state: "offered", plan, minutes: estimateMinutes(estimate) };
  } finally { await client.close(); }
}
