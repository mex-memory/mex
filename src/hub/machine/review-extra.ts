import { MachineReviewAnswerSchema, type MachineReviewAnswer, type MachineReviewCard } from "@mex/hub-contracts/machine";
import { hash } from "../../judge/evidence.js";
import { containedDirectory } from "../../knowledge/files.js";
import { hasSecret, stripHidden } from "../../knowledge/gates.js";
import { openHooksReadOnly, openRecordReadOnly, recordLocation, type RecordReader } from "../../record/index.js";
import type { LocationOptions, RecordLocation } from "../../record/location.js";
import { waitForRecordWriter } from "../../record/writer-wait.js";
import { readAnswers } from "../../repo-start/questions/answers.js";
import { recordReviewAnswer, reviewAnswerPrefix } from "../../review/answers.js";
import { recordPreviewSeen, rulePreviews, type RulePreview } from "../../review/preview.js";
import { activeCheckouts, knowledgeKey, readStore } from "./read.js";
import { HubRequestError } from "./security.js";
import { answerHubSetup, setupQuestionsForReview } from "./setup-question-actions.js";

type Extra =
  | { card: MachineReviewCard; kind: "question"; question: { id: string; revision: string } }
  | { card: MachineReviewCard; kind: "dataConflict"; notice: string }
  | { card: MachineReviewCard; kind: "rulePreview"; preview: RulePreview };

const missing = () => new HubRequestError(404, "INVALID_REQUEST", "Review card unavailable", "This card is no longer waiting.");
const stale = () => new HubRequestError(409, "STALE_PREVIEW", "This card changed", "Open the card again to see the current details.");
const moveId = /^project-data-([fg]-[a-f0-9]{24})-([fg]-[a-f0-9]{24})$/u;
const maxHistoryAge = 7 * 86_400_000;

function clean(text: string) {
  const value = stripHidden(text);
  return hasSecret(value) || /<\s*\/?\s*private\b/iu.test(value) ? "[Hidden private text]" : value;
}

function cardFor(
  repoId: string, checkout: string, identity: string, category: NonNullable<MachineReviewCard["category"]>,
  claim: string, reason: string, at: string, proof: unknown, actions: MachineReviewCard["actions"],
): MachineReviewCard {
  const cardId = "rv_extra_" + hash(JSON.stringify([category, identity])).slice(7, 31);
  const line = clean(claim).replace(/\s+/gu, " ").trim().slice(0, 1024);
  return {
    cardId, key: repoId + ":" + cardId, repoId, checkout, revision: hash(JSON.stringify([repoId, checkout, cardId, proof])),
    category, claim: line, text: line, kind: "decision", scope: ["**"], reason, actions, checkedByModel: false,
    sources: { count: 1, producer: "mex", checkouts: [checkout] }, createdAt: at, expiresAt: "9999-12-31T00:00:00.000Z",
  };
}

function dataConflicts(reader: RecordReader, location: RecordLocation, repoId: string, checkout: string): Extra[] {
  const notices = reader.all<{ id: string; created_at: string }>(
    "SELECT id,created_at FROM notices WHERE kind='project-data-conflict' AND id GLOB ? ORDER BY created_at,id LIMIT 32",
    "project-data-*-" + repoId,
  );
  return notices.flatMap(({ id, created_at }) => {
    const dirs = moveId.exec(id);
    if (!dirs || !Number.isFinite(Date.parse(created_at)) || reader.setting(repoId, "review.move." + id)
      || !containedDirectory(location.home, ["projects", dirs[1]]) || !containedDirectory(location.home, ["projects", dirs[2]])) return [];
    const card = cardFor(repoId, checkout, id, "dataConflict", "This repo has two mex data folders.",
      "mex found data in both folders after the repo moved. Both copies are safe.", new Date(created_at).toISOString(), [id, created_at], ["keepBoth", "mergeLater"]);
    return [{ card, kind: "dataConflict", notice: id }];
  });
}

export function readExtraReview(
  reader: RecordReader, hooks: RecordReader | undefined, location: RecordLocation, repoId: string,
  paths: readonly string[], now: number, env: NodeJS.ProcessEnv | undefined, onlyId?: string,
): Extra[] {
  const checkout = paths[0] ?? reader.project(repoId)?.root_path;
  if (!checkout) return [];
  const result = dataConflicts(reader, location, repoId, checkout);
  if (!paths.length || result.some(({ card }) => card.cardId === onlyId)) return result;
  const skipped = setupQuestionsForReview(reader, hooks, location, repoId, now, true);
  if (skipped && paths.includes(skipped.input.root)) {
    const answers = readAnswers(location, repoId).answers;
    for (const { view } of skipped.questions) {
      const at = answers[view.id]?.at;
      if (!view.revision || !at || !Number.isFinite(Date.parse(at))) continue;
      const card = cardFor(repoId, skipped.input.root, view.id, "question", view.question,
        "You skipped this question during setup.", new Date(at).toISOString(), view.revision, ["answer"]);
      card.choices = view.choices.map(({ key, label, evidence }) => ({
        key, label: clean(label).slice(0, 1000), evidence: evidence && clean(evidence).slice(0, 4096),
      }));
      card.evidence = view.details.slice(0, 8).map(text => ({ label: "What setup found", text: clean(text).slice(0, 32768) }));
      result.push({ card, kind: "question", question: { id: view.id, revision: view.revision } });
    }
  }
  if (result.some(({ card }) => card.cardId === onlyId)) return result;
  if (!reader.get("SELECT 1 FROM notices WHERE kind GLOB 'judge-preview.*' OR kind GLOB 'learning-preview.*' LIMIT 1")) return result;

  const seen = new Set<string>();
  for (const path of paths) {
    for (const preview of rulePreviews(path, { env, home: location.home })) {
      if (!preview.id || !preview.text || !preview.hash || seen.has(preview.id)) continue;
      seen.add(preview.id);
      const notice = reader.get<{ created_at: string }>("SELECT created_at FROM notices WHERE id=?", preview.id);
      const at = notice?.created_at && Date.parse(notice.created_at);
      const agent = preview.agent === "codex" ? "Codex" : "Claude Code";
      const diff = clean(preview.text);
      const card = cardFor(repoId, path, preview.id, "rulePreview", `mex proposed a change during a ${agent} session.`,
        "Open the proposed changes to decide whether mex should update the file.",
        new Date(typeof at === "number" && Number.isFinite(at) ? at : now).toISOString(), preview.hash, ["approvePreview"]);
      if (onlyId && card.cardId !== onlyId) continue;
      card.diff = diff.slice(0, 131072);
      if (diff !== preview.text || diff.length > 131072) card.disabled = { approvePreview: "The complete change can’t be shown here. Run mex review to inspect it." };
      result.push({ card, kind: "rulePreview", preview });
      if (result.length >= 100) return result;
    }
  }
  return result;
}

