import { useQueryClient } from "@tanstack/react-query";
import { MachineAgentsSnapshotSchema } from "@mex/hub-contracts/machine";
import { useId, useRef, useState, type FormEvent } from "react";
import { Link, useLocation } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { HubProblemError, requestJson } from "./api";
import { locateRepo } from "./setup-api";
import type { ControlConnection } from "./data";
import { ReviewCard } from "./ReviewCard";
import { dashboardPath } from "./routes";
import type { AttentionCard } from "./review-attention";
import styles from "./review.module.css";

export function ReviewAttention({ card, home, live }: { card: AttentionCard; home?: boolean; live?: ControlConnection }) {
  const { search } = useLocation();
  const client = useQueryClient();
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);
  const reading = useRef(false);
  const checkId = useId();

  async function checkAgain() {
    if (!live || reading.current) return;
    reading.current = true;
    setChecking(true);
    setFailed(false);
    try {
      client.setQueryData(["agents"], await requestJson("/agents?refresh=1", MachineAgentsSnapshotSchema));
    } catch (error) {
      setFailed(true);
      live.reportDataError(error);
    } finally {
      reading.current = false;
      setChecking(false);
    }
  }

  const [locating, setLocating] = useState(false);
  const [target, setTarget] = useState("");
  const [locateState, setLocateState] = useState<{ busy?: boolean; error?: string; done?: string }>({});
  const locateRequest = useRef<{ path: string; id: string } | undefined>(undefined);
  const inputId = useId();
  const locateNote = useId();

  async function locate(event: FormEvent) {
    event.preventDefault();
    if (!live || card.type !== "missing" || locateState.busy) return;
    const path = target.trim();
    if (!path) { setLocateState({ error: "Enter the full path of the folder where the repo is now." }); return; }
    const from = card.repo.checkouts.find(checkout => !checkout.exists)!.path;
    // The same path keeps its request id, so a lost reply can be retried safely.
    if (locateRequest.current?.path !== path) locateRequest.current = { path, id: crypto.randomUUID() };
    setLocateState({ busy: true });
    try {
      const result = await locateRepo(card.repo.id, from, path, locateRequest.current.id, live.csrfToken);
      setLocateState({ done: result.outcome === "alreadySetUp" ? `Found it. MEX now uses ${result.path}.` : `Found it. Setting up ${result.path}…` });
      void client.invalidateQueries({ queryKey: ["machine", "projects"] });
    } catch (error) {
      setLocateState({ error: error instanceof HubProblemError && error.problem ? error.problem.detail : "Couldn’t check that folder. Try again." });
      if (!(error instanceof HubProblemError) || error.status === 401) live.reportDataError(error);
    }
  }

  const approval = card.type === "codex";
  const path = approval ? dashboardPath("agents") + "/codex" : dashboardPath("repo", card.repo.id);
  const { key, claim, reason } = card;
  return <ReviewCard row={{ key, claim, reason }} category={card.category} attention home={home}
    footer={<div className={styles.actions}>
      <div className={styles.buttons}>
        <Link className={styles.primaryLink} to={path + search}>{approval ? "Show me how" : "Open repo settings"}</Link>
        {approval && <Button className={styles.secondary} variant="outline" type="button" onClick={() => void checkAgain()} disabled={checking || !live}
          aria-describedby={checking || !live ? checkId : undefined}>Check again</Button>}
        {!approval && live && !locating && <Button className={styles.secondary} variant="outline" type="button" onClick={() => setLocating(true)}>Locate…</Button>}
      </div>
      {!approval && locating && <form className={styles.locate} onSubmit={event => void locate(event)}>
        <label htmlFor={inputId}>Where is the repo now?</label>
        <div className={styles.buttons}>
          <input id={inputId} className={styles.locateInput} value={target} autoFocus spellCheck={false} placeholder="Full folder path"
            aria-describedby={locateNote} onChange={event => { setTarget(event.target.value); setLocateState({}); }} />
          <Button type="submit" disabled={locateState.busy}>{locateState.busy ? "Checking…" : "Use this folder"}</Button>
        </div>
        <p id={locateNote} role="status" className={locateState.error ? styles.actionError : styles.actionNote}>
          {locateState.error ?? locateState.done ?? "Paste the path. MEX checks it’s the same repo, then sets that folder up."}
        </p>
      </form>}
      {approval && (checking || !live) && <p id={checkId} role="status" className={styles.actionNote}>
        {checking ? "Checking Codex’s hooks…" : "Check again from your MEX dashboard."}
      </p>}
      {failed && <p role="status" className={styles.actionError}>Couldn’t check Codex’s hooks. Try again.</p>}
    </div>} />;
}
