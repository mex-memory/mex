import { useRef, useState } from "react";
import { ChevronRight, EyeOff, FileText, ShieldCheck, X } from "lucide-react";
import { Button } from "../components/primitives/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../components/primitives/dialog";
import { storageSize } from "./format-size";
import type { MachineUninstallPreview } from "./types";
import { PageRequestState, type PageLoad } from "./ui";
import styles from "./settings.module.css";
import uninstall from "./uninstall-preview.module.css";

type Change = MachineUninstallPreview["changes"][number];

function ChangeCard({ change }: { change: Change }) {
  return (
    <li className={uninstall.change}>
      <details>
        <summary>
          <ChevronRight aria-hidden="true" />
          <span>{change.entry.replace(/\bMEX\b/g, "mex")}</span>
          <code>{change.path}</code>
        </summary>
        <dl className={uninstall.values}>
          <div><dt>Before mex</dt><dd>{change.before ?? "Not present"}</dd></div>
          <div><dt>With mex</dt><dd>{change.mexValue}</dd></div>
          <div><dt>After uninstall</dt><dd>{change.restores ?? "Not present"}</dd></div>
        </dl>
      </details>
      {change.note && <p className={styles.sectionNote}>{change.note}</p>}
    </li>
  );
}

const retainedLabels = {
  personalRule: "Personal rule file", gitExclude: "Git ignore settings for personal rules",
  teamRule: "Shared rule file", teamKnowledge: "Shared knowledge",
};

function RetainedFiles({ notRemoved, dataPath, dataSize, additionalDataPath, partial, purge }: MachineUninstallPreview & { purge?: boolean }) {
  return (
    <aside className={uninstall.retained}>
      <h3><ShieldCheck aria-hidden="true" /> Files that stay</h3>
      {notRemoved.length > 0 ? (
        <ul role="list">
          {notRemoved.map(({ path, kind }) => (
            <li key={path}>
              {kind === "gitExclude" ? <EyeOff aria-hidden="true" /> : <FileText aria-hidden="true" />}
              <div>
                <span>{retainedLabels[kind]}</span>
                <code>{path}</code>
              </div>
            </li>
          ))}
        </ul>
      ) : <p>No retained files listed.</p>}
      <div className={uninstall.data}>
        <p>{purge ? "Data marked for deletion in" : "Your data stays in"} <code>{dataPath}</code>{additionalDataPath && <> and <code>{additionalDataPath}</code></>} ({partial ? "at least " : ""}{storageSize(dataSize)}).</p>
        <p>{purge ? "Deleting this data can’t be undone." : "You can choose to delete it on the previous screen."}</p>
      </div>
    </aside>
  );
}

/** Every change, for people who want the detail behind the counts. */
export function UninstallChanges({ preview, load, issue, purge }: { preview?: MachineUninstallPreview; purge?: boolean; load?: PageLoad; issue?: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const groups = new Map<string, Change[]>();
  for (const change of preview?.changes ?? []) {
    const label = change.group.replace(/\bMEX\b/g, "mex");
    const group = groups.get(label);
    if (group) group.push(change);
    else groups.set(label, [change]);
  }

  return (
    <>
      <Button aria-haspopup="dialog" onClick={() => setOpen(true)} ref={trigger} size="sm" type="button" variant="outline">See every change</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className={uninstall.dialog} finalFocus={trigger} initialFocus={close} showCloseButton={false}>
          <DialogHeader className={uninstall.header}>
            <div>
              <DialogTitle>Uninstall preview</DialogTitle>
              <DialogDescription>
                {preview?.changes.length ? `${preview.changes.length} ${preview.changes.length === 1 ? "change" : "changes"} on this computer. Expand a row to compare settings.`
                  : "Review what uninstall restores and what stays."}
              </DialogDescription>
            </div>
            <DialogClose aria-label="Close uninstall preview" ref={close} render={<Button size="icon" variant="ghost" />}>
              <X aria-hidden="true" />
            </DialogClose>
          </DialogHeader>
          <div aria-label="Changes and files that stay" className={uninstall.body} role="region" tabIndex={0}>
            <div className={uninstall.groups}>
              {issue && <p className={styles.sectionNote} role="status">{issue}</p>}
              <PageRequestState name="the uninstall preview" {...load} />
              {preview?.partial && <p className={styles.sectionNote}>This preview is incomplete. Some files or settings couldn’t be listed.</p>}
              {preview && groups.size === 0 && <p className={styles.sectionNote}>No installation changes to undo.</p>}
              {[...groups].map(([label, changes]) => (
                <section aria-label={label} className={uninstall.group} key={label}>
                  <h3>{label} <span>{changes.length}</span></h3>
                  <ul role="list">
                    {changes.map((change) => <ChangeCard change={change} key={change.id} />)}
                  </ul>
                </section>
              ))}
            </div>
            {preview && <RetainedFiles {...preview} purge={purge} />}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
