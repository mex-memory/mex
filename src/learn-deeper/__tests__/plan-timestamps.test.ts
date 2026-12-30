import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCheckoutEnabled } from "../../controls/index.js";
import { recordedModelSpend } from "../../model-runner/consent.js";
import { offsetDateTime, utcDateTime } from "../../offset-datetime.js";
import { openRecord } from "../../record/index.js";
import { enqueueJob, ownerId, registerJobKind, runOneBatch, type JobRow } from "../../record/jobs.js";
import { ForgeClient } from "../forge.js";
import { PinnedTree } from "../git.js";
import { planHarvest } from "../harvest/index.js";
import { createLearnKind } from "../job.js";
import { initialState } from "../pipeline.js";
import { LEARN_KIND, Plan, PlanFields } from "../plan.js";

const REAPPROVE = "This run needs approval again. Run mex learn to start it again.";
const origin = { host: "github.com" as const, slug: "example/memory" };
const window = { since: "2026-01-01T00:00:00Z", until: "2026-11-01T00:00:00Z" };
const plan = {
  checkout: "/repo", head: "a".repeat(40), origin, source: origin, visibility: "public",
  agent: "codex", setup: "mixed", ...window,
  preferred: [], pulls: [], docs: [], gaps: [], estimate: 100, ceiling: 150,
};
const outOfRange = ["+99:99", "-99:99", "+9999", "-9999", "+24:00", "+2400", "+05:60", "-0560"];

describe("learning plan timestamps", () => {
  it.each(["Z", "+00:00", "-0000", "+05:30", "-0530", "+23:59", "-2359", ...outOfRange])(
    "decodes %s unchanged with and without seconds", zone => {
      for (const clock of ["2026-01-01T08:30", "2026-01-01T08:30:15", "2024-02-29T23:59:59.123456"]) {
        const value = clock + zone;
        expect(Plan.parse({ ...plan, since: value, until: value })).toMatchObject({ since: value, until: value });
        expect(PlanFields.shape.since.parse(value)).toBe(value);
      }
    });

  it.each([
    "2026-02-29T08:30", "2100-02-29T08:30", "2026-04-31T08:30", "2026-13-01T08:30", "2026-01-00T08:30",
    "2026-01-01T24:00", "2026-01-01T08:60", "2026-01-01T08:30:60", "2026-01-01T08:30.5", "2026-01-01T08:30:00.",
  ])("rejects the impossible date or time %s with any zone", clock => {
    for (const zone of ["Z", "+05:30", "+99:99", "-9999"]) {
      for (const value of [clock + zone, `${clock}:00${zone}`]) {
        expect(Plan.safeParse({ ...plan, since: value }).success, value).toBe(false);
        expect(Plan.safeParse({ ...plan, until: value }).success, value).toBe(false);
      }
    }
  });

  it.each([
    "", "yesterday", "2026-01-01", "2026-01-01+99:99", "2026-01-01T08:30", "2026-01-01T08:30:00",
    "2026-01-01T08:30z", "2026-01-01 08:30+99:99", "2026-01-01T08:30+99", "2026-01-01T08:30+999",
    "2026-01-01T08:30+99999", "2026-01-01T08:30+9:99", "2026-01-01T08:30+99:9", "2026-01-01T08:30+99::99",
    "2026-01-01T08:30+99:99:00", "2026-01-01T08:30Z+99:99", "2026-01-01T08:30+99:99+99:99",
    "2026-01-01T08:30+99:99\n", " 2026-01-01T08:30+99:99",
  ])("rejects the malformed timestamp %j", value => {
    expect(Plan.safeParse({ ...plan, since: value }).success).toBe(false);
    expect(Plan.safeParse({ ...plan, until: value }).success).toBe(false);
  });

  it("rejects non-string timestamps and keeps the ceiling check", () => {
    for (const since of [undefined, null, 0, { at: window.since }]) {
      expect(Plan.safeParse({ ...plan, since }).success).toBe(false);
    }
    const since = "2026-01-01T00:00:00+99:99";
    expect(Plan.safeParse({ ...plan, since, ceiling: "unlimited" }).success).toBe(false);
    expect(Plan.safeParse({ ...plan, since, ceiling: 0 }).success).toBe(false);
    expect(Plan.safeParse({ ...plan, since, extra: true }).success).toBe(false);
  });

  it.each(outOfRange)("leaves the shared timestamp schemas rejecting %s", zone => {
    for (const clock of ["2026-01-01T08:30", "2026-01-01T08:30:00"]) {
      expect(offsetDateTime.safeParse(clock + zone).success).toBe(false);
      expect(utcDateTime.safeParse(clock + zone).success).toBe(false);
    }
  });
});

