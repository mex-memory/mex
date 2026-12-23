import type { MachineHookGuardActivity } from "@mex/hub-contracts/machine";
import type { ReactNode, Ref } from "react";
import { ArrowLeft, CircleCheck, CircleHelp, EyeOff, FolderGit2, Monitor, TriangleAlert } from "lucide-react";
import { Link } from "react-router-dom";
import { restoreLine } from "./hook-cards";
import { formatLocalClock, localDateTime } from "./local-time";
import type { MachineAgent } from "./types";
import { CopyButton } from "./ui";
import shared from "./machine.module.css";
import styles from "./agents.module.css";

type AgentFile = MachineAgent["files"][number];

const fileKinds: Record<AgentFile["kind"], string> = {
  hookConfig: "Hook config",
  rule: "Rule file",
  gitExclude: "Git exclude entry",
  agentSettings: "Agent settings",
};
const hookStates = {
  installed: { label: "Installed", icon: CircleCheck },
  missing: { label: "Missing", icon: TriangleAlert },
  unverified: { label: "Unverified", icon: CircleHelp },
};

function Hooks({ hooks }: Pick<MachineAgent, "hooks">) {
  const { canVerify, events } = hooks;
  const installed = events.filter(({ status }) => status === "installed").length;
  return (
    <section aria-labelledby="agent-hooks" className={styles.panel}>
      <header className={styles.panelHeader}>
        <h3 id="agent-hooks">Hooks</h3>
        {canVerify && events.some(({ status }) => status !== "unverified") && (
          <span>{installed} of {events.length} installed</span>
        )}
      </header>
      {!canVerify && <p className={styles.panelNote}>mex couldn’t read this agent’s settings, so it can’t check the hooks.</p>}
      {events.length > 0 && (
        <ul className={styles.hookRows} role="list">
          {events.map(({ name, status }) => {
            const { icon: Icon, label } = hookStates[status];
            return (
              <li key={name}>
                <code>{name}</code>
                <span className={styles.hookState} data-state={status}><Icon aria-hidden="true" />{label}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function AgentFiles({ files }: Pick<MachineAgent, "files">) {
  const groups = new Map<string | undefined, AgentFile[]>();
  for (const file of files) {
    const group = groups.get(file.repo);
    if (group) group.push(file);
    else groups.set(file.repo, [file]);
  }
  return (
    <section aria-labelledby="agent-files" className={styles.panel}>
      <header className={styles.panelHeader}><h3 id="agent-files">Files mex wrote</h3></header>
      {files.length === 0 && <p className={styles.panelNote}>No files recorded for this agent.</p>}
      {[...groups].map(([repo, items]) => (
        <div className={styles.fileGroup} key={repo ?? "machine"}>
          <h4>{repo ? <FolderGit2 aria-hidden="true" /> : <Monitor aria-hidden="true" />}{repo ? "In " + repo : "On this machine"}</h4>
          <ul className={styles.fileRows} role="list">
            {items.map(({ path, kind, hiddenFromGit }) => (
              <li key={path}>
                <div>
                  <code>{path}</code>
                  <div className={styles.fileMeta}>
                    <span>{fileKinds[kind]}</span>
                    {hiddenFromGit && <span><EyeOff aria-hidden="true" />Hidden from git</span>}
                  </div>
                </div>
                {hiddenFromGit === null && <span>Git visibility unknown</span>}
                <CopyButton path text={path} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

/** The quiet lines for automatic restores. Capped by the engine at the latest 32. */
export function HookActivity({ activity }: { activity: readonly MachineHookGuardActivity[] }) {
  return (
    <section aria-labelledby="agent-activity" className={styles.panel}>
      <header className={styles.panelHeader}><h3 id="agent-activity">Hooks put back</h3></header>
      {activity.length === 0 ? <p className={styles.panelNote}>mex hasn’t had to put these hooks back.</p> : (
        <ul className={styles.errorRows} role="list">
          {activity.slice(0, 10).map(item => (
            <li key={item.id}><span>{restoreLine(item, date => formatLocalClock(date))}</span>
              <time dateTime={item.at}>{localDateTime.format(new Date(item.at))}</time></li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function AgentDetail({ agent, overviewHref, card, activity, titleRef }: {
  agent: MachineAgent;
  overviewHref: string;
  card: ReactNode;
  activity: readonly MachineHookGuardActivity[];
  titleRef?: Ref<HTMLParagraphElement>;
}) {
  return (
    <>
      <header className={styles.detailHeader}>
        <Link className={styles.detailsLink} to={overviewHref}><ArrowLeft aria-hidden="true" />Agents</Link>
        <p className={shared.srOnly} ref={titleRef} tabIndex={-1}>{agent.name} details</p>
      </header>
      {card}
      <div className={styles.detailGrid}>
        <Hooks hooks={agent.hooks} />
        <div className={styles.detailSide}>
          <HookActivity activity={activity} />
          <AgentFiles files={agent.files} />
        </div>
      </div>
    </>
  );
}
