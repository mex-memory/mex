import type { ReactNode, Ref } from "react";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import shell from "../styles/shell.module.css";
import { HubBrand, ThemeToggle } from "./ui";
import { MemoryKnot } from "./MemoryKnot";
import styles from "./intro.module.css";

export default function IntroPage({ main, notices, setupHref }: {
  main: Ref<HTMLElement>;
  notices: ReactNode;
  setupHref: string;
}) {
  return (
    <div className={styles.intro}>
      <a className={shell.skipLink} href="#main-content">Skip to main content</a>
      <header className={styles.header}><ThemeToggle /></header>
      <main id="main-content" ref={main} tabIndex={-1} className={styles.main}>
        <div className={styles.start}>
          <HubBrand />
          {notices}
          <h1>Project memory for every agent.</h1>
          <p className={styles.description}>mex remembers the decisions, conventions and lessons behind your code and brings them into every agent session.</p>
          <Link className={styles.choose} to={setupHref}>Choose repositories <ArrowRight aria-hidden="true" /></Link>
        </div>
        <div className={styles.art} aria-hidden="true"><MemoryKnot /></div>
      </main>
    </div>
  );
}
