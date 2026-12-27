import type { MachineHookGuard, MachineHookGuardActivity, MachineHookGuardNeed, MachineOtherAgent } from "@mex/hub-contracts/machine";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, Bot, CircleCheck, CircleMinus, Plug, ShieldAlert, TriangleAlert } from "lucide-react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { Badge } from "../components/primitives/badge";
import { Button } from "../components/primitives/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../components/primitives/tooltip";
import { HubProblemError } from "./api";
import { useAgents, useAgent, useAgentRepair, useCheckAgentsAgain, useHookAnswers, type ControlConnection, type HookAnswered } from "./data";
import { knowledgeSaveError, useKnowledgeWrite } from "./knowledge-write-state";
import { AgentDetail } from "./AgentDetail";
import { AgentRepairDialog } from "./AgentRepairDialog";
import { hasVerifiedHooks, hookCardText } from "./hook-cards";
import { formatLocalClock, localDateTime, relativeTime } from "./local-time";
import { HookAnswerNote, HookQuestion } from "./ReviewAttention";
import type { AgentRepairPreview, AgentsPreview, MachineAgent } from "./types";
import { ControlToast, CopyButton, PageRequestState, type PageLoad } from "./ui";
import shared from "./machine.module.css";
import styles from "./agents.module.css";

/** Settings > Health lists each problem. Another page owns it; the address is stable. */
export const HEALTH_PATH = "/settings/health";
const INSTALL_LINKS: Record<MachineAgent["id"], string> = {
  "claude-code": "https://docs.anthropic.com/en/docs/claude-code/setup",
  codex: "https://developers.openai.com/codex/cli",
};
const intro = "Hooks connect your coding agents to mex. If a hook is removed, mex checks whether it can restore it.";
const DAY_MS = 86_400_000;

type Pill = { label: string; tone: "good" | "warn" | "off"; icon: typeof CircleCheck };

function missingCount(agent: MachineAgent) {
  return agent.hooks.events.filter(({ status }) => status === "missing").length;
}

export function agentPill(agent: MachineAgent, question?: MachineHookGuardNeed): Pill {
  if (question) return { label: "Needs you", tone: "warn", icon: TriangleAlert };
  switch (agent.state) {
    case "working": return hasVerifiedHooks(agent)
      ? { label: "Connected", tone: "good", icon: CircleCheck }
      : { label: "Hooks installed", tone: "off", icon: Plug };
    case "installed": return { label: agent.trust === "approved" ? "Hooks approved" : "Hooks installed", tone: "off", icon: Plug };
    case "needsApproval": return { label: "Waiting for your approval", tone: "warn", icon: ShieldAlert };
    case "blocked": return { label: "Needs you", tone: "warn", icon: TriangleAlert };
    case "needsRepair": {
      const missing = missingCount(agent);
      return { label: missing ? `${missing} missing` : "Needs repair", tone: "warn", icon: TriangleAlert };
    }
    case "notSetUp": return { label: "Not connected", tone: "off", icon: Plug };
    case "notFound": return { label: "Not installed", tone: "off", icon: CircleMinus };
  }
}

function StatePill({ pill }: { pill: Pill }) {
  const Icon = pill.icon;
  return <Badge className={styles.state} data-tone={pill.tone} variant="outline"><Icon aria-hidden="true" />{pill.label}</Badge>;
}

function AgentTime({ at }: { at: string }) {
  const date = new Date(at);
  const local = localDateTime.format(date);
  return (
    <Tooltip>
      <TooltipTrigger aria-description={local} className={styles.timeTrigger} type="button">
        <time dateTime={at}>{relativeTime(date, new Date(), true)}</time>
      </TooltipTrigger>
      <TooltipContent role="tooltip">{local}</TooltipContent>
    </Tooltip>
  );
}

function subtitle(agent: MachineAgent) {
  if (agent.state === "notFound" || agent.detected === false) return "Not found on this computer";
  return agent.version ? "Found · version " + agent.version : "Found";
}

