import type { MachineKnowledgeCheckout, MachineKnowledgeRules, MachineRuleUpdate, MachineRuleWrite } from "@mex/hub-contracts/machine";
import { Check, ChevronDown, CircleAlert, FileText, GitCompareArrows, RefreshCw } from "lucide-react";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { Button } from "../components/primitives/button";
import { CodeText } from "./CodeText";
import { HubProblemError } from "./api";
import type { ControlConnection } from "./data";
import { useRuleFiles } from "./knowledge-data";
import { ruleAgentLabels } from "./knowledge-labels";
import { KnowledgePatch } from "./knowledge-tools-patch";
import { KnowledgeToolScope, type KnowledgeToolsScope } from "./knowledge-tools-scope";
import { knowledgeSaveError, useKnowledgeWrite } from "./knowledge-write-state";
import type { KnowledgeToolsPreview } from "./types";
import styles from "./knowledge-tools.module.css";

const number = new Intl.NumberFormat();

function RuleTable({ files }: Pick<MachineKnowledgeRules, "files">) {
  const [expanded, setExpanded] = useState<string>();
  const id = useId();
  return <div className={styles.table}>
    <table aria-label="Rule files">
      <thead><tr><th scope="col">File</th><th scope="col">Rules read</th><th scope="col">Status</th></tr></thead>
      <tbody>{files.map(({ path, rules, unreadable, findings }, index) => {
        const key = path + index;
        const open = expanded === key;
        const detailId = id + "-" + index;
        const count = findings.filter(({ line }) => line !== undefined).length;
        const status = unreadable ? "Couldn’t read" : count ? count === 1 ? "1 line is out of date" : `${number.format(count)} lines are out of date`
          : findings.length ? "Needs a look" : "Agrees with mex";
        const Icon = unreadable || findings.length ? CircleAlert : Check;
        return <Fragment key={key}><tr data-attention={Boolean(unreadable || findings.length)}>
          <th scope="row">{findings.length ? <button type="button" aria-expanded={open} aria-controls={detailId}
            onClick={() => setExpanded(open ? undefined : key)}><code>{path}</code><ChevronDown aria-hidden /></button> : <code>{path}</code>}</th>
          <td>{unreadable ? "—" : number.format(rules)}</td>
          <td><span className={styles.status} data-attention={Boolean(unreadable || findings.length)}><Icon aria-hidden />{status}</span></td>
        </tr>
        {findings.length > 0 && <tr hidden={!open} id={detailId}><td colSpan={3} className={styles.ruleDetail}>
          <ul>{findings.map(({ line, reason }, index) => <li key={index}>{line && <code>{line}</code>}<span>{reason}</span></li>)}</ul>
        </td></tr>}</Fragment>;
      })}</tbody>
    </table>
  </div>;
}

function ConflictCard({ conflict, busy, save }: {
  conflict: MachineKnowledgeRules["conflicts"][number];
  busy: boolean;
  save: (choice: "1" | "2", done: () => void) => void;
}) {
  const [editing, setEditing] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLInputElement>(null);
  const [selection, choose] = useState<{ key: "1" | "2"; revision: string }>();
  const choice = selection?.revision === conflict.revision ? selection?.key : undefined;
  const reason = busy ? "Wait for the current action to finish." : choice ? undefined
    : selection ? "The rules changed. Review the options and choose again." : "Choose an answer first.";
  const reasonId = useId();
  const heading = useId();
  useEffect(() => { if (editing) first.current?.focus(); }, [editing]);
  function close() { setEditing(false); toggle.current?.focus(); }

  return <section className={styles.card} aria-labelledby={heading}>
    <h2 id={heading}><GitCompareArrows aria-hidden />Conflicting rules</h2>
    <p>{conflict.details.map((detail, index) => <Fragment key={index}>{index > 0 && " "}<CodeText text={detail} /></Fragment>)}
      {conflict.chosen && <> Your first answer was <strong><CodeText text={conflict.chosen} /></strong>.</>}
    </p>
    {conflict.gives ? <div><h3>Current rule for agents</h3><CodeText text={conflict.gives} /></div>
      : conflict.chosen && <p>No rule from this answer goes to your agents right now.</p>}
    <div className={styles.actions}>
      <Button ref={toggle} type="button" size="sm" variant="outline" aria-expanded={editing}
        onClick={() => { if (editing) close(); else { choose(undefined); setEditing(true); } }}>
        {conflict.chosen ? "Change answer" : "Answer question"}
      </Button>
    </div>
    {editing && <form className={styles.answerForm} onSubmit={event => { event.preventDefault(); if (choice && !busy) save(choice, close); }}>
      <fieldset disabled={busy}>
        <legend>{conflict.question}</legend>
        {conflict.choices.map(({ key, label }, index) => <label key={key}>
          <input type="radio" name={"answer-" + conflict.id} checked={choice === key} onChange={() => choose({ key, revision: conflict.revision })} ref={index === 0 ? first : undefined} />
          <CodeText text={label} />
        </label>)}
      </fieldset>
      <div className={styles.actions}>
        <Button size="sm" type="submit" disabled={Boolean(reason)} focusableWhenDisabled aria-describedby={reason ? reasonId : undefined}>Save answer</Button>
        {reason && <span id={reasonId} className={styles.small}>{reason}</span>}
      </div>
    </form>}
  </section>;
}

