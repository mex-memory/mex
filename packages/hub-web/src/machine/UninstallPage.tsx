import { useEffect, useId, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { PackageX, RotateCcw, ShieldCheck, TriangleAlert } from "lucide-react";
import type { MachineUninstallResult } from "@mex/hub-contracts/machine";
import { Button, buttonVariants } from "../components/primitives/button";
import { Input } from "../components/primitives/input";
import { useSettingsActions, useUninstallPreview, type ControlConnection } from "./data";
import { storageSize } from "./format-size";
import { saveRemovedOutcome } from "./removed-outcome";
import { RemovedPage } from "./RemovedPage";
import { dashboardPath } from "./routes";
import { SettingsSection } from "./SettingsControls";
import type { MachineUninstallPreview, SettingsPreview } from "./types";
import { UninstallChanges } from "./UninstallChanges";
import { HubPageHeader, PageRequestState } from "./ui";
import forms from "./knowledge-forms.module.css";
import styles from "./settings.module.css";

const PROGRAM_COMMAND = "npm uninstall -g mex-agent";

function UninstallForm({ preview, run, issue, load }: {
  preview: MachineUninstallPreview; run?: (request: { purge: boolean; typed?: string }) => Promise<MachineUninstallResult>;
  issue?: string; load?: { loading?: boolean; error?: boolean; retry?: () => void };
}) {
  const { search } = useLocation();
  const [purge, setPurge] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<MachineUninstallResult>();
  const typedId = useId();
  const agents = preview.agents ?? [];
  const deep = preview.deepAnalysis ?? [];
  const sessions = preview.runningSessions ?? 0;
  const dataFolders = <><code>{preview.dataPath}</code>{preview.additionalDataPath && <> and <code>{preview.additionalDataPath}</code></>}</>;
  const confirmed = !purge || typed.trim().toLowerCase() === "delete";

  async function uninstall() {
    if (!run || !confirmed) return;
    setBusy(true);
    setError("");
    try {
      const result = await run({ purge, typed: purge ? typed.trim() : undefined });
      saveRemovedOutcome(result);
      setDone(result);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "mex couldn’t finish the uninstall. Run mex uninstall in a terminal.");
    } finally { setBusy(false); }
  }

  if (done) return <RemovedPage outcome={done} />;
  return (
    <div className={styles.sections}>
      <SettingsSection icon={RotateCcw} id="puts-back" title="What changes">
        <ul className={styles.consequences}>
          {agents.map(agent => <li key={agent.name}>Remove {agent.hooks} mex {agent.hooks === 1 ? "hook" : "hooks"} from {agent.name}.</li>)}
          {agents.length === 0 && <li>Restore the agent settings mex changed.</li>}
          <li>Undo the setup changes mex made in your repos.</li>
          <li>Stop background work.</li>
          {deep.map(repo => <li className={styles.warningNote} key={repo}>Deep analysis is running for {repo}. It stops first.</li>)}
        </ul>
        {preview.partial && <p className={styles.sectionNote}>Some files couldn’t be listed. The size shown is a minimum.</p>}
        <div className={styles.sectionFoot}><UninstallChanges purge={purge} issue={issue} load={load} preview={preview} /></div>
      </SettingsSection>
      <SettingsSection icon={ShieldCheck} id="stays" title="What stays">
        <ul className={styles.consequences}>
          {!purge && <li>Your saved data in {dataFolders} ({preview.partial ? "at least " : ""}{storageSize(preview.dataSize)}).</li>}
          <li>Your own agent settings and team rules committed to your repos.</li>
          <li>The command-line program. To remove it afterward, run <code>{PROGRAM_COMMAND}</code>.</li>
        </ul>
      </SettingsSection>
      {sessions > 0 && (
        <p className={styles.warningPanel} role="note">
          <TriangleAlert aria-hidden="true" />
          {sessions === 1 ? "1 agent session is running." : `${sessions} agent sessions are running.`} Your agents keep working without mex from their next step.
        </p>
      )}
      <SettingsSection icon={PackageX} id="uninstall" title="Uninstall mex">
        <div className={styles.purge}>
          <label className={styles.purgeChoice}>
            <input checked={purge} disabled={busy} onChange={(event) => { setPurge(event.target.checked); setTyped(""); }} type="checkbox" />
            <span>Also delete all mex data ({preview.partial ? "at least " : ""}{storageSize(preview.dataSize)}). This can’t be undone.</span>
          </label>
          {purge && (
            <div className={styles.purgeConfirm}>
              <label htmlFor={typedId}>Type <strong>delete</strong> to confirm</label>
              <Input autoComplete="off" disabled={busy} id={typedId} onChange={(event) => setTyped(event.target.value)} value={typed} />
            </div>
          )}
        </div>
        {error && <p className={forms.error} role="alert">{error}</p>}
        <div className={styles.sectionFoot}>
          <Link className={buttonVariants({ variant: "outline" })} to={dashboardPath("general") + search}>Cancel</Link>
          <Button className={styles.dangerAction} disabled={busy || !confirmed || !run} onClick={() => void uninstall()} type="button" variant="destructive">
            {busy ? "Uninstalling…" : purge ? "Uninstall and delete data" : "Uninstall mex"}
          </Button>
        </div>
      </SettingsSection>
    </div>
  );
}

export default function UninstallPage({ preview, live }: { preview?: SettingsPreview; live?: ControlConnection }) {
  const query = useUninstallPreview(live?.events ?? "open", !preview && Boolean(live));
  const actions = useSettingsActions(live ?? { events: "open", csrfToken: "", reportDataError: () => {} });
  const reportDataError = live?.reportDataError;
  useEffect(() => { if (query.error) reportDataError?.(query.error); }, [query.error, reportDataError]);
  const data = preview?.uninstall ?? query.data?.preview;
  const load = { loading: !data && !query.isError && !query.data?.issue, error: query.isError, retry: () => void query.refetch() };
  return (
    <div className={styles.page}>
      <HubPageHeader level={2} subtitle="Disconnect mex from your agents and repos. Your saved data stays on this computer by default." title="Uninstall" />
      {data ? <UninstallForm issue={query.data?.issue} load={load} preview={data} run={preview ? preview.uninstallMex : live ? actions.uninstall : undefined} />
        : <PageRequestState name="the uninstall preview" {...load} />}
    </div>
  );
}
