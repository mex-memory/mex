import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { CircleAlert, CircleCheck, DatabaseZap, ExternalLink, HeartPulse, ListChecks, TriangleAlert } from "lucide-react";
import type { MachineHealth } from "@mex/hub-contracts/machine";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "../components/primitives/alert-dialog";
import { Button } from "../components/primitives/button";
import { getBugReport, getHealth, restoreCopy } from "./control-api";
import { useHealth, useSettingsActions, type ControlConnection } from "./data";
import { localDateTime } from "./local-time";
import { SettingsSection } from "./SettingsControls";
import type { SettingsPreview } from "./types";
import { CommandCard, HubPageHeader, PageRequestState } from "./ui";
import forms from "./knowledge-forms.module.css";
import shared from "./machine.module.css";
import styles from "./settings.module.css";

const copyDate = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
/** Keep the UTC date of the copy when formatting it in the browser’s locale. */
export function copyLabel(date: string) {
  return copyDate.format(new Date(date + "T12:00:00Z"));
}

const stateIcon = { ok: CircleCheck, warn: TriangleAlert, fail: CircleAlert } as const;
const stateWords = { ok: "Fine", warn: "Needs a look", fail: "Not working" } as const;

function BugReportActions({ bugReport }: { bugReport: () => Promise<string> }) {
  const [result, setResult] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(await bugReport());
      setResult("Copied. Review the details before pasting them into your issue.");
    } catch { setResult("Couldn’t copy. Run mex doctor --json in a terminal instead."); }
  }
  return (
    <>
      <span aria-live="polite" role="status">{result || "Nothing is sent automatically. GitHub issues are public."}</span>
      <Button onClick={() => void copy()} type="button" variant="outline">Copy bug report</Button>
      <a className={styles.issueLink} href="https://github.com/mex-memory/mex/issues/new" rel="noreferrer" target="_blank">
        Open GitHub issue <ExternalLink aria-hidden="true" />
      </a>
    </>
  );
}

