import type { ReactNode } from "react";
import { ArrowRight, Check, EyeOff, Folder, MessageSquare, ShieldCheck } from "lucide-react";
import { Link } from "react-router-dom";
import shell from "../styles/shell.module.css";
import type { DashboardSession } from "./api";
import type { MachineAgent } from "./types";
import { HubBrand, TERMINAL_SETUP_COMMAND, ThemeToggle } from "./ui";
import styles from "./intro.module.css";

const features = [
  { icon: Folder, title: "Learns your repo", description: "Reads your files, commands and rule files. This first pass is free and runs on this computer." },
  { icon: ShieldCheck, title: "Checked against the code", description: "When the code changes and a rule stops being true, MEX holds it back." },
  { icon: MessageSquare, title: "Learns from your reviews", description: "Optional deep analysis turns your team’s past code reviews into rules." },
];

const setupSteps = [
  { title: "Choose your repos", description: "One or several. Add more any time." },
  { title: "Quick setup", description: "About a minute, free, on this computer." },
  { title: "Deep analysis", description: "Learns from your team’s reviews.", optional: true },
  { title: "Your dashboard", description: "What MEX knows and what it gave your agents." },
];

function AgentExample() {
  return (
    <figure className={styles.example}>
      <div className={styles.terminal}>
        <div className={styles.terminalBar}><span><strong>Claude Code</strong> · acme/api</span><span>session started 14:02</span></div>
        <div className={styles.terminalContent}>
          <div><span aria-hidden="true">›</span> Edit <code>packages/api/src/server.ts</code></div>
          <div className={styles.exampleRules}>
            <p className={styles.ruleCount}><strong>MEX</strong> 2 rules for this file</p>
            <div>
              <p>Run <code>pnpm test:unit</code> here, not <code>pnpm test</code>. The full suite needs Docker.</p>
              <p className={styles.ruleSource}><span>✓ still true</span> · from a review on #1832</p>
            </div>
            <div>
              <p>Validate request bodies with the schemas in <code>src/schemas/</code>.</p>
              <p className={styles.ruleSource}><span>✓ still true</span> · team rule</p>
            </div>
          </div>
          <div className={styles.withheld}>
            <EyeOff aria-hidden="true" />
            <div>Held back: “The API listens on port 3000.”<br /><small>The code now says 4000, so this note was not sent.</small></div>
          </div>
        </div>
        <div className={styles.terminalBar}>2 given · 1 held back · 4 ms</div>
      </div>
      <figcaption>What your agent sees when it opens a file</figcaption>
    </figure>
  );
}

export default function IntroPage({ agents, notices, session, setupHref }: {
  agents?: readonly MachineAgent[];
  notices: ReactNode;
  session: DashboardSession;
  setupHref: string;
}) {
  const detected = agents?.filter(agent => agent.detected === true) ?? [];
  return (
    <div className={styles.intro}>
      <a className={shell.skipLink} href="#main-content">Skip to main content</a>
      <header className={styles.header}>
        <HubBrand />
        <div className={styles.headerActions}>
          <a href="#how">How it works</a>
          {session.version && <code className={styles.version}>{session.version}</code>}
          <ThemeToggle />
        </div>
      </header>
      <main className={styles.main} id="main-content" tabIndex={-1}>
        {notices}
        <div className={styles.hero}>
          <div>
            <p className={styles.supported}>For Claude Code and Codex</p>
            <h1>Teach your coding agents how your team works.</h1>
            <p className={styles.description}>MEX gives your agents your repo’s rules, commands and decisions, right when they open the files those are about. Each one is checked against the code, so nothing out of date gets through.</p>
            <ul className={styles.features} role="list">
              {features.map(({ icon: Icon, title, description }) => (
                <li key={title}>
                  <span className={styles.featureIcon}><Icon aria-hidden="true" /></span>
                  <div><strong>{title}</strong><p>{description}</p></div>
                </li>
              ))}
            </ul>
            <div className={styles.start}>
              <Link to={setupHref}>Start setup <ArrowRight aria-hidden="true" /></Link>
              <span>About a minute · free · runs on this computer</span>
            </div>
            {detected.length > 0 && (
              <div className={styles.detected}>
                <span>Found on this computer:</span>
                {detected.map(({ id, name }) => <span className={styles.detectedAgent} key={id}><Check aria-hidden="true" /> {name}</span>)}
              </div>
            )}
            <p className={styles.terminalSetup}>Prefer the terminal? Run <code>{TERMINAL_SETUP_COMMAND}</code></p>
          </div>
          <AgentExample />
        </div>
        <ol aria-label="How setup works" className={styles.steps} id="how" role="list" tabIndex={-1}>
          {setupSteps.map(({ title, description, optional }, index) => (
            <li key={title}>
              <span aria-hidden="true" className={styles.stepNumber}>{index + 1}</span>
              <div><strong>{title}</strong>{optional && <span> · optional</span>}<p>{description}</p></div>
            </li>
          ))}
        </ol>
      </main>
      <footer className={styles.footer}>
        <span>Open source · Everything stays on this computer, in <code>{session.home?.path ?? "~/.mex"}</code></span>
        {session.version && <span>MEX {session.version}</span>}
      </footer>
    </div>
  );
}
