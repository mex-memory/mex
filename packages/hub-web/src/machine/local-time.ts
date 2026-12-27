export const localDateTime = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit", timeZoneName: "short",
});

export const fullDateTime = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "long", day: "numeric",
  hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
});

export const localShortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const clockWithZone = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", timeZoneName: "short" });

export function formatLocalClock(date: Date, withZone = false) {
  return (withZone ? clockWithZone : clock).formatToParts(date).map(({ type, value }) => (
    type === "dayPeriod" && /^(am|pm)$/i.test(value) ? value.toUpperCase() : value
  )).join("");
}

export function relativeTime(at: Date, now: Date, compactDays = false) {
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
  if (compactDays) return `${Math.floor(minutes / (24 * 60))} d ago`;

  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return at.toDateString() === yesterday.toDateString() ? "yesterday" : localShortDate.format(at);
}

/**
 * P2: when work waits for a limit to reset. The time comes from the agent's own
 * reading; once it has passed, say when it was instead of a time in the past.
 */
export function resumeTime(until: Date, now: Date): { prefix: string; time: string; suffix: string } {
  const time = formatLocalClock(until, true);
  return until.getTime() > now.getTime()
    ? { prefix: "Carries on at ", time, suffix: "." }
    : { prefix: "Carries on shortly. The limit reset at ", time, suffix: ", as of the agent’s last reading." };
}

/** P1: what a "week" means on usage charts: 7 days that start and end at midnight UTC, shown in local time. */
export function utcWeekNote(now: Date): string {
  const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return `Each week is 7 days that start and end at midnight UTC (${formatLocalClock(midnight, true)} your time).`;
}
