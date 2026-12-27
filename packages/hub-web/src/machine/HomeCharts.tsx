import { useEffect, useId, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { ChartData } from "./ChartData";
import { knowledgeStatuses as statusSeries } from "./KnowledgeStatus";
import type { DailyActivity, KnowledgeStatusCounts } from "./types";
import styles from "./home.module.css";

const number = new Intl.NumberFormat();
const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const dateWithWeekday = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric" });

const activityFields = [
  { key: "sessions", label: "Sessions" },
  { key: "gave", label: "Given" },
  { key: "heldBack", label: "Held back" },
] as const;

function chartDate(day: string) {
  return new Date(`${day}T00:00:00`);
}

function columnPath(x: number, bottom: number, width: number, height: number, roundTop = true) {
  const top = bottom - height;
  const right = x + width;
  const radius = roundTop ? Math.min(4, width / 2, height) : 0;
  return `M${x} ${bottom}V${top + radius}Q${x} ${top} ${x + radius} ${top}H${right - radius}Q${right} ${top} ${right} ${top + radius}V${bottom}Z`;
}

const plotTop = 16;
const plotHeight = 118;
const plotBottom = plotTop + plotHeight;
const chartHeight = plotBottom + 30;

function activitySummary(day: DailyActivity) {
  const counts = activityFields.map(({ key, label }) => `${label.toLowerCase()} ${number.format(day[key])}`);
  return `${dateWithWeekday.format(chartDate(day.day))}: ${counts.join(", ")}`;
}

export function ActivityChart({ days, totals }: { days: readonly DailyActivity[]; totals: Omit<DailyActivity, "day"> }) {
  const tooltipId = useId();
  const [hovered, setHovered] = useState<number>();
  const [focused, setFocused] = useState<number>();
  const active = hovered ?? focused;
  const activeDay = active === undefined ? undefined : days[active];

  useEffect(() => {
    if (!activeDay) return;
    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setHovered(undefined);
        setFocused(undefined);
      }
    }
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [activeDay]);

  const peak = Math.max(0, ...days.map(({ gave, heldBack }) => gave + heldBack));
  const { sessions, gave, heldBack } = totals;
  const halfPeak = Math.max(1, peak / 2);
  const power = 10 ** Math.floor(Math.log10(halfPeak));
  const step = ([1, 2, 5, 10].find((unit) => unit * power >= halfPeak) ?? 10) * power;
  const ticks = [0, step, step * 2];
  const toHeight = (count: number) => count / (step * 2) * plotHeight;
  const columnWidth = 100 / days.length;
  const center = (index: number) => (index + 0.5) * columnWidth;
  const label = `Last 7 days: ${number.format(sessions)} ${sessions === 1 ? "session" : "sessions"}, ${number.format(gave)} given and ${number.format(heldBack)} held back`;

  return (
    <>
      <div className={styles.activityChart}>
        <svg aria-hidden="true" height={chartHeight} width={34}>
          {ticks.map((tick) => (
            <text key={tick} x="27" y={plotBottom - toHeight(tick) + 4} textAnchor="end">{number.format(tick)}</text>
          ))}
        </svg>
        <div className={styles.plot} onPointerLeave={() => setHovered(undefined)}>
          <svg aria-label={label} className={styles.activitySvg} height={chartHeight} role="img" width="100%">
            {active !== undefined && activeDay && (
              <rect x={`${active * columnWidth}%`} y={0} width={`${columnWidth}%`} height={plotBottom} rx="4" fill="var(--surface-subtle)" />
            )}
            {ticks.map((tick) => (
              <line key={tick} x1="0" x2="100%" y1={plotBottom - toHeight(tick) + 0.5} y2={plotBottom - toHeight(tick) + 0.5} stroke="var(--border)" />
            ))}
            {days.map(({ day, gave, heldBack }, index) => {
              const givenHeight = toHeight(gave);
              const heldHeight = heldBack ? Math.max(3, toHeight(heldBack)) : 0;
              const gap = gave && heldBack ? Math.min(2, givenHeight / 2) : 0;
              const date = chartDate(day);
              const x = `${center(index)}%`;
              const dayName = weekday.format(date);
              return (
                <g key={day}>
                  <svg x={`${index * columnWidth}%`} width={`${columnWidth}%`} height={plotBottom} overflow="visible">
                    <g className={styles.columnMarks}>
                      {gave > 0 && <path d={columnPath(-12, plotBottom, 24, givenHeight - gap, !heldBack)} fill="var(--chart-given)" />}
                      {heldBack > 0 && <path d={columnPath(-12, plotBottom - givenHeight, 24, heldHeight)} fill="var(--chart-held-back)" />}
                    </g>
                  </svg>
                  <text x={x} y={plotBottom + 19} textAnchor="middle">{dayName}</text>
                </g>
              );
            })}
          </svg>
          <div className={styles.hitTargets} style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))`, height: plotBottom }}>
            {days.map((day, index) => (
              <button
                aria-label={activitySummary(day)}
                aria-describedby={active === index ? tooltipId : undefined}
                className={styles.hitTarget}
                key={day.day}
                onBlur={() => setFocused(undefined)}
                onClick={(event) => {
                  event.currentTarget.focus();
                  setFocused(index);
                }}
                onFocus={() => setFocused(index)}
                onPointerEnter={() => setHovered(index)}
                type="button"
              />
            ))}
          </div>
          {active !== undefined && activeDay && (
            <div
              className={styles.chartTooltip}
              data-flip={active >= days.length / 2}
              role="tooltip" id={tooltipId}
              style={{ "--anchor": `${center(active)}%` } as CSSProperties}
            >
              <strong>{dateWithWeekday.format(chartDate(activeDay.day))}</strong>
              <dl>
                {activityFields.map(({ label, key }) => (
                  <div key={key}><dt>{label}</dt><dd>{number.format(activeDay[key])}</dd></div>
                ))}
              </dl>
            </div>
          )}
        </div>
      </div>
      <ChartData
        caption="Daily agent activity"
        headers={["Day", ...activityFields.map(({ label }) => label)]}
        rows={days.map((day) => [day.day, ...activityFields.map(({ key }) => day[key])])}
      />
    </>
  );
}

/** Only show the distribution when there is more than one status to compare. */
export function KnowledgeChart({ counts, href }: { counts: KnowledgeStatusCounts; href: string }) {
  const [pathname, search] = href.split("?");
  const statuses = statusSeries.filter(({ key }) => counts[key] > 0);
  return <>
    {statuses.length > 1 && <div aria-hidden="true" className={styles.statusBar}>
      {statuses.map(({ key, color }) =>
        <span key={key} style={{ flexGrow: counts[key], background: color }} />)}
    </div>}
    <ul aria-label="Knowledge status totals" className={styles.statusTotals} role="list">
      {statuses.map(({ key, label, Icon, slug, color }) => {
        const value = counts[key];
        const params = new URLSearchParams(search);
        params.set("status", slug);
        const content = <>
          <span className={styles.statusLabel}>
            <Icon aria-hidden="true" style={{ color }} />
            {key === "outOfDate" ? "Out of date, held back" : label}
          </span>
          <strong>{number.format(value)}</strong>
        </>;
        return <li key={key}><Link
          aria-label={`View ${label.toLowerCase()} items (${number.format(value)})`}
          to={{ pathname, search: params.toString() }}>{content}</Link></li>;
      })}
    </ul>
  </>;
}
