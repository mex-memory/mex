import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shareRepo } from "../../knowledge/__tests__/share-fixtures.js";
import { knowledgeProject } from "../../knowledge/context.js";
import { parseEntry } from "../../knowledge/entry.js";
import { buildUpgradeCommand } from "../cli.js";
import { prepareUpgrade } from "../plan.js";
import { runUpgrade } from "../run.js";

const now = new Date("2026-11-15T12:00:00Z");
const originalCwd = process.cwd();
afterEach(() => { process.chdir(originalCwd); process.exitCode = 0; vi.restoreAllMocks(); });

function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function row(kind: string, message: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ timestamp: "2026-10-03T10:00:00Z", kind, message, cwd: "/private/source", ...extra });
}

function fixture(log: string, trackedLog = false) {
  const f = shareRepo(), root = realpathSync(f.root);
  put(root, ".mex/context/cache.md", "# Cache\nThe cache retains a code fact from the original documentation.\n");
  put(root, "AGENTS.md", "Human prefix.\n");
  f.git("add", "."); f.git("commit", "-qm", "legacy scaffold");
  put(root, ".mex/events/decisions.jsonl", log);
  if (trackedLog) { f.git("add", ".mex/events/decisions.jsonl"); f.git("commit", "-qm", "tracked log"); }
  return { ...f, root, options: { projectPath: root } };
}

