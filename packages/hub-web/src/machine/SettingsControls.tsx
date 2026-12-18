import { useId, useRef, useState, type ReactNode } from "react";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Switch } from "@base-ui/react/switch";
import { Check, Monitor, type LucideIcon } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "../components/primitives/alert-dialog";
import { Button } from "../components/primitives/button";
import { OPEN_MEX_COMMAND } from "./ui";
import type { MachineSettings, SettingsPreview } from "./types";
import forms from "./knowledge-forms.module.css";
import styles from "./settings.module.css";

export function SettingsSection({ id, title, icon: Icon, children }: {
  id: string;
  title: string;
  icon: LucideIcon;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={"heading-" + id} className={styles.section} id={id}>
      <header className={styles.sectionHeader}>
        <span className={styles.sectionGlyph}><Icon aria-hidden="true" /></span>
        <h2 id={"heading-" + id} tabIndex={-1}>{title}</h2>
      </header>
      {children}
    </section>
  );
}

export function SettingRow({ title, description, descriptionId, children, saved, stack }: {
  title: ReactNode;
  description?: ReactNode;
  descriptionId?: string;
  children: ReactNode;
  saved?: number;
  stack?: boolean;
}) {
  return (
    <div className={styles.row} data-stack={stack || undefined}>
      <div className={styles.rowCopy}>
        <div className={styles.rowTitle}>
          {title}
          <span aria-atomic="true" aria-live="polite" className={styles.saved}>
            {saved !== undefined && <span key={saved}><Check aria-hidden="true" />Saved</span>}
          </span>
        </div>
        {description && <div className={styles.rowDescription} id={descriptionId}>{description}</div>}
      </div>
      <div className={styles.rowAction}>{children}</div>
    </div>
  );
}

export function BrowserSettings({ settings, write }: {
  settings: MachineSettings["browser"];
  write: SettingsPreview["write"];
}) {
  const [confirm, setConfirm] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const everywhere = useRef<HTMLButtonElement>(null);
  const currentDescription = useId();
  const everywhereDescription = useId();

  return (
    <SettingsSection icon={Monitor} id="browser" title="This browser">
      <SettingRow
        description={settings.signOut.disabledReason ?? "End the mex session in this browser."}
        descriptionId={currentDescription}
        stack
        title="Current browser"
      >
        <Button aria-describedby={currentDescription} disabled={Boolean(settings.signOut.disabledReason)}
          onClick={() => write({ type: "signOut", scope: "thisBrowser" })} type="button" variant="outline">
          Sign out of this browser
        </Button>
      </SettingRow>
      <SettingRow
        description={settings.signOutEverywhere.disabledReason ?? "End all mex sessions and expire unused links."}
        descriptionId={everywhereDescription}
        stack
        title="All browsers"
      >
        <Button aria-describedby={everywhereDescription} aria-haspopup="dialog" className={styles.dangerAction} disabled={Boolean(settings.signOutEverywhere.disabledReason)}
          onClick={() => setConfirm(true)} ref={everywhere} type="button" variant="destructive">
          Sign out everywhere
        </Button>
      </SettingRow>
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent className={forms.dialog} finalFocus={everywhere} initialFocus={cancel}>
          <AlertDialogHeader>
            <AlertDialogTitle>Sign out everywhere?</AlertDialogTitle>
            <AlertDialogDescription>
              Every browser signed in to mex is signed out and unused links stop working. You can sign in again with <code>{OPEN_MEX_COMMAND}</code>.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className={forms.dialogFooter}>
            <AlertDialogCancel ref={cancel}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className={styles.dangerAction}
              onClick={() => write({ type: "signOut", scope: "everywhere" })}
              type="button"
              variant="destructive"
            >
              Sign out everywhere
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}

export function ToggleSetting({ title, label, description, setting, saved, disabled, onChange }: {
  title: string;
  label?: string;
  description: string;
  disabled?: boolean;
  setting: MachineSettings["capture"];
  saved?: number;
  onChange: (enabled: boolean) => void;
}) {
  const helpId = useId();
  return (
    <SettingRow description={setting.disabledReason ?? description} descriptionId={helpId} saved={saved} title={title}>
      <div className={styles.switchField}>
        <span aria-hidden="true">{setting.enabled ? "On" : "Off"}</span>
        <Switch.Root aria-describedby={helpId} aria-label={label ?? title} checked={setting.enabled} className={styles.switch}
          disabled={disabled || Boolean(setting.disabledReason)} onCheckedChange={onChange}>
          <Switch.Thumb className={styles.switchThumb} />
        </Switch.Root>
      </div>
    </SettingRow>
  );
}

/** A short choice that saves when picked, like 1%, 3%, 5% or 10%. */
export function ChoiceSetting<T extends string | number>({ title, description, label, value, options, saved, disabled, disabledReason, onChange }: {
  title: string;
  description: ReactNode;
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string; disabled?: boolean }>;
  saved?: number;
  disabled?: boolean;
  disabledReason?: string;
  onChange: (value: T) => void;
}) {
  const helpId = useId();
  return (
    <SettingRow description={<>{description}{disabledReason && <span className={styles.settingNote}>{disabledReason}</span>}</>}
      descriptionId={helpId} saved={saved} stack title={title}>
      <RadioGroup aria-describedby={helpId} aria-label={label} className={styles.segmented} disabled={disabled || Boolean(disabledReason)}
        onValueChange={(next: T) => { if (next !== value) onChange(next); }} value={value}>
        {options.map(option => (
          <Radio.Root className={styles.segment} disabled={option.disabled} key={String(option.value)} value={option.value}>{option.label}</Radio.Root>
        ))}
      </RadioGroup>
    </SettingRow>
  );
}
