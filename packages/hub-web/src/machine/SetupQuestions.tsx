import { useId, useRef, useState } from "react";
import type { MachineSetupAnswerRequest, MachineSetupQuestion } from "@mex/hub-contracts/machine";
import { Button } from "../components/primitives/button";
import type { ControlConnection } from "./data";
import { knowledgeSaveError, retryKnowledgeBusy, useKnowledgeWrite } from "./knowledge-write-state";
import { setupActions } from "./setup-api";
import { CodeText } from "./CodeText";
import type { SetupControls } from "./types";
import styles from "./setup-journey.module.css";

interface SetupQuestionGroup {
  id: string;
  name: string;
  questions: readonly MachineSetupQuestion[];
}

type Choice = "1" | "2" | "3";
const questionKey = (group: SetupQuestionGroup, question: MachineSetupQuestion) =>
  JSON.stringify([group.id, question.id, question.revision]);

function Question({ question, picked, choose, disabled }: {
  question: MachineSetupQuestion;
  picked?: Choice;
  choose: (key: Choice) => void;
  disabled: boolean;
}) {
  const id = useId();
  const evidence = new Set(question.choices.map(choice => choice.evidence));
  const details = question.details.filter(detail => !evidence.has(detail));

  return (
    <fieldset className={styles.question} disabled={disabled}>
      <legend><CodeText text={question.question} /></legend>
      {details.map((detail, index) => <p className={styles.detail} key={index}><CodeText text={detail} /></p>)}
      {question.outcome
        ? <p className={question.outcome.status === "not saved" ? styles.error : styles.detail}>
          <CodeText text={question.outcome.status === "skipped" ? "Skipped" : question.outcome.line} />
        </p>
        : question.choices.map(({ key, label, evidence }, index) => {
          const evidenceId = evidence ? id + "-" + index : undefined;
          return (
            <label className={styles.choice} key={key}>
              <input aria-describedby={evidenceId} aria-labelledby={id + "-label-" + index} type="radio" name={id}
                checked={picked === key} onChange={() => choose(key as Choice)} />
              <span>
                <span id={id + "-label-" + index}><CodeText text={label} />{question.suggested === key && " · Suggested"}</span>
                {evidence && <small id={evidenceId}><CodeText text={evidence} /></small>}
              </span>
            </label>
          );
        })}
    </fieldset>
  );
}

export function SetupQuestions({ groups, live, preview, disabled, refresh }: {
  groups: readonly SetupQuestionGroup[];
  live?: ControlConnection;
  preview?: SetupControls;
  disabled?: boolean;
  refresh?: () => Promise<void>;
}) {
  const section = useRef<HTMLElement>(null);
  const id = useId();
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [outcomes, setOutcomes] = useState<Record<string, MachineSetupQuestion>>({});
  const [feedback, setFeedback] = useState<Record<string, string>>({});
  const write = useKnowledgeWrite();
  const pending = (group: SetupQuestionGroup) => group.questions.filter(q => !q.outcome && !outcomes[questionKey(group, q)]);
  const hasQuestions = groups.some(group => pending(group).length);
  const hasSelection = groups.some(group => pending(group).some(q => choices[questionKey(group, q)]));
  const locked = write.pending || disabled || live?.events === "reconnecting";

  function submit(skip: boolean) {
    if (locked) return;
    section.current?.focus({ preventScroll: true });
    setFeedback({});
    if (!live) {
      for (const group of groups) {
        if (skip) preview?.skipQuestions(group.id);
        else for (const question of pending(group)) {
          const choice = choices[questionKey(group, question)];
          if (choice) preview?.replyToQuestion(group.id, question.id, choice);
        }
      }
      return;
    }

    void write.run(async onRetry => {
      for (const group of groups) {
        const active = pending(group);
        const answers = active.flatMap<{ question: { id: string; revision: string }; choice: Choice | "skip" }>(question => {
          const choice: Choice | "skip" | undefined = skip ? "skip" : choices[questionKey(group, question)];
          return choice && question.revision ? [{ question: { id: question.id, revision: question.revision }, choice }] : [];
        });
        if (!answers.length) continue;
        const request: MachineSetupAnswerRequest = skip
          ? { action: "skipAll", questions: answers.map(({ question }) => question) }
          : { action: "answerMany", answers };
        const key = crypto.randomUUID();
        try {
          const result = await retryKnowledgeBusy(() => setupActions(group.id, live.csrfToken).answer(request, key), onRetry);
          setOutcomes(previous => ({ ...previous, ...Object.fromEntries(result.questions.map(question => [questionKey(group, question), question])) }));
          const rejected = result.questions.some(({ outcome }) => outcome?.status === "not saved");
          setFeedback(previous => ({ ...previous, [group.id]: rejected ? "mex couldn’t save every answer here." : skip ? "Skipped." : "Saved." }));
        } catch (error) {
          live.reportDataError(error);
          const message = knowledgeSaveError(error, "Couldn’t save. Try again.");
          setFeedback(previous => ({ ...previous, [group.id]: message }));
        }
      }
      await refresh?.();
    }, () => {}, live.reportDataError);
  }

  if (!groups.some(group => group.questions.length) && !Object.keys(outcomes).length) return null;
  return (
    <section className={styles.questions} aria-labelledby={id} ref={section} tabIndex={-1}>
      <h2 id={id}>Setup questions</h2>
      {groups.map(group => {
        const pendingHere = pending(group);
        const results = [
          ...group.questions.filter(question => question.outcome),
          ...Object.entries(outcomes).flatMap(([key, question]) => key === questionKey(group, question) ? [question] : []),
        ];
        if (!pendingHere.length && !results.length) return null;
        return (
          <section className={styles.repoQuestions} aria-label={group.name + " questions"} key={group.id}>
            <h3 className={styles.repoName}>{group.name}</h3>
            {pendingHere.map(question => {
              const key = questionKey(group, question);
              return <Question key={key} question={question} picked={choices[key]} disabled={Boolean(locked)}
                choose={choice => setChoices(previous => ({ ...previous, [key]: choice }))} />;
            })}
            {results.filter((question, index) => results.findIndex(other => other.id === question.id) === index).map(question =>
              <Question key={questionKey(group, question)} question={question} disabled={false} choose={() => {}} />)}
            {feedback[group.id] && <p className={styles.empty} role="status">{group.name} · {feedback[group.id]}</p>}
          </section>
        );
      })}
      {hasQuestions && <div className={styles.footer}>
        <Button disabled={locked || !hasSelection} focusableWhenDisabled type="button" onClick={() => submit(false)}>
          Save answers
        </Button>
        <Button disabled={locked} focusableWhenDisabled variant="outline" type="button" onClick={() => submit(true)}>
          Skip for now
        </Button>
        <span className={styles.empty}>Skipped questions wait in Review.</span>
        <p role="status">{write.status ?? (write.pending ? "Saving…" : "")}</p>
      </div>}
    </section>
  );
}
