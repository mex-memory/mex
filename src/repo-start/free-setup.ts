import type { RecordWriter } from "../record/index.js";
import type { RecordLocation } from "../record/location.js";
import type { Place, PlaceGit } from "./place.js";
import type { Caller } from "./caller.js";
import type { FinishJob } from "./finish.js";
import type { SetupRun } from "./facts.js";
import type { RecipesFile } from "./recipes/index.js";
import type { RepositoryFileList } from "../knowledge/rule-files.js";
import { AGENT_SUPPORT_LATER, detectAgents, releaseAgent, type AgentId, type AgentStatus } from "../model-runner/agents.js";
import type { PluginAgent } from "../install/index.js";
import type { Agent } from "../install/settings.js";
import type { NativeAgent } from "../knowledge/agents-in-use.js";

export type SetupPlace = Extract<Place, { kind: "git" | "folder" }>;
export type SetupTarget = { projectId: string; root: string };

export const KILL_AT_VARIABLE = "MEX_REPO_START_KILL_AT";
export const KILL_POINTS = ["installed", "registered", "hidden", "queued", "free-step", "facts", "waiting"] as const;
export type KillPoint = typeof KILL_POINTS[number];

export function killAt(point: KillPoint, env: NodeJS.ProcessEnv): void {
  if (env[KILL_AT_VARIABLE] === point) process.kill(process.pid, "SIGKILL");
}

const MEMORY_NAMES = { "claude-code": "Claude Code", codex: "Codex" } as const;
export function list(names: string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
export function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split(/\r?\n/u)[0]!.slice(0, 200);
}

/** The Agents row when hook install fails. A lock held by another setup is said in plain words. */
export function agentInstallNote(error: unknown): string {
  const detail = message(error);
  if (/^Artifact lock \S+ is held by live process \d+\.$/u.test(detail)) {
    return "Agents: another MEX is still setting up this repo. Wait for it to finish, then run `mex` again.";
  }
  return `Agents: hooks weren't installed · ${detail} (\`mex install\` shows the details).`;
}

export interface HookSummary {
  note?: string; notices: string[]; details?: string[]; agents?: Array<Agent | PluginAgent>; names?: string[];
  installedAgents?: AgentId[];
  /** The hooks are the Node fallback, which only fails open: nothing reaches an agent. */
  off?: boolean;
  /** The native hook was slow to start. That is not a reason to reinstall. */
  slow?: boolean;
  /** No supported agent's command-line tool is installed. */
  absent?: boolean;
}
export function agentHookLines(statuses: readonly Pick<AgentStatus, "id" | "name" | "installed" | "hooks">[], hooked: readonly string[], env = process.env): string[] {
  const later: string[] = [], install: string[] = [];
  for (const status of statuses) {
    if (!status.installed || hooked.includes(status.id)) continue;
    if (!releaseAgent(status.id, env) || status.hooks === "none") later.push(status.name);
    else install.push(`${status.name} found · run mex install to add hooks`);
  }
  return [...(later.length ? [`${list(later)} ${AGENT_SUPPORT_LATER}`] : []), ...install];
}

