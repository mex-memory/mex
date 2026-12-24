import { useRef, useState } from "react";
import { Archive } from "lucide-react";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "../components/primitives/alert-dialog";
import { Button } from "../components/primitives/button";
import { SettingsSection } from "./SettingsControls";
import { useSettingsActions, type ControlConnection } from "./data";
import { storageSize } from "./format-size";
import { useLiveSettings } from "./settings-source";
import type { MachineStorage, SettingsPreview } from "./types";
import { ControlToast, HubPageHeader, PageRequestState } from "./ui";
import forms from "./knowledge-forms.module.css";
import shared from "./machine.module.css";
import styles from "./settings.module.css";

type RepoStorage = NonNullable<MachineStorage["repos"]>[number];
type Pending = { repo: RepoStorage; action: "clearCache" | "remove" };
type RepoAction = NonNullable<SettingsPreview["repoAction"]>;

function ConfirmAction({ pending, run, onClose, finalFocus }: {
  pending: Pending | null; run?: RepoAction; onClose: (notice?: string) => void; finalFocus: () => HTMLElement | false;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cancel = useRef<HTMLButtonElement>(null);
  const repo = pending?.repo;
  const clear = pending?.action === "clearCache";

  async function confirm() {
    if (!pending || !run) return;
    setBusy(true);
    setError("");
    try {
      const result = await run(pending.repo.repoId, pending.action === "clearCache"
        ? { action: "clearCache", confirmed: true } : { action: "remove", keepData: false, confirmed: true });
      onClose(result.notice);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "That didn’t work. Try again.");
    } finally { setBusy(false); }
  }

  return (
    <AlertDialog open={pending !== null} onOpenChange={(open) => { if (!open) { setError(""); onClose(); } }}>
      <AlertDialogContent className={forms.dialog} finalFocus={finalFocus} initialFocus={cancel}>
        {repo && (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>{clear ? `Clear the cache for ${repo.repo}?` : `Delete everything mex keeps for ${repo.repo}?`}</AlertDialogTitle>
              <AlertDialogDescription>
                {clear
                  ? `This frees ${storageSize(repo.cacheBytes)}. mex rebuilds the code map and file index. Your knowledge stays.`
                  : `${storageSize(repo.knowledgeBytes + repo.cacheBytes)}: ${repo.personalItems} personal ${repo.personalItems === 1 ? "item" : "items"}, session details, and its cache. This can’t be undone.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {!clear && (
              <ul className={styles.consequences}>
                {repo.deepAnalysisRunning && <li className={styles.warningNote}>Deep analysis is running for this repo. It stops first.</li>}
                <li>Team rules committed to the repo stay. They belong to the team.</li>
                <li>mex stops working in this repo until you set it up again.</li>
              </ul>
            )}
            {error && <p className={forms.error} role="alert">{error}</p>}
            <AlertDialogFooter className={forms.dialogFooter}>
              <AlertDialogCancel ref={cancel}>Cancel</AlertDialogCancel>
              <Button className={clear ? undefined : styles.dangerAction} disabled={busy || !run} onClick={() => void confirm()} type="button"
                variant={clear ? "default" : "destructive"}>
                {busy ? (clear ? "Clearing…" : "Deleting…") : clear ? "Clear cache" : `Delete ${storageSize(repo.knowledgeBytes + repo.cacheBytes)}`}
              </Button>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}

function StorageBreakdown({ storage }: { storage: MachineStorage }) {
  if (!storage.repos || !storage.totalBytes) return null;
  const categories = [
    { key: "knowledge", label: "Knowledge", bytes: storage.repos.reduce((sum, repo) => sum + repo.knowledgeBytes, 0) },
    { key: "cache", label: "Cache", bytes: storage.repos.reduce((sum, repo) => sum + repo.cacheBytes, 0) },
  ];
  if (storage.mexBytes !== undefined) categories.push({ key: "shared", label: "mex files", bytes: storage.mexBytes });
  const accounted = categories.reduce((sum, item) => sum + item.bytes, 0);
  if (accounted > storage.totalBytes) return null;
  if (accounted < storage.totalBytes) categories.push({ key: "other", label: "Other", bytes: storage.totalBytes - accounted });
  return (
    <div className={styles.breakdown}>
      <div aria-hidden="true" className={styles.usageBar}>
        {categories.map(item => <span data-part={item.key} key={item.key} style={{ flexGrow: item.bytes }} />)}
      </div>
      <dl>
        {categories.map(item => (
          <div key={item.key}>
            <dt><span aria-hidden="true" data-part={item.key} />{item.label}</dt>
            <dd>{storageSize(item.bytes)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function StorageTable({ storage, homePath, run }: { storage: MachineStorage; homePath: string; run?: RepoAction }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState("");
  const trigger = useRef<HTMLElement | null>(null);
  const repos = storage.repos ?? [];
  const total = storage.totalBytes;
  const open = (repo: RepoStorage, action: Pending["action"], element: HTMLElement) => {
    trigger.current = element;
    setPending({ repo, action });
  };
  return (
    <SettingsSection icon={Archive} id="storage" title={`${storage.partial ? "At least " : ""}${storageSize(total)} used by mex`}>
      <p className={styles.storagePath}>Local data folder <code>{homePath}</code></p>
      {storage.partial && <p className={styles.sectionNote}>Some files couldn’t be measured. Totals include only the files mex could read.</p>}
      <StorageBreakdown storage={storage} />
      <div aria-label="Space used per repo" className={styles.tableScroll} role="region" tabIndex={0}>
        <table className={styles.storageTable + " " + styles.repoStorage}>
          <caption className={shared.srOnly}>Space used per repo</caption>
          <thead><tr><th scope="col">Repo</th><th scope="col">Knowledge</th><th scope="col">Cache</th><th scope="col">Total</th><th scope="col"><span className={shared.srOnly}>Actions</span></th></tr></thead>
          <tbody>
            {repos.map(repo => (
              <tr key={repo.repoId}>
                <th scope="row">{repo.repo}</th>
                <td data-label="Knowledge">{storageSize(repo.knowledgeBytes)}</td>
                <td data-label="Cache">{storageSize(repo.cacheBytes)}</td>
                <td data-label="Total">{storageSize(repo.knowledgeBytes + repo.cacheBytes)}</td>
                <td className={styles.tableActions}>
                  <Button aria-haspopup="dialog" aria-label={`Clear cache for ${repo.repo}`} disabled={!run || repo.cacheBytes === 0}
                    onClick={(event) => open(repo, "clearCache", event.currentTarget)} size="sm" type="button" variant="outline">Clear cache</Button>
                  <Button aria-haspopup="dialog" aria-label={`Delete data for ${repo.repo}`} className={styles.dangerAction} disabled={!run}
                    onClick={(event) => open(repo, "remove", event.currentTarget)} size="sm" type="button" variant="destructive">Delete data</Button>
                </td>
              </tr>
            ))}
            {repos.length === 0 && <tr><td colSpan={5}>{storage.partial || !storage.repos ? "Per-repo storage is unavailable." : "No repo has data yet."}</td></tr>}
            {storage.mexBytes !== undefined && <tr><th scope="row">mex files</th><td colSpan={2}>Database, settings and hook records</td><td data-label="Total">{storageSize(storage.mexBytes)}</td><td /></tr>}
          </tbody>
          <tfoot><tr><th scope="row">Total</th><td colSpan={2} /><td>{storage.partial && "At least "}{storageSize(total)}</td><td /></tr></tfoot>
        </table>
      </div>
      <dl className={styles.storageTerms}>
        <div><dt>Cache</dt><dd>The code map and file index. Clearing it is safe. mex rebuilds it automatically.</dd></div>
        <div><dt>Knowledge</dt><dd>Personal items, session details and mex’s records for the repo. Deleting it can’t be undone.</dd></div>
      </dl>
      <p className={styles.sectionNote}>Session details are kept for {storage.retention.captureDays} days, up to {storage.retention.captureMegabytes} MB.</p>
      <ConfirmAction finalFocus={() => trigger.current ?? false} onClose={(message) => { setPending(null); if (message) setNotice(message); }}
        pending={pending} run={run} />
      <ControlToast dismissLabel="Dismiss storage message" message={notice} onDismiss={() => setNotice("")} />
    </SettingsSection>
  );
}

export default function StoragePage({ preview, live }: { preview?: SettingsPreview; live?: ControlConnection }) {
  const connected = useLiveSettings(preview ? undefined : live);
  const actions = useSettingsActions(live ?? { events: "open", csrfToken: "", reportDataError: () => {} });
  const source = preview ?? connected.preview;
  const run = preview ? preview.repoAction : live ? actions.repoAction : undefined;
  return (
    <div className={styles.page}>
      <HubPageHeader level={2} subtitle="Manage local files and clear caches by repo." title="Storage" />
      {source ? <StorageTable homePath={source.settings.about.homePath} run={!preview && connected.readOnly ? undefined : run} storage={source.settings.storage} />
        : <PageRequestState name="Settings" {...connected.load} />}
    </div>
  );
}
