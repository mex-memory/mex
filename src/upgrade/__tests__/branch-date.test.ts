import { describe, expect, it } from "vitest";
import { shareRepo } from "../../knowledge/__tests__/share-fixtures.js";
import { localDateStamp } from "../../shared/local-date.js";
import { prepareUpgrade } from "../plan.js";

describe("upgrade branch names", () => {
  it("uses the local day, and keeps the stored created date on the UTC day", () => {
    const { root, git } = shareRepo();
    const early = new Date(2026, 11, 7, 0, 30);
    const late = new Date(2026, 11, 7, 23, 30);
    const day = localDateStamp(early);
    const earlyPlan = prepareUpgrade({ projectPath: root }, early);
    expect(localDateStamp(late)).toBe(day);
    expect(earlyPlan.branch).toBe(`mex/upgrade-${day}`);
    expect(prepareUpgrade({ projectPath: root }, late).branch).toBe(`mex/upgrade-${day}`);
    expect(earlyPlan.created).toBe(early.toISOString().slice(0, 10));
    const utc = early.toISOString().slice(0, 10);
    if (utc !== day) expect(earlyPlan.branch).not.toBe(`mex/upgrade-${utc}`);
    const noon = new Date("2026-11-15T12:00:00Z");
    const sameDay = prepareUpgrade({ projectPath: root }, noon);
    expect(sameDay.branch).toBe("mex/upgrade-2026-11-15");
    expect(sameDay.created).toBe("2026-11-15");
    git("branch", earlyPlan.branch);
    expect(prepareUpgrade({ projectPath: root }, early).branch).toBe(`mex/upgrade-${day}-2`);
  });
});