export async function installHooks(env: NodeJS.ProcessEnv, options: { home?: string; root?: string; strict?: boolean } = {}): Promise<HookSummary> {
  const delay = Number(env.MEX_TEST_HOOK_DELAY_MS);
  if (Number.isFinite(delay) && delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  let installedAgents: AgentId[] | undefined;
  try {
    const detected = detectAgents({ env, includeSessions: false });
    installedAgents = detected.filter(agent => agent.installed && releaseAgent(agent.id, env)).map(agent => agent.id);
    const { installAgents, AGENT_NAMES } = await import("../install/index.js");
    // A settings folder is enough for hooks: the VS Code extension and the desktop apps read the same
    // settings and have no command on PATH. Only deep analysis needs the command-line tool, and it says so.
    const withHooks = detected.filter(agent => agent.installed && agent.hooks === "supported");
    const result = await installAgents({
      env, home: options.home, cwd: options.root, available: id => withHooks.some(agent => agent.id === id),
      ...(env.MEX_TEST_CLI_ENTRY ? { entry: env.MEX_TEST_CLI_ENTRY } : {}),
    });
    const details = agentHookLines(detected, result.agents, env);
    if (!result.agents.length) return { note: "Agents: no supported agent found. Open Claude Code or Codex, then run mex.", notices: result.notices, details, absent: true, installedAgents };
    const where = result.agents.map(agent => AGENT_NAMES[agent]);
    const slow = result.runnerProblem === "timeout";
    const off = result.runner === "node" && !slow;
    return {
      agents: result.agents, names: where, off, slow, details, installedAgents,
      // Said on every run while it lasts: the person can't see it any other way.
      note: slow ? `Agents: ${list(where)} · MEX's hook is still starting. Run mex again in a moment.`
        : off ? `Agents: ${list(where)} · MEX's native hook is missing, so nothing reaches them yet.`
          : `Agents: ${list(where)} · hooks installed in your user settings`,
      // The trust and timing notices matter when hooks first change; repeat runs stay quiet.
      notices: result.notices.filter(notice => notice.startsWith("Review ")
        || result.changes.length > 0 && !/native hook is missing|still starting/u.test(notice)),
    };
  } catch (error) {
    if (options.strict) throw error;
    return { note: agentInstallNote(error), notices: [], installedAgents };
  }
}

interface NotesFound { count: number; agents: string[]; }
export async function readAgentMemory(root: string, home?: string, strict = false): Promise<NotesFound | undefined> {
  try {
    const { refreshHints, hintStatus } = await import("../knowledge/hints.js");
    const refreshed = refreshHints({ projectPath: root, home });
    const agents = (Object.keys(MEMORY_NAMES) as Array<keyof typeof MEMORY_NAMES>)
      .filter(agent => refreshed.agents[agent] !== undefined && refreshed.agents[agent] !== "missing")
      .map(agent => MEMORY_NAMES[agent]);
    return { count: hintStatus({ projectPath: root, home }).active, agents };
  } catch (error) { if (strict) throw error; return undefined; }
}

/** Read recipes and save recipes.json; a failure leaves the line out rather than stopping the screen. */
export async function readRecipes(root: string, projectId: string, env: NodeJS.ProcessEnv, home?: string, strict = false) {
  try {
    const [{ scanRecipes }, { nativeBinary }, { recordLocation }, { writeFactFile }, { disabledWorkflows }] = await Promise.all([
      import("./recipes/index.js"), import("../knowledge/check.js"), import("../record/location.js"), import("./facts.js"), import("../learn-deeper/workflows.js"),
    ]);
    const location = recordLocation({ home });
    const file = scanRecipes({ root, binary: nativeBinary(env), projectId, recordDirectory: location.directory, disabledWorkflows: await disabledWorkflows(root, projectId) });
    writeFactFile(location, projectId, "recipes.json", file);
    return file;
  } catch (error) { if (strict) throw error; return undefined; }
}

export async function legacySetupPending(place: SetupPlace): Promise<boolean> {
  if (place.kind !== "git" || !(await import("../upgrade/marker.js")).legacyPending(place.root)) return false;
  const { completedUpgrade } = await import("../upgrade/run.js");
  return !await Promise.resolve().then(() => completedUpgrade({ projectPath: place.root })).catch(() => undefined);
}

export async function registerSetup(writer: RecordWriter, place: SetupPlace, git?: PlaceGit) {
  if (place.kind === "folder") return (await import("./folder.js")).turnOnFolder(writer, place.root);
  const { turnOnRepository } = await import("./turn-on.js");
  return turnOnRepository(writer, place.root, git, { top: place.root, shallow: place.shallow, commonDir: place.commonDir });
}

export async function protectSetup(writer: RecordWriter, place: SetupPlace, target: SetupTarget): Promise<boolean> {
  if (place.kind === "folder") {
    const { writeFolderMarker } = await import("./folder.js");
    writeFolderMarker(writer, target.root, target.projectId);
    return false;
  }
  const { ensureExcludeBlock, REPO_START_BLOCK, REPO_START_LINES } = await import("./exclude.js");
  ensureExcludeBlock(writer, place.excludeFile, REPO_START_BLOCK, REPO_START_LINES);
  return true;
}

export async function prepareSetupQueue() {
  await import("../record/job-kinds.js");
  const [{ queueIndexBuild }, { queueGraphBuild }, { jobKind }, { queueJob }] = await Promise.all([
    import("../file-index/command.js"), import("../graph/queue.js"), import("../record/jobs.js"), import("../record/background.js"),
  ]);
  return (writer: RecordWriter, place: SetupPlace, { projectId, root }: SetupTarget, queue = queueJob,
    setup?: import("../file-index/job.js").IndexJobParams["setup"]): FinishJob[] => {
    const jobs: FinishJob[] = [{ id: queueIndexBuild(writer, projectId, root, false, queue, setup, !setup), kind: "file-index" }];
    // Layer rules can read the imports once the file index is ready.
    if (place.kind === "git" && !place.shallow) {
      jobs.push({ id: queue(writer, { kind: "code-facts", projectId, manual: true, params: { checkout: root, ...(setup ? { setupRun: setup.runId } : {}) } }).job.id, kind: "code-facts" });
    }
    if (jobKind("graph-build")) jobs.push({ id: queueGraphBuild(writer, projectId, root, queue, setup?.runId), kind: "graph-build", smallOnly: true });
    return jobs;
  };
}

export async function saveSetupCommands(recipes: RecipesFile, root: string, env: NodeJS.ProcessEnv, home?: string) {
  const { saveSetupRecipes } = await import("./recipe-entries.js");
  return saveSetupRecipes(recipes, { projectPath: root, env, home });
}

export async function scanSetupRules(root: string, listing?: Promise<RepositoryFileList>, home?: string) {
  const { refreshRuleFiles } = await import("../knowledge/rule-cache.js");
  return refreshRuleFiles({ projectPath: root, home }, new Date(), await listing);
}

export function countRuleConflicts(cache: Awaited<ReturnType<typeof scanSetupRules>>, resolved: readonly string[]): number {
  return cache.review.filter(item => item.kind === "conflict" && !resolved.includes([...item.paths, item.heading].join("\n"))).length;
}

export async function recordSetupRefresh(directory: string, root: string) {
  (await import("./refresh.js")).stampSetupRefresh(directory, root);
}

export function setupFound(recipes: RecipesFile | undefined, rules: { files: number; conflicts: number } | undefined, memory: NotesFound | undefined): SetupRun["found"] {
  return {
    packages: new Set(recipes?.recipes.map(recipe => recipe.package) ?? []).size, recipes: recipes?.recipes.length ?? 0,
    rule_files: rules?.files ?? 0, rule_conflicts: rules?.conflicts ?? 0, hints: memory?.count ?? 0,
  };
}

export function setupCommandsSaved(saved: Awaited<ReturnType<typeof saveSetupCommands>> | undefined): boolean {
  return !!saved && saved.saved > 0 && saved.saved === saved.selected && !saved.incomplete;
}

export async function saveSetupFacts(location: RecordLocation, place: SetupPlace, target: SetupTarget,
  run: { caller: Caller; ms: number; when: string; commandsSaved: boolean; hidden: boolean; found: SetupRun["found"] }) {
  const { writeFactFile } = await import("./facts.js");
  writeFactFile(location, target.projectId, "setup.json", {
    version: 1, last_run: run.when, checkout: target.root, ms: run.ms, caller: run.caller,
    commands_saved: run.commandsSaved, found: run.found,
    exclude: { file: place.kind === "git" ? place.excludeFile : null, block: run.hidden },
  } satisfies SetupRun);
}

export async function saveSkippedCodeFacts(location: RecordLocation, place: SetupPlace, projectId: string) {
  if (place.kind === "git" && !place.shallow) return;
  const [{ skippedFacts }, { writeFactFile }] = await Promise.all([import("./history/job.js"), import("./facts.js")]);
  writeFactFile(location, projectId, "code-facts.json", skippedFacts(place.kind === "git" ? "shallow clone" : "no git"));
}

export async function rebuildSetupRules(root: string, env: NodeJS.ProcessEnv, hooks: HookSummary, listed?: readonly string[], home?: string) {
  const [{ rebuildNative }, { NATIVE_AGENTS }] = await Promise.all([import("../knowledge/native.js"), import("../knowledge/agents-in-use.js")]);
  const agents = hooks.agents?.filter((agent): agent is NativeAgent => (NATIVE_AGENTS as readonly string[]).includes(agent));
  return rebuildNative({ projectPath: root, env, home }, { agents, setupDefaults: { installedAgents: hooks.installedAgents, listed } });
}

export async function queueDeferredSetupRules(root: string, home?: string) {
  const { queueNativeRebuild } = await import("../knowledge/native-queue.js");
  if (!queueNativeRebuild(root, { manual: true }, { home })) throw new Error("rebuild was not queued");
}
