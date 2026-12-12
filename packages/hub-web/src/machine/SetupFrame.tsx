import type { ReactNode, Ref } from "react";
import { Link } from "react-router-dom";
import { Check } from "lucide-react";
import { setupJourney, setupStages, type SetupJourney, type SetupStage } from "./setup-journey";
import { HubBrand, ThemeToggle } from "./ui";
import styles from "./choose-repos.module.css";

export type { SetupStage } from "./setup-journey";

export function SetupFrame({ stage, title, description, homeHref, children, main, journey = setupJourney(), heading }: {
  stage: SetupStage;
  title?: string;
  description?: ReactNode;
  homeHref: string;
  children: ReactNode;
  main?: Ref<HTMLElement>;
  journey?: SetupJourney;
  heading?: ReactNode;
}) {
  const current = setupStages.indexOf(stage);
  return (
    <div className={styles.frame}>
      <a className={styles.skipLink} href="#main-content">Skip to main content</a>
      <header className={styles.header}>
        <Link to={homeHref} aria-label="MEX home"><HubBrand /></Link>
        <span aria-hidden="true" className={styles.slash}>/</span>
        <span>Setup</span>
        <div className={styles.theme}><ThemeToggle /></div>
      </header>
      <div className={styles.layout}>
        <nav aria-label="Setup steps">
          <ol className={styles.steps} role="list">
            {journey.map(({ stage: step, href, detail }, index) => (
              <li aria-current={index === current ? "step" : undefined} data-complete={index < current || undefined} key={step}>
                <span className={styles.marker} aria-hidden="true">{index < current && <Check />}</span>
                <div>
                  {index < current ? <Link to={href}>{step}</Link> : step}
                  {detail && <small>{detail}</small>}
                </div>
              </li>
            ))}
          </ol>
        </nav>
        <main id="main-content" className={styles.main} ref={main} tabIndex={-1}>
          {heading ?? <div className={styles.heading}>
            <p>Step {current + 1} of {setupStages.length}</p>
            <h1>{title}</h1>
            {description && <p>{description}</p>}
          </div>}
          {children}
        </main>
      </div>
    </div>
  );
}
