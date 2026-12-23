import { describe, expect, it } from "vitest";
import { formatLocalClock, resumeTime, utcWeekNote } from "./local-time";

describe("times on the dashboard", () => {
  it("P1 defines a usage week by its UTC boundary and gives that boundary in local time with the zone", () => {
    const now = new Date("2026-12-13T18:30:00.000Z");
    const midnight = formatLocalClock(new Date("2026-12-13T00:00:00.000Z"), true);
    expect(utcWeekNote(now)).toBe(`Each week is 7 days that start and end at midnight UTC (${midnight} your time).`);
    expect(midnight).toMatch(/\d/);
    expect(midnight.length).toBeGreaterThan(formatLocalClock(new Date("2026-12-13T00:00:00.000Z")).length);
  });

  it("P2 shows a future reset as the agent read it, and a past one as of that reading", () => {
    const now = new Date("2026-12-13T15:00:00.000Z");
    const later = new Date("2026-12-13T15:10:00.000Z");
    expect(resumeTime(later, now)).toEqual({ prefix: "Carries on at ", time: formatLocalClock(later, true), suffix: "." });
    const earlier = new Date("2026-12-13T14:50:00.000Z");
    expect(resumeTime(earlier, now)).toEqual({
      prefix: "Carries on shortly. The limit reset at ", time: formatLocalClock(earlier, true), suffix: ", as of the agent’s last reading.",
    });
  });
});