describe("upgrade log preview counts", () => {
  it("counts four known kinds plus an unknown key without leaking event text", () => {
    const secret = "Keep the shared pool open.";
    const unknown = "UNTRUSTED_KIND_VALUE";
    const log = [
      row("decision", secret),
      row("note", "A private note."),
      row("risk", "A private risk."),
      row("todo", "A private todo."),
      row(unknown, "Unknown kind stays in the log."),
      row("Decision", "A case variant stays a decision count."),
    ].join("\n") + "\n";
    const f = fixture(log, true);
    const before = readFileSync(join(f.root, ".mex/events/decisions.jsonl"), "utf8");
    const plan = prepareUpgrade(f.options, now);
    expect(plan.ready).toBe(true);
    expect(plan.log).toMatchObject({
      path: ".mex/events/decisions.jsonl", tracked: true, complete: true, rows: 6,
      kinds: {
        decision: { rows: 2, personal: 1, existing: 0, write: 1, skipped: 0, source: 1 },
        note: { rows: 1, personal: 0, source: 1, skipped: 0 },
        risk: { rows: 1, personal: 0, source: 1, skipped: 0 },
        todo: { rows: 1, personal: 0, source: 1, skipped: 0 },
        other: { rows: 1, personal: 0, source: 1, skipped: 0 },
      },
    });
    expect(plan.retained).toContain(".mex/events/decisions.jsonl");
    expect(plan.personal).toHaveLength(1);
    expect(parseEntry(plan.personal[0]!.after!).text).toBe(secret);
    expect(plan.entries.filter(entry => entry.level === "team").every(entry => entry.one_line !== secret)).toBe(true);
    expect(plan.tracked.some(change => change.after?.includes(secret))).toBe(false);
    const summary = JSON.stringify(plan.log);
    expect(summary).not.toContain(secret);
    expect(summary).not.toContain("/private/source");
    expect(summary).not.toContain(unknown);
    expect(summary).not.toContain("A private note.");
    expect(readFileSync(join(f.root, ".mex/events/decisions.jsonl"), "utf8")).toBe(before);
  }, 60_000);

  it("counts an already saved personal decision separately from a new write", () => {
    const log = `${row("decision", "Keep the shared pool open.")}\n${row("decision", "Use one writer for the cache.")}\n`;
    const f = fixture(log);
    const first = prepareUpgrade(f.options, now);
    expect(first.log?.kinds.decision).toMatchObject({ rows: 2, personal: 2, existing: 0, write: 2, skipped: 0, source: 0 });
    const project = knowledgeProject(f.options);
    const notes = join(project.location.home, "projects", project.projectId, "notes");
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, first.personal[0]!.path), first.personal[0]!.after!);
    const second = prepareUpgrade(f.options, now);
    expect(second.personal).toHaveLength(1);
    expect(second.log?.kinds.decision).toMatchObject({ rows: 2, personal: 2, existing: 1, write: 1, skipped: 0, source: 0 });
    expect(second.entries.filter(entry => entry.level === "personal")).toHaveLength(2);
  }, 60_000);

  it("counts a conflicting personal entry as skipped and keeps the log", () => {
    const log = `${row("decision", "Keep the shared pool open.")}\n`;
    const f = fixture(log);
    const first = prepareUpgrade(f.options, now);
    const project = knowledgeProject(f.options);
    const notes = join(project.location.home, "projects", project.projectId, "notes");
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, first.personal[0]!.path), first.personal[0]!.after!.replace("Keep the shared pool open.", "Different saved text."));
    const plan = prepareUpgrade(f.options, now);
    expect(plan.ready).toBe(false);
    expect(plan.issues).toContainEqual(expect.objectContaining({ code: "ENTRY_EXISTS", blocking: true }));
    expect(plan.log?.kinds.decision).toMatchObject({ rows: 1, personal: 0, existing: 0, write: 0, skipped: 1, source: 1 });
    expect(readFileSync(join(f.root, ".mex/events/decisions.jsonl"), "utf8")).toBe(log);
  }, 60_000);

  it("keeps invalid log diagnostics and does not call the preview complete", () => {
    const log = `${row("decision", "Keep the shared pool open.")}\nnot-json-with-/private/source\n`;
    const f = fixture(log, true);
    const plan = prepareUpgrade(f.options, now);
    expect(plan.ready).toBe(false);
    expect(plan.log).toMatchObject({ path: ".mex/events/decisions.jsonl", tracked: true, complete: false, rows: 1 });
    expect(plan.issues).toContainEqual(expect.objectContaining({ code: "LEGACY_INVALID_LOG_ROW", path: ".mex/events/decisions.jsonl", blocking: true }));
    expect(JSON.stringify(plan.log)).not.toContain("not-json-with-/private/source");
    expect(JSON.stringify(plan.log)).not.toContain("/private/source");
    expect(readFileSync(join(f.root, ".mex/events/decisions.jsonl"), "utf8")).toBe(log);
  }, 60_000);

  it("counts a decision that fails conversion as skipped", () => {
    const log = `${row("decision", "   ")}\n${row("note", "Still only in the log.")}\n`;
    const f = fixture(log);
    const plan = prepareUpgrade(f.options, now);
    expect(plan.log?.kinds.decision).toMatchObject({ rows: 1, personal: 0, write: 0, skipped: 1, source: 1 });
    expect(plan.log?.kinds.note).toMatchObject({ rows: 1, source: 1 });
    expect(plan.issues).toContainEqual(expect.objectContaining({ code: "ENTRY_NEEDS_REVIEW", path: ".mex/events/decisions.jsonl" }));
  }, 60_000);

  it("states in the human preview that the log stays and keeps JSON counts private", async () => {
    const secret = "Keep the shared pool open.";
    const unknown = "UNTRUSTED_KIND_VALUE";
    const log = `${row("decision", secret)}\n${row("note", "A private note.")}\n${row(unknown, "Hidden kind.")}\n`;
    const f = fixture(log, true);
    process.chdir(f.root);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation(value => { lines.push(String(value)); });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await buildUpgradeCommand().parseAsync([], { from: "user" });
    const text = lines.join("\n");
    expect(text).toContain("The original .mex/events/decisions.jsonl stays.");
    expect(text).toContain("1 logged decision becomes a personal note on this machine.");
    expect(text).toContain("2 rows stay only in the log.");
    expect(text).not.toContain(secret);
    expect(text).not.toContain("/private/source");
    expect(text).not.toContain(unknown);
    await buildUpgradeCommand().parseAsync(["--json"], { from: "user" });
    const preview = JSON.parse(lines.at(-1)!) as { log: unknown; retained: string[] };
    expect(preview.retained).toContain(".mex/events/decisions.jsonl");
    expect(JSON.stringify(preview.log)).not.toContain(secret);
    expect(JSON.stringify(preview.log)).not.toContain(unknown);
    expect(JSON.stringify(preview.log)).not.toContain("/private/source");
  }, 60_000);

  it("leaves the original log in place after apply", async () => {
    const log = `${row("decision", "Keep the shared pool open.")}\n${row("risk", "A private risk.")}\n`;
    const f = fixture(log, true);
    const plan = prepareUpgrade(f.options, now);
    await runUpgrade(f.options, plan.revision, { now });
    expect(readFileSync(join(f.root, ".mex/events/decisions.jsonl"), "utf8")).toBe(log);
  }, 60_000);
});
