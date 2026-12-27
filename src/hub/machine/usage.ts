import { homedir } from "node:os";
import { basename, dirname, win32 } from "node:path";
import { MachineUsageSchema, type MachineUsage } from "@mex/hub-contracts/machine";
import { agentSettingsPath } from "../../install/settings.js";
import { ownUsageStatus, refreshOwnUsage } from "../../record/own-usage.js";
import { weightedTokens } from "../../model-runner/budget-policy.js";
import { modelWeights } from "../../model-runner/budget-prices.js";
import { modelBudgetSnapshot } from "../../model-runner/budget-queue.js";
import { readRecordSnapshot, type RecordReader, type RecordWriter } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";
import type { Tokens } from "../../record/usage.js";
import { modelCapPercent } from "../../settings/values.js";
import { shortHash } from "../../record/project.js";
import { ACTIVITY_DAY_MS, activityAgent, activityRepo, activityText, activityUnavailable, readActivityHooks } from "./sessions.js";

const WEEK = 7 * ACTIVITY_DAY_MS;
const date = (time: number) => new Date(time).toISOString().slice(0, 10);
const percent = (used: number, own: number | undefined) => own && own > 0 ? 100 * used / own : null;
const jobKinds = {
  "learn-deeper": "Deep analysis",
  "learn-deeper-weekly": "Weekly refresh",
  "learn-stop-check": "Checks before your agent finishes",
} as const;

/** Only on explicit refresh or approval. Suggestions may use other profiles, usage never does. */
export function refreshActivityUsage(writer: RecordWriter, now: number,
  { env = process.env, userHome = homedir() }: { env?: NodeJS.ProcessEnv; userHome?: string }, onApproval = false) {
  refreshOwnUsage(writer, {
    now: new Date(now),
    claudeConfigDir: dirname(agentSettingsPath("claude-code", userHome, env)),
    codexHome: dirname(agentSettingsPath("codex", userHome, env)),
    // Match the CLI quote's short pass. A manual refresh can process a full bounded batch.
    ...(onApproval ? { maxBytes: 512 << 10, maxFiles: 12, maxDiscoveryEntries: 256 } : {}),
  });
}

function baselineStatus(reader: RecordReader, own: number | undefined): MachineUsage["baseline"] {
  if (!reader.setting("own-usage", "status.claude") && !reader.setting("own-usage", "status.codex")) return "unmeasured";
  const statuses = ownUsageStatus(reader);
  if (statuses.some(status => status.pending || status.status === "partial")) return "partial";
  if (statuses.some(status => status.reason === "unknown-format" || status.reason === "unreadable")) return "unreadable";
  return own ? undefined : "empty";
}

function readSpeed(location: LocationOptions, repo: string | undefined, from: string, until: string) {
  return readActivityHooks(location, hooks => {
    if (!hooks || hooks.version < 20) return undefined;
    const buckets = hooks.all<{ ms: number; n: number }>(`
      SELECT upper_ms ms,sum(calls) n FROM hook_speed
      WHERE day>=? AND day<? ${repo ? "AND project_id=?" : ""}
      GROUP BY upper_ms ORDER BY upper_ms`, from, until, ...(repo ? [repo] : []));
    const total = buckets.reduce((sum, row) => sum + row.n, 0);
    if (total < 100) return undefined;
    const upper = (fraction: number) => {
      let remaining = Math.ceil(total * fraction);
      return buckets.find(row => (remaining -= row.n) <= 0)!.ms;
    };
    return { usualMs: upper(0.5), slowMs: upper(0.99) };
  });
}

type Job = MachineUsage["jobs"][number];
type Call = Tokens & {
  day: string; agent: string; model: string; estimated: number; automatic: number | null;
  project_id: string | null; job_id: string | null; root_path: string | null;
  job_kind: string | null; purpose: string; state: string | null;
};

function jobKind(job: string | null, purpose: string): keyof typeof jobKinds | undefined {
  if (job === "learn-deeper-weekly") return job;
  if (job === "learn-stop-check" || purpose === "learn-stop-check") return "learn-stop-check";
  if (job === "learn-deeper" || /^learn-deeper(?:-|$)/u.test(purpose)) return "learn-deeper";
}

