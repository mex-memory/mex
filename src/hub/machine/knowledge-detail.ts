import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { MachineKnowledgeDetailSchema } from "@mex/hub-contracts/machine";
import { z } from "zod";
import { offsetDateTime } from "../../offset-datetime.js";
import { ENTRY_KINDS, parseEntry, type EntryCheck, type KnowledgeEntry } from "../../knowledge/entry.js";
import { containedDirectory, readEntryRevision } from "../../knowledge/files.js";
import { assertNoSecrets, hasSecret, stripHidden } from "../../knowledge/gates.js";
import { localHintReader } from "../../knowledge/hints.js";
import { savedByAgent, statementDate } from "../../knowledge/labels.js";
import { learnedRefused } from "../../knowledge/mutations.js";
import { openHooksReadOnly, openRecordReadOnly, recordLocation, type RecordReader } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";
import { knowledgeMissing, parseKnowledgeKey, repoMissing } from "./knowledge-list.js";
import { isRetired, itemChecks, itemOrigin, itemProposal, itemTrial, midnight, registeredCheckout, representativeCheckout } from "./knowledge-snapshot.js";
import { knowledgePageUsage, noUse, useKey } from "./knowledge-usage.js";
import { boundedSetting, checkCoverage, exactCheck, checkoutCollation, currentKnowledgeVerdict, knowledgeEditedAt, knowledgeStatus, readStore } from "./read.js";

const git = promisify(execFile);
const dateTime = offsetDateTime;
const day = z.string().date();
export type KnowledgeDetail = z.infer<typeof MachineKnowledgeDetailSchema>;
export type ItemIdentity = ReturnType<typeof parseKnowledgeKey>;
type History = KnowledgeDetail["history"];

export interface KnowledgeTarget extends LocationOptions {
  home: string;
  repoId: string;
  checkout?: string;
  env?: NodeJS.ProcessEnv;
}

export function knowledgeTarget(
  reader: RecordReader | undefined, location: LocationOptions, repoId: string, now: number, env: NodeJS.ProcessEnv | undefined,
  checkout?: string,
): KnowledgeTarget {
  if (!reader?.project(repoId)) throw repoMissing();
  // An explicit checkout comes from a previously opened team note.
  if (checkout !== undefined) {
    if (!registeredCheckout(reader, repoId, checkout)) throw knowledgeMissing("That checkout is no longer registered or its folder is missing.");
  } else {
    const active = (): string | undefined => representativeCheckout(reader, undefined, repoId, now);
    try {
      checkout = readStore(openHooksReadOnly, location, (hooks) => representativeCheckout(reader, hooks, repoId, now));
    } catch { checkout = active(); }
  }
  return { ...location, home: recordLocation({ ...location, create: false }).home, repoId, checkout, env };
}

function teamFile(checkout: string, id: string) {
  let match: { file: string; path: string } | undefined;
  for (const folder of ["", ...ENTRY_KINDS]) {
    const parts = [".mex", "learned", ...(folder ? [folder] : [])];
    const directory = containedDirectory(checkout, parts);
    if (!directory) continue;
    const name = id + ".md";
    const file = join(directory, name);
    if (!lstatSync(file, { throwIfNoEntry: false })) continue;
    if (match) throw knowledgeMissing("This item appears in more than one team file.");
    match = { file, path: [...parts, name].join("/") };
  }
  return match;
}

export function readKnowledgeEntry(reader: RecordReader, target: KnowledgeTarget, { audience, id }: ItemIdentity, now: number) {
  if (isRetired(reader, target.repoId, id)) throw knowledgeMissing();
  const checkout = target.checkout;
  const local = audience !== "team" && containedDirectory(target.home, ["projects", target.repoId, audience === "hint" ? "hints" : "notes"]);
  const team = audience === "team" && checkout ? teamFile(checkout, id) : undefined;
  const file = local ? join(local, id + ".md") : team?.file;
  const snapshot = file && readEntryRevision(file);
  if (!snapshot) throw knowledgeMissing();
  const entry = parseEntry(snapshot.content);
  if (entry.mex.id !== id || entry.mex.status === "retired") throw knowledgeMissing();
  if (itemProposal(audience, entry) && learnedRefused(reader, target.repoId, entry, snapshot.content)) throw knowledgeMissing();
  assertNoSecrets(entry);
  const hint = audience === "hint" && checkout
    ? localHintReader(reader, target.repoId, { ...target, projectPath: checkout }, now)(entry) : undefined;
  if (audience === "hint" && !hint) throw knowledgeMissing();
  return { ...snapshot, path: team?.path, entry: hint?.entry ?? entry, hint };
}

function safeText(value: string, limit: number): string {
  const text = stripHidden(value);
  return hasSecret(text) ? "[Hidden because it may contain a secret]" : text.slice(0, limit);
}

