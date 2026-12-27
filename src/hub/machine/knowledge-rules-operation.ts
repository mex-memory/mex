import { createHash } from "node:crypto";
import { isAbsolute, join, relative, sep } from "node:path";
import { MachineKnowledgeRulesSchema, type MachineKnowledgeCheckout, type MachineKnowledgeRules, type MachineRuleUpdate } from "@mex/hub-contracts/machine";
import { automaticCheckoutEnabled } from "../../controls/index.js";
import { KnowledgeError } from "../../knowledge/contract.js";
import { currentVerdicts } from "../../knowledge/check.js";
import { liveSessions } from "../../knowledge/agents-in-use.js";
import { readBoundedTextFile, containedDirectory } from "../../knowledge/files.js";
import { hasSecret, stripHidden } from "../../knowledge/gates.js";
import { personalNotes, rebuildNative } from "../../knowledge/native.js";
import { LOCAL_MANIFEST, readNativeManifest, SHARED_MANIFEST, type NativeWritePreview } from "../../knowledge/native-write.js";
import { readRuleFiles, saveRuleScan } from "../../knowledge/rule-cache.js";
import { listRepositoryFilesAsync, scanRuleFiles, type ReviewItem } from "../../knowledge/rule-files.js";
import { fileHash } from "../../knowledge/sections.js";
import { openRecord } from "../../record/index.js";
import { recordBusy } from "../../record/writer-wait.js";
import { readAnswers } from "../../repo-start/questions/answers.js";
import { ruleConflicts } from "../../repo-start/questions/gaps.js";
import { applySetupAnswers, changeRuleAnswer } from "../../repo-start/questions/index.js";
import { knowledgeProject } from "../../knowledge/context.js";
import { registeredKnowledgeCheckout } from "./knowledge-checkout.js";
import { HubRequestError } from "./security.js";

export const RULES_UNAVAILABLE = "Rule files couldn’t be read.";
type Scope = MachineKnowledgeCheckout & { home: string; cache?: string };
type Answer = { id: string; revision: string; choice: "1" | "2" };
export type RulesOperation = { scope: Scope; now: number } & (
  { action: "read" | "preview" | "refresh" } | { action: "apply"; expected: string; force: boolean; waiting?: boolean } | { action: "answer"; answer: Answer }
);
export type RulesResult = { rules: MachineKnowledgeRules } | { update: Omit<MachineRuleUpdate, "revision">; digest: string } | { answer: string };

const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const MASK = "[Hidden because it may contain a secret]";
function safe(value: string) {
  const clean = stripHidden(value);
  return hasSecret(value) || hasSecret(clean) || /<\/?private>/iu.test(clean) ? MASK : clean;
}

function generatedRules(root: string, directory: string | undefined, sharing: "shared" | "local") {
  if (!directory) return [];
  const manifest = readNativeManifest(sharing === "shared" ? join(root, SHARED_MANIFEST) : join(directory, LOCAL_MANIFEST));
  const files = sharing === "local" ? manifest.checkouts?.[root] ?? manifest.files : manifest.files;
  return Object.entries(files).slice(0, 200).flatMap(([path, hash]) => {
    try {
      const parts = path.split("/");
      const parent = containedDirectory(root, parts.slice(0, -1));
      const text = parent && readBoundedTextFile(join(parent, parts.at(-1)!), 8 << 10);
      return text !== undefined && fileHash(text) === hash ? [{ path, sharing }] : [];
    } catch { return []; }
  });
}

