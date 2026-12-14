import { lazy, Suspense, useEffect } from "react";
import { Button } from "../components/primitives/button";
import { useMachineConnection } from "./connection";
import { HubShell, preloadLanding } from "./HubShell";
import { PageBoundary } from "./PageBoundary";
import type { FixtureVariant } from "./fixtures";
import { ConnectionProblemPage, RelinkPage } from "./pages";
import { HubBanners, HubBrand } from "./ui";
import styles from "./machine.module.css";

const FixtureHub = import.meta.env.DEV ? lazy(() => import("./FixtureHub")) : null;

export function MachineHub() {
  if (FixtureHub) {
    const variants: readonly FixtureVariant[] = [
      "home", "populated", "empty", "stale", "updating", "conflict", "calm",
      "review-empty", "review-handled", "review-handled-unknown", "review-busy", "review-loading",
      "rules-stale", "rules-changed", "rules-unreadable", "brief-failed",
      "share-public", "share-stopped", "share-empty", "share-no-remote",
      "agents-broken", "agents-terminal", "agents-missing", "settings-forced-off", "settings-database", "setup",
    ];
    const requested = new URLSearchParams(window.location.search).get("fixture");
    const variant = variants.find((variant) => variant === requested);
    if (variant) {
      return (
        <Suspense fallback={null}>
          <FixtureHub key={variant} variant={variant} />
        </Suspense>
      );
    }
  }
  return <PageBoundary standalone><ConnectedHub /></PageBoundary>;
}

function ConnectedHub() {
  useEffect(() => preloadLanding(window.location.pathname), []);
  const { session, projects, connectionLost, problem, folder, dismissFolder, checkSession, reportDataError, recover } = useMachineConnection();
  const ready = !problem && Boolean(session.data?.current);
  useEffect(() => { if (!ready) document.title = "MEX"; }, [ready]);
  if (!problem && session.data?.current) {
    return (
      <HubShell
        checkSession={checkSession}
        connectionLost={connectionLost}
        dismissFolder={dismissFolder}
        folder={folder}
        reportDataError={reportDataError}
        projects={projects.data?.projects}
        projectsError={projects.isError}
        retryProjects={() => void projects.refetch()}
        session={session.data.current}
      />
    );
  }

  return (
    <main className={styles.fullPage}>
      <div className={styles.signIn}>
        <HubBrand />
        <HubBanners stopped={connectionLost} />
        {problem ? <ConnectionProblemPage csrfToken={session.data?.current?.csrfToken} problem={problem} recover={recover} /> : session.data ? (
          <RelinkPage rejectedLink={session.data.rejectedLink} />
        ) : !connectionLost && (
          <div className={styles.pageState}>
            <p role="status">{session.isError ? "Couldn’t connect to MEX." : "Connecting to MEX…"}</p>
            {session.isError && <Button onClick={() => void session.refetch()} type="button" variant="outline">Retry</Button>}
          </div>
        )}
      </div>
    </main>
  );
}
