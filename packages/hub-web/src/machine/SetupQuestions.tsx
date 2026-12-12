import { useId, useRef, useState } from "react";
import type { MachineSetupAnswerRequest, MachineSetupQuestion } from "@mex/hub-contracts/machine";
import { Button } from "../components/primitives/button";
import type { ControlConnection } from "./data";
import { knowledgeSaveError, retryKnowledgeBusy, useKnowledgeWrite } from "./knowledge-write-state";
import { setupActions } from "./setup-api";
import { SetupText } from "./SetupText";
import type { SetupControls } from "./types";
import styles from "./setup-journey.module.css";

export interface SetupQuestionGroup {
  id: string;
  name: string;
  questions: readonly MachineSetupQuestion[];
  waiting?: boolean;
  unread?: boolean;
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
      <legend><SetupText text={question.question} /></legend>
      {details.map((detail, index) => <p className={styles.detail} key={index}><SetupText text={detail} /></p>)}
      {question.outcome
        ? <p className={question.outcome.status === "not saved" ? styles.error : styles.detail}>
          <SetupText text={question.outcome.status === "skipped" ? "Skipped" : question.outcome.line} />
        </p>
        : question.choices.map(({ key, label, evidence }, index) => {
          const evidenceId = evidence ? id + "-" + index : undefined;
          return (
            <label className={styles.choice} key={key}>
              <input aria-describedby={evidenceId} aria-labelledby={id + "-label-" + index} type="radio" name={id}
                checked={picked === key} onChange={() => choose(key as Choice)} />
              <span>
                <span id={id + "-label-" + index}><SetupText text={label} />{question.suggested === key && " · Suggested"}</span>
                {evidence && <small id={evidenceId}><SetupText text={evidence} /></small>}
              </span>
            </label>
          );
        })}
    </fieldset>
  );
}

export function SetupQuestions({ groups, live, preview, disabled, onContinue, onRetry, refresh }: {
  groups: readonly SetupQuestionGroup[];
  live?: ControlConnection;
  preview?: SetupControls;
  disabled?: boolean;
  onContinue?: () => void;
  onRetry?: () => void;
  refresh?: () => Promise<void>;
}) {
  const section = useRef<HTMLElement>(null);
  const id = useId();
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [outcomes, setOutcomes] = useState<Record<string, MachineSetupQuestion>>({});
  const [feedback, setFeedback] = useState<Record<string, string>>({});
  const write = useKnowledgeWrite();
  const latest = useRef(groups);
  latest.current = groups;
  const pending = (group: SetupQuestionGroup) => group.questions.filter(q => !q.outcome && !outcomes[questionKey(group, q)]);
  const hasQuestions = groups.some(group => pending(group).length);
  const hasSelection = groups.some(group => pending(group).some(q => choices[questionKey(group, q)]));
  const stale = groups.some(group => group.unread);
  const locked = write.pending || disabled || live?.events === "reconnecting";

  function submit(skip: boolean) {
    if (locked) return;
    section.current?.focus({ preventScroll: true });
    setFeedback({});
    const visible = new Set(groups.flatMap(group => group.questions.map(question => questionKey(group, question))));
    if (!live) {
      for (const group of groups) {
        if (skip) preview?.skipQuestions(group.id);
        else for (const question of pending(group)) {
          const choice = choices[questionKey(group, question)];
          if (choice) preview?.replyToQuestion(group.id, question.id, choice);
        }
      }
      onContinue?.();
      return;
    }

    void write.run(async onRetry => {
      let ok = true;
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
          ok &&= !rejected;
          setFeedback(previous => ({ ...previous, [group.id]: rejected ? "MEX couldn’t save every answer here." : skip ? "Skipped." : "Saved." }));
        } catch (error) {
          ok = false;
          live.reportDataError(error);
          const message = knowledgeSaveError(error, "Couldn’t save. Try again.");
          setFeedback(previous => ({ ...previous, [group.id]: message }));
        }
      }
      await refresh?.();
      const late = latest.current.some(group => group.questions.some(q => !q.outcome && !visible.has(questionKey(group, q))));
      return ok && !late;
    }, ok => { if (ok) onContinue?.(); }, live.reportDataError);
  }

  return (
    <section className={styles.questions} aria-labelledby={id} ref={section} tabIndex={-1}>
      <h2 id={id} className={onContinue ? styles.srOnly : undefined}>Setup questions</h2>
      {groups.map(group => {
        const pendingHere = pending(group);
        const results = [
          ...group.questions.filter(question => question.outcome),
          ...Object.entries(outcomes).flatMap(([key, question]) => key === questionKey(group, question) ? [question] : []),
        ];
        return (
          <section className={styles.repoQuestions} aria-label={group.name + " questions"} key={group.id}>
            {(pendingHere.length > 0 || results.length > 0) && <h3 className={styles.repoName}>{group.name}</h3>}
            {!pendingHere.length && !results.length && <p className={styles.empty}>
              {group.unread ? `Couldn’t read questions for ${group.name}.` : group.waiting ? `MEX is still checking ${group.name}.` : `${group.name} has none.`}
            </p>}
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
      {(hasQuestions || onContinue || stale && onRetry) && <div className={styles.footer}>
        <Button disabled={locked || hasQuestions && !hasSelection} focusableWhenDisabled type="button" onClick={() => submit(false)}>
          {onContinue ? hasQuestions ? "Save and continue" : "Continue" : "Save answers"}
        </Button>
        {hasQuestions && <Button disabled={locked} focusableWhenDisabled variant="outline" type="button" onClick={() => submit(true)}>
          Skip for now
        </Button>}
        {hasQuestions && <span className={styles.empty}>Skipped questions wait in Review.</span>}
        {stale && onRetry && <Button variant="outline" type="button" onClick={onRetry}>Try again</Button>}
        <p role="status">{write.status ?? (write.pending ? "Saving…" : "")}</p>
      </div>}
    </section>
  );
}
