import type { MachineSetupFolder, MachineSetupFolders } from "@mex/hub-contracts/machine";
import { ChevronRight } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import type { ChooseRepoActions } from "./setup-api";
import styles from "./choose-repos.module.css";

export function folderKey(path: string) {
  return /^(?:[a-z]:[\\/]|\\\\)/iu.test(path) ? path.replaceAll("/", "\\").replace(/[A-Z]/gu, letter => letter.toLowerCase()) : path;
}

export function folderStatus(folder: MachineSetupFolder) {
  if (folder.status === "setUp") return "Already set up";
  if (folder.status === "settingUp") return "Already in the queue";
  return !folder.canAdd ? folder.reason : undefined;
}

export function FolderBrowser({ id, list, selected, add, busy, chooseFolder }: {
  id: string;
  list: ChooseRepoActions["folders"];
  selected: ReadonlySet<string>;
  add: (path: string, onProblem: (message: string) => void) => Promise<void>;
  busy: boolean;
  chooseFolder?: boolean;
}) {
  const [result, setResult] = useState<MachineSetupFolders>();
  const [pending, setPending] = useState(true);
  const [addError, setAddError] = useState<string>();
  const controller = useRef<AbortController>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const problem = useRef<HTMLParagraphElement>(null);
  const firstNew = useRef<HTMLButtonElement>(null);
  const [focus, setFocus] = useState<"heading" | "problem" | number>();
  const target = useRef<{ path: string | null; after?: string }>({ path: null });

  useEffect(() => {
    if (pending || focus === undefined) return;
    const element = focus === "heading" ? heading.current : focus === "problem" ? problem.current : firstNew.current ?? heading.current;
    element?.focus();
  }, [pending, focus, result, addError]);

  async function load(path: string | null, after?: string, moveFocus = true) {
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    target.current = { path, after };
    setPending(true);
    setAddError(undefined);
    setFocus(undefined);
    try {
      const page = await list(path, after, next.signal);
      if (next.signal.aborted) return;
      setResult(previous => after && previous
        ? { ...page, current: page.current ?? previous.current, crumbs: page.crumbs.length ? page.crumbs : previous.crumbs,
          folders: [...previous.folders, ...page.folders] }
        : page);
      if (moveFocus) setFocus(page.problem ? "problem" : after ? result?.folders.length ?? 0 : "heading");
    } catch {
      if (next.signal.aborted) return;
      setResult(previous => ({
        current: previous?.current ?? null, crumbs: previous?.crumbs ?? [], folders: after ? previous?.folders ?? [] : [],
        next: null, problem: { message: "Couldn't read folders from mex", retry: true },
      }));
      if (moveFocus) setFocus("problem");
    } finally { if (!next.signal.aborted) setPending(false); }
  }

  useEffect(() => {
    void load(null, undefined, false);
    return () => controller.current?.abort();
  }, [list]);

  async function pick(path: string) {
    setAddError(undefined);
    setFocus("heading");
    await add(path, message => {
      setAddError(message);
      setFocus("problem");
    });
    if (!problem.current) heading.current?.focus();
  }

  const waitReason = chooseFolder && pending ? id + "-loading" : undefined;
  const current = result?.current;
  const error = addError ?? result?.problem?.message;
  const alreadySelected = current && selected.has(folderKey(current.path));
  const currentStatus = current && (chooseFolder ? alreadySelected && "Selected" : folderStatus(current) ?? (alreadySelected ? "Selected" : undefined));

  return (
    <section id={id} aria-label="Folder browser" className={styles.panel}>
      <div className={styles.browserHeader}>
        <h3 ref={heading} tabIndex={-1} className={current ? styles.hiddenHeading : styles.browserHeading}>
          {current ? current.displayPath : "Starting places"}
        </h3>
        <nav aria-label="Folder path" className={styles.crumbs}>
          {!chooseFolder && target.current.path !== null && <button type="button" onClick={() => void load(null)} disabled={pending || busy} aria-describedby={waitReason}>Places</button>}
          {result?.crumbs.map((crumb, index) => (
            <Fragment key={crumb.path}>
              <ChevronRight aria-hidden="true" />
              {index === result.crumbs.length - 1 ? <span aria-current="location">{crumb.name}</span>
                : <button type="button" disabled={pending || busy} aria-describedby={waitReason} onClick={() => void load(crumb.path)}>{crumb.name}</button>}
            </Fragment>
          ))}
        </nav>
        {current && !result?.problem && (
          currentStatus ? <span className={styles.rowDetail}>{currentStatus}</span>
            : <button className={styles.smallAction} type="button" disabled={pending || busy} aria-describedby={waitReason}
                onClick={() => void pick(current.path)} aria-label={`${chooseFolder ? "Use" : "Add"} ${current.name}`}>{chooseFolder ? "Use this folder" : "Add this folder"}</button>
        )}
      </div>
      {pending && <p className={styles.browserMessage} id={waitReason} role="status">Reading folders…</p>}
      {error && (
        <div className={styles.browserMessage}>
          <p role="status" ref={problem} tabIndex={-1}>{error}</p>
          {!addError && result?.problem?.retry && <>
            <span aria-hidden="true"> · </span>
            <button disabled={pending || busy} aria-describedby={waitReason} type="button" onClick={() => void load(target.current.path, target.current.after)}>Try again</button>
          </>}
        </div>
      )}
      {result && !pending && !error && !result.folders.length && (
        <p className={styles.browserMessage}>{chooseFolder ? "No folders here." : "No folders here. Choose a different location or paste a folder path."}</p>
      )}
      {!!result?.folders.length && (
        <ul className={styles.folders} role="list">
          {result.folders.map((folder, index) => {
            const picked = selected.has(folderKey(folder.path));
            const place = !chooseFolder && !current && folder.canOpen;
            const status = chooseFolder ? (picked ? "Selected" : undefined) : folderStatus(folder);
            return (
              <li className={styles.folderRow} key={folder.path}>
                {folder.canOpen
                  ? <button aria-label={`Open ${folder.name}`} className={styles.openFolder} disabled={pending || busy} aria-describedby={waitReason} type="button"
                      ref={focus === index ? firstNew : undefined} onClick={() => void load(folder.path)}>
                      <ChevronRight aria-hidden="true" />{folder.name}
                    </button>
                  : <span className={styles.openFolder}>{folder.name}</span>}
                <div className={styles.folderActions}>
                  <span className={styles.rowDetail}>
                    {place ? "Open" : status ?? (chooseFolder ? "" : picked ? "Selected" : folder.git ? "Git repository" : "Folder")}
                  </span>
                  {(chooseFolder ? folder.canOpen : folder.git && folder.canAdd) && !picked && <button className={styles.smallAction} disabled={pending || busy} aria-describedby={waitReason} type="button"
                    aria-label={`${chooseFolder ? "Use" : "Add"} ${folder.name}`} onClick={() => void pick(folder.path)}>{chooseFolder ? "Use" : "Add"}</button>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {result?.next && (
        <div className={styles.browserMessage}>
          <button className={styles.secondary} type="button" disabled={pending || busy} aria-describedby={waitReason}
            onClick={() => void load(current?.path ?? null, result.next ?? undefined)}>Show more</button>
        </div>
      )}
    </section>
  );
}
