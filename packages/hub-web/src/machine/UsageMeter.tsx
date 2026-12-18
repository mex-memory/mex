import { formatUsageShare } from "./usage-format";
import styles from "./home.module.css";

export function UsageMeter(props: { percent: number | null; limitPercent: number; scoped?: boolean }) {
  const { percent, limitPercent, scoped } = props;
  return <>
    <p>{percent === null ? "Share of your agents’ use unavailable" : <>{scoped && "This repo · "}<strong>{formatUsageShare(percent)}</strong> of your agents’ use across all repos</>}</p>
    <p className={styles.muted}>Weekly limit for automatic work · {formatUsageShare(limitPercent)} across all repos</p>
  </>;
}