function UpdateCard({ update, pending, act }: {
  update?: MachineRuleUpdate;
  pending: boolean;
  act: (action: "preview" | "apply" | "now", revision?: string) => void;
}) {
  const heading = useId();
  const reasonId = useId();
  const waiting = update?.state === "waiting";
  const reviewing = update?.state === "preview" || update?.state === "changed";
  const reason = pending ? "Wait for the current action to finish."
    : reviewing && update.files.some(({ masked }) => masked) ? "A change is hidden. Review it in your editor first." : undefined;
  return <section className={styles.updateCard} aria-labelledby={heading}>
    <div className={styles.updateIntro}>
      <div>
        <h2 id={heading}><RefreshCw aria-hidden />Update rule files</h2>
        <p>Review changes to the generated files before applying them.</p>
      </div>
      {!waiting && <Button type="button" disabled={Boolean(reason)} focusableWhenDisabled aria-describedby={reason ? reasonId : undefined}
        onClick={() => act(reviewing ? "apply" : "preview", update?.revision)}>{reviewing ? "Apply update" : "Preview changes"}</Button>}
      {reason && <span className={styles.small} id={reasonId}>{reason}</span>}
    </div>
    {update?.message && <p className={styles.updateStatus} role="status">{update.message}</p>}
    {update && (reviewing || waiting) && (update.files.length ? <div className={styles.diff} aria-label="Changes to rule files">
      {update.files.map(({ path, patch }, index) => <div key={path + index}><h3><code>{path}</code></h3><KnowledgePatch patch={patch} /></div>)}
    </div> : <p className={styles.updateStatus}>No changes to generated rule files.</p>)}
    {waiting && <div className={styles.updateStatus}>
      <span role="status">mex will wait for the {update.agents.map(agent => ruleAgentLabels[agent]).join(" and ")} {update.agents.length > 1 ? "sessions" : "session"} in this checkout to end.</span>
      <Button size="sm" type="button" variant="outline" disabled={Boolean(reason)} focusableWhenDisabled aria-describedby={reason ? reasonId : undefined}
        onClick={() => act("now", update.revision)}>Update now anyway</Button>
    </div>}
  </section>;
}

function RulesCheckout({ scope, rules, retryRead, writeRules }: {
  scope: MachineKnowledgeCheckout;
  rules?: MachineKnowledgeRules;
  retryRead?: () => void;
  writeRules: KnowledgeToolsPreview["writeRules"];
}) {
  const write = useKnowledgeWrite();
  const [preview, setPreview] = useState<MachineRuleUpdate>();
  const [message, setMessage] = useState("");
  const update = preview?.state === "preview" || preview?.state === "changed" ? preview : rules?.update ?? preview;

  function act(action: MachineRuleWrite, done?: () => void) {
    setMessage("");
    void write.run(retry => writeRules(action, retry), result => {
      if ("answer" in result) { setMessage(result.answer); if (result.answer === "Answer saved.") done?.(); }
      else setPreview(result);
    }, error => setMessage(error instanceof HubProblemError && error.problem?.code === "MEX_BUSY"
      ? "Couldn't save; try again." : knowledgeSaveError(error, "Couldn't save; try again.")));
  }

  return <>
    <header className={styles.intro}>
      <h2>Agent instructions</h2>
      <p>Your agents read these files directly. Open a flagged file to check its instructions.</p>
    </header>
    {(rules?.updatingSince || !rules && !retryRead) && <p className={styles.small} role="status">{rules?.files.length ? "Updating rule files…" : "Reading rule files…"}</p>}
    {retryRead ? <div className={styles.actions} role="status">
      <p>{rules ? "Couldn’t refresh the rule files. You may be seeing an older version." : "Couldn’t read the rule files."}</p>
      <Button onClick={retryRead} size="sm" type="button" variant="outline">Retry</Button>
    </div> : rules?.issue && <p role="status">{rules.issue}</p>}
    {rules && (rules.files.length > 0 ? <RuleTable files={rules.files} />
      : !rules.issue && !rules.updatingSince && <p>No rule files found.</p>)}
    {rules?.conflicts.map(conflict => <ConflictCard key={conflict.id} conflict={conflict}
      busy={write.pending || update?.state === "waiting"} save={(choice, done) =>
        act({ ...scope, action: "answer", id: conflict.id, revision: conflict.revision, choice }, done)} />)}
    {rules?.generated.length ? <section className={styles.card} aria-label="Generated by mex">
      <h2><FileText aria-hidden />Generated by mex</h2>
      <ul className={styles.generated}>{rules.generated.map(({ path, sharing }) =>
        <li key={sharing + path}><code>{path}</code><span>{sharing === "local" ? "Personal" : "Team"}</span></li>)}</ul>
    </section> : null}
    {rules && !rules.issue && <UpdateCard update={update} pending={write.pending} act={(action, revision) => {
      if (action === "preview") act({ ...scope, action });
      else if (revision) act({ ...scope, action, revision });
    }} />}
    {(message || write.pending) && <p role="status">{message || write.status || "Working on the rule files…"}</p>}
  </>;
}

function LiveRules({ scope, live }: { scope: MachineKnowledgeCheckout; live: ControlConnection }) {
  const { query, write } = useRuleFiles(scope, live);
  return <RulesCheckout scope={scope} rules={query.data} writeRules={write} retryRead={query.isError ? () => void query.refetch() : undefined} />;
}

export function KnowledgeRules({ tools, live, ...scope }: KnowledgeToolsScope &
  ({ tools: KnowledgeToolsPreview; live?: undefined } | { tools?: undefined; live: ControlConnection })) {
  return <KnowledgeToolScope {...scope} page="rules">{(checkout, repoId) => live
    ? <LiveRules key={checkout} scope={{ checkout, repoId }} live={live} />
    : <RulesCheckout key={checkout} scope={{ checkout, repoId }} rules={tools.readRules({ checkout, repoId })} writeRules={tools.writeRules} />}
  </KnowledgeToolScope>;
}