function jobRows(reader: RecordReader, from: string, until: string, repo: string | undefined) {
  return reader.all<Call>(`
    SELECT substr(c.ts,1,10) day,c.agent,CASE WHEN c.model='unknown' THEN coalesce(b.requested_model,c.model) ELSE c.model END model,
      b.automatic,c.estimated,c.input,c.cache_write,c.cache_read,c.output,
      c.project_id,j.id job_id,p.root_path,j.kind job_kind,c.purpose,j.state
    FROM model_calls c LEFT JOIN model_batches b ON b.id=c.batch_id
    LEFT JOIN jobs j ON j.id=b.job_id LEFT JOIN projects p ON p.id=c.project_id
    WHERE c.kind='headless' AND c.ts>=? AND c.ts<? ${repo ? "AND c.project_id=?" : ""} LIMIT 50001`,
    from, until, ...(repo ? [repo] : []));
}

function spend(reader: RecordReader, now: number, repo: string | undefined) {
  const weeks = Array.from({ length: 4 }, (_, i) => {
    const through = now - (3 - i) * WEEK;
    const budget = modelBudgetSnapshot(reader, through);
    return { from: date(through - 6 * ACTIVITY_DAY_MS), own: budget.ownUsageReadable ? budget.lastSevenUnits : undefined, used: 0, budget };
  });
  const newest = weeks[3].budget;
  const own = newest.ownUsageReadable ? newest.lastFourWeeksUnits : undefined;
  const calls = jobRows(reader, weeks[0].from, date(now + ACTIVITY_DAY_MS), repo);
  if (calls.length > 50_000) throw activityUnavailable();
  const groups = new Map<string, { job: Job; used: number }>();
  let estimated = false;
  for (const call of calls) {
    const used = weightedTokens(call, modelWeights(call.model, call));
    estimated ||= !!call.estimated;
    const week = weeks.find((_, index) => !weeks[index + 1] || call.day < weeks[index + 1].from)!;
    week.used += used;
    const kind = jobKind(call.job_kind, call.purpose);
    const repoId = kind === "learn-stop-check" ? undefined : call.project_id ?? undefined;
    const id = shortHash(JSON.stringify([kind ?? "other", repoId]));
    let group = groups.get(id);
    if (!group) {
      const root = call.root_path;
      const repoName = repoId && root && activityText(win32.isAbsolute(root) ? win32.basename(root) : basename(root), 400);
      group = { job: { id, repoId, label: (kind ? jobKinds[kind] : "Other mex work") + (repoName ? " · " + repoName : ""),
        agents: [], percent: null }, used: 0 };
      groups.set(id, group);
    }
    if (call.automatic !== null) {
      const mode = call.automatic ? "automatic" : "requested";
      group.job.mode = group.job.mode && group.job.mode !== mode ? "both" : mode;
    }
    const agent = activityAgent(call.agent);
    if (group.job.agents.length < 8 && !group.job.agents.some(other => other.id === agent.id)) group.job.agents.push(agent);
    if (call.state === "running") {
      group.job.running = true;
      group.job.jobId = call.job_id && /^[A-Za-z0-9._-]{1,128}$/u.test(call.job_id) ? call.job_id : undefined;
    }
    group.used += used;
  }
  const jobs = [...groups.values()].sort((a, b) => b.used - a.used || a.job.label.localeCompare(b.job.label)).slice(0, 50)
    .map(({ job, used }) => ({ ...job, percent: percent(used, own) }));
  return { limitPercent: newest.capPercent, baseline: baselineStatus(reader, own), percent: percent(weeks.reduce((sum, week) => sum + week.used, 0), own),
    weeks: weeks.map(week => ({ from: week.from, percent: percent(week.used, week.own) })), jobs, estimated };
}

export function readActivityUsage(location: LocationOptions, repoFilter: string | undefined, now: number): MachineUsage {
  const repo = activityRepo(repoFilter), from = date(now - 27 * ACTIVITY_DAY_MS);
  const data = readRecordSnapshot(location, "record", reader => {
    if (reader && reader.version >= 4) {
      reader.get("BEGIN");
      return spend(reader, now, repo);
    }
    return { limitPercent: modelCapPercent(reader), baseline: "unmeasured" as const, percent: null, jobs: [], estimated: false,
      weeks: Array.from({ length: 4 }, (_, i) => ({ from: date(now - (27 - i * 7) * ACTIVITY_DAY_MS), percent: null })) };
  });
  return MachineUsageSchema.parse({ asOf: new Date(now).toISOString(), ...data,
    speed: readSpeed(location, repo, from, date(now + ACTIVITY_DAY_MS)) });
}
