import { createHash } from "node:crypto";
import { join } from "node:path";
import type { MachineKnowledgeCheckout, MachineShareReply, MachineShareSnapshot } from "@mex/hub-contracts/machine";
import { repositoryPolicy } from "../../filter/repository.js";
import { knowledgeProject, type KnowledgeOptions } from "../../knowledge/context.js";
import { readEntryRevision } from "../../knowledge/files.js";
import { edit } from "../../knowledge/mutations.js";
import { parseEntry, KnowledgeError } from "../../knowledge/entry.js";
import { assertNoSecrets, hasSecret, stripHidden } from "../../knowledge/gates.js";
import { readNotes } from "../../knowledge/personal-store.js";
import { shareProblems } from "../../knowledge/share-checks.js";
import { git, prepareShare, requireGitIdentity } from "../../knowledge/share-plan.js";
import {
  discardShare, finishShare, pendingShare, publishShareBranch, renderShare, runShare, shareDestination, shareRunning,
  type ShareDestination, type ShareResult,
} from "../../knowledge/share.js";
import { openHooksReadOnly } from "../../record/index.js";
import { realPath } from "../../record/project.js";
import { recordBusy } from "../../record/writer-wait.js";
import { registeredKnowledgeCheckout } from "./knowledge-checkout.js";
import { itemTrial } from "./knowledge-snapshot.js";

type Visibility = MachineShareSnapshot["visibility"];
type Reason = MachineShareSnapshot["blocked"][number]["reasons"][number];
export type ShareCheckout = MachineKnowledgeCheckout & { home: string; cache?: string };
export interface ShareApproval { revision: string; notes: string; tree: string; skip: string[]; selected: string[]; at: number; destination: string; visibility: Visibility; }
export interface ShareBranchApproval { branch: string; commit: string; base: string; baseName: string; count: number; destination: string; visibility: Visibility; }
type BranchReply = Omit<Extract<MachineShareReply, { type: "branch" }>, "revision">;

export type ShareOperation = { scope: ShareCheckout; now: number; scratch: string } & (
  | { action: "snapshot" }
  | { action: "check"; selected: string[] }
  | { action: "create"; approval: ShareApproval; confirmed: boolean }
  | { action: "finish" | "discard"; revision: string; confirmed: boolean }
  | { action: "open"; approval: ShareBranchApproval }
  | { action: "edit"; id: string; revision: string; text: string }
);
export type ShareOperationResult =
  | { snapshot: MachineShareSnapshot }
  | { preview: Omit<Extract<MachineShareReply, { type: "preview" }>, "revision">; approval?: ShareApproval }
  | { branch: BranchReply; approval: ShareBranchApproval }
  | { reply: Extract<MachineShareReply, { type: "discarded" | "pullRequest" | "edited" }> };

const messages: Record<string, [number, string]> = {
  SHARE_RUNNING: [409, "A share is still running. Wait for it to finish."],
  SHARE_IN_PROGRESS: [409, "Another share already started. Finish it or discard it first."],
  SHARE_NONE: [409, "There’s no unfinished share. Check the notes again to start a new one."],
  SHARE_LOST: [409, "The notes changed after the share started. Discard the unfinished share and check the notes again."],
  SHARE_CHANGED: [409, "The share branch or its files changed. Review them in Git before continuing."],
  SHARE_CLEANUP: [409, "There are extra changes in the share’s temporary folder. Review them in Git before continuing."],
  SHARE_LINK: [409, "A link in the share’s temporary folder needs to be checked before continuing."],
  REVISION_CONFLICT: [409, "The note changed. Check the notes again before editing it."],
  SHARE_STATE: [409, "MEX couldn’t read the unfinished share. Run mex share in a terminal to check it."],
  SHARE_CONFIG: [409, "Fix the JSON in .mex/config.json before sharing."],
  SHARE_CHECKS: [409, "A note’s checks did not hold on the default branch. Edit the note or update that branch before sharing."],
  SHARE_CHECKOUT: [409, "Open the registered Git repo in MEX before sharing."],
  SHARE_NO_COMMIT: [409, "Make a Git commit in this repo before sharing."],
  SHARE_BRANCH: [409, "There are too many share branches today. Remove an old share branch or try another day."],
  SHARE_PREVIEW_LIMIT: [409, "These changes are too large to review together. Choose fewer notes."],
  SHARE_NOTHING: [409, "There’s nothing to share yet."],
  SHARE_REMOTE: [409, "Set one push address for origin in Git before opening a pull request."],
  GIT_IDENTITY: [409, "Set your Git name and email before creating a share branch."],
  GIT_SLOW: [409, "Git couldn’t finish. Check that Git is installed, then try again."],
  PUBLIC_CONFIRMATION: [409, "Confirm that anyone could read the notes before continuing."],
  STALE_PREVIEW: [409, "What would be shared changed. Check the notes again."],
  STALE_RECOVERY: [409, "The unfinished share changed. Review the current share and try again."],
  SECRET_FOUND: [409, "MEX found a possible secret in the files to share. Review the files before trying again."],
  MEX_BUSY: [503, "Couldn't save; try again."],
};

