import styles from "./home.module.css";

const number = new Intl.NumberFormat();

export function UsageMeter(props: { percent: number | null; limitPercent: number; scoped?: boolean }) {
  const { percent, limitPercent, scoped } = props;
  return <>
    <p>{percent === null ? "Share of your agents’ use unavailable" : <><strong>{number.format(percent)}%</strong> of your agents’ use{scoped && ", in this repo"}</>}
      <span className={styles.muted}> · limit {number.format(limitPercent)}%{scoped && " across all repos"}</span></p>
    {percent !== null && <meter className={styles.usageMeter} aria-label="MEX’s share against the limit"
      min={0} max={limitPercent} value={Math.min(percent, limitPercent)} />}
  </>;
}
