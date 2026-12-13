import type { MachineKnowledgeBriefRequest, MachineKnowledgeCheckout } from "@mex/hub-contracts/machine";
import { ChevronDown } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useId, useRef, useState } from "react";
import { Button } from "../components/primitives/button";
import { NativeSelect } from "../components/primitives/native-select";
import type { ControlConnection } from "./data";
import { FolderBrowser, folderKey } from "./FolderBrowser";
import { liveBriefFolders, liveBriefPreview } from "./knowledge-data";
import { ruleAgentLabels } from "./knowledge-labels";
import { KnowledgeToolScope, type KnowledgeToolsScope } from "./knowledge-tools-scope";
import type { KnowledgeToolsPreview } from "./types";
import { CopyButton } from "./ui";
import fields from "./knowledge-forms.module.css";
import styles from "./knowledge-tools.module.css";

const number = new Intl.NumberFormat();
const agents = ["claude-code", "codex"] as const;

const items = (count: number) => `${number.format(count)} ${count === 1 ? "item" : "items"}`;

/** Where every item stands for this session start, counted in items only. */
export function BriefCounts({ included, later, heldBack }: { included: number; later?: number; heldBack?: number }) {
  const total = later === undefined || heldBack === undefined ? undefined : included + later + heldBack;
  return <dl className={styles.briefCounts} aria-label="Where each item goes">
    <div><dt>In the brief</dt><dd>{total === undefined ? items(included) : total === 0 ? "No items yet" : `${number.format(included)} of ${items(total)}`}</dd></div>
    {later !== undefined && <div><dt>Given later, at the right file</dt><dd>{items(later)}</dd></div>}
    {heldBack !== undefined && <div><dt>Held back as out of date</dt><dd>{number.format(heldBack)}, never given</dd></div>}
    {total === undefined && <div><dt>The rest</dt><dd>Counted once MEX has read this repo’s knowledge.</dd></div>}
  </dl>;
}

function BriefCheckout({ scope, preview, browse }: {
  scope: MachineKnowledgeCheckout;
  preview: KnowledgeToolsPreview["previewBrief"];
  browse: KnowledgeToolsPreview["folders"];
}) {
  const [agent, setAgent] = useState<MachineKnowledgeBriefRequest["agent"]>("claude-code");
  const [folder, setFolder] = useState(scope.checkout);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const path = folderKey(folder) === folderKey(scope.checkout) ? undefined : folder.slice(scope.checkout.length + 1).replaceAll("\\", "/");
  const result = useQuery({
    queryKey: ["knowledge", "brief", scope.repoId, scope.checkout, agent, path],
    queryFn: ({ signal }) => preview({ ...scope, agent, path }, signal),
    staleTime: 0, refetchOnWindowFocus: false, retry: false,
  });
  const label = path ?? "Whole repo";

  return <>
    <p>This is what your agent gets when a session starts, word for word. MEX keeps it short on purpose. Most rules arrive later, when the agent opens or edits the files they’re about.</p>
    <div className={styles.controls}>
      <label>Agent <NativeSelect className={fields.select} value={agent} onChange={event => setAgent(event.target.value as typeof agent)}>
        {agents.map(agent => <option key={agent} value={agent}>{ruleAgentLabels[agent]}</option>)}
      </NativeSelect></label>
      <div className={styles.folderControl}>
        <span id={id + "-label"}>Starting in</span>
        <Button ref={trigger} id={id + "-trigger"} type="button" variant="outline" aria-labelledby={id + "-label " + id + "-trigger"}
          aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>{label}<ChevronDown aria-hidden /></Button>
      </div>
    </div>
    {open && <FolderBrowser id={id} list={browse} chooseFolder selected={new Set([folderKey(folder)])}
      busy={false} add={async path => { setFolder(path); setOpen(false); trigger.current?.focus(); }} />}
    {result.error ? <div className={styles.actions}>
      <p role="alert">{result.error instanceof Error ? result.error.message : "Couldn’t preview the brief. Try again."}</p>
      <Button variant="outline" type="button" size="sm" onClick={() => void result.refetch()}>Try again</Button>
    </div> : result.data ? <>
      <section className={styles.brief} aria-label="What the agent gets">
        <div className={styles.briefHeader}><span>{ruleAgentLabels[agent]} · {path ?? "whole repo"}</span>
          <CopyButton key={agent + (path ?? "") + result.data.text} label="Copy" text={result.data.text} />
        </div>
        <pre><code>{result.data.text}</code></pre>
      </section>
      <BriefCounts {...result.data} />
    </> : <p role="status">Preparing the brief…</p>}
    <p className={styles.small}>“Not yet accepted” marks knowledge nobody has accepted yet, such as rules still on trial. Previewing here doesn’t count as giving it to an agent. Notes that MEX writes to a rule file aren’t repeated here, because the agent reads that file by itself.</p>
  </>;
}

function LiveBrief({ scope, live }: { scope: MachineKnowledgeCheckout; live: ControlConnection }) {
  const { repoId, checkout } = scope;
  const browse = useCallback<KnowledgeToolsPreview["folders"]>((path, after, signal) =>
    liveBriefFolders({ repoId, checkout }, live.csrfToken)(path, after, signal), [repoId, checkout, live.csrfToken]);
  return <BriefCheckout scope={scope} preview={liveBriefPreview(live)} browse={browse} />;
}

export function KnowledgeBriefPage({ tools, live, ...scope }: KnowledgeToolsScope &
  ({ tools: KnowledgeToolsPreview; live?: undefined } | { tools?: undefined; live: ControlConnection })) {
  return <KnowledgeToolScope {...scope} page="brief">{(checkout, repoId) => live
    ? <LiveBrief key={checkout} live={live} scope={{ checkout, repoId }} />
    : <BriefCheckout key={checkout} scope={{ checkout, repoId }} preview={tools.previewBrief} browse={tools.folders} />}
  </KnowledgeToolScope>;
}
