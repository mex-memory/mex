import { checkoutOn } from "../controls/index.js";
import { runGit } from "../git-run.js";
import { refreshKnowledgeChecks } from "../knowledge/refresh-checks.js";
import { clearByMs } from "../record/wait-hold.js";
import { recordBusy } from "../record/writer-wait.js";
import { enqueueJobIn, inJobTransaction, JobPermanentError, registerJobKind, plainCause, type BatchContext, type BatchResult } from "../record/jobs.js";
import {
  countRuleConflicts, installHooks, killAt, legacySetupPending, prepareSetupQueue, protectSetup, queueDeferredSetupRules,
  readAgentMemory, readRecipes, rebuildSetupRules, recordSetupRefresh, registerSetup, saveSetupCommands, saveSetupFacts,
  saveSkippedCodeFacts, scanSetupRules, setupCommandsSaved, setupFound, type HookSummary, type SetupPlace,
} from "./free-setup.js";
import {
  BUSY_FAILED, BUSY_RETRYING, DISK_FULL, FIRST_SETUP_STEP, REPO_SETUP, jobActive, saveSetupCheckpointIn, setupCheckpoint, setupChildren, setupParams,
  type SetupCheckpoint, type SetupJobParams,
} from "./setup-job-state.js";
import { setupDiskFull } from "./setup-errors.js";
import { setupPlace } from "./setup-path.js";

type Context = BatchContext<SetupJobParams, SetupCheckpoint>;
type Result = BatchResult<SetupCheckpoint>;
const HOOK_LOCK = /^Artifact lock \S+ is held by live process \d+\.$/u;

function gitPosition(place: SetupPlace): string | undefined {
  if (place.kind !== "git") return;
  // Include the ref: switching between two branches at the same commit can
  // also change the code facts' branch and its planned history.
  const head = runGit({ args: ["-C", place.root, "rev-parse", "--verify", "HEAD"], mode: "once", timeoutMs: 1500 });
  if (head.kind !== "ok" && head.kind !== "exit") return;
  const branch = runGit({ args: ["-C", place.root, "symbolic-ref", "-q", "HEAD"], mode: "once", timeoutMs: 1500 });
  return `${head.kind === "ok" ? head.stdout.trim() : "unborn"} ${branch.kind === "ok" ? branch.stdout.trim() : ""}`;
}

async function checkHooks({ writer, job, params }: Context): Promise<{ hooks: HookSummary; hooksAt: string }> {
  const hooksAt = new Date().toISOString();
  if (!params.install) return { hooks: { notices: [] }, hooksAt };
  // Jobs picked in the same group can use the machine check that already
  // finished after they were queued. Later adds check and repair again.
  const prior = writer.db.prepare(`SELECT checkpoint FROM jobs WHERE kind=? AND id!=?
    AND json_extract(params,'$.install')=1 AND json_extract(checkpoint,'$.hooksAt')>=?
    ORDER BY json_extract(checkpoint,'$.hooksAt') DESC LIMIT 1`).get(REPO_SETUP, job.id, job.created_at);
  const saved = prior?.checkpoint ? JSON.parse(String(prior.checkpoint)) as SetupCheckpoint : undefined;
  if (saved?.hooks && saved.hooksAt) return { hooks: saved.hooks, hooksAt: saved.hooksAt };
  const hooks = await installHooks(process.env, { home: writer.location.home, root: params.path, strict: true });
  return { hooks, hooksAt };
}