function reviewedFiles(root: string, changes: NativeWritePreview): MachineRuleUpdate["files"] {
  const files: MachineRuleUpdate["files"] = [];
  let bytes = 0;
  for (const { path, before, after, kind } of changes.changes) {
    const portable = relative(root, path).split(sep).join("/");
    if (kind !== "file" || isAbsolute(portable) || portable.startsWith("../")) continue;
    const old = Buffer.from(before.data ?? "", "base64").toString();
    const next = Buffer.from(after.data ?? "", "base64").toString();
    const lines = (text: string, prefix: string) => text.match(/[^\n]*\n|[^\n]+$/gu)?.map(line =>
      prefix + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n")).join("") ?? "";
    const patch = lines(old, "-") + lines(next, "+");
    bytes += Buffer.byteLength(patch);
    if (bytes > 512 << 10) throw new HubRequestError(409, "RULE_FILES_UNAVAILABLE", "Changes are too large", "Open the files in your editor to check them.");
    const clean = safe(patch);
    const masked = clean !== patch || safe(old) !== old || safe(next) !== next;
    files.push({ path: safe(portable), patch: masked ? MASK : clean, masked: masked || undefined });
  }
  return files;
}

export function rulesProblem(error: unknown) {
  if (recordBusy(error)) return { status: 503, code: "MEX_BUSY", detail: "Couldn't save; try again." };
  if (error instanceof KnowledgeError && error.code === "STALE_ENTRY") error = changed();
  if (error instanceof HubRequestError) return { status: error.status, code: error.code, detail: error.message };
  return { status: 503, code: "RULE_FILES_UNAVAILABLE", detail: "Couldn’t finish reading or updating the rule files. Try again." };
}

export async function performRules(operation: RulesOperation): Promise<RulesResult> {
  const { scope, now } = operation;
  const { root, location, projectId } = registeredKnowledgeCheckout(scope, scope);
  const options = { ...scope, projectPath: root };
  const date = new Date(now);
  const apply = operation.action === "apply" ? operation : undefined;
  const wait = () => apply && !apply.force ? liveSessions(root, location.home) : [];
  const running = wait();
  // Avoid spending a scan/build cycle on every wait check. The caller keeps
  // the already-reviewed diff while this state is returned.
  if (apply?.waiting && running.length) return { update: { state: "waiting", files: [], agents: running }, digest: apply.expected };

  if (apply || operation.action === "answer") await withWriter(scope, writer => writer.db.exec("BEGIN IMMEDIATE; ROLLBACK"));
  const listed = await listRepositoryFilesAsync(root);
  const unreadable = new Set<string>();
  const stale = new Map<ReviewItem, string>();
  const scan = scanRuleFiles(root, date.toISOString().slice(0, 10), listed.files, undefined, process.env, listed.note, {
    unreadable: path => { if (unreadable.size < 200) unreadable.add(path); },
    staleLine: (item, line) => stale.set(item, line),
  });
  const hashes = new Map(scan.files.map(({ path, hash }) => [path, hash]));
  // Only the local scan can be refreshed automatically. In particular, an empty
  // visible diff isn't permission to apply native writes to manifests or Git.
  const verifySources = () => {
    for (const [path, hash] of hashes) {
      if (fileHash(readBoundedTextFile(join(root, path), 256 << 10) ?? "") !== hash) throw changed();
    }
  };
  const signature = (data: typeof scan) => digest([data.files, data.review]);
  const refreshKey = () => {
    if (listed.note || unreadable.size) return;
    const previous = readRuleFiles({ home: location.home, projectId });
    // Two open worktrees must not keep replacing the same project cache.
    if (previous && previous.root !== root) return;
    const key = signature(scan);
    if (previous ? signature(previous) !== key : scan.files.length > 0) return key;
  };
  const saveScan = async () => {
    if (unreadable.size) return;
    await withWriter(scope, writer => {
      writer.db.exec("BEGIN IMMEDIATE");
      try {
        if (operation.action !== "refresh" || (automaticCheckoutEnabled(writer, projectId, root, now) && refreshKey())) {
          verifySources();
          saveRuleScan(options, root, scan, { writer, projectId });
        }
        writer.db.exec("COMMIT");
      } catch (error) { writer.db.exec("ROLLBACK"); throw error; }
    });
  };
  if (operation.action === "refresh") {
    if (listed.note || unreadable.size) throw new HubRequestError(503, "RULE_FILES_UNAVAILABLE", "Rule files unavailable", RULES_UNAVAILABLE);
    await saveScan();
    return { update: { state: "updated", files: [], agents: [] }, digest: "" };
  }
  const input = { root, location, projectId, scan, ruleHistory: false, now: date };
  const saved = readAnswers(location, projectId).answers;
  const gaps = ruleConflicts(input).slice(0, 200).map(gap => {
    const previous = saved[gap.id];
    return { gap, previous, revision: digest([projectId, root, gap.id, previous, gap.evidencePaths.map(path => hashes.get(path))]) };
  });
  if (operation.action === "read") {
    const counts = new Map<string, number>();
    for (const { path } of scan.entries) counts.set(path, (counts.get(path) ?? 0) + 1);
    const byPath = new Map<string, Array<{ line?: string; reason: string }>>();
    for (const item of scan.review) for (const path of item.paths) {
      const findings = byPath.get(path) ?? [];
      if (findings.length < 50) findings.push({ line: stale.has(item) ? safe(stale.get(item)!) : undefined, reason: safe(item.message) });
      byPath.set(path, findings);
    }
    const directory = containedDirectory(location.home, ["projects", projectId]);
    let generated: MachineKnowledgeRules["generated"] = [];
    let issue = listed.note ? RULES_UNAVAILABLE : undefined;
    try {
      generated = [
        ...generatedRules(root, containedDirectory(root, [".mex"]), "shared"),
        ...generatedRules(root, directory, "local"),
      ];
    } catch { issue = RULES_UNAVAILABLE; }
    const project = gaps.some(({ previous }) => previous?.entries?.length) ? knowledgeProject(options) : undefined;
    const active = project ? personalNotes(location.home, projectId, project.retired, root) : [];
    const accepted = new Set(gaps.flatMap(({ previous }) => previous?.entries ?? []));
    const decisions = active.map(({ entry }) => entry).filter(({ mex }) => accepted.has(mex.id));
    const verdicts = project && decisions.some(({ mex }) => mex.checks.length) ? currentVerdicts(options, project) : undefined;
    const giving = new Map(decisions.filter(({ mex }) => !mex.checks.length || verdicts?.get("personal/" + mex.id) === "held")
      .map(({ mex }) => [mex.id, mex.one_line]));
    const conflicts = gaps.map(({ gap, previous, revision }) => {
      const current = previous?.entries?.flatMap(id => giving.get(id) ?? [])[0];
      const original = previous?.firstChoice ?? previous?.choice;
      const chosen = gap.choices.find(({ key }) => key === original);
      return { id: gap.id, revision, details: gap.details.map(safe), question: safe(gap.question),
        choices: gap.choices.map(({ key, label }) => ({ key, label: safe(label) })),
        chosen: original === "skip" ? "Skipped" : chosen && safe(chosen.label),
        gives: current && safe(current),
      };
    });
    const files = [...scan.files.map(({ path }) => ({ path: safe(path), rules: counts.get(path) ?? 0, findings: byPath.get(path) ?? [] })),
      ...[...unreadable].map(path => ({ path: safe(path), unreadable: true, rules: 0, findings: [] }))].slice(0, 200);
    const rules = { files, generated, conflicts, issue, refreshKey: issue ? undefined : refreshKey() };
    if (Buffer.byteLength(JSON.stringify(rules)) > 512 << 10) throw new Error(RULES_UNAVAILABLE);
    return { rules: MachineKnowledgeRulesSchema.parse(rules) };
  }

  if (listed.note) throw new HubRequestError(503, "RULE_FILES_UNAVAILABLE", "Rule files unavailable", RULES_UNAVAILABLE);
  if (operation.action === "answer") {
    const { id, revision, choice } = operation.answer;
    const target = gaps.find(item => item.gap.id === id && item.revision === revision);
    if (!target) throw changed();
    return withWriter(scope, async writer => {
      const { gap, previous } = target;
      if (gap.evidencePaths.some(path => {
        const text = readBoundedTextFile(join(root, path), 256 << 10);
        return text === undefined || fileHash(text) !== hashes.get(path);
      })) throw changed();
      if (previous) {
        const result = await changeRuleAnswer(input, gap, choice, previous, writer);
        return { answer: result?.saved ? "Answer saved." : `Couldn’t save the answer: ${result?.why ?? "check the current files and try again"}.` };
      }
      const [outcome] = await applySetupAnswers(input, [{ gap, reply: choice }], writer) ?? [];
      if (!outcome) throw changed();
      return { answer: outcome.status === "saved" ? "Answer saved." : "line" in outcome ? safe(outcome.line) : "Answer skipped." };
    });
  }

  let revision = "";
  let view: Omit<MachineRuleUpdate, "revision"> = { state: "preview", files: [], agents: [] };
  try {
    rebuildNative(options, { force: true, now, review: {
      approve(preview) {
        revision = digest([projectId, root, [...hashes], [...unreadable], scan.review, preview.changes]);
        view = { state: apply && apply.expected !== revision ? "changed" : "preview",
          files: reviewedFiles(root, preview), agents: [],
          ...(apply && apply.expected !== revision && { message: "The files changed. Check the new changes before updating." }) };
        if (!apply || !view.files.length || apply.expected !== revision || view.files.some(file => file.masked)) return false;
        return true;
      },
      beforeWrite() {
        const agents = wait();
        if (agents.length) {
          view = { ...view, state: "waiting", agents };
          throw new Error("waiting");
        }
        registeredKnowledgeCheckout(scope, scope);
        verifySources();
      },
    } });
  } catch (error) {
    if (view.state === "waiting") return { update: view, digest: revision };
    throw error;
  }
  if (!view.files.length) {
    await saveScan();
    view = { state: "updated", files: [], agents: [], message: unreadable.size
      ? "No changes to apply. Some instruction files couldn’t be read."
      : view.state === "changed" ? "The files changed. No updates are needed now." : "Your instruction files are up to date." };
  } else if (apply && view.state === "preview" && !view.files.some(file => file.masked)) {
    await saveScan();
    view = { state: "updated", files: [], agents: [], message: "Rule files updated." };
  }
  return { update: view, digest: revision };
}

function changed() {
  return new HubRequestError(409, "REVISION_CONFLICT", "Rule files changed", "Read the current rule files before trying again.");
}

async function withWriter<T>(scope: Scope, action: (writer: ReturnType<typeof openRecord>) => T | Promise<T>) {
  const writer = openRecord({ ...scope, create: false, existingOnly: true, busyTimeoutMs: 0 });
  try { return await action(writer); } finally { writer.close(); }
}