function hooksLine(agent: MachineAgent, restored?: MachineHookGuardActivity) {
  const { canVerify, events } = agent.hooks;
  const missing = missingCount(agent);
  const base = !canVerify || events.some(({ status }) => status === "unverified") ? "Couldn’t check"
    : missing ? `${missing} of ${events.length} missing` : "All in place";
  return restored ? <>{base} · put back {formatLocalClock(new Date(restored.at))}</> : base;
}

/** "What mex changed": a plain summary, then the exact lines mex added and nothing else from the file. */
function WhatMexChanged({ agent }: { agent: MachineAgent }) {
  const installed = agent.hooks.events.filter(({ status }) => status === "installed").map(({ name }) => name);
  if (!agent.mexLines?.length && !installed.length) return null;
  return (
    <details className={styles.changes}>
      <summary>What mex changed in its settings</summary>
      <pre className={styles.changeSummary}>
        <span className={styles.added}>{`+ ${installed.length} hook${installed.length === 1 ? "" : "s"}: ${installed.join(", ")}\n`}
          {"+ Each runs mex’s hook program, gives up after 10 s, and never stops your agent.\n"}</span>
        <span className={styles.unchanged}>{"  Nothing else in the file was touched. A copy from before is kept."}</span>
      </pre>
      {agent.mexLines?.length ? (
        <details className={styles.exactLines}>
          <summary>Show the exact lines</summary>
          <pre aria-label={"Exact lines mex added for " + agent.name} tabIndex={0}>{agent.mexLines.map(line => "+ " + line).join("\n")}</pre>
        </details>
      ) : null}
    </details>
  );
}

function ProblemBox({ agent }: { agent: MachineAgent }) {
  const problem = agent.problem;
  if (!problem || problem.code === "codex-approval-required") return null;
  const text = hookCardText({ agent: agent.id, ...problem });
  return (
    <div className={styles.notice} role="note">
      <p><strong>{text.claim}</strong></p>
      <p>{text.reason}</p>
    </div>
  );
}

function CheckAgain({ live, label, name }: { live?: ControlConnection; label: string; name: string }) {
  const check = useCheckAgentsAgain(live, name === "Codex");
  return <>
    <Button type="button" variant={label === "Check again" ? "outline" : "default"} disabled={!live || check.isPending}
      onClick={() => { if (!check.isPending) check.mutate(); }}>{label}</Button>
    {check.isPending && <p className={shared.muted} role="status">Checking {name}…</p>}
    {check.isSuccess && check.data.agents?.some(agent => agent.name === name && agent.state === "needsApproval") &&
      <p role="status" className={styles.panelNote}>Approval is still missing in this Codex profile. Check the settings file below.</p>}
    {check.isError && <p role="status" className={styles.errorNote}>Couldn’t check. Try again, or run <code>mex doctor</code>.</p>}
    {!live && <p className={shared.muted}>Check again in the live dashboard.</p>}
  </>;
}

type OpenRepair = (agent: MachineAgent, trigger: HTMLElement, fallback: () => HTMLElement | null) => void;

function RepairButton({ agent, onRepair, fallback }: { agent: MachineAgent; onRepair: OpenRepair; fallback: () => HTMLElement | null }) {
  if (agent.state !== "needsRepair" || agent.repair === "unavailable") return null;
  return <Button aria-haspopup="dialog" onClick={(event) => onRepair(agent, event.currentTarget, fallback)} type="button" variant="outline">Repair</Button>;
}

