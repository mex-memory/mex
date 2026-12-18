import type { ReactNode } from "react";
import { ArrowRight, Check, CircleCheck, FileCode2, EyeOff } from "lucide-react";
import { Link } from "react-router-dom";
import shell from "../styles/shell.module.css";
import type { MachineAgent } from "./types";
import { HubBrand, TERMINAL_SETUP_COMMAND, ThemeToggle } from "./ui";
import styles from "./intro.module.css";

function AgentExample() {
  return (
    <figure aria-label="Example of a rule changing with the code" className={styles.example}>
      <figcaption><FileCode2 aria-hidden="true" /> <code>packages/api/server.ts</code> <span>Example</span></figcaption>
      <div className={styles.event}>
        <CircleCheck aria-hidden="true" />
        <div>
          <h2>Given to your agent</h2>
          <p>Run <code>pnpm test:unit</code> here. The full suite needs Docker.</p>
          <small>From the repo’s test scripts and team notes</small>
        </div>
      </div>
      <div className={styles.event}>
        <EyeOff aria-hidden="true" />
        <div>
          <h2>Held back</h2>
          <p><s>The API listens on port 3000.</s></p>
          <small>The code now uses port 4000.</small>
        </div>
      </div>
    </figure>
  );
}

export default function IntroPage({ agents, notices, setupHref }: {
  agents?: readonly MachineAgent[];
  notices: ReactNode;
  setupHref: string;
}) {
  const detected = agents?.filter(agent => agent.detected && (agent.id === "claude-code" || agent.id === "codex")) ?? [];
  return (
    <div className={styles.intro}>
      <a className={shell.skipLink} href="#main-content">Skip to main content</a>
      <header className={styles.header}>
        <HubBrand />
        <ThemeToggle />
      </header>
      <main className={styles.main} id="main-content" tabIndex={-1}>
        {notices}
        <div className={styles.hero}>
          <div className={styles.start}>
            <h1>Teach your coding agents how your team works.</h1>
            <p className={styles.description}>Give Claude Code and Codex the right commands and rules for the files they’re working on. When a check fails, MEX holds back the outdated advice.</p>
            <Link to={setupHref}>Start setup <ArrowRight aria-hidden="true" /></Link>
            <p className={styles.hint}>Choose one or more repos. Quick setup runs locally.</p>
            {detected.length > 0 && (
              <div className={styles.detected}>
                <Check aria-hidden="true" />
                <span>Found on this computer:</span> {detected.map(agent => agent.name).join(" and ")}
              </div>
            )}
          </div>
          <AgentExample />
        </div>
        <div className={styles.notes}>
          <p>Deep analysis is optional. It uses your agent account to learn from past reviews.</p>
          <p>Prefer the terminal? <code>{TERMINAL_SETUP_COMMAND}</code></p>
        </div>
      </main>
    </div>
  );
}
