import type { ReactNode, Ref } from "react";
import { Link } from "react-router-dom";
import { Check } from "lucide-react";
import { HubBrand, ThemeToggle } from "./ui";
import styles from "./choose-repos.module.css";

const steps = ["Choose repos", "Quick setup", "Questions", "Deep analysis", "Done"] as const;
export type SetupStage = typeof steps[number];

export function SetupFrame({ stage, title, description, homeHref, children, main }: {
  stage: SetupStage;
  title: string;
  description?: string;
  homeHref: string;
  children: ReactNode;
  main?: Ref<HTMLElement>;
}) {
  const current = steps.indexOf(stage);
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
            {steps.map((step, index) => (
              <li aria-current={index === current ? "step" : undefined} key={step}>
                <span className={styles.marker} aria-hidden="true">{index < current && <Check />}</span>
                {step}
              </li>
            ))}
          </ol>
        </nav>
        <main id="main-content" className={styles.main} ref={main} tabIndex={-1}>
          <div className={styles.heading}>
            <p>Step {current + 1} of {steps.length}</p>
            <h1>{title}</h1>
            {description && <p>{description}</p>}
          </div>
          {children}
        </main>
      </div>
    </div>
  );
}