export function shareFailure(error: unknown): { status: number; code: string; detail: string } {
  const code = recordBusy(error) || (error as { code?: string })?.code === "STORE_BUSY" ? "MEX_BUSY"
    : (error as { code?: string })?.code ?? "";
  const known = Object.hasOwn(messages, code) ? messages[code] : undefined;
  // Never pass through paths, Git output, note contents, or a child's error.
  return known ? { status: known[0], code, detail: known[1] }
    : { status: 500, code: "SHARE_FAILED", detail: "MEX couldn’t complete the share. Try again, or run mex share in a terminal." };
}

const reasonKeys: Record<string, Reason> = {
  "contains a possible secret": "secret", "contains an email address": "email", "names a folder on someone's machine": "folder",
  "contains hidden characters": "hidden", "names a private network address": "server", "names a private host": "server",
  "needs its personal source quote": "quote",
};
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const mask = "[Masked]";
function safeText(value: string, max: number) {
  const clean = stripHidden(value);
  return hasSecret(value) || hasSecret(clean) ? mask : clean.slice(0, max);
}
function heldBack(reason: string, trial: boolean, base: string) {
  if (reason === "evidence too weak for the team") return trial ? "On trial" : "There isn’t enough evidence to share this with the team.";
  if (reason.startsWith("already shared")) return `Already shared on ${base}`;
  if (reason.startsWith("the rule is already recorded")) return `Already recorded on ${base}`;
  if (reason.startsWith("its sources are already covered")) return `Its sources are already covered on ${base}`;
  if (reason === "verdict is broken") return "Its checks failed against today’s code.";
  if (reason === "verdict is changed" || reason === "current checks have not held") return "Its checks haven’t held against today’s code.";
  if (reason === "you left it out") return "You left it out.";
  return trial ? "On trial" : "This note couldn’t be checked for sharing.";
}

function noteUse(options: KnowledgeOptions, project: string, ids: string[]) {
  const reader = openHooksReadOnly(options);
  try {
    if (!reader || !ids.length) return new Map<string, { given: number; wrong: number }>();
    const rows = reader.all<{ id: string; given: number; wrong: number }>(`
      WITH recent AS MATERIALIZED (
        SELECT id, entry_id, action, moment FROM deliveries
        WHERE project_id=? AND entry_id IN (SELECT value FROM json_each(?))
        ORDER BY ts DESC LIMIT 100001
      )
      SELECT d.entry_id AS id, sum(d.action IN ('given','replaced') AND d.moment<>'correction') AS given,
        max(EXISTS (SELECT 1 FROM followups f WHERE f.delivery_id=d.id AND f.kind='wrong')) AS wrong
      FROM recent d GROUP BY d.entry_id`, project, JSON.stringify(ids));
    return new Map(rows.map(row => [row.id, row]));
  } finally { reader?.close(); }
}

function pending(options: KnowledgeOptions, root: string) {
  const state = pendingShare(options);
  if (!state) return;
  const running = shareRunning(state);
  if (!/^mex\/share-\d{4}-\d{2}-\d{2}(?:-\d+)?$/u.test(state.branch)) throw new KnowledgeError("SHARE_STATE", "Invalid share branch.");
  const tip = git(root, "for-each-ref", "--format=%(objectname)", `refs/heads/${state.branch}`);
  return {
    branch: state.branch, started: state.started, running, branchExists: Boolean(tip),
    branchKept: Boolean(tip && tip !== state.base), revision: sha(state),
  };
}

async function inputs(request: ShareOperation) {
  const checkout = registeredKnowledgeCheckout(request.scope, request.scope);
  const options = { home: checkout.location.home, cache: request.scope.cache, projectPath: checkout.root };
  const project = knowledgeProject(options);
  try {
    if (realPath(git(project.root, "rev-parse", "--show-toplevel")) !== project.root) throw new Error("Unexpected checkout");
  } catch { throw new KnowledgeError("SHARE_CHECKOUT", "Choose the registered Git repo."); }
  const at = new Date(request.now);
  const destination = shareDestination(project.root);
  const visibility: Visibility = destination.github ? (await repositoryPolicy(project.root)).visibility : "unknown";
  const current = pending(options, project.root);
  const snapshot: MachineShareSnapshot = { visibility, identityMissing: false, offered: [], blocked: [], excluded: [], pending: current };
  try { requireGitIdentity(project.root); }
  catch (error) {
    if ((error as KnowledgeError).code !== "GIT_IDENTITY") throw error;
    snapshot.identityMissing = true;
  }
  return { options, project, at, destination, snapshot };
}

