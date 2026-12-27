import type { KnowledgeEntry } from "./entry.js";
import { isLearned } from "./native-select.js";

export const KNOWLEDGE_PRIORITY = ["current-request", "personal", "repo-instructions", "team", "hint"] as const;
export type KnowledgeLevel = "personal" | "team" | "hint";
const statement = /^(?:capture|mex edit|mex note(?: by (\S+))?) (\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}:\d{2}\.\d{3}Z)?(?: |$)/u;
const reviewPR = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}\/pull\/([1-9][0-9]{0,9})$/u;
export function statementDate(entry: KnowledgeEntry): string {
  const date = statement.exec(entry.mex.source.ref)?.[2];
  return date && Number.isFinite(Date.parse(`${date}T00:00:00Z`)) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date ? date : entry.mex.created;
}
export function entryLabel(entry: KnowledgeEntry, level: KnowledgeLevel, observations = 1): string {
  // Match native delivery even for a trial copied into the team's files.
  const { source } = entry.mex;
  if (isLearned(entry) && source.label?.startsWith("Learned, trial. ")) {
    const pr = source.type === "review" && reviewPR.exec(source.ref)?.[1];
    if (!pr) return "[learned, trial]";
    const personal = level === "personal" ? "personal " : "";
    return `[learned, trial] [${personal}advisory from PR #${pr}]`;
  }
  if ((entry.mex.evidence === "mined" || entry.mex.evidence === "observed") && entry.mex.source.label) return `[${entry.mex.source.label}]`;
  if (level === "hint") return observations === 1 ? "[hint, seen once]" : `[hint, seen ${observations} times]`;
  if (level === "team") return `[team, from ${entry.mex.evidence === "ci" ? "CI" : entry.mex.evidence === "person" ? "a person" : entry.mex.evidence}]`;
  if (entry.mex.source.type === "config") return `[repo, from ${entry.mex.source.ref}]`;
  if (/^mx_deep[a-f0-9]{32}$/u.test(entry.mex.id) && ["review", "docs", "person"].includes(entry.mex.source.type)) return "[learned, not shared]";
  if (entry.mex.source.type !== "person") return `[personal, from ${entry.mex.evidence}]`;
  const match = statement.exec(entry.mex.source.ref);
  const timestamp = match?.[3] ? Date.parse(match[2] + match[3]) : NaN;
  const date = new Date(timestamp), calendarDay = statementDate(entry);
  const day = Number.isFinite(timestamp) ? date.getDate() : Number(calendarDay.slice(8, 10));
  const monthIndex = Number.isFinite(timestamp) ? date.getMonth() : Number(calendarDay.slice(5, 7)) - 1;
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][monthIndex];
  const by = savedByAgent(entry);
  return by ? `[${by} noted, ${day} ${month}]` : `[you said, ${day} ${month}]`;
}

const AGENT_NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };
/** The agent that saved a person-sourced note with `mex note`, if one did. */
export function savedByAgent(entry: KnowledgeEntry): string | undefined {
  const by = statement.exec(entry.mex.source.ref)?.[1];
  return by ? AGENT_NAMES[by] ?? by : undefined;
}