function sourceLink(ref: string): string | undefined {
  const match = stripHidden(ref).match(/https?:\/\/[^\s<>()]+/u)?.[0];
  if (!match || hasSecret(match)) return undefined;
  try {
    const url = new URL(match);
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch { /* Only link a valid source URL. */ }
  return undefined;
}

/** The personal review check keeps the comment anchor that the shared PR reference omits. */
function reviewLink(entry: KnowledgeEntry, base: string): string {
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/u.test(base)) return base;
  const matches = new Set<string>();
  for (const check of entry.mex.checks) {
    if (check.kind !== "source" || !("url" in check.target)) continue;
    const { url } = check.target;
    if (url === base || url.startsWith(base + "#")) matches.add(url);
  }
  // Never guess which of several comments supports the quote. Only allow
  // the numeric GitHub anchors produced by the review importer on this PR.
  const [url] = matches;
  return matches.size === 1 && url && !hasSecret(url) && /^#(?:issuecomment-|discussion_r|pullrequestreview-)[1-9]\d{0,19}$/u.test(url.slice(base.length))
    ? url : base;
}

function checkTarget(check: EntryCheck): string {
  switch (check.kind) {
    case "key": return [check.target.file, check.target.pointer, check.target.member].filter(Boolean).join(" · ");
    case "command": return `${check.target.run} in ${check.target.file}`;
    case "section": return `${check.target.heading} in ${check.target.file}`;
    case "source": return "file" in check.target ? check.target.file : check.target.url;
    case "value":
    case "symbol": return `${check.target.symbol} in ${check.target.file}`;
    case "legacy-grounding": return check.target.file ?? check.target.node;
    case "pattern": return `${check.target.pattern} in ${check.target.scope}`;
    case "relation": return `${check.target.query} · ${check.target.from} → ${check.target.to}`;
    case "scope": return check.target.glob;
    case "until": return `${check.target.file} · ${check.target.pointer} · ${check.target.version}`;
    case "quote": return [check.target.file, check.target.heading].filter(Boolean).join(" · ");
    case "fixture": return [...new Set(check.target.pairs.map(pair => pair.path))].join(", ");
  }
}

function sourceFor(entry: KnowledgeEntry, target: KnowledgeTarget, point: ReturnType<typeof readKnowledgeEntry>, learnedAt?: string): KnowledgeDetail["source"] {
  const { source } = entry.mex;
  if (point.hint) return { type: "agent-memory", agent: point.hint.origin, observations: point.hint.observations };
  if (point.path && target.checkout) return { type: "team", path: point.path, checkout: target.checkout };
  const at = midnight(statementDate(entry));
  const agent = savedByAgent(entry);
  if (agent) return { type: "recorded", description: `${agent} saved this note`, at };
  if (source.type === "person" && /^mex (?:note|edit) /u.test(source.ref)) {
    return { type: "note", at, edited: source.ref.startsWith("mex edit ") };
  }
  if (learnedAt || source.ref.startsWith("capture ")) return { type: "session", at: learnedAt ?? at, checkedByModel: !!source.model };
  const description: Record<typeof source.type, string> = {
    person: "A person supplied this note", docs: "Learned from documentation", review: "Learned from code review", ci: "Learned from CI",
    config: "Learned from repo configuration", "rule-file": "Learned from repo instructions",
    mined: "Learned from project activity", observed: "Learned from an observation", "agent-memory": "Learned from agent memory",
  };
  return { type: "recorded", at, description: description[source.type] };
}

const judgmentLabels = { "still-true": "still true", rewritten: "needs attention", "cannot-tell": "couldn’t tell" } as const;

function personalHistory(reader: RecordReader, target: KnowledgeTarget, entry: KnowledgeEntry, revision: string) {
  const history: History = [{ type: "added", at: midnight(entry.mex.created) }];
  const editDate = /^mex edit (.+)$/u.exec(entry.mex.source.ref)?.[1];
  if (dateTime.safeParse(editDate).success) history.push({ type: "edited", at: editDate! });
  else if (day.safeParse(editDate).success) history.push({ type: "edited", at: midnight(editDate!) });
  const saved = boundedSetting(reader, target.repoId, "learning.note." + entry.mex.id, 512 << 10);
  let learnedAt: string | undefined;
  if (saved) {
    try {
      const at = dateTime.safeParse(JSON.parse(saved)?.at);
      if (at.success) {
        learnedAt = at.data;
        history.push({ type: "learned", at: learnedAt });
      }
    } catch { /* Ignore malformed learning metadata. */ }
  }
  const proof = boundedSetting(reader, target.repoId, "learning.deep.note." + entry.mex.id, 20_000);
  if (proof) {
    try {
      const { hash, evidenceDay } = JSON.parse(proof);
      const parsed = day.safeParse(evidenceDay);
      if (hash === "sha256:" + revision && parsed.success) history.push({ type: "evidence", at: midnight(parsed.data) });
    } catch { /* Ignore malformed or out-of-date evidence. */ }
  }
  const rows = reader.all<{ result: keyof typeof judgmentLabels; at: string }>(`
    SELECT result,at FROM (SELECT result,at FROM judgements WHERE project_id=? AND entry_id=? LIMIT 256)
    ORDER BY at DESC LIMIT 10`, target.repoId, entry.mex.id);
  for (const { result, at } of rows) {
    if (Object.hasOwn(judgmentLabels, result) && dateTime.safeParse(at).success) history.push({ type: "model-check", at, outcome: judgmentLabels[result] });
  }
  return { history, learnedAt };
}