type Inputs = Awaited<ReturnType<typeof inputs>>;

function list({ options, project, at, snapshot }: Inputs) {
  const plan = prepareShare(options, { now: at });
  const blocked = new Map<string, Set<Reason>>();
  const add = (id: string, why: string) => {
    const key = reasonKeys[why];
    if (!key) return;
    const reasons = blocked.get(id) ?? new Set<Reason>();
    reasons.add(key);
    blocked.set(id, reasons);
  };
  for (const { id, reason } of plan.blocked) add(id, reason);
  const skipped = new Map(plan.skipped.map(({ id, reason }) => [id, reason]));
  const offered = new Set(plan.share.map(({ id }) => id));
  const trials = new Set<string>(), titles = new Map<string, string>();
  // The normal delivery reader suppresses a note with a secret before the
  // share plan sees it. Check the private originals for browser diagnostics.
  for (const [id, raw] of readNotes(project.location.home, project.projectId).files) {
    const entry = parseEntry(raw);
    if (entry.mex.status !== "active" || project.retired.has(id)) continue;
    const title = safeText(entry.mex.one_line, 500), trial = itemTrial(entry);
    titles.set(id, title);
    if (trial) trials.add(id);
    try { assertNoSecrets(entry); }
    catch { add(id, "contains a possible secret"); }
    if (!skipped.has(id)) for (const { reason } of shareProblems(entry)) add(id, reason);
    if (!offered.has(id) && !blocked.has(id)) snapshot.excluded.push({
      id, title, reason: heldBack(skipped.get(id) ?? "", trial,
        safeText(plan.baseName, 140).replace(/^origin\//u, "")),
    });
  }
  const uses = noteUse(options, project.projectId, plan.share.map(({ id }) => id));
  snapshot.offered = plan.share.filter(({ id }) => !blocked.has(id)).map(({ id, one_line }) => ({
    id, title: safeText(one_line, 500), given: uses.get(id)?.given ?? 0, wrong: Boolean(uses.get(id)?.wrong), trial: trials.has(id) || undefined,
  }));
  snapshot.blocked = [...blocked].map(([id, reasons]) => ({
    id, title: reasons.has("secret") ? undefined : titles.get(id), reasons: [...reasons],
    revision: readEntryRevision(join(project.location.home, "projects", project.projectId, "notes", id + ".md"))?.revision,
  }));
  return plan;
}

function safePatch(patch: string) {
  const body = patch.split("\n").filter(line => /^[+ -]/u.test(line) && !/^(?:---|\+\+\+) /u.test(line));
  const added = body.filter(line => line.startsWith("+")).map(line => line.slice(1)).join("\n");
  // Redact whole patches with findings in existing context or deletions.
  // A credential in an addition, including in generated metadata, stops Create.
  const sensitive = (value: string) => hasSecret(value) || hasSecret(stripHidden(value))
    || /"aws_secret_access_key"\s*:\s*"[^"]{8,}"/iu.test(value);
  if (sensitive(added)) throw new KnowledgeError("SECRET_FOUND", "A share file contains a possible secret.");
  const versions = ["-", "+"].map(prefix => body.filter(line => !line.startsWith(prefix)).map(line => line.slice(1)).join("\n"));
  return [patch, ...versions].some(sensitive) ? "[Masked: this diff contains a possible secret.]" : stripHidden(patch);
}

function preview(request: ShareOperation, context: Inputs, selected: string[], changed: boolean): ShareOperationResult {
  if (context.snapshot.pending) return { preview: { type: "preview", changed, snapshot: context.snapshot, selected: [], files: [] } };
  const original = readNotes(context.project.location.home, context.project.projectId).digest;
  const plan = list(context);
  const wanted = new Set(selected);
  const approved = new Set(context.snapshot.offered.filter(({ id }) => wanted.has(id)).map(({ id }) => id));
  const skip = plan.share.filter(({ id }) => !approved.has(id)).map(({ id }) => id);
  const chosen = { ...plan, entries: plan.entries.filter(({ entry }) => approved.has(entry.mex.id)),
    coverage: plan.coverage.filter(({ id }) => approved.has(id)) };
  if (!approved.size) return { preview: { type: "preview", changed, snapshot: context.snapshot, selected: [], files: [] } };
  const exact = prepareShare(context.options, { now: context.at, skip });
  if (exact.entries.length !== chosen.entries.length || exact.base !== chosen.base || exact.branch !== chosen.branch
    || sha(exact.entries) !== sha(chosen.entries) || sha(exact.coverage) !== sha(chosen.coverage)) {
    throw new KnowledgeError("STALE_PREVIEW", "The notes changed during the check.");
  }
  const rendered = renderShare(context.options, exact, request.scratch);
  const files = rendered.files.map(({ path, patch }) => ({ path: safeText(path, 4096), patch: safePatch(patch) }));
  if (original !== readNotes(context.project.location.home, context.project.projectId).digest) {
    throw new KnowledgeError("STALE_PREVIEW", "The notes changed during the check.");
  }
  const approval = { revision: exact.revision, notes: original, tree: rendered.tree, skip, selected: [...approved],
    at: context.at.getTime(), destination: context.destination.revision, visibility: context.snapshot.visibility };
  return { preview: { type: "preview", changed, snapshot: context.snapshot, selected: [...approved], files }, approval };
}

function branchResult(result: ShareResult, context: Inputs, base: string, baseName: string): ShareOperationResult {
  const { branch, commit } = result;
  const { destination, snapshot } = context;
  const pullRequestBlocked = !destination.present ? "This repo has no remote"
    : !destination.push ? "This repo has more than one push address. Set one address for origin." : undefined;
  const pushCommand = destination.present ? `git push -u origin ${branch}` : undefined;
  return { branch: { type: "branch", branch, commit, visibility: snapshot.visibility, pushCommand, pullRequestBlocked },
    approval: { branch, commit, base, baseName, count: result.entries.length, destination: destination.revision, visibility: snapshot.visibility } };
}

function confirm(visibility: Visibility, confirmed: boolean) {
  if (visibility !== "private" && !confirmed) throw new KnowledgeError("PUBLIC_CONFIRMATION", "Confirm the public repository warning.");
}

export async function performShare(request: ShareOperation): Promise<ShareOperationResult> {
  const context = await inputs(request);
  const { options, project, at, destination, snapshot } = context;
  switch (request.action) {
    case "snapshot":
      if (!snapshot.pending) list(context);
      return { snapshot };
    case "check":
      return preview(request, context, request.selected, false);
    case "create": {
      const { approval } = request;
      const fresh = () => preview(request, context, approval.selected, true);
      if (approval.destination !== destination.revision || approval.visibility !== snapshot.visibility || snapshot.pending
        || approval.notes !== readNotes(project.location.home, project.projectId).digest) return fresh();
      confirm(snapshot.visibility, request.confirmed);
      const plan = prepareShare(options, { now: new Date(approval.at), skip: approval.skip });
      if (plan.revision !== approval.revision) return fresh();
      try {
        return branchResult(runShare(options, approval.revision, { now: new Date(approval.at), skip: approval.skip, expectedTree: approval.tree }),
          context, plan.base, plan.baseName);
      } catch (error) {
        if (["STALE_PREVIEW", "SHARE_IN_PROGRESS"].includes((error as KnowledgeError).code)) {
          snapshot.pending = pending(options, project.root);
          return fresh();
        }
        throw error;
      }
    }
    case "finish":
    case "discard": {
      const state = pendingShare(options);
      if (!state || snapshot.pending?.revision !== request.revision || sha(state) !== request.revision) {
        throw new KnowledgeError("STALE_RECOVERY", "The unfinished share changed.");
      }
      if (request.action === "discard") return { reply: { type: "discarded", ...discardShare(options) } };
      confirm(snapshot.visibility, request.confirmed);
      return branchResult(finishShare(options, { now: at, resumeStarted: true }), context, state.base, state.baseName ?? "main");
    }
    case "edit": {
      if (snapshot.pending) throw new KnowledgeError("SHARE_IN_PROGRESS", "A share is in progress.");
      list(context);
      if (snapshot.blocked.find(note => note.id === request.id)?.revision !== request.revision) {
        throw new KnowledgeError("REVISION_CONFLICT", "The blocked note changed.");
      }
      const oneLine = request.text.trim().replace(/\s+/gu, " ").slice(0, 1024);
      edit(request.id, { text: request.text, oneLine }, options, at, request.revision, { replaceMasked: true });
      return { reply: { type: "edited" } };
    }
    case "open":
      if (request.approval.visibility === "private" && snapshot.visibility !== "private") {
        throw new KnowledgeError("SHARE_CHANGED", "The repo’s visibility changed.");
      }
      return { reply: { type: "pullRequest", ...publishShareBranch(project.root, request.approval) } };
  }
}