export function AgentCard({ agent, question, answered, restored, live, onRepair, search, detail = false }: {
  agent: MachineAgent;
  question?: MachineHookGuardNeed;
  /** Put back or Leave off was chosen here; the note stays until the next hook check. */
  answered?: HookAnswered;
  restored?: MachineHookGuardActivity;
  live?: ControlConnection;
  onRepair: OpenRepair;
  search: string;
  detail?: boolean;
}) {
  const details = useRef<HTMLAnchorElement>(null);
  const card = useRef<HTMLElement>(null);
  const pill = agentPill(agent, question);
  const problems = agent.problemsThisWeek ?? 0;
  const asked = question && hookCardText(question);
  return (
    <article aria-labelledby={"agent-" + agent.id} className={styles.card} data-agent-state={agent.state} data-tone={pill.tone} ref={card}>
      <header className={styles.cardHeader}>
        <div>
          <h2 id={"agent-" + agent.id}><Bot aria-hidden="true" />{agent.name}</h2>
          <p className={styles.sub}>{subtitle(agent)}</p>
        </div>
        <StatePill pill={pill} />
      </header>
      {asked && question && <>
        <div className={styles.notice} role="note"><p>{asked.claim} {asked.reason}</p></div>
        {question.actions.includes("put-back") && <HookQuestion need={question} live={live} className={styles.actionsRow} />}
        {question.bugReport && <div className={styles.actionsRow}><CopyButton text={question.bugReport} label="Copy bug report" /></div>}
      </>}
      {!question && answered && <>
        <div className={styles.notice} role="note"><p>{hookCardText(answered.need).claim}</p></div>
        <HookAnswerNote action={answered.action} className={styles.actionsRow} />
      </>}
      {agent.state === "notFound" ? <>
        <p className={styles.body}>{agent.name} isn’t installed on this computer. Install it, then check again. mex connects it right away.</p>
        <div className={styles.actionsRow}>
          <a className={styles.primaryLink} href={INSTALL_LINKS[agent.id]} rel="noreferrer" target="_blank">How to install {agent.name}</a>
          <CheckAgain live={live} label="Check again" name={agent.name} />
        </div>
      </> : <>
        {agent.state === "needsApproval" && <>
          <p className={styles.body}>Codex skips mex hooks until you approve them. Only you can grant approval.</p>
          <ol className={styles.steps}>
            <li>In the Codex terminal, type <code>/hooks</code>. In the Codex app, click <strong>Review hooks</strong> beside the message box.</li>
            <li>Approve the hooks named <code>mex-hook</code> for the settings file below. Each Codex profile has its own approvals.</li>
          </ol>
          <div className={styles.actionsRow}><CheckAgain live={live} label="I approved them, check again" name="Codex" /></div>
        </>}
        <ProblemBox agent={agent} />
        {agent.repoSwitches?.map(item => (
          <div className={styles.notice} key={item.path} role="note">
            <p><strong>Hooks are off in {item.repo}.</strong> {item.message}</p>
            <p className={styles.noticePath}><code>{item.path}</code></p>
          </div>
        ))}
        <dl className={styles.facts}>
          <div><dt>Hooks</dt><dd>{question?.code === "hooks-stopped" ? "No recent signal" : hooksLine(agent, restored)}</dd></div>
          <div><dt>Last session</dt><dd>{agent.lastFiredAt ? <AgentTime at={agent.lastFiredAt} /> : "None yet"}</dd></div>
          <div><dt>Settings file</dt><dd>{agent.settingsPath ? <code>{agent.settingsPath}</code> : "Couldn’t find its settings folder"}</dd></div>
          <div><dt>Problems this week</dt><dd>{question && !problems ? asked?.category : problems
            ? <><Link to={HEALTH_PATH + search}>{problems} {problems === 1 ? "problem" : "problems"}</Link> · your agent kept working</> : "None"}</dd></div>
        </dl>
        {agent.homes && agent.homes.length > 1 && (
          <div className={styles.homes}>
            <h3>Settings folders</h3>
            <p className={shared.muted}>Each terminal can point {agent.name} at its own folder. mex checks every one it installed into.</p>
            <ul>{agent.homes.map(item => (
              <li key={item.path}><code>{item.path}</code>
                <span>{item.installed === item.total ? "All in place" : `${item.total - item.installed} of ${item.total} missing`}{item.current ? " · this dashboard’s" : ""}</span>
              </li>
            ))}</ul>
          </div>
        )}
        <WhatMexChanged agent={agent} />
        {agent.statusNote && agent.state !== "needsApproval" && !agent.problem && !question && <p className={styles.panelNote}>{agent.statusNote}</p>}
        <footer className={styles.actionsRow}>
          {agent.id === "codex" && (agent.state === "blocked" || agent.state === "installed") &&
            <CheckAgain live={live} label="Check again" name="Codex" />}
          <RepairButton agent={agent} fallback={() => details.current ?? card.current} onRepair={onRepair} />
          {!detail && <Link aria-label={"Details for " + agent.name} className={styles.detailsLink} ref={details} to={"/settings/agents/" + agent.id + search}>
            Details <ArrowRight aria-hidden="true" />
          </Link>}
        </footer>
      </>}
    </article>
  );
}

