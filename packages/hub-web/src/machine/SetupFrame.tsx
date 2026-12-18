import type { ReactNode, Ref } from "react";
import { Link } from "react-router-dom";
import { HubBrand, ThemeToggle } from "./ui";
import styles from "./choose-repos.module.css";

export function SetupFrame({ title, description, homeHref, children, main, heading }: {
  title?: string;
  description?: ReactNode;
  homeHref: string;
  children: ReactNode;
  main?: Ref<HTMLElement>;
  heading?: ReactNode;
}) {
  return (
    <div className={styles.frame}>
      <a className={styles.skipLink} href="#main-content">Skip to main content</a>
      <header className={styles.header}>
        <Link to={homeHref} aria-label="mex home"><HubBrand /></Link>
        <ThemeToggle />
      </header>
      <main id="main-content" className={styles.main} ref={main} tabIndex={-1}>
        {heading ?? <div className={styles.heading}>
          <h1>{title}</h1>
          {description && <p>{description}</p>}
        </div>}
        {children}
      </main>
    </div>
  );
}
