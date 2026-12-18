import type { MachineCheckout } from "@mex/hub-contracts/machine";
import { Check, Clock3, Folder, Power, TriangleAlert, X } from "lucide-react";
import { lazy, Suspense } from "react";
import { Link } from "react-router-dom";
import { Badge } from "../components/primitives/badge";
import { Button } from "../components/primitives/button";
import { Card, CardContent, CardHeader } from "../components/primitives/card";
import { localDateTime } from "./local-time";
import type { ConnectionProblem } from "./connection";
import { readRemovedOutcome } from "./removed-outcome";
import { RemovedPage } from "./RemovedPage";
import { CommandCard, CopyButton, OPEN_MEX_COMMAND } from "./ui";
import styles from "./machine.module.css";

const DatabaseProblemPage = lazy(() => import("./HealthPage").then(module => ({ default: module.DatabaseProblemPage })));

export function RelinkPage({ rejectedLink }: { rejectedLink: boolean }) {
  return (
    <CommandCard command={OPEN_MEX_COMMAND} title="Open mex from the terminal">
      <p>Type <code>{OPEN_MEX_COMMAND}</code> and open the link it prints. Your sign-in then lasts 30 days on this browser.</p>
      {rejectedLink && <p className={styles.signInNotice}>That sign-in link was already used or has expired.</p>}
    </CommandCard>
  );
}

export function ConnectionProblemPage({ problem, csrfToken, recover }: { problem: ConnectionProblem; csrfToken?: string; recover?: () => void }) {
  if (problem.kind === "database") {
    return (
      <Suspense fallback={<p role="status">Loading…</p>}>
        <DatabaseProblemPage code={problem.code} csrfToken={csrfToken} message={problem.message} onRestored={recover} />
      </Suspense>
    );
  }
  const outcome = problem.kind === "removed" ? readRemovedOutcome() : undefined;
  if (outcome) return <RemovedPage outcome={outcome} />;
  if (problem.kind === "needsNewer") {
    return (
      <Card>
        <CardHeader><h1 className={styles.pageTitle}>This page needs a newer mex</h1></CardHeader>
        <CardContent><p className={styles.muted}>{problem.message || "Update mex and open it again from your terminal."}</p></CardContent>
      </Card>
    );
  }
  return (
    <CommandCard command={OPEN_MEX_COMMAND} title={problem.kind === "removed" ? "mex was removed" : "mex stopped running"}>
      {problem.kind === "missingHome" && <p>mex’s data folder is missing.</p>}
      <p>Type <code>{OPEN_MEX_COMMAND}</code> in a terminal to open mex again.</p>
    </CommandCard>
  );
}

export function FolderNotice({ path, setupHref, dismiss }: { path: string; setupHref: string; dismiss: () => void }) {
  return (
    <aside aria-label="Folder setup" className={styles.folderNotice}>
      <Folder aria-hidden="true" />
      <div>
        <p>This folder isn’t set up yet · <Link to={setupHref}>Set it up</Link></p>
        <code>{path}</code>
      </div>
      <Button aria-label="Dismiss folder notice" onClick={dismiss} size="icon-sm" type="button" variant="ghost"><X aria-hidden="true" /></Button>
    </aside>
  );
}

/** D4: shown on the setup screens when the mex home would be lost with the dev container. */
export function HomeAtRiskNotice({ path }: { path: string }) {
  return (
    <aside aria-label="mex data at risk" className={styles.folderNotice}>
      <TriangleAlert aria-hidden="true" />
      <div>
        <p>Your mex data is lost when this container is rebuilt. Mount a volume at <code>~/.mex</code> to keep it.</p>
        <code>{path}</code>
      </div>
    </aside>
  );
}

function CheckoutStatus({ checkout }: { checkout: MachineCheckout }) {
  if (checkout.state === "on") {
    return <Badge variant="outline" className={styles.onBadge}><Check aria-hidden="true" />mex is on</Badge>;
  }

  const offUntil = checkout.offUntil;
  if (checkout.state === "off until" && offUntil && Number.isFinite(Date.parse(offUntil))) {
    const localTime = localDateTime.format(new Date(offUntil));
    return <Badge variant="outline"><Clock3 aria-hidden="true" />Off until <time dateTime={offUntil}>{localTime}</time></Badge>;
  }
  return <Badge variant="outline"><Power aria-hidden="true" />mex is off</Badge>;
}

export function RepoCheckouts({ checkouts }: { checkouts: MachineCheckout[] }) {
  if (checkouts.length === 0) return null;

  return (
    <details className={styles.checkoutDisclosure}>
      <summary className={styles.muted}>{checkouts.length} {checkouts.length === 1 ? "checkout" : "checkouts"}</summary>
      <ul aria-label="Checkouts" className={styles.checkouts} role="list">
        {checkouts.map((checkout) => (
          <li className={styles.checkoutRow} key={checkout.path}>
            <div className={styles.checkoutDetails}>
              <code>{checkout.path}</code>
              <CheckoutStatus checkout={checkout} />
            </div>
            <CopyButton path text={checkout.path} />
          </li>
        ))}
      </ul>
    </details>
  );
}

export function UnknownRepoPage({ homeHref }: { homeHref: string }) {
  return (
    <Card>
      <CardHeader><h1 className={styles.pageTitle}>This repo isn't known to mex on this machine</h1></CardHeader>
      <CardContent><Link className={styles.textLink} to={homeHref}>Workspace</Link></CardContent>
    </Card>
  );
}