/** Restore a dated copy after a plain confirm. Used on Health and on the full-page database state. */
function RestoreCopy({ date, restore, onRestored }: { date: string; restore: (date: string) => Promise<unknown>; onRestored?: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  async function run() {
    setBusy(true);
    setError("");
    try {
      await restore(date);
      setOpen(false);
      onRestored?.();
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "That copy couldn’t be restored. Run mex doctor in a terminal.");
    } finally { setBusy(false); }
  }
  return (
    <>
      <Button aria-haspopup="dialog" onClick={() => setOpen(true)} ref={trigger} type="button">Restore the {copyLabel(date)} copy</Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent className={forms.dialog} finalFocus={trigger} initialFocus={cancel}>
          <AlertDialogHeader>
            <AlertDialogTitle>Restore the {copyLabel(date)} copy?</AlertDialogTitle>
            <AlertDialogDescription>
              mex puts back its database as it was on {copyLabel(date)}. What it learned after that is lost. The damaged file is kept aside, not deleted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && <p className={forms.error} role="alert">{error}</p>}
          <AlertDialogFooter className={forms.dialogFooter}>
            <AlertDialogCancel ref={cancel}>Cancel</AlertDialogCancel>
            <Button disabled={busy} onClick={() => void run()} type="button">{busy ? "Restoring…" : "Restore"}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function DatabaseState({ database, restore, bugReport, onRestored }: {
  database: MachineHealth["database"]; restore?: (date: string) => Promise<unknown>; bugReport: () => Promise<string>; onRestored?: () => void;
}) {
  const newest = database.pendingRestore?.date ?? database.copies[0];
  return (
    <section aria-labelledby="database-heading" className={styles.dangerPanel} role="alert">
      <DatabaseZap aria-hidden="true" />
      <div>
        <h2 id="database-heading">mex can’t read its database</h2>
        <p>{database.message ?? "The file is damaged or unreadable."} Your agents keep working without mex until it’s fixed. Other pages show what they still can.</p>
        {database.code && <p className={styles.codeLine}>Error code <code>{database.code}</code></p>}
        {newest && restore ? (
          <>
            <p>{database.pendingRestore ? `A restore of the ${copyLabel(newest)} copy didn’t finish. Restore it again to finish.` : `mex makes a copy every day. The newest is from ${copyLabel(newest)}.`}</p>
            <div className={styles.dangerActions}><RestoreCopy date={newest} onRestored={onRestored} restore={restore} /></div>
          </>
        ) : <p>mex has no copy to restore yet.</p>}
        <p>You can also check the database from your terminal.</p>
        <CommandCard command="mex doctor" compact />
        <div className={styles.dangerActions}>
          <BugReportActions bugReport={bugReport} />
        </div>
      </div>
    </section>
  );
}

/** The full page when the database can't be read: what happened and the dated copy to restore. */
export function DatabaseProblemPage({ code, message, csrfToken, onRestored }: { code: string; message?: string; csrfToken?: string; onRestored?: () => void }) {
  const [database, setDatabase] = useState<MachineHealth["database"]>({ readable: false, code, message, copies: [] });
  useEffect(() => {
    // The checks start on the first read; ask a few more times until they finish.
    const controller = new AbortController();
    let timer: number | undefined;
    const read = (left: number) => {
      getHealth(controller.signal).then(snapshot => {
        if (snapshot.health) setDatabase(snapshot.health.database);
        if ((!snapshot.health || snapshot.updatingSince) && left > 0) timer = window.setTimeout(() => read(left - 1), 1_000);
      }, () => {});
    };
    read(10);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, []);
  const restore = csrfToken ? (date: string) => restoreCopy(date, { csrfToken, idempotencyKey: crypto.randomUUID() }) : undefined;
  return (
    <div className={styles.page}>
      <DatabaseState bugReport={() => getBugReport().then(report => report.text)} database={database} onRestored={onRestored} restore={restore} />
    </div>
  );
}

function HealthBody({ health, checkAgain, restore, bugReport }: {
  health: MachineHealth; checkAgain?: () => Promise<unknown>; restore?: (date: string) => Promise<unknown>; bugReport: () => Promise<string>;
}) {
  const { search } = useLocation();
  const [checking, setChecking] = useState(false);
  return (
    <div className={styles.sections}>
      {!health.database.readable && <DatabaseState bugReport={bugReport} database={health.database} restore={restore} />}
      <SettingsSection icon={HeartPulse} id="checks" title="Checks">
        <ul className={styles.checkList}>
          {health.checks.map(check => {
            const Icon = stateIcon[check.state];
            return (
              <li data-state={check.state} key={check.id}>
                <Icon aria-label={stateWords[check.state]} role="img" />
                <span>{check.text}</span>
                {check.action?.href && <Link className={shared.textLink} to={check.action.href + search}>{check.action.label}</Link>}
                {check.action?.command && <code>{check.action.command}</code>}
              </li>
            );
          })}
        </ul>
        <div className={styles.sectionFoot}>
          <span>Checked {localDateTime.format(new Date(health.checkedAt))}</span>
          {checkAgain && <Button disabled={checking} onClick={() => { setChecking(true); void checkAgain().finally(() => setChecking(false)); }} size="sm" type="button" variant="outline">
            {checking ? "Checking…" : "Run checks again"}</Button>}
        </div>
      </SettingsSection>
      <SettingsSection icon={ListChecks} id="problems" title="Problems this week">
        {health.problems.length ? (
          <div aria-label="Problems in the last 7 days" className={styles.tableScroll} role="region" tabIndex={0}>
            <table className={styles.storageTable}>
              <caption className={shared.srOnly}>Problems in the last 7 days</caption>
              <thead><tr><th scope="col">What happened</th><th scope="col">What to do</th><th scope="col">Times</th><th scope="col">Last</th></tr></thead>
              <tbody>
                {health.problems.map(problem => (
                  <tr key={problem.code + (problem.agent ?? "")}>
                    <td>{problem.meaning}<span className={styles.codeLine}><code>{problem.code}</code>{problem.agent && " · " + problem.agent}</span></td>
                    <td>{problem.action}</td>
                    <td>{problem.times}</td>
                    <td>{problem.last ? localDateTime.format(new Date(problem.last)) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className={styles.sectionNote}>No problems this week.</p>}
        <details className={styles.codeList}>
          <summary>What each error code means</summary>
          <dl>
            {health.codes.map(entry => <div key={entry.code}><dt><code>{entry.code}</code></dt><dd>{entry.meaning}. {entry.action}.</dd></div>)}
          </dl>
        </details>
      </SettingsSection>
      {health.database.readable && <SettingsSection icon={CircleAlert} id="report" title="Bug report">
        <p className={styles.sectionLead}>Paste the report into a new GitHub issue along with steps to reproduce the problem. It includes versions, checks and error codes. It excludes file contents, notes and full paths.</p>
        <div className={styles.sectionFoot}>
          <BugReportActions bugReport={bugReport} />
        </div>
      </SettingsSection>}
    </div>
  );
}

export default function HealthPage({ preview, live }: { preview?: SettingsPreview; live?: ControlConnection }) {
  const query = useHealth(live?.events ?? "open", !preview && Boolean(live));
  const actions = useSettingsActions(live ?? { events: "open", csrfToken: "", reportDataError: () => {} });
  const reportDataError = live?.reportDataError;
  useEffect(() => { if (query.error) reportDataError?.(query.error); }, [query.error, reportDataError]);
  const health = preview?.health ?? query.data?.health;
  return (
    <div className={styles.page}>
      <HubPageHeader level={2} subtitle="Whether mex works, what went wrong this week and what to do." title="Health" />
      {health ? (
        <HealthBody bugReport={preview?.bugReport ?? (() => getBugReport().then(report => report.text))}
          checkAgain={preview ? undefined : actions.checkAgain} health={health} restore={preview?.restore ?? (live ? actions.restore : undefined)} />
      ) : <PageRequestState error={query.isError} loading={!query.isError} name="Settings" retry={() => void query.refetch()} />}
    </div>
  );
}