export function findExtraReview(location: LocationOptions, repoId: string, cardId: string, now: number, env?: NodeJS.ProcessEnv) {
  const resolved = recordLocation({ ...location, create: false });
  return readStore(openRecordReadOnly, location, reader => {
    if (!reader?.project(repoId)) return;
    return readStore(openHooksReadOnly, location, hooks => readExtraReview(
      reader, hooks, resolved, repoId, activeCheckouts(reader, repoId, now), now, env, cardId,
    ).find(({ card }) => card.cardId === cardId));
  });
}

export function readReviewAnswers(reader: RecordReader, location: RecordLocation, repoId: string, now: number): MachineReviewAnswer[] {
  const recorded: unknown[] = reader.all<{ value: string }>(`SELECT value FROM settings WHERE scope=? AND key GLOB ?
    AND length(value)<=4096 ORDER BY key LIMIT 500`, repoId, reviewAnswerPrefix + "*").map(({ value }) => {
    try { return JSON.parse(value); } catch { return undefined; }
  });
  for (const [id, answer] of Object.entries(readAnswers(location, repoId).answers)) {
    if (answer?.choice !== "skip" && typeof answer?.label === "string") recorded.push({
      id, repoId, at: answer.at, choice: clean(answer.label), claim: answer.question, knowledgeKey: answer.entries?.[0] && knowledgeKey(repoId, "onlyYou", answer.entries[0]),
    });
  }
  return recorded.flatMap(value => {
    try {
      const answer = MachineReviewAnswerSchema.parse(value);
      const at = Date.parse(answer.at);
      return answer.repoId === repoId && at >= now - maxHistoryAge && at <= now && clean(answer.choice) === answer.choice
        ? [{ ...answer, claim: answer.claim && clean(answer.claim) === answer.claim ? answer.claim : undefined }] : [];
    } catch { return []; }
  });
}

export async function decideExtraReview(
  location: LocationOptions, repoId: string, cardId: string, now: number, env: NodeJS.ProcessEnv | undefined,
  request: { action: string; expectedRevision: string; choice?: string },
) {
  const item = findExtraReview(location, repoId, cardId, now, env);
  if (!item) throw missing();
  if (item.card.revision !== request.expectedRevision) throw stale();
  if (!item.card.actions.some(action => action === request.action)) throw stale();
  let choice: string;
  let key: string | undefined;
  if (item.kind === "question") {
    const option = item.card.choices?.find(({ key }) => key === request.choice);
    if (!option) throw stale();
    // The Questions service re-reads the evidence and consumes the recorded skip atomically.
    const result = await answerHubSetup(location, () => now, env ?? process.env, undefined, repoId,
      { action: "answer", question: item.question, choice: option.key }, true);
    const resolved = recordLocation({ ...location, create: false });
    const entry = readAnswers(resolved, repoId).answers[item.question.id]?.entries?.[0];
    key = entry && knowledgeKey(repoId, "onlyYou", entry);
    const outcome = result.questions[0]?.outcome;
    return { choice: outcome && "line" in outcome ? outcome.line : "Answer recorded.", key };
  }
  const writer = await waitForRecordWriter(location);
  try {
    if (item.kind === "rulePreview") {
      if (item.card.disabled?.approvePreview) throw stale();
      const result = recordPreviewSeen(item.card.checkout, item.preview, { env, home: writer.location.home });
      if (!result.recorded) throw stale();
      choice = "Approved the proposed change";
      recordReviewAnswer(writer, repoId, cardId, now, choice, item.card.claim);
      return { choice };
    }
    writer.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = writer.setting(repoId, "review.move." + item.notice);
      const notice = writer.db.prepare("SELECT created_at FROM notices WHERE kind='project-data-conflict' AND id=?").get(item.notice);
      if (previous || !notice || hash(JSON.stringify([repoId, item.card.checkout, cardId, [item.notice, notice.created_at]])) !== item.card.revision) throw stale();
      choice = request.action === "keepBoth" ? "Kept both folders" : "Merge later";
      // Keep both folders in either case. The notice is still the record of the conflict.
      writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(repoId, "review.move." + item.notice, request.action);
      recordReviewAnswer(writer, repoId, cardId, now, choice, item.card.claim);
      writer.db.exec("COMMIT");
    } catch (error) { writer.db.exec("ROLLBACK"); throw error; }
    return { choice };
  } finally { writer.close(); }
}
