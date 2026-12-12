import styles from "./home.module.css";
import shared from "./machine.module.css";

const number = new Intl.NumberFormat();

export function ChartData({ caption, headers, rows, visible }: {
  caption: string;
  visible?: boolean;
  headers: readonly string[];
  rows: readonly (readonly (string | number)[])[];
}) {
  return (
    <div className={visible ? styles.table : shared.srOnly}>
      <table>
        <caption>{caption}</caption>
        <thead><tr>{headers.map((header) => <th key={header} scope="col">{header}</th>)}</tr></thead>
        <tbody>
          {rows.map(([label, ...values]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              {values.map((value, index) => <td key={headers[index + 1]}>{value}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function UsageMeter(props: { percent: number | null; limitPercent: number; scoped?: boolean } | { week: { percent: number | null; capPercent: number } }) {
  if ("week" in props) return <WeeklyUsageMeter week={props.week} />;
  const { percent, limitPercent, scoped } = props;
  return <>
    <p>{percent === null ? "Share of your agents’ use unavailable" : <><strong>{number.format(percent)}%</strong> of your agents’ use{scoped && ", in this repo"}</>}
      <span className={styles.muted}> · limit {number.format(limitPercent)}%{scoped && " across all repos"}</span></p>
    {percent !== null && <meter className={styles.usageMeter} aria-label="MEX’s share against the limit"
      min={0} max={limitPercent} value={Math.min(percent, limitPercent)} />}
  </>;
}

function WeeklyUsageMeter({ week }: { week: { percent: number | null; capPercent: number } }) {
  const { percent, capPercent } = week;
  if (percent === null) return null;

  const scale = Math.max(1, capPercent / 0.75, percent);
  const cap = capPercent / scale * 100;
  const capX = `${cap}%`;
  return (
    <>
      <svg
        aria-label={`MEX's AI use this week: ${number.format(percent)}% of your usage (estimate). Cap ${number.format(capPercent)}%.`}
        className={styles.usageMeter}
        height="22"
        role="img"
        width="100%"
      >
        <rect y="15" width="100%" height="4" rx="2" fill="var(--border)" />
        <rect y="15" width={`${percent / scale * 100}%`} height="4" rx="2" fill="var(--text-secondary)" />
        <line x1={capX} x2={capX} y1="12" y2="22" stroke="var(--muted-foreground)" strokeWidth="1.5" />
        <text x={capX} y="9" textAnchor={cap < 20 ? "start" : "middle"}>cap {number.format(capPercent)}%</text>
      </svg>
      <ChartData caption="MEX's AI use this week" headers={["Metric", "Share of your usage"]} rows={[["Estimate", `${number.format(percent)}%`], ["Cap", `${number.format(capPercent)}%`]]} />
    </>
  );
}
