import { OPEN_MEX_COMMAND } from "@mex/hub-contracts/machine";
import { useState, type ReactNode, type Ref } from "react";
import { Check, CircleAlert, CircleCheck, Copy, Monitor, Moon, RefreshCw, Sun, Terminal, WifiOff, X } from "lucide-react";
import type { HubEventState } from "./data";
import { nextThemePreference, useThemePreference } from "./theme";
import { Alert, AlertTitle } from "../components/primitives/alert";
import { Button } from "../components/primitives/button";
import { Card, CardContent, CardHeader } from "../components/primitives/card";
import mascot from "../../../../mascot/mex-mascot.svg?no-inline";
import styles from "./machine.module.css";

export { OPEN_MEX_COMMAND };
export const TERMINAL_SETUP_COMMAND = "mex setup --terminal";

export function HubBrand() {
  return (
    <div className={styles.brand}>
      <img alt="" className={styles.brandMark} height={40} src={mascot} width={40} />
      <strong>mex</strong>
    </div>
  );
}

export function CopyButton({ text, path = false, iconOnly = path, label = "Copy command" }: {
  text: string;
  path?: boolean;
  iconOnly?: boolean;
  label?: string;
}) {
  const [result, setResult] = useState<"Copied" | "Copy failed" | "">("");
  const Icon = result === "Copied" ? Check : result === "Copy failed" ? X : Copy;

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setResult("Copied");
    } catch {
      setResult("Copy failed");
    }
  }

  return (
    <>
      <Button
        aria-label={path ? `Copy path ${text}` : iconOnly ? label : undefined}
        onClick={copy}
        size={iconOnly ? "icon-sm" : "default"}
        title={iconOnly ? result || (path ? "Copy path" : label) : undefined}
        type="button"
        variant={iconOnly ? "ghost" : "outline"}
      >
        <Icon aria-hidden="true" />
        {iconOnly ? null : result || label}
      </Button>
      <span className={styles.srOnly} role="status">{result}</span>
    </>
  );
}

export function HubPageHeader({ title, subtitle, action, titleRef, level = 1 }: {
  title: string;
  subtitle: string;
  action?: ReactNode;
  titleRef?: Ref<HTMLHeadingElement>;
  level?: 1 | 2;
}) {
  const Heading = level === 2 ? "h2" : "h1";
  return (
    <header className={styles.pageHeader}>
      <div>
        <Heading className={level === 2 ? styles.subpageTitle : styles.pageTitle} ref={titleRef} tabIndex={titleRef ? -1 : undefined}>{title}</Heading>
        <p className={styles.muted}>{subtitle}</p>
      </div>
      {action}
    </header>
  );
}

export function CommandCard({ title, children, command, compact }: {
  children?: ReactNode;
  command: string;
} & ({ compact: true; title?: never } | { compact?: false; title: string })) {
  if (compact) {
    return (
      <div className={styles.commandInline}>
        <Terminal aria-hidden="true" />
        <code>{command}</code>
        <CopyButton text={command} iconOnly />
      </div>
    );
  }
  return (
    <Card className={styles.commandCard}>
      <CardHeader className={styles.commandHeader}>
        <span className={styles.commandGlyph}><Terminal aria-hidden="true" /></span>
        <h1 className={styles.pageTitle}>{title}</h1>
        {children}
      </CardHeader>
      <CardContent>
        <CopyButton text={command} />
      </CardContent>
    </Card>
  );
}

export function HubBanners({ stopped, updatedTo, terminal = false, events }: {
  stopped: boolean;
  updatedTo?: string;
  terminal?: boolean;
  events?: HubEventState;
}) {
  return (
    <div aria-live="polite" className={styles.banners} role="status">
      {stopped && (
        <Alert className={styles.banner} data-tone="warning" role={undefined}>
          <WifiOff aria-hidden="true" />
          <AlertTitle>mex stopped running. Type <code>{OPEN_MEX_COMMAND}</code> in any terminal to start it again. Your agents keep working meanwhile.</AlertTitle>
        </Alert>
      )}
      {!stopped && (events === "reconnecting" || events === "polling") && (
        <Alert className={styles.banner} role={undefined}>
          <WifiOff aria-hidden="true" />
          <AlertTitle>{events === "reconnecting" ? "Reconnecting to mex… This page catches up by itself." : "Live updates are off (your network blocks streaming). Refreshing every 10 s."}</AlertTitle>
        </Alert>
      )}
      {!stopped && updatedTo && (
        <Alert className={styles.banner} role={undefined}>
          <RefreshCw aria-hidden="true" />
          <AlertTitle>mex was updated to {updatedTo}.</AlertTitle>
          <Button onClick={() => window.location.reload()} size="sm" type="button" variant="outline">Reload</Button>
        </Alert>
      )}
      {!stopped && terminal && (
        <Alert className={styles.banner} role={undefined}>
          <Terminal aria-hidden="true" />
          <AlertTitle>Running from this terminal. Closing it stops mex’s page.</AlertTitle>
        </Alert>
      )}
    </div>
  );
}

export function ControlToast({ message, dismissLabel, onDismiss, warning }: {
  message: ReactNode; dismissLabel: string; onDismiss: () => void; warning?: boolean;
}) {
  return (
    <div aria-live="polite" className={styles.toastRegion}>
      {message && (
        <div className={styles.toast} data-warning={warning || undefined}>
          {warning ? <CircleAlert aria-hidden="true" /> : <CircleCheck aria-hidden="true" />}
          <span>{message}</span>
          <Button aria-label={dismissLabel} onClick={onDismiss} size="icon-sm" type="button" variant="ghost"><X aria-hidden="true" /></Button>
        </div>
      )}
    </div>
  );
}

export interface PageLoad {
  loading?: boolean;
  error?: boolean;
  retry?: () => void;
}

export function PageRequestState({ name, loading, error, retry }: PageLoad & { name: "Home" | "Review" | "jobs" | "sessions" | "usage" | "Agents" | "Settings" | "Setup" | "the uninstall preview" }) {
  if (!loading && !error) return null;
  return (
    <div className={styles.pageState}>
      <p role="status">{error ? `Couldn’t load ${name}.` : `Loading ${name}…`}</p>
      {error && <Button onClick={retry} size="sm" type="button" variant="outline">Retry</Button>}
    </div>
  );
}

const THEME_LABEL = { system: "System", light: "Light", dark: "Dark" } as const;
const THEME_ICON = { system: Monitor, light: Sun, dark: Moon } as const;

/** One button that cycles Dark, Light and System; the label always says which is active. */
export function ThemeToggle() {
  const [preference, choose] = useThemePreference();
  const Icon = THEME_ICON[preference];
  const next = nextThemePreference(preference);
  return (
    <Button
      aria-label={`Theme: ${THEME_LABEL[preference]}. Switch to ${THEME_LABEL[next]}.`}
      className={styles.themeToggle}
      onClick={() => choose(next)}
      size="sm"
      type="button"
      variant="ghost"
    >
      <Icon aria-hidden="true" />
    </Button>
  );
}
