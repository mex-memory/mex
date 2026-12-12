import { useQueryClient } from "@tanstack/react-query";
import { MachineAgentsSnapshotSchema } from "@mex/hub-contracts/machine";
import { useId, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { requestJson } from "./api";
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

  const approval = card.type === "codex";
  const path = approval ? dashboardPath("agents") + "/codex" : dashboardPath("repo", card.repo.id);
  const { key, claim, reason } = card;
  return <ReviewCard row={{ key, claim, reason }} category={card.category} attention home={home}
    footer={<div className={styles.actions}>
      <div className={styles.buttons}>
        <Link className={styles.primaryLink} to={path + search}>{approval ? "Show me how" : "Open repo settings"}</Link>
        {approval && <Button className={styles.secondary} variant="outline" type="button" onClick={() => void checkAgain()} disabled={checking || !live}
          aria-describedby={checking || !live ? checkId : undefined}>Check again</Button>}
      </div>
      {approval && (checking || !live) && <p id={checkId} role="status" className={styles.actionNote}>
        {checking ? "Checking Codex’s hooks…" : "Check again from your MEX dashboard."}
      </p>}
      {failed && <p role="status" className={styles.actionError}>Couldn’t check Codex’s hooks. Try again.</p>}
    </div>} />;
}
