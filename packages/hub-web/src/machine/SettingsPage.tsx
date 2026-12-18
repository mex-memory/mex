import { useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { FolderGit2, Info, Lock, Palette, Send, Sparkles, Trash2 } from "lucide-react";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "../components/primitives/alert-dialog";
import { Button } from "../components/primitives/button";
import { BrowserSettings, ChoiceSetting, SettingRow, SettingsSection, ToggleSetting } from "./SettingsControls";
import { useSettingsActions, type ControlConnection } from "./data";
import { deepOfferHref } from "./deep-analysis-links";
import { storageSize } from "./format-size";
import { dashboardPath } from "./routes";
import { useLiveSettings, useSettingsEdits, type SettingsEdits } from "./settings-source";
import { useDeepRun } from "./useDeepRun";
import { useThemePreference, type ThemePreference } from "./theme";
import type { MachineSettings, SettingsPreview } from "./types";
import { CommandCard, CopyButton, HubPageHeader, PageRequestState, TERMINAL_SETUP_COMMAND } from "./ui";
import forms from "./knowledge-forms.module.css";
import shared from "./machine.module.css";
import styles from "./settings.module.css";

export type SettingsTab = "repo" | "general" | "privacy";
type Repo = MachineSettings["repos"][number];
type RepoAction = NonNullable<SettingsPreview["repoAction"]>;

const percent = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const noConnection: ControlConnection = { events: "open", csrfToken: "", reportDataError: () => {} };

function RepoChooser({ repos, search }: { repos: Repo[]; search: string }) {
  return (
    <SettingsSection icon={FolderGit2} id="choose-repo" title="Choose a repo">
      {repos.length === 0 && <p className={styles.sectionNote}>No repo is set up with mex yet. Open Setup to add one.</p>}
      {repos.map(repo => (
        <SettingRow key={repo.id} title={repo.name}>
          <Link className={shared.textLink} to={dashboardPath("repo", repo.id) + search}>Open its settings</Link>
        </SettingRow>
      ))}
    </SettingsSection>
  );
}

function RemoveRepo({ repo, storage, action, disabled }: {
  repo: Repo; storage: MachineSettings["storage"]; action?: RepoAction; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [keep, setKeep] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const { search } = useLocation();
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const size = storage.repos?.find(entry => entry.repoId === repo.id);
  const bytes = size ? size.knowledgeBytes + size.cacheBytes : undefined;

  async function remove() {
    if (!action) return;
    setBusy(true);
    setError("");
    try {
      await action(repo.id, { action: "remove", keepData: keep, confirmed: true });
      setOpen(false);
      navigate(dashboardPath("home") + search);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "mex couldn’t remove this repo. Try again.");
    } finally { setBusy(false); }
  }

  return (
    <SettingsSection icon={Trash2} id="remove" title="Remove this repo from mex">
      <SettingRow description="mex stops in this repo only and puts back the files it added here. Your other repos keep working." stack title="Remove repo">
        <Button aria-haspopup="dialog" className={styles.dangerAction} disabled={disabled || !action} onClick={() => { setKeep(true); setError(""); setOpen(true); }}
          ref={trigger} type="button" variant="destructive">Remove repo</Button>
      </SettingRow>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent className={forms.dialog} finalFocus={trigger} initialFocus={cancel}>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {repo.name} from mex?</AlertDialogTitle>
            <AlertDialogDescription>mex stops in this repo and puts back the files it added to its checkouts. Team rules committed to the repo stay with the team.</AlertDialogDescription>
          </AlertDialogHeader>
          <fieldset className={styles.choiceList}>
            <legend>What happens to its data</legend>
            <label><input checked={keep} name="repo-data" onChange={() => setKeep(true)} type="radio" />
              <span>Keep it on this computer. Run <code>mex</code> in the repo to set it up again.</span></label>
            <label><input checked={!keep} name="repo-data" onChange={() => setKeep(false)} type="radio" />
              <span>Delete it{size && bytes !== undefined ? ` (${storageSize(bytes)}: ${size.personalItems} personal ${size.personalItems === 1 ? "item" : "items"}, session details and its cache)` : ""}. This can’t be undone.</span></label>
          </fieldset>
          {size?.deepAnalysisRunning && <p className={styles.warningNote}>Deep analysis is running for this repo. It stops first.</p>}
          {error && <p className={forms.error} role="alert">{error}</p>}
          <AlertDialogFooter className={forms.dialogFooter}>
            <AlertDialogCancel ref={cancel}>Cancel</AlertDialogCancel>
            <Button className={styles.dangerAction} disabled={busy} onClick={() => void remove()} type="button" variant="destructive">
              {busy ? "Removing…" : keep ? "Remove repo" : "Remove and delete data"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}

function RepoSettings({ settings, repo, edits, action, live }: {
  settings: MachineSettings; repo: Repo; edits: SettingsEdits; action?: RepoAction; live?: ControlConnection;
}) {
  const { search } = useLocation();
  const latest = useDeepRun(repo.id, live);
  const run = latest.data?.run;
  const inProgress = run ? ["queued", "running", "waiting", "paused"].includes(run.state)
    : settings.storage.repos?.some(entry => entry.repoId === repo.id && entry.deepAnalysisRunning);
  const toggle = (type: "repoPower" | "alwaysOn" | "weeklyRefresh") => (enabled: boolean) => edits.save(type + repo.id, { type, repoId: repo.id, enabled });
  return (
    <>
      <SettingsSection icon={FolderGit2} id="repo" title="In this repo">
        <ToggleSetting description="Off turns mex off in every checkout of this repo. Your agents keep working without it." disabled={edits.disabled}
          label={"mex in " + repo.name} onChange={toggle("repoPower")} saved={edits.savedFor("repoPower" + repo.id)} setting={repo.power} title="mex in this repo" />
        <ToggleSetting description="mex keeps what happened in each session here, so it can learn from it." disabled={edits.disabled}
          onChange={(enabled) => edits.save("capture" + repo.id, { type: "capture", repoId: repo.id, enabled })}
          saved={edits.savedFor("capture" + repo.id)} setting={repo.capture} title="Save session details" />
        <ToggleSetting description="Start every session with all learned rules. This uses more context. Turn off to send only rules relevant to the task."
          disabled={edits.disabled} onChange={toggle("alwaysOn")} saved={edits.savedFor("alwaysOn" + repo.id)} setting={repo.alwaysOn} title="Give learned rules at every session start" />
        <ToggleSetting description="Once a week, deep analysis reads this repo’s new pull requests while you’re not coding." disabled={edits.disabled}
          onChange={toggle("weeklyRefresh")} saved={edits.savedFor("weeklyRefresh" + repo.id)} setting={repo.weeklyRefresh} title="Weekly refresh" />
        <ChoiceSetting description="A change applies to the next run. A run in progress keeps its agent." disabled={edits.disabled}
          disabledReason={repo.deepAgent.disabledReason} label={"Deep analysis agent for " + repo.name}
          onChange={(agent) => edits.save("deepAgent" + repo.id, { type: "deepAgent", repoId: repo.id, agent })}
          options={settings.deepAgents.map(agent => ({ value: agent.id, label: agent.name, disabled: Boolean(agent.reason) && repo.deepAgent.agent !== agent.id }))}
          saved={edits.savedFor("deepAgent" + repo.id)} title="Deep analysis runs with" value={repo.deepAgent.agent ?? "claude-code"} />
        {settings.deepAgents.filter(agent => agent.reason).map(agent => <p className={styles.sectionNote} key={agent.id}>{agent.reason}</p>)}
      </SettingsSection>
      <SettingsSection icon={Sparkles} id="setup" title="Setup">
        <SettingRow description="Review the files and folders included in the local scan." stack title="Local scan">
          <Link className={shared.textLink} to={dashboardPath("setup", repo.id) + search}>Open local scan</Link>
        </SettingRow>
        <SettingRow description={inProgress ? "Manage the current run in Activity." : "Review which sources your agent will read before you confirm."} stack title="Deep analysis">
          <Link className={shared.textLink} to={inProgress ? dashboardPath("deep", repo.id) + search : deepOfferHref(repo.id, search)}>
            {inProgress ? "View progress" : run ? "Run deep analysis again" : "Run deep analysis"}
          </Link>
        </SettingRow>
      </SettingsSection>
      <RemoveRepo action={action} disabled={edits.disabled} repo={repo} storage={settings.storage} />
    </>
  );
}

const themeLabels: Record<ThemePreference, string> = { system: "System", light: "Light", dark: "Dark" };

function GeneralSettings({ settings, edits, preview }: { settings: MachineSettings; edits: SettingsEdits; preview: SettingsPreview }) {
  const [theme, chooseTheme] = useThemePreference();
  const { aiLimit, background, learnFromTyping } = settings.general;
  const used = settings.ai.percent;
  const share = "mex’s own AI work stays under this share of your agent use.";
  return (
    <>
      <SettingsSection icon={Sparkles} id="ai-use" title="AI use">
        <ChoiceSetting description={used === null ? share : `Right now: ${percent.format(used)}% of ${aiLimit.percent}%. ${share}`}
          disabled={edits.disabled} disabledReason={aiLimit.disabledReason} label="Limit for mex’s own AI use"
          onChange={(value) => edits.save("aiLimit", { type: "aiLimit", percent: value })}
          options={([1, 3, 5, 10] as const).map(value => ({ value, label: value === 3 ? "3% (default)" : value + "%" }))}
          saved={edits.savedFor("aiLimit")} title="Limit for mex’s own AI use" value={aiLimit.percent} />
        <ToggleSetting description="Keep the code map up to date and allow weekly refreshes. Turn off to run only work you start."
          disabled={edits.disabled} onChange={(enabled) => edits.save("background", { type: "background", enabled })}
          saved={edits.savedFor("background")} setting={background} title="Background work" />
        <ToggleSetting description="mex notices rules you state to your agent, like “always use pnpm”, and offers them for review."
          disabled={edits.disabled} onChange={(enabled) => edits.save("learnFromTyping", { type: "learnFromTyping", enabled })}
          saved={edits.savedFor("learnFromTyping")} setting={learnFromTyping} title="Learn from what you type" />
      </SettingsSection>
      <SettingsSection icon={Palette} id="look" title="Appearance">
        <ChoiceSetting description="Saved in this browser only." label="Theme" onChange={chooseTheme}
          options={(["dark", "light", "system"] as const).map(value => ({ value, label: themeLabels[value] }))} title="Theme" value={theme} />
      </SettingsSection>
      <BrowserSettings settings={settings.browser} write={preview.write} />
      <SettingsSection icon={Info} id="about" title="About">
        <SettingRow description="Installed on this computer." title="Version"><code className={styles.path}>{settings.about.version}</code></SettingRow>
        <SettingRow description={<code className={styles.path}>{settings.about.homePath}</code>} stack title="Local data folder">
          <CopyButton path text={settings.about.homePath} />
        </SettingRow>
        <SettingRow description="Run setup without opening a browser." stack title="Terminal setup">
          <CommandCard command={TERMINAL_SETUP_COMMAND} compact />
        </SettingRow>
      </SettingsSection>
    </>
  );
}

const reportNames: Record<string, string> = { daily: "Daily usage", "setup.finished": "Setup finished", "install.first_run": "First run" };

function SentPreview({ outbound }: { outbound: MachineSettings["outbound"] }) {
  const [open, setOpen] = useState(false);
  const last = outbound.telemetry[0];
  return (
    <div className={styles.sentPreview}>
      <Button aria-controls="sent-sample" aria-expanded={open} onClick={() => setOpen(!open)} size="sm" type="button" variant="outline">
        {open ? "Hide what’s sent" : "See exactly what’s sent"}
      </Button>
      {open && (
        <div id="sent-sample">
          {last ? (
            <>
              <p>The last report, {reportNames[last.event] ?? last.event}, sent these fields and nothing else:</p>
              <pre>{JSON.stringify(Object.fromEntries(last.fields.map(field => [field, "…"])), null, 2)}</pre>
            </>
          ) : <p>No report was sent yet. Each one holds counts and your mex version, never code, paths or names.</p>}
        </div>
      )}
    </div>
  );
}

function PrivacySettings({ settings, edits }: { settings: MachineSettings; edits: SettingsEdits }) {
  const { agentMemory, hintExpiry, sent } = settings.privacy;
  const months = [3, 6, 12].includes(hintExpiry.months) ? [3, 6, 12] : [3, 6, 12, hintExpiry.months].sort((a, b) => a - b);
  return (
    <>
      <p className={styles.lead}>Your personal notes are stored in <code>{settings.about.homePath}</code>. Deep analysis sends excerpts to the agent you choose.</p>
      <SettingsSection icon={Lock} id="sharing" title="What mex reads and shares">
        <ToggleSetting description={settings.telemetry.explanation ?? "Counts that help improve mex: how many sessions got help, your mex version and system. Never code, paths, names or prompts."}
          disabled={edits.disabled} onChange={(enabled) => edits.save("telemetry", { type: "telemetry", enabled })}
          saved={edits.savedFor("telemetry")} setting={settings.telemetry} title="Anonymous usage stats" />
        <SentPreview outbound={settings.outbound} />
        <ToggleSetting description="mex can suggest hints from your agents’ saved notes. It never changes those notes."
          disabled={edits.disabled} onChange={(enabled) => edits.save("agentMemory", { type: "agentMemory", enabled })}
          saved={edits.savedFor("agentMemory")} setting={agentMemory} title="Read your agents’ own memory" />
        <ChoiceSetting description="mex removes suggestions from agent memory after this period unless you confirm them." disabled={edits.disabled}
          disabledReason={hintExpiry.disabledReason ?? (agentMemory.enabled ? undefined : "Turn on reading your agents’ memory to keep hints.")}
          label="Keep unconfirmed hints for" onChange={(value) => edits.save("hintExpiry", { type: "hintExpiry", months: value })}
          options={months.map(value => ({ value, label: value + (value === 1 ? " month" : " months") }))}
          saved={edits.savedFor("hintExpiry")} title="Keep unconfirmed hints for" value={hintExpiry.months} />
      </SettingsSection>
      <SettingsSection icon={Send} id="sent" title="What left this computer, last 7 days">
        <SettingRow description={sent.github.length ? sent.github.map(entry => entry.repo + (entry.pullRequests ? ` (${entry.pullRequests} pull requests read)` : "")).join(", ") : "Nothing."}
          stack title="To GitHub">{null}</SettingRow>
        {sent.agents.map(entry => (
          <SettingRow description={`${entry.purposes.join(", ")}${entry.repos.length ? " · " + entry.repos.join(", ") : ""}`} key={entry.agent} stack title={"To " + entry.agent}>{null}</SettingRow>
        ))}
        {sent.agents.length === 0 && <SettingRow description="Nothing. mex didn’t ask an agent for anything." stack title="To your agents">{null}</SettingRow>}
        <SettingRow description={sent.reports ? `${sent.reports} anonymous usage ${sent.reports === 1 ? "report" : "reports"}.` : "Nothing."} stack title="To mex">{null}</SettingRow>
        <p className={styles.sectionNote}>This page itself sends nothing and loads nothing from the internet.</p>
      </SettingsSection>
    </>
  );
}

function SettingsTabContent({ tab, preview, scope, readOnly, live }: {
  tab: SettingsTab; preview: SettingsPreview; scope?: { id: string; name: string }; readOnly?: boolean; live?: ControlConnection;
}) {
  const { search } = useLocation();
  const edits = useSettingsEdits(preview, readOnly);
  const { settings } = preview;
  const actions = useSettingsActions(live ?? noConnection);
  const repoAction: RepoAction | undefined = preview.repoAction ?? (live ? actions.repoAction : undefined);
  const repo = scope && settings.repos.find(entry => entry.id === scope.id);
  return (
    <div className={styles.sections}>
      {tab === "repo" && (repo ? <RepoSettings action={repoAction} edits={edits} live={live} repo={repo} settings={settings} />
        : scope ? <p className={styles.sectionNote} role="status">This repo isn’t set up with mex any more.</p>
        : <RepoChooser repos={settings.repos} search={search} />)}
      {tab === "general" && <GeneralSettings edits={edits} preview={preview} settings={settings} />}
      {tab === "privacy" && <PrivacySettings edits={edits} settings={settings} />}
      {edits.pending && <p className={shared.muted} role="status">{edits.status ?? "Saving…"}</p>}
      {edits.error && <p className={forms.error} role="alert">{edits.error}</p>}
    </div>
  );
}

const subtitles: Record<SettingsTab, string> = {
  repo: "Changes save automatically for this repo.",
  general: "Settings apply across your workspace and save automatically.",
  privacy: "Choose what mex can read, keep and share. Changes save automatically.",
};
const titles: Record<SettingsTab, string> = { repo: "This repo", general: "General", privacy: "Privacy" };

export default function SettingsPage({ tab, preview, live, scope }: {
  tab: SettingsTab; preview?: SettingsPreview; live?: ControlConnection; scope?: { id: string; name: string };
}) {
  const connected = useLiveSettings(preview ? undefined : live);
  const source = preview ?? connected.preview;
  return (
    <div className={styles.page}>
      <HubPageHeader level={2} subtitle={subtitles[tab]} title={tab === "repo" && scope ? scope.name : titles[tab]} />
      {!preview && connected.issue && <p className={shared.muted} role="status">{connected.issue}</p>}
      {!preview && connected.updating && <p className={shared.muted} role="status">Updating settings…</p>}
      {source ? <SettingsTabContent live={preview ? undefined : live} preview={source} readOnly={!preview && connected.readOnly} scope={scope} tab={tab} />
        : <PageRequestState name="Settings" {...connected.load} />}
    </div>
  );
}
