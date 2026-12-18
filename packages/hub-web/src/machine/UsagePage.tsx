import { useState } from "react";
import type { MachineUsage } from "@mex/hub-contracts/machine";
import { Link } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { useUsage } from "./activity-data";
import type { ControlConnection } from "./data";
import { jobHash } from "./job-links";
import { dashboardPath } from "./routes";
import { utcWeekNote } from "./local-time";
import { ChartData } from "./ChartData";
import shared from "./machine.module.css";
import styles from "./usage.module.css";

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const weekDate = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
const weekLabel = (from: string) => weekDate.format(new Date(from + "T00:00:00Z"));
const share = (value: number | null) => value === null ? "Unknown" : value > 0 && value < 0.01 ? "<0.01%" : number.format(value) + "%";
const weekHeaders = ["Week of", "Share of your agents’ use"] as const;

function WeeklyChart({ weeks, limitPercent }: Pick<MachineUsage, "weeks" | "limitPercent">) {
  const top = 18;
  const bottom = 138;
  const height = 186;
  const peak = Math.max(limitPercent, ...weeks.map(({ percent }) => percent ?? 0));
  const half = Math.max(0.01, peak * 0.625);
  const power = 10 ** Math.floor(Math.log10(half));
  const tick = ([1, 2, 2.5, 5, 10].find(unit => unit * power >= half) ?? 10) * power;
  const ticks = [0, tick, 2 * tick];
  const y = (percent: number) => bottom - percent / (2 * tick) * (bottom - top);

  return (
    <>
      <div className={styles.chart} aria-hidden="true">
        <svg className={styles.axis} width="42" height={height}>
          {ticks.map(value => <text key={value} x="36" y={y(value) + 4} textAnchor="end">{share(value)}</text>)}
        </svg>
        <svg className={styles.plot} width="100%" height={height}>
          {ticks.map(value => <line key={value} x1="0" x2="100%" y1={y(value)} y2={y(value)} className={styles.gridLine} />)}
          {weeks.map(({ from, percent }, index) => {
            const center = `${(index + 0.5) * 25}%`;
            const size = percent === null ? 0 : Math.max(1, bottom - y(percent));
            return <g key={from}>
              <svg x={center} overflow="visible">
                {percent === null ? <text y={bottom - 5} textAnchor="middle">—<title>{weekLabel(from)} · Unknown</title></text>
                  : <rect x="-12" y={bottom - size} width="24" height={size} rx="3" className={styles.bar}>
                    <title>{weekLabel(from)} · {share(percent)}</title>
                  </rect>}
              </svg>
              <text x={center} y={bottom + 21} textAnchor="middle">{weekLabel(from)}</text>
            </g>;
          })}
          <line x1="0" x2="100%" y1={y(limitPercent)} y2={y(limitPercent)} className={styles.limitLine} />
          <text className={styles.limitLabel} x="100%" y={y(limitPercent) - 6} textAnchor="end">Limit {share(limitPercent)}</text>
        </svg>
      </div>
      <ChartData caption="Weekly share of your agents’ use" headers={weekHeaders}
        rows={weeks.map(({ from, percent }) => [weekLabel(from), share(percent)])} />
    </>
  );
}

function WeeklyTable({ weeks }: Pick<MachineUsage, "weeks">) {
  return (
    <table className={styles.table} aria-label="Weekly share of your agents’ use">
      <thead><tr>{weekHeaders.map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody>{weeks.map(({ from, percent }) => (
        <tr key={from}><th scope="row"><time dateTime={from} title={`7 days from ${weekLabel(from)}, midnight UTC`}>{weekLabel(from)}</time></th><td>{share(percent)}</td></tr>
      ))}</tbody>
    </table>
  );
}

export function UsageContent({ usage, scoped }: { usage: MachineUsage; scoped: boolean }) {
  const [table, showTable] = useState(false);
  const haveWeeks = usage.weeks.some(({ percent }) => percent !== null);
  const { percent, limitPercent, weeks, jobs, estimated, speed } = usage;
  return (
    <>
      <section className={styles.weekly} aria-labelledby="weekly-usage-title">
        <div className={styles.heading}>
          <h2 id="weekly-usage-title">mex’s own AI use, per week, as a share of your agents’ use</h2>
          {haveWeeks && <Button variant="link" size="sm" type="button" onClick={() => showTable(value => !value)}>
            {table ? "Show chart" : "Show as table"}
          </Button>}
        </div>
        <p>{percent === null ? "mex couldn’t read your agents’ own usage for the last 4 weeks."
          : <>Last 4 weeks{scoped && " in this repo"}: <strong>{share(percent)}</strong>.</>}{" "}
          Your limit is <strong>{share(limitPercent)}</strong>{scoped && " across the workspace"}. Past it, mex’s background work waits.{" "}
          <Link to={dashboardPath("general") + "#ai-use"}>Change the limit</Link>
        </p>
        {haveWeeks && (table ? <WeeklyTable weeks={weeks} /> : <WeeklyChart weeks={weeks} limitPercent={limitPercent} />)}
        {(haveWeeks || percent !== null) && <p className={styles.note}>
          {estimated ? "Some runs didn’t report exact use, so these shares are partly estimated."
            : "Counted from your agents’ own usage records after each run."}
          {haveWeeks && <> {utcWeekNote(new Date(usage.asOf))}</>}
        </p>}
      </section>
      {jobs.length > 0 && <section className={styles.jobs} aria-labelledby="job-usage-title">
        <h2 id="job-usage-title">By job, last 4 weeks</h2>
        <table className={styles.table} aria-labelledby="job-usage-title">
          <thead><tr><th scope="col">Job</th><th scope="col">Agent</th><th scope="col">Share of your use</th></tr></thead>
          <tbody>{jobs.map(job => (
            <tr key={job.id}>
              <th scope="row">
                {job.jobId ? <Link to={dashboardPath("jobs", job.repoId) + jobHash(job.jobId)}>{job.label}</Link> : job.label}
                {job.running && <small> (running)</small>}
              </th>
              <td>{job.agents.map(({ name }) => name).join(", ") || "Unknown"}</td>
              <td>{share(job.percent)}</td>
            </tr>
          ))}</tbody>
          <tfoot><tr><th scope="row" colSpan={2}>Total</th><td>{share(percent)}</td></tr></tfoot>
        </table>
      </section>}
      {speed && <section className={styles.speed} aria-labelledby="speed-title">
        <h2 id="speed-title">Speed</h2>
        <p>When your agent opens or edits a file mex knows something about, mex usually adds <strong>{number.format(speed.usualMs)} ms</strong>.
          {" "}99 times in 100 it takes at most <strong>{number.format(speed.slowMs)} ms</strong>.
          {" "}If mex runs out of time, it skips that step and your agent keeps going.</p>
      </section>}
    </>
  );
}

function LiveUsage({ repoId, live }: { repoId?: string; live: ControlConnection }) {
  const query = useUsage(repoId, live);
  if (query.data) return <UsageContent usage={query.data} scoped={!!repoId} />;
  if (query.isError) return <div className={shared.pageState}>
    <p>Couldn’t load usage.</p>
    <Button onClick={() => void query.refetch()} size="sm" type="button" variant="outline">Try again</Button>
  </div>;
  return <p className={shared.pageState} role="status">Loading usage…</p>;
}

export default function UsagePage({ repoId, live }: { repoId?: string; live?: ControlConnection }) {
  return <div className={styles.page}>
    {live ? <LiveUsage repoId={repoId} live={live} />
      : <p className={shared.pageState}>mex couldn’t read your agents’ own usage for the last 4 weeks.</p>}
  </div>;
}
