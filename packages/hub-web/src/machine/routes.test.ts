import { describe, expect, it } from "vitest";
import { dashboardLocation, dashboardPath, routePattern, sectionPath, sectionTabs } from "./routes";
import { dashboardTitle } from "./title";

describe("dashboard routes", () => {
  it.each([
    ["/review/card%3A123", "", "/knowledge/review/card%3A123"],
    ["/repos/birch/review/key", "", "/repos/birch/knowledge/review/key"],
    ["/repos/birch/knowledge/a%3Ab", "?q=thing", "/repos/birch/knowledge/items/a%3Ab?q=thing"],
    ["/knowledge/forgotten", "", "/knowledge/items/forgotten"],
    ["/knowledge/share", "?item=mx_example", "/knowledge/items"],
    ["/repos/birch/knowledge/share", "?fixture=home&item=mx_example", "/repos/birch/knowledge/items?fixture=home"],
    ["/repos/birch/knowledge", "?fixture=home&view=rules", "/repos/birch/knowledge/rule-files?fixture=home"],
    ["/jobs", "", "/activity/jobs"],
    ["/repos/birch/jobs", "", "/repos/birch/activity/jobs"],
    ["/activity", "", "/activity/sessions"],
    ["/repos/birch/activity", "?days=30", "/repos/birch/activity/sessions?days=30"],
    ["/agents/codex", "", "/settings/agents/codex"],
    ["/repos/birch/settings/agents/codex", "", "/settings/agents/codex"],
    ["/repos/birch/settings/general", "", "/settings/general"],
    ["/settings", "", "/settings/general"],
  ])("redirects %s%s to %s", (path, search, target) => {
    const location = dashboardLocation(path, search);
    expect(location.redirect + location.search).toBe(target);
  });

  it("registers only mounted tabs and keeps machine settings global", () => {
    expect(sectionTabs("knowledge").map(({ label }) => label)).toEqual(["Items", "Review", "Rule files", "Brief preview"]);
    expect(sectionTabs("activity").map(({ label }) => label)).toEqual(["Sessions", "Jobs", "Usage"]);
    expect(sectionTabs("settings").map(({ label }) => label)).toEqual(["This repo", "General", "Agents", "Privacy", "Storage", "Health", "Uninstall"]);
    expect(dashboardPath("agents", "birch")).toBe("/settings/agents");
    expect(dashboardPath("repo", "birch")).toBe("/repos/birch/settings/repo");
    expect(routePattern("items", true)).toBe("/repos/:projectId/knowledge/items/:entryKey?");
    expect(dashboardLocation("/repos/acme%2Fweb/knowledge/brief", "").repoId).toBe("acme/web");
    expect(dashboardLocation("/repos/acme%2Fweb/knowledge/brief", "").page).toBe("brief");
    expect(sectionPath("activity", "birch")).toBe("/repos/birch/activity/sessions");
    expect(routePattern("sessions", true)).toBe("/repos/:projectId/activity/sessions/:sessionId?");
    expect(dashboardPath("usage", "birch")).toBe("/repos/birch/activity/usage");
  });
});

describe("dashboard title", () => {
  it("V4 shows progress before the count and resets to mex when neither exists", () => {
    expect(dashboardTitle(2)).toBe("(2) mex");
    expect(dashboardTitle(2, 39.5)).toBe("(40%) mex");
    expect(dashboardTitle(2, 0)).toBe("(0%) mex");
    expect(dashboardTitle(2, 130)).toBe("(100%) mex");
    expect(dashboardTitle(2, NaN)).toBe("(2) mex");
    expect(dashboardTitle(0)).toBe("mex");
  });
});
