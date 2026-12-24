import { MachineSetupAnswerRequestSchema, type MachineSetupQuestion } from "@mex/hub-contracts/machine";
import { queueNativeRebuild } from "../../knowledge/native-queue.js";
import { refreshKnowledgeChecks } from "../../knowledge/refresh-checks.js";
import { ensureBackground } from "../../record/background.js";
import { openHooksReadOnly, openRecordReadOnly } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";
import { waitForRecordWriter } from "../../record/writer-wait.js";
import { applySetupAnswers } from "../../repo-start/questions/index.js";
import type { RecordReader } from "../../record/index.js";
import type { RecordLocation } from "../../record/location.js";
import { readSetupStepRows, setupStepCheckout } from "../../repo-start/steps.js";
import { readStore } from "./read.js";
import { HubRequestError } from "./security.js";
import { readSetupQuestions } from "./setup-questions.js";
import { readSetupFacts, readSetupTarget } from "./setup-snapshot.js";

const stale = () => new HubRequestError(409, "REVISION_CONFLICT", "Setup questions changed", "Check the current questions and try again.");

export function setupQuestionsForReview(reader: RecordReader, hooks: RecordReader | undefined, location: RecordLocation, repoId: string, now: number, skipped: boolean) {
  const target = readSetupTarget(reader, hooks, location, repoId, now);
  if (!target?.enabled || target.missing) return;
  const row = readSetupStepRows(reader, repoId).find(({ kind }) => kind === "code-facts");
  const facts = readSetupFacts(location, target, row && setupStepCheckout(row));
  return readSetupQuestions(location, repoId, target.checkout.path, facts, skipped);
}

export async function answerHubSetup(
  location: LocationOptions, now: () => number, env: NodeJS.ProcessEnv, entry: string | undefined, repoId: string, body: unknown,
  skipped = false,
) {
  const parsed = MachineSetupAnswerRequestSchema.safeParse(body);
  if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Invalid answer", "Choose a current question and one of its answers.");
  const request = parsed.data;
  if (skipped && (request.action !== "answer" || request.choice === "skip")) throw stale();
  const answers = request.action === "answer" ? [request] : request.action === "answerMany" ? request.answers
    : request.questions.map(question => ({ question, choice: "skip" }));
  if (new Set(answers.map(({ question }) => question.id)).size !== answers.length) throw stale();
  const writer = await waitForRecordWriter(location);
  try {
    const data = readStore(openRecordReadOnly, location, reader => readStore(openHooksReadOnly, location, hooks => {
      const current = reader && setupQuestionsForReview(reader, hooks, writer.location, repoId, now(), skipped);
      if (!current || env.MEX_OFF === "1") throw stale();
      return current;
    }));
    if (request.action === "skipAll" && data.questions.length !== answers.length) throw stale();
    const outcomes = await applySetupAnswers({ ...data.input, env, answeringSkipped: skipped, now: new Date(now()) }, answers.map(({ question: { id, revision }, choice: reply }) => {
      const question = data.questions.find(({ gap, view }) => gap.id === id && view.revision === revision);
      if (!question) throw stale();
      if (reply !== "skip" && !question.gap.choices.some(({ key }) => key === reply)) {
        throw new HubRequestError(400, "INVALID_REQUEST", "Invalid answer", "Choose one of the question’s answers.");
      }
      return { gap: question.gap, reply };
    }), writer);
    if (!outcomes) throw stale();
    if (outcomes.some(({ status }) => status === "saved" || status === "noted")) {
      if (outcomes.some(({ status }) => status === "saved")) await refreshKnowledgeChecks(writer, repoId, data.input.root);
      queueNativeRebuild(data.input.root, {}, location);
      ensureBackground({ ...location, env, entry });
    }
    const questions = outcomes.map((outcome): MachineSetupQuestion => {
      const view = data.questions.find(({ gap }) => gap === outcome.gap)!.view;
      return { ...view, outcome: outcome.status === "skipped" ? { status: "skipped" } : { status: outcome.status, line: outcome.line } };
    });
    return { questions };
  } finally { writer.close(); }
}