function OtherAgents({ agents }: { agents: readonly MachineOtherAgent[] }) {
  if (!agents.length) return null;
  return (
    <section aria-labelledby="other-agents" className={styles.others}>
      <h2 id="other-agents">Other agents</h2>
      <p className={shared.muted}>mex checks whether these agents are installed. It can’t connect to them yet.</p>
      <ul className={styles.otherGrid}>
        {agents.map(agent => (
          <li key={agent.id} aria-label={agent.name}>
            <span className={styles.otherName}>{agent.found && <CircleCheck aria-hidden="true" />}{agent.name}</span>
            <span className={shared.muted}>{agent.found ? "Found" : "Not installed"}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function AgentsPage({ preview, live }: { preview?: AgentsPreview; live?: ControlConnection }) {
  return live ? <ConnectedAgents live={live} /> : <AgentsView preview={preview} />;
}

function ConnectedAgents({ live }: { live: ControlConnection }) {
  const { agent: id } = useParams();
  // The overview also carries the hook guard and the other agents, so the detail page reads it too.
  const overview = useAgents(live.events);
  const detail = useAgent(live.events, id);
  const { prepare, repair } = useAgentRepair(live);
  const query = id ? detail : overview;
  const missing = detail.error instanceof HubProblemError && detail.error.status === 404;
  const agents = id ? detail.data?.agent ? [detail.data.agent] : missing ? [] : undefined : overview.data?.agents;

  useEffect(() => {
    if (query.error) live.reportDataError(query.error);
  }, [query.error, live.reportDataError]);

  return <AgentsView live={live}
    preview={agents ? {
      agents, otherAgents: overview.data?.otherAgents, hookGuard: overview.data?.hookGuard ?? detail.data?.hookGuard,
      getRepairPreview: (id, onRetry) => prepare({ id, onRetry }), repair: (preview, onRetry) => repair({ preview, onRetry }),
    } : undefined}
    load={{ loading: !agents && !query.error && !query.data?.issue, error: !agents && query.isError, retry: () => void query.refetch() }}
    issue={query.data?.issue} pathWarning={query.data?.pathWarning} updating={!!agents && !!query.data?.updatingSince}
  />;
}

function guardFor(hookGuard: MachineHookGuard | undefined, agent: MachineAgent["id"], answers: readonly HookAnswered[] = []) {
  const needs = hookGuard?.needsYou.filter(need => need.agent === agent);
  const question = needs?.find(need => need.code === "removed-again")
    ?? needs?.find(need => need.code === "hooks-stopped")
    ?? needs?.find(need => need.code === "hook-error");
  const restored = hookGuard?.activity.find(item => item.agent === agent && Date.now() - Date.parse(item.at) < DAY_MS);
  const answered = question ? undefined : answers.find(item => item.need.agent === agent);
  return { question, restored, answered };
}

function AgentsView({ preview, load, issue, pathWarning, updating, live }: {
  preview?: AgentsPreview; load?: PageLoad; issue?: string; pathWarning?: { paths: string[]; hubEntry: string }; updating?: boolean; live?: ControlConnection;
}) {
  const { search } = useLocation();
  const navigate = useNavigate();
  const { agent: agentId } = useParams();
  const answers = useHookAnswers();
  const agent = preview?.agents.find(({ id }) => id === agentId);
  const [review, setReview] = useState<{ preview: AgentRepairPreview; name: string } | null>(null);
  const preparing = useKnowledgeWrite();
  const applying = useKnowledgeWrite();
  const [previewError, setPreviewError] = useState("");
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const focusAfterDialog = useRef<() => HTMLElement | false>(() => false);
  const detailTitle = useRef<HTMLParagraphElement>(null);
  const params = new URLSearchParams(search);
  const wantsRepair = params.get("repair") === "1";
  params.delete("repair");
  const cleanSearch = params.size ? "?" + params : "";
  const overviewHref = "/settings/agents" + cleanSearch;

  const openRepair: OpenRepair = (target, trigger, fallback) => {
    if (!preview || applying.pending) return;
    focusAfterDialog.current = () => trigger.isConnected ? trigger : fallback() ?? false;
    setError("");
    setPreviewError("");
    setToast("");
    void preparing.run(retry => preview.getRepairPreview(target.id, retry), (next) => {
      if (next) setReview({ preview: next, name: target.name });
    }, error => setPreviewError(knowledgeSaveError(error, "Couldn’t prepare the repair. Try again.")));
  };

  // A "needs you" card's Repair opens this page with ?repair=1: open the preview (a diff first) once.
  const openedFromCard = useRef(false);
  useEffect(() => {
    if (!wantsRepair || !agent || openedFromCard.current) return;
    openedFromCard.current = true;
    navigate({ search: cleanSearch }, { replace: true });
    if (agent.state === "needsRepair" && agent.repair !== "unavailable") {
      openRepair(agent, detailTitle.current ?? document.body, () => detailTitle.current);
    }
  });

  function confirmRepair() {
    if (!preview || review?.preview.type !== "browser") return;
    setError("");
    const approved = review.preview;
    void applying.run(retry => preview.repair(approved, retry), ({ agent }) => {
      setReview(null);
      setToast(agent.state === "working" ? agent.name + " is working again" : agent.name + " hooks updated");
    }, error => setError(knowledgeSaveError(error, "Couldn’t repair the hooks. Open the preview again to retry.")));
  }

  if (agentId && !agent && preview) {
    return (
      <div className={styles.page}>
        <h2 className={shared.subpageTitle}>Agent not found</h2>
        <p className={shared.muted}>Choose Claude Code or Codex to see its details.</p>
        <Link className={shared.textLink} to={overviewHref}>Back to Agents</Link>
      </div>
    );
  }

  let body: ReactNode;
  if (!preview) body = <PageRequestState name="Agents" {...load} />;
  else if (agent) {
    const { question, restored, answered } = guardFor(preview.hookGuard, agent.id, answers);
    body = <AgentDetail agent={agent} overviewHref={overviewHref} titleRef={detailTitle}
      activity={preview.hookGuard?.activity.filter(item => item.agent === agent.id) ?? []}
      card={<AgentCard agent={agent} detail live={live} onRepair={openRepair} question={question} answered={answered} restored={restored} search={cleanSearch} />} />;
  } else {
    body = <>
      <div className={styles.cards}>
        {preview.agents.map(item => {
          const { question, restored, answered } = guardFor(preview.hookGuard, item.id, answers);
          return <AgentCard agent={item} key={item.id} live={live} onRepair={openRepair} question={question} answered={answered} restored={restored} search={cleanSearch} />;
        })}
      </div>
      <OtherAgents agents={preview.otherAgents ?? []} />
    </>;
  }

  return (
    <TooltipProvider delay={250}>
      <div className={styles.page}>
        {!agent && <p className={shared.muted}>{intro}</p>}
        {body}
        {preparing.pending && <p className={shared.muted} role="status">{preparing.status ?? "Preparing repair…"}</p>}
        {previewError && <p role="alert">{previewError}</p>}
        {updating && <p className={shared.muted} role="status">Updating agent status…</p>}
        {issue && <p className={shared.muted} role="status">{issue}</p>}
        {pathWarning && (
          <aside aria-label="mex on PATH" className={styles.approval}>
            <TriangleAlert aria-hidden="true" />
            <div>
              <h2>Another mex is first on PATH</h2>
              <p>Your agents’ hooks run mex from <code>{pathWarning.hubEntry}</code>, but typing <code>mex</code> runs the first one below. Remove the others, or run <code>mex install</code> from the one you want.</p>
              <ol>{pathWarning.paths.map(path => <li key={path}><code>{path}</code></li>)}</ol>
            </div>
          </aside>
        )}
        <AgentRepairDialog
          error={error}
          finalFocus={() => focusAfterDialog.current()}
          name={review?.name}
          onClose={() => setReview(null)}
          onConfirm={() => void confirmRepair()}
          pending={applying.pending}
          progress={applying.status}
          preview={review?.preview ?? null}
        />
        <ControlToast dismissLabel="Dismiss repair message" message={toast} onDismiss={() => setToast("")} />
      </div>
    </TooltipProvider>
  );
}