describe("learning jobs with an out-of-range offset", () => {
  let base = "";
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    registerJobKind(createLearnKind());
    registerJobKind(createLearnKind({}, true));
    if (base) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    base = "";
  });

  it("asks for approval again before reading sources or spending", async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "mex-learn-offset-")));
    let root = join(base, "repo");
    mkdirSync(root);
    vi.stubEnv("MEX_HOME", base);
    vi.stubEnv("MEX_OFF", "");
    vi.stubEnv("MEX_BACKGROUND", "0");
    vi.stubEnv("GH_TOKEN", "forge-fixture");
    vi.stubEnv("MEX_HOOK_BINARY", process.execPath);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-qb", "main");
    writeFileSync(join(root, "CONTRIBUTING.md"), "# Development\n");
    git("add", "CONTRIBUTING.md");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Add guide");
    git("remote", "add", "origin", "https://github.com/example/memory.git");
    const setup = openRecord({ isNetwork: () => false, projectPath: root });
    let projectId: string;
    try {
      const checkout = setCheckoutEnabled(setup, root, true);
      root = checkout.path;
      projectId = checkout.project_id;
    } finally { setup.close(); }

    const head = git("rev-parse", "HEAD");
    const tree = await PinnedTree.open(root, head);
    if (!tree) throw new Error("The fixture revision could not be opened.");
    const harvest = await planHarvest({
      checkout: root, head, defaultHead: head, source: origin, agent: "codex", ...window, requestBudget: 0, budget: "unlimited",
    }, { tree });
    const valid = Plan.parse({ ...plan, checkout: root, head, harvest });
    const v2 = { ...initialState(), phase: "triage", harvestDone: true, chunks: 1 };
    const quoted = (change: { since?: string; until?: string }) => Plan.parse({ ...valid, ...change, harvest: { ...harvest, ...change } });

    const model = vi.fn(async () => { throw new Error("Unexpected model call"); });
    const fetch = vi.fn(async () => { throw new Error("Unexpected forge request"); });
    const open = vi.spyOn(PinnedTree, "open");
    vi.stubGlobal("fetch", fetch);
    registerJobKind(createLearnKind({
      model, client: async current => new ForgeClient(current.origin, "forge-fixture", fetch, 0),
    }));
    const writer = openRecord();
    try {
      const cases = [
        { params: quoted({ since: "2026-01-01T00:00:00+2400" }), checkpoint: { gaps: [], v2 } },
        { params: quoted({ until: "2026-11-01T00:00-05:60" }), checkpoint: { gaps: [], v2 } },
        { params: valid, checkpoint: { gaps: [], v2, prepared: Plan.parse({ ...valid, until: "2026-11-01T00:00+9999" }) } },
      ];
      for (const { params, checkpoint } of cases) {
        const { job } = enqueueJob(writer, { kind: LEARN_KIND, projectId, params });
        writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=?").run(JSON.stringify(checkpoint), job.id);
        expect(await runOneBatch(writer, ownerId("foreground"), { only: new Set([job.id]) })).toBe("ran");
        const row = writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(job.id) as unknown as JobRow;
        const summary = writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1").get(job.id) as { summary?: string } | undefined;
        expect(row.state).toBe("done with gaps");
        expect(summary?.summary).toBe(REAPPROVE);
        expect(recordedModelSpend(writer, job.id)).toBe(0);
      }
      expect(model).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally { writer.close(); }
  });
});