async function gitHistory(checkout: string, path: string): Promise<History> {
  try {
    const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_COMMON_DIR: _common, GIT_INDEX_FILE: _index, ...env } = process.env;
    const { stdout } = await git("git", ["--no-pager", "--literal-pathspecs", "log", "--follow", "-n", "10",
      "--format=%x00%H%x00%aI%x00%aN", "-z", "--name-status", "--", path], {
      cwd: checkout, timeout: 2_000, maxBuffer: 64 << 10, windowsHide: true, encoding: "utf8",
      env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
    });
    const fields = stdout.split("\0");
    const events: History = [];
    for (let index = 1; index + 3 < fields.length && events.length < 10; index++) {
      const [sha, at, actor, status] = fields.slice(index, index + 4);
      if (fields[index - 1] !== "" || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(sha) || !dateTime.safeParse(at).success) continue;
      const action = status.trim() === "A" ? "added" : "edited";
      events.push({ type: "git", sha: sha.slice(0, 12), at, actor: safeText(actor, 160) || "Unknown author", action });
      index += 3;
    }
    return events;
  } catch { return []; }
}

export async function readKnowledgeItem(
  location: LocationOptions, key: string, now: number, env?: NodeJS.ProcessEnv, checkout?: string,
): Promise<KnowledgeDetail> {
  const identity = parseKnowledgeKey(key);
  const { repoId, audience, id } = identity;
  const sampled = readStore(openRecordReadOnly, location, (reader) => {
    const target = knowledgeTarget(reader, location, repoId, now, env, checkout);
    const point = readKnowledgeEntry(reader!, target, identity, now);
    const history = audience === "onlyYou" ? personalHistory(reader!, target, point.entry, point.revision)
      : { history: [{ type: "added", at: midnight(point.entry.mex.created) }] as History, learnedAt: undefined };
    return { target, point, ...history };
  });
  const { target, point, learnedAt } = sampled;
  const { mex, text } = point.entry;
  let cached: { verdict: string; checked_at: string } | undefined;
  let trialWrong: boolean | undefined;
  const trial = itemTrial(point.entry);
  const proposal = itemProposal(audience, point.entry);
  const checks = itemChecks(point.entry);
  if (target.checkout && (checks.length || trial)) {
    try {
      readStore(openHooksReadOnly, location, (hooks) => {
        if (!hooks) return;
        if (checks.length) {
          cached = hooks.get(`SELECT verdict,checked_at FROM verdicts WHERE project_id=? AND checkout=? ${checkoutCollation} AND entry_id=?`,
            repoId, target.checkout!, id);
        }
        if (!trial) return;
        const wrong = hooks.get<{ reports: number; matched: number }>(`
          WITH latest AS MATERIALIZED (SELECT delivery_id FROM followups WHERE kind='wrong' LIMIT 4096)
          SELECT count(*) AS reports, count(d.id) AS matched FROM latest
          LEFT JOIN deliveries d ON d.id=latest.delivery_id AND d.project_id=? AND d.entry_id=?`, repoId, id);
        if (wrong?.matched) trialWrong = true;
        else if (wrong && wrong.reports < 4096) trialWrong = false;
      });
    } catch { /* No cached check status is available. */ }
  }
  const saved = currentKnowledgeVerdict(cached, knowledgeEditedAt(mex.source));
  const status = proposal ? "notChecked" : knowledgeStatus(saved?.verdict, checkCoverage(checks));
  const checkedAt = dateTime.safeParse(saved?.checked_at);
  const use = knowledgePageUsage(location, [identity], undefined, now);
  const tracked = point.path && target.checkout && await gitHistory(target.checkout, point.path);
  const history = tracked && tracked.length ? tracked : sampled.history;
  const base = sourceLink(mex.source.ref);
  const sourceUrl = base && audience === "onlyYou" && mex.source.type === "review" ? reviewLink(point.entry, base) : base;
  const evidence = safeText(mex.source.quote ?? (audience !== "hint" && !sourceUrl ? mex.source.ref : ""), 8192);
  return {
    ...identity, key, kind: mex.kind, status, revision: point.revision, checkout: audience === "team" ? target.checkout : undefined,
    oneLine: stripHidden(mex.one_line).trim() || mex.one_line, scope: mex.scope, text: stripHidden(text),
    source: sourceFor(point.entry, target, point, learnedAt), evidence: evidence || undefined, sourceUrl, trial, trialWrong, origin: itemOrigin(point.entry),
    checks: checks.map((check) => ({ kind: check.kind, exact: exactCheck(check), target: safeText(checkTarget(check), 2048) || "Saved check",
      result: null, checkedAt: null })),
    checkSummary: { status, checkedAt: checkedAt.success ? checkedAt.data : null },
    ...(use.items.get(useKey(identity)) ?? noUse),
    useNote: use.partial,
    ...(proposal ? { proposal: true } : {}),
    editBlocked: mex.status === "proposed" && !proposal ? "This item is still proposed." : undefined,
    history,
  };
}