async function batch(context: Context, current: SetupCheckpoint): Promise<Result> {
  const { writer, job, params } = context;
  const place = setupPlace(params.path, !params.git);
  if (typeof place === "string") throw new JobPermanentError(place);
  if (place.root !== params.path || (place.kind === "git") !== params.git) {
    throw new JobPermanentError("This folder changed. Add the repo again from its current location.");
  }
  const { location } = writer;
  const home = location.home;
  const env = process.env;

  switch (current.next) {
    case "hooks": {
      if (await legacySetupPending(place)) throw new JobPermanentError("This repo uses an older MEX setup. Run mex upgrade in the terminal first.");
      const hooks = await checkHooks(context);
      killAt("installed", env);
      return { checkpoint: { ...current, ...hooks, next: "register" }, summary: "Checked your agents" };
    }
    case "register": {
      const registered = await registerSetup(writer, place);
      if (!checkoutOn(registered.checkout)) throw new JobPermanentError("MEX is off here. Run mex on to turn it back on.");
      killAt("registered", env);
      return { checkpoint: { ...current, repoId: registered.projectId, next: "protect" }, summary: "Registered the repo" };
    }
  }

  if (!current.repoId) throw new Error("MEX couldn't find the setup's repo.");
  const target = { root: params.path, projectId: current.repoId };
  const head = gitPosition(place);
  // Read a moving repo again only once. The normal refresh picks up later commits,
  // so someone committing all the time can't keep setup from finishing.
  if (!current.changed && current.head !== undefined && head !== undefined && current.head !== head) {
    if (current.next === "children" && setupChildren(writer, current).some(jobActive)) {
      return { checkpoint: current, wait: "Finishing the earlier file reads", hold: "soon", until: Date.now() + 500 };
    }
    return { checkpoint: { ...current, changed: true, next: "register", head: undefined, jobs: undefined, found: undefined }, summary: "The repo changed. Reading changed files again." };
  }

  switch (current.next) {
    case "protect": {
      const hidden = await protectSetup(writer, place, target);
      killAt("hidden", env);
      return { checkpoint: { ...current, hidden, next: "queue" }, summary: "Kept MEX files out of Git" };
    }
    case "queue": {
      const queue = await prepareSetupQueue();
      // Record the child IDs in the same transaction as their inserts. Even a
      // kill after commit can't queue another copy of a child that finished.
      const checkpoint = inJobTransaction(writer.db, () => {
        const jobs = queue(writer, place, target, enqueueJobIn, { runId: job.id, skip: params.skip ?? [] });
        const next: SetupCheckpoint = { ...current, head, jobs, next: "read" };
        saveSetupCheckpointIn(writer, job.id, job.owner, next);
        return next;
      });
      killAt("queued", env);
      return { checkpoint, summary: "Queued the file index, code facts and code map" };
    }
    case "read": {
      const [{ listRepositoryFilesAsync }, { settledRuleConflicts }] = await Promise.all([
        import("../knowledge/rule-files.js"), import("./questions/answers.js"),
      ]);
      const listing = listRepositoryFilesAsync(target.root);
      const recipes = await readRecipes(target.root, target.projectId, env, home, true);
      const commands = recipes && await saveSetupCommands(recipes, target.root, env, home);
      const rules = await scanSetupRules(target.root, listing, home);
      const memory = current.hooks?.absent ? undefined : await readAgentMemory(target.root, home, true);
      const conflicts = countRuleConflicts(rules, settledRuleConflicts(location, target.projectId));
      const found = setupFound(recipes, { files: rules.files.length, conflicts }, memory);
      const commandsSaved = setupCommandsSaved(commands);
      killAt("free-step", env);
      return { checkpoint: { ...current, next: "finish", commandsSaved, found, ruleFiles: rules.files.slice(0, 3).map(file => file.path), finishedAt: new Date().toISOString(), gaps: commands?.incomplete ? "Some commands couldn't be saved." : rules.note }, summary: "Read commands and rules" };
    }
    case "finish": {
      const { listRepositoryFilesAsync } = await import("../knowledge/rule-files.js");
      const { files } = await listRepositoryFilesAsync(target.root);
      const rebuilt = await rebuildSetupRules(target.root, env, current.hooks ?? { notices: [] }, files, home);
      if (rebuilt.deferred) await queueDeferredSetupRules(target.root, home);
      await recordSetupRefresh(location.directory, target.root);
      const when = current.finishedAt ?? job.updated_at;
      await saveSkippedCodeFacts(location, place, target.projectId);
      await saveSetupFacts(location, place, target, {
        caller: params.caller, when, ms: Math.max(0, Date.parse(when) - Date.parse(job.created_at)),
        commandsSaved: !!current.commandsSaved, hidden: !!current.hidden, found: current.found!,
      });
      killAt("facts", env);
      return { checkpoint: { ...current, finishedAt: when, next: "children" }, summary: "Saved setup and updated your agents' rule files" };
    }
    case "children": {
      killAt("waiting", env);
      const children = setupChildren(writer, current);
      if (children.some(jobActive)) {
        const wait = { checkpoint: current, wait: "Finishing the repo’s free setup", hold: "soon" as const, until: Date.now() + 500 };
        return wait;
      }
      await refreshKnowledgeChecks(writer, target.projectId, target.root, context.signal);
      const gaps = !!current.gaps || current.hooks?.off || current.hooks?.slow || (params.skip?.length ?? 0) > 0 || children.some(child => child.state !== "done");
      return { checkpoint: current, done: true, gaps, summary: "Finished free setup" };
    }
  }
}

registerJobKind<SetupJobParams, SetupCheckpoint>({
  name: REPO_SETUP,
  label: "Repo setup",
  scope: "machine",
  sideEffects: "idempotent",
  joins(open, params) { return setupParams(open).path === params.path; },
  ready(job, writer) {
    if (job.reason === "Finishing the repo’s free setup" || job.reason === "Finishing the earlier file reads") {
      const children = setupChildren(writer, setupCheckpoint(job));
      return !children.some(jobActive);
    }
    return Date.now() >= (clearByMs(setupCheckpoint(job)) ?? Date.parse(job.updated_at));
  },
  async runBatch(context) {
    const checkpoint = context.checkpoint ?? FIRST_SETUP_STEP;
    try {
      const result = await batch(context, checkpoint);
      delete result.checkpoint.busyRetry;
      return result;
    }
    catch (error) {
      if (setupDiskFull(error)) return { checkpoint, wait: DISK_FULL, hold: "soon", until: Date.now() + 5_000 };
      if (HOOK_LOCK.test(plainCause(error))) return { checkpoint, wait: "Waiting for MEX to finish connecting your agents", hold: "soon", until: Date.now() + 1_000 };
      if (recordBusy(error)) {
        if (checkpoint.busyRetry) throw new JobPermanentError(BUSY_FAILED);
        return { checkpoint: { ...checkpoint, busyRetry: true }, wait: BUSY_RETRYING, hold: "soon", until: Date.now() + 1_000 };
      }
      if (error instanceof JobPermanentError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") throw new Error("MEX couldn't read or write a file. Check the folder’s permissions and try again.");
      throw new Error("MEX couldn't finish this setup step. Try again.");
    }
  },
});
