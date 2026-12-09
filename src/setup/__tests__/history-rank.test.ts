import { describe, expect, it, vi } from "vitest";
import { buildCoverageSection } from "../prompts.js";
import { createPlanState, parsePlanState } from "../subsystem-state.js";
import { computeSubsystemPlan, readGitCommitFiles } from "../subsystems.js";

const scripted = vi.hoisted(() => ({
  log: "unread" as "unread" | "activity" | "none",
  logCalls: [] as Array<{ timeout?: number; mode?: string }>,
}));
vi.mock("../../git-run.js", async () => {
  const actual = await vi.importActual<typeof import("../../git-run.js")>("../../git-run.js");
  return {
    ...actual,
    runGit: (options: Parameters<typeof actual.runGit>[0]) => {
      const joined = options.args.join(" ");
      if (joined.includes("ls-files")) {
        const paths = ["src", "lib", "app"].flatMap(dir => Array.from({ length: 6 }, (_, index) => `${dir}/f${index + 1}.ts`));
        return { kind: "ok" as const, status: 0 as const, stdout: `${paths.join("\0")}\0`, stderr: "" };
      }
      if (joined.includes("log")) {
        scripted.logCalls.push({ timeout: options.timeoutMs, mode: options.mode });
        if (scripted.log === "unread") return { kind: "unanswered" as const, cause: "timeout" as const, stderr: "" };
        if (scripted.log === "none") return { kind: "exit" as const, status: 128, stdout: "", stderr: "fatal: not a git repository\n" };
        return { kind: "ok" as const, status: 0 as const, stdout: "\u0001\nsrc/f1.ts\n", stderr: "" };
      }
      return actual.runGit(options);
    },
  };
});

const root = "missing-history-root";

describe("setup ranking when the commit log does not finish", () => {
  it("ranks by size and says git did not finish, not that there is no history", () => {
    scripted.log = "unread";
    scripted.logCalls = [];
    expect(readGitCommitFiles(root)).toBe("unread");
    expect(scripted.logCalls).toEqual([{ timeout: 15_000, mode: "once" }]);
    const plan = computeSubsystemPlan(root, { useGraph: false });
    expect(plan?.ranking).toBe("size");
    expect(plan?.history).toBe("unread");
    const section = buildCoverageSection(plan);
    expect(section).toContain("ranked by size, because Git didn't finish reading recent history");
    expect(section).not.toContain("recent Git activity");
    expect(section).not.toContain("no usable Git history");
    const loaded = parsePlanState(JSON.stringify(createPlanState(plan!)));
    expect(loaded.state?.plan.history).toBe("unread");
  });

  it("says there is no history only when git actually had none, and uses activity when the log returns", () => {
    scripted.log = "none";
    expect(readGitCommitFiles(root)).toBeNull();
    const empty = computeSubsystemPlan(root, { useGraph: false });
    expect(empty?.ranking).toBe("size");
    expect(empty?.history).toBeUndefined();
    const emptySection = buildCoverageSection(empty);
    expect(emptySection).toContain("ranked by size, because there is no usable Git history");
    expect(emptySection).not.toContain("didn't finish");
    scripted.log = "activity";
    const active = computeSubsystemPlan(root, { useGraph: false });
    expect(active?.ranking).toBe("activity");
    expect(active?.history).toBeUndefined();
    const section = buildCoverageSection(active);
    expect(section).toContain("recent Git activity");
    expect(section).not.toContain("didn't finish");
  });
});
