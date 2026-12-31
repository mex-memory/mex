import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRecord, openRecordReadOnly } from "../../record/index.js";
import { projectIdentity, realPath } from "../../record/project.js";
import { planNative } from "../native-plan.js";
import type { Candidate } from "../native-select.js";
import { healPersonalExclude } from "../personal-exclude.js";
import { excludeFile, NativeWritePreview, readNativeManifest, writeNative } from "../native-write.js";
import { entry } from "./fixtures.js";

const listWorktrees = vi.hoisted(() => ({ fail: false }));
vi.mock("../../git-run.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../git-run.js")>();
  return {
    ...actual,
    runGit: (options: Parameters<typeof actual.runGit>[0]) => {
      if (listWorktrees.fail && options.args.includes("worktree") && options.args.includes("list")) {
        return { kind: "unanswered" as const, cause: "timeout" as const, stderr: "" };
      }
      return actual.runGit(options);
    },
  };
});

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const mine = (id: string, text = `Note ${id}.`): Candidate => ({ level: "personal", entry: entry(id, {}, text) });
const scoped = (): Candidate => ({
  level: "personal", entry: entry("mx_scoped01", { scope: ["src/original/**"] }, "Keep generated models consistent with the schema."),
});
const authoredIgnore = Buffer.from("# Handwritten\n*.log\n");
const reincludeIgnore = Buffer.from("# Handwritten\n*.log\n!/AGENTS.md\n");
const authoredExclude = Buffer.from("# Own ignores\n*.secret\n");
const authoredNotes = Buffer.from("# Authored instructions\nKeep this file.\n");
const authoredAgents = Buffer.from("# Authored in the other worktree\nKeep this file.\n");
const authoredLocal = Buffer.from("# Authored local Claude rule\nKeep this file.\n");
const replacedLocal = Buffer.from("# Replaced by the person.\nKeep this instruction.\n");
const localRule = ".claude/rules/mex-local.md";
const rootNote = "mx_rootn01";
const revisedNote = `Note ${rootNote} revised.`;

function gitText(root: string, args: string[]): string {
  try { return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }); }
  catch (error) {
    const failed = error as { status?: number; stdout?: string };
    if (failed.status === 1) return String(failed.stdout ?? "");
    throw error;
  }
}
function gitOutput(root: string, args: string[]): { status: number; text: string } {
  try { return { status: 0, text: execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }) }; }
  catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failed.status ?? 1, text: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
  }
}
function verboseIgnore(root: string, rel: string): { status: number; raw: string } {
  try {
    return { status: 0, raw: execFileSync("git", ["-C", root, "check-ignore", "-v", "-z", "--no-index", "--stdin"], { encoding: "utf8", input: `${rel}\0` }) };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string };
    if (failed.status === 1) return { status: 1, raw: String(failed.stdout ?? "") };
    throw error;
  }
}
function ignoredBy(root: string, rel: string): string | undefined {
  const found = verboseIgnore(root, rel);
  return found.status === 1 ? undefined : found.raw.replaceAll("\0", "\n");
}
const quietIgnore = (root: string, rel: string) => gitOutput(root, ["check-ignore", "-q", "--no-index", "--", rel]).status;
const status = (root: string) => gitText(root, ["status", "--porcelain", "--untracked-files=all"]);
const indexed = (root: string) => gitText(root, ["ls-files", "-z"]).split("\0").filter(Boolean);
const excludeText = (root: string) => readFileSync(excludeFile(root)!, "utf8");
const listed = (root: string, rel: string) => status(root).split(/\r?\n/u).some(line => line.slice(3) === rel);
const dryAdds = (text: string, rel: string) => new RegExp(`(?:^|\\n)add ['"]${rel.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}['"]`).test(text);
const rootPlan = (root: string, note: Candidate = mine(rootNote)) => planNative(root, ["codex"], [note]);

function setup(): { root: string; project: string } {
  const base = mkdtempSync(join(tmpdir(), "mex-visibility-"));
  dirs.push(base);
  const root = join(base, "repo"), project = join(base, "home", "projects", "g-x");
  mkdirSync(project, { recursive: true });
  execFileSync("git", ["init", "-q", "repo"], { cwd: base });
  execFileSync("git", ["-C", root, "config", "core.ignorecase", "false"]);
  execFileSync("git", ["-C", root, "config", "core.quotePath", "false"]);
  writeFileSync(join(root, "CLAUDE.md"), "# Ours\n");
  writeFileSync(excludeFile(root)!, authoredExclude);
  mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "notes/AGENTS.md"), authoredNotes);
  return { root, project };
}

function expectShown(root: string, rel: string, bytes: Buffer, negation?: string) {
  expect(listed(root, rel)).toBe(true);
  expect(quietIgnore(root, rel)).toBe(1);
  if (negation) {
    const fields = verboseIgnore(root, rel).raw.split("\0");
    expect(fields[2]).toBe(negation);
    expect(fields[3]).toBe(rel);
  } else expect(ignoredBy(root, rel)).toBeUndefined();
  const dry = gitOutput(root, ["add", "--dry-run", "--", rel]);
  expect(dry.status).toBe(0);
  expect(dryAdds(dry.text, rel)).toBe(true);
  expect(indexed(root)).not.toContain(rel);
  expect(readFileSync(join(root, rel))).toEqual(bytes);
}
function expectHidden(root: string, rel: string, bytes: Buffer) {
  expect(listed(root, rel)).toBe(false);
  expect(quietIgnore(root, rel)).toBe(0);
  expect(ignoredBy(root, rel)).toBeDefined();
  const dry = gitOutput(root, ["add", "--dry-run", "--", rel]);
  expect(dryAdds(dry.text, rel)).toBe(false);
  expect(indexed(root)).not.toContain(rel);
  expect(readFileSync(join(root, rel))).toEqual(bytes);
}
function expectAuthoredNeighbors(root: string) {
  expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  expectShown(root, "notes/AGENTS.md", authoredNotes);
  expect(readFileSync(excludeFile(root)!).subarray(0, authoredExclude.length)).toEqual(authoredExclude);
  expect(excludeText(root)).toContain("*.secret");
}
function expectRefusalNotes(notes: string[]) {
  expect(notes.join("\n")).toMatch(/AGENTS\.md/u);
  expect(notes.join("\n")).toMatch(/left out|would show/u);
}

function commitForWorktree(root: string) {
  execFileSync("git", ["-C", root, "config", "user.email", "fixture@example.invalid"]);
  execFileSync("git", ["-C", root, "config", "user.name", "Fixture"]);
  execFileSync("git", ["-C", root, "config", "commit.gpgsign", "false"]);
  execFileSync("git", ["-C", root, "add", "--", "CLAUDE.md"]);
  execFileSync("git", ["-C", root, "commit", "-q", "-m", "Initial"]);
}
function linkedCheckout(root: string): string {
  commitForWorktree(root);
  const other = join(root, "..", "other");
  execFileSync("git", ["-C", root, "worktree", "add", "-q", other, "-b", "other"]);
  return other;
}
function withWriter<T>(root: string, run: (writer: ReturnType<typeof openRecord>) => T): T {
  const writer = openRecord({ home: join(root, "..", "home") });
  try { return run(writer); }
  finally { writer.close(); }
}

function checkoutReceipt(project: string, checkout: string): Record<string, string> {
  const manifest = readNativeManifest(join(project, "native-local.json"));
  if (manifest.checkouts?.[checkout]) return manifest.checkouts[checkout]!;
  for (const [key, files] of Object.entries(manifest.checkouts ?? {})) {
    try { if (realPath(key) === checkout) return files; } catch { /* that checkout is gone */ }
  }
  return manifest.files;
}

function registeredLinkedPair(root: string): {
  a: string; b: string; aReal: string; bReal: string; home: string; project: string; projectId: string;
} {
  writeFileSync(join(root, ".gitignore"), authoredIgnore);
  execFileSync("git", ["-C", root, "config", "user.email", "fixture@example.invalid"]);
  execFileSync("git", ["-C", root, "config", "user.name", "Fixture"]);
  execFileSync("git", ["-C", root, "config", "commit.gpgsign", "false"]);
  execFileSync("git", ["-C", root, "add", "--", "CLAUDE.md"]);
  execFileSync("git", ["-C", root, "commit", "-q", "-m", "Initial"]);
  const other = join(root, "..", "other");
  execFileSync("git", ["-C", root, "worktree", "add", "-q", other, "-b", "other"]);
  mkdirSync(join(other, "notes"));
  writeFileSync(join(other, "notes/AGENTS.md"), authoredNotes);
  const aReal = realPath(root), bReal = realPath(other);
  const home = join(root, "..", "home");
  const writer = openRecord({ home, projectPath: aReal, isNetwork: () => false });
  try {
    writer.register(projectIdentity(bReal));
    const projectId = writer.checkout(aReal)!.project_id;
    expect(writer.checkout(bReal)!.project_id).toBe(projectId);
    const project = join(home, "projects", projectId);
    mkdirSync(project, { recursive: true });
    return { a: root, b: other, aReal, bReal, home, project, projectId };
  } finally { writer.close(); }
}

function withRegisteredWriter<T>(home: string, run: (writer: ReturnType<typeof openRecord>) => T): T {
  const writer = openRecord({ home, isNetwork: () => false });
  try { return run(writer); }
  finally { writer.close(); }
}

function writeARoot(a: string, project: string, writer: ReturnType<typeof openRecord>, bReal: string, note = mine(rootNote)) {
  return writeNative(rootPlan(a, note), {
    root: a, projectDirectory: project, writer, siblingCheckouts: [bReal],
  });
}

function staleSiblingJournal(root: string) {
  const pair = registeredLinkedPair(root);
  expect(realPath(excludeFile(pair.a)!)).toBe(realPath(excludeFile(pair.b)!));
  expect(existsSync(join(pair.b, "AGENTS.md"))).toBe(false);
  return pair;
}

function rewriteAThenRestoreH1(pair: ReturnType<typeof staleSiblingJournal>, writer: ReturnType<typeof openRecord>) {
  writeARoot(pair.a, pair.project, writer, pair.bReal);
  const h1 = readFileSync(join(pair.a, "AGENTS.md"));
  const receiptH1 = readFileSync(join(pair.project, "native-local.json"));
  const digestH1 = checkoutReceipt(pair.project, pair.aReal)["AGENTS.md"];
  expect(h1.toString("utf8")).toContain(`Note ${rootNote}.`);
  expect(digestH1).toBeDefined();
  expect(readNativeManifest(join(pair.project, "native-local.json")).checkouts?.[pair.aReal]?.["AGENTS.md"]).toBe(digestH1);
  expectHidden(pair.a, "AGENTS.md", h1);
  writeARoot(pair.a, pair.project, writer, pair.bReal, mine(rootNote, revisedNote));
  const h2 = readFileSync(join(pair.a, "AGENTS.md"));
  const digestH2 = checkoutReceipt(pair.project, pair.aReal)["AGENTS.md"];
  expect(h2.toString("utf8")).toContain(revisedNote);
  expect(h2.equals(h1)).toBe(false);
  expect(digestH2).toBeDefined();
  expect(digestH2).not.toBe(digestH1);
  expectHidden(pair.a, "AGENTS.md", h2);
  writeFileSync(join(pair.project, "native-local.json"), receiptH1);
  expect(readFileSync(join(pair.a, "AGENTS.md"))).toEqual(h2);
  expect(checkoutReceipt(pair.project, pair.aReal)["AGENTS.md"]).toBe(digestH1);
  expect(checkoutReceipt(pair.project, pair.aReal)["AGENTS.md"]).not.toBe(digestH2);
  expect(existsSync(join(pair.b, "AGENTS.md"))).toBe(false);
  return { h1, h2, receiptH1, digestH1 };
}

function expectBHasNoRootPlan(b: string) {
  const plan = planNative(b, ["codex"], []);
  expect(plan.files.map(file => file.path)).not.toContain("AGENTS.md");
  expect(existsSync(join(b, "AGENTS.md"))).toBe(false);
  return plan;
}

function actFromB(how: "git" | "direct" | "heal", pair: ReturnType<typeof staleSiblingJournal>, writer: ReturnType<typeof openRecord>) {
  const plan = expectBHasNoRootPlan(pair.b);
  if (how === "direct") {
    writeNative(plan, { root: pair.b, projectDirectory: pair.project, writer, siblingCheckouts: [pair.aReal] });
  } else if (how === "heal") {
    healPersonalExclude(pair.bReal, { projectDirectory: pair.project, writer });
  }
  expect(existsSync(join(pair.b, "AGENTS.md"))).toBe(false);
  expect(listed(pair.b, "AGENTS.md")).toBe(false);
}

describe("personal rule visibility", () => {
  beforeEach(() => vi.stubEnv("MEX_EARLY_AGENTS", "1"));
  afterEach(() => { listWorktrees.fail = false; vi.unstubAllEnvs(); });

  it("writes and hides a personal root AGENTS.md when Git will keep it private", () => {
    const { root, project } = setup();
    writeFileSync(join(root, ".gitignore"), authoredIgnore);
    const plan = rootPlan(root);
    expect(plan.files.map(file => file.path)).toContain("AGENTS.md");
    const result = writeNative(plan, { root, projectDirectory: project });
    const bytes = readFileSync(join(root, "AGENTS.md"));
    expect(result.written).toContain("AGENTS.md");
    expect(bytes.toString("utf8")).toContain(`Note ${rootNote}.`);
    expectHidden(root, "AGENTS.md", bytes);
    expect(excludeText(root)).toContain("\n/AGENTS.md\n");
    expect(readFileSync(join(root, ".gitignore"))).toEqual(authoredIgnore);
    expectAuthoredNeighbors(root);
  });

  it("refuses a personal root AGENTS.md when the root .gitignore re-includes /AGENTS.md", () => {
    const { root, project } = setup();
    writeFileSync(join(root, ".gitignore"), reincludeIgnore);
    const result = writeNative(rootPlan(root), { root, projectDirectory: project });
    expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
    expect(result.written).not.toContain("AGENTS.md");
    expectRefusalNotes(result.notes);
    expect(readFileSync(join(root, ".gitignore"))).toEqual(reincludeIgnore);
    expect(excludeText(root)).not.toContain("/AGENTS.md");
    expectAuthoredNeighbors(root);
    const later = Buffer.from("# Added after the refused write\n");
    writeFileSync(join(root, "AGENTS.md"), later);
    expectShown(root, "AGENTS.md", later, "!/AGENTS.md");
    expect(readFileSync(join(root, ".gitignore"))).toEqual(reincludeIgnore);
  });

  it("previews and applies the same refusal when the root .gitignore re-includes /AGENTS.md", () => {
    const { root, project } = setup();
    writeFileSync(join(root, ".gitignore"), reincludeIgnore);
    withWriter(root, writer => {
      const preview = new NativeWritePreview();
      const result = writeNative(rootPlan(root), { root, projectDirectory: project, preview, writer });
      expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
      expect(readFileSync(join(root, ".gitignore"))).toEqual(reincludeIgnore);
      preview.apply(writer);
      expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
      expect(result.written).not.toContain("AGENTS.md");
      expectRefusalNotes(result.notes);
      expect(readFileSync(join(root, ".gitignore"))).toEqual(reincludeIgnore);
      expect(excludeText(root)).not.toContain("/AGENTS.md");
      expectAuthoredNeighbors(root);
    });
  });

  it("hides a personal root AGENTS.md when a linked worktree has no authored copy", () => {
    const { root, project } = setup();
    const other = linkedCheckout(root);
    expect(realPath(excludeFile(root)!)).toBe(realPath(excludeFile(other)!));
    expect(existsSync(join(other, "AGENTS.md"))).toBe(false);
    const result = writeNative(rootPlan(root), { root, projectDirectory: project });
    const bytes = readFileSync(join(root, "AGENTS.md"));
    expect(result.written).toContain("AGENTS.md");
    expectHidden(root, "AGENTS.md", bytes);
    expect(existsSync(join(other, "AGENTS.md"))).toBe(false);
    expectAuthoredNeighbors(root);
  });

  it("does not hide an unregistered linked worktree's authored root AGENTS.md", () => {
    const { root, project } = setup();
    const other = linkedCheckout(root);
    writeFileSync(join(other, "AGENTS.md"), authoredAgents);
    expect(realPath(excludeFile(root)!)).toBe(realPath(excludeFile(other)!));
    expectShown(other, "AGENTS.md", authoredAgents);
    expect(existsSync(join(project, "native-local.json"))).toBe(false);

    const result = writeNative(rootPlan(root), { root, projectDirectory: project });

    expect(readFileSync(join(other, "AGENTS.md"))).toEqual(authoredAgents);
    expectShown(other, "AGENTS.md", authoredAgents);
    expect(excludeText(root)).not.toContain("/AGENTS.md");
    const wroteRoot = existsSync(join(root, "AGENTS.md"));
    if (wroteRoot) {
      const written = readFileSync(join(root, "AGENTS.md"));
      expect(written.toString("utf8")).toContain(`Note ${rootNote}.`);
      expectHidden(root, "AGENTS.md", written);
    } else expect(result.written).not.toContain("AGENTS.md");
    expectShown(other, "AGENTS.md", authoredAgents);
    if (!wroteRoot) expect(result.notes.join("\n")).toMatch(/linked worktree|shared exclude|AGENTS\.md/u);
    expectAuthoredNeighbors(root);
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("# Ours\n");
  });

  it("keeps an intact generated local Claude rule hidden after rebuild", () => {
    const { root, project } = setup();
    mkdirSync(join(root, "src/original"), { recursive: true });
    const options = { root, projectDirectory: project };
    const plan = () => planNative(root, ["claude-code", "codex"], [mine("mx_note01"), scoped()]);
    writeNative(plan(), options);
    const bytes = readFileSync(join(root, localRule));
    const kept = readFileSync(join(root, "src/original/AGENTS.md"));
    expect(plan().files.map(file => file.path)).toContain(localRule);
    writeNative(plan(), options);
    expectHidden(root, localRule, bytes);
    expectHidden(root, "src/original/AGENTS.md", kept);
    expect(excludeText(root)).toContain(`/${localRule}`);
    expectAuthoredNeighbors(root);
  });

  it("shows a replaced local Claude rule after rebuild omits it from the plan", () => {
    const { root, project } = setup();
    mkdirSync(join(root, "src/original"), { recursive: true });
    const options = { root, projectDirectory: project };
    const selected = [mine("mx_note01"), scoped()];
    writeNative(planNative(root, ["claude-code", "codex"], selected), options);
    const kept = readFileSync(join(root, "src/original/AGENTS.md"));
    expectHidden(root, localRule, readFileSync(join(root, localRule)));
    writeFileSync(join(root, localRule), replacedLocal);
    expect(readFileSync(join(root, localRule))).toEqual(replacedLocal);

    const rebuilt = planNative(root, ["claude-code", "codex"], selected);
    expect(rebuilt.files.map(file => file.path)).not.toContain(localRule);
    expect(rebuilt.notes.join("\n")).toContain(`${localRule} is yours`);
    writeNative(rebuilt, options);

    expect(readFileSync(join(root, localRule))).toEqual(replacedLocal);
    expectShown(root, localRule, replacedLocal);
    expect(excludeText(root)).not.toContain("mex-local.md");
    expectHidden(root, "src/original/AGENTS.md", kept);
    expect(readFileSync(join(root, "src/original/.gitignore"), "utf8")).toMatch(/^# mex: personal rules sha256:[a-f0-9]{64}\n\/AGENTS\.md\n\/\.gitignore\n\/\.mex-install-\*\n$/u);
    expectAuthoredNeighbors(root);
  });

  it("does not hide an unregistered linked worktree's authored local Claude rule", () => {
    const { root, project } = setup();
    const other = linkedCheckout(root);
    mkdirSync(join(other, ".claude/rules"), { recursive: true });
    writeFileSync(join(other, localRule), authoredLocal);
    expectShown(other, localRule, authoredLocal);
    expect(existsSync(join(project, "native-local.json"))).toBe(false);

    const plan = planNative(root, ["claude-code"], [mine("mx_note01")]);
    expect(plan.files.map(file => file.path)).toContain(localRule);
    const result = writeNative(plan, { root, projectDirectory: project });

    expect(readFileSync(join(other, localRule))).toEqual(authoredLocal);
    expectShown(other, localRule, authoredLocal);
    expect(excludeText(root)).not.toContain("mex-local.md");
    expect(existsSync(join(root, localRule))).toBe(false);
    expect(result.written).not.toContain(localRule);
    expect(result.notes.join("\n")).toMatch(/linked worktree|shared exclude/u);
    expectAuthoredNeighbors(root);
  });

  it("rebuild keeps A's private root AGENTS.md when B later adds an authored copy", () => {
    const { root, project } = setup();
    const other = linkedCheckout(root);
    const options = { root, projectDirectory: project };
    const plan = () => rootPlan(root);
    writeNative(plan(), options);
    const bytes = readFileSync(join(root, "AGENTS.md"));
    const exclude = readFileSync(excludeFile(root)!);
    const receipt = readFileSync(join(project, "native-local.json"));
    expectHidden(root, "AGENTS.md", bytes);
    expect(excludeText(root)).toContain("\n/AGENTS.md\n");

    writeFileSync(join(other, "AGENTS.md"), authoredAgents);
    const rebuilt = writeNative(plan(), options);

    expect(readFileSync(join(root, "AGENTS.md"))).toEqual(bytes);
    expect(readFileSync(join(other, "AGENTS.md"))).toEqual(authoredAgents);
    expectHidden(root, "AGENTS.md", bytes);
    expect(readFileSync(excludeFile(root)!)).toEqual(exclude);
    expect(readFileSync(join(project, "native-local.json"))).toEqual(receipt);
    expect(rebuilt.removed).not.toContain("AGENTS.md");
    expect(rebuilt.notes.join("\n")).toMatch(/linked worktree/u);
    expectAuthoredNeighbors(root);
  });

  it("rebuild leaves A's private root AGENTS.md untouched when listing linked worktrees fails", () => {
    const { root, project } = setup();
    linkedCheckout(root);
    const options = { root, projectDirectory: project };
    const plan = () => rootPlan(root);
    writeNative(plan(), options);
    const bytes = readFileSync(join(root, "AGENTS.md"));
    const exclude = readFileSync(excludeFile(root)!);
    const receipt = readFileSync(join(project, "native-local.json"));
    expectHidden(root, "AGENTS.md", bytes);

    listWorktrees.fail = true;
    const rebuilt = writeNative(plan(), options);

    expect(readFileSync(join(root, "AGENTS.md"))).toEqual(bytes);
    expectHidden(root, "AGENTS.md", bytes);
    expect(readFileSync(excludeFile(root)!)).toEqual(exclude);
    expect(readFileSync(join(project, "native-local.json"))).toEqual(receipt);
    expect(rebuilt.removed).not.toContain("AGENTS.md");
    expect(rebuilt.notes.join("\n")).toMatch(/linked worktree|listing/u);
    expectAuthoredNeighbors(root);
  });

  it.each(["direct", "preview", "heal"] as const)("keeps a journaled rewrite of a private root AGENTS.md hidden after the old manifest returns (%s)", how => {
    const { root, project } = setup();
    writeFileSync(join(root, ".gitignore"), authoredIgnore);
    withWriter(root, writer => {
      const options = { root, projectDirectory: project, writer };
      writeNative(rootPlan(root), options);
      const manifestH1 = readFileSync(join(project, "native-local.json"));
      const plan = rootPlan(root, mine(rootNote, revisedNote));
      writeNative(plan, options);
      const h2 = readFileSync(join(root, "AGENTS.md"));
      expect(h2.toString("utf8")).toContain(revisedNote);
      expectHidden(root, "AGENTS.md", h2);
      writeFileSync(join(project, "native-local.json"), manifestH1);
      expect(readFileSync(join(root, "AGENTS.md"))).toEqual(h2);
      const excludeH2 = readFileSync(excludeFile(root)!);

      if (how === "heal") {
        healPersonalExclude(root, { projectDirectory: project, writer });
        expect(existsSync(join(root, "AGENTS.md"))).toBe(true);
        expect(readFileSync(join(root, "AGENTS.md"))).toEqual(h2);
        expectHidden(root, "AGENTS.md", h2);
        expect(listed(root, "AGENTS.md")).toBe(false);
        expect(readFileSync(excludeFile(root)!)).toEqual(excludeH2);
        expect(excludeText(root)).toContain("\n/AGENTS.md\n");
        expect(readFileSync(join(root, ".gitignore"))).toEqual(authoredIgnore);
        expectAuthoredNeighbors(root);
        const edited = Buffer.concat([h2, Buffer.from("Edited by the person.\n")]);
        writeFileSync(join(root, "AGENTS.md"), edited);
        healPersonalExclude(root, { projectDirectory: project, writer });
        expect(readFileSync(join(root, "AGENTS.md"))).toEqual(edited);
        expectShown(root, "AGENTS.md", edited);
        expect(listed(root, "AGENTS.md")).toBe(true);
        expect(excludeText(root)).not.toContain("/AGENTS.md");
        expectAuthoredNeighbors(root);
        return;
      }

      let result;
      if (how === "direct") result = writeNative(plan, options);
      else {
        const preview = new NativeWritePreview();
        result = writeNative(plan, { ...options, preview });
        preview.apply(writer);
      }
      expect(existsSync(join(root, "AGENTS.md"))).toBe(true);
      expect(readFileSync(join(root, "AGENTS.md"))).toEqual(h2);
      expectHidden(root, "AGENTS.md", h2);
      expect(result.removed).not.toContain("AGENTS.md");
      expect(excludeText(root)).toContain("\n/AGENTS.md\n");
      expect(readFileSync(join(root, ".gitignore"))).toEqual(authoredIgnore);
      expectAuthoredNeighbors(root);
    });
  });

  it("refuses a previewed root AGENTS.md rewrite after the exclude line is removed", () => {
    const { root, project } = setup();
    expect(existsSync(join(root, ".gitignore"))).toBe(false);
    withWriter(root, writer => {
      const options = { root, projectDirectory: project, writer };
      writeNative(rootPlan(root), options);
      const h1 = readFileSync(join(root, "AGENTS.md"));
      const exclude = excludeFile(root)!;
      const hiddenExclude = readFileSync(exclude);
      const manifest = readFileSync(join(project, "native-local.json"));
      expectHidden(root, "AGENTS.md", h1);
      const preview = new NativeWritePreview();
      writeNative(rootPlan(root, mine(rootNote, revisedNote)), { ...options, preview });
      expect(readFileSync(join(root, "AGENTS.md"))).toEqual(h1);
      expect(readFileSync(exclude)).toEqual(hiddenExclude);
      writeFileSync(exclude, authoredExclude);
      expect(() => preview.apply(writer)).toThrow();
      expect(readFileSync(join(root, "AGENTS.md"))).toEqual(h1);
      expect(readFileSync(exclude)).toEqual(authoredExclude);
      expect(excludeText(root)).not.toContain("/AGENTS.md");
      expect(readFileSync(join(project, "native-local.json"))).toEqual(manifest);
      expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("# Ours\n");
      expect(existsSync(join(root, ".gitignore"))).toBe(false);
      expectShown(root, "AGENTS.md", h1);
      expectAuthoredNeighbors(root);
    });
  });

  it("refuses a previewed private root AGENTS.md after a linked worktree adds an authored copy", () => {
    const { root, project } = setup();
    const other = linkedCheckout(root);
    expect(realPath(excludeFile(root)!)).toBe(realPath(excludeFile(other)!));
    expect(existsSync(join(other, "AGENTS.md"))).toBe(false);
    withWriter(root, writer => {
      const exclude = readFileSync(excludeFile(root)!);
      const preview = new NativeWritePreview();
      const previewed = writeNative(rootPlan(root), {
        root, projectDirectory: project, preview, writer,
      });
      expect(previewed.written).toContain("AGENTS.md");
      expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
      expect(readFileSync(excludeFile(root)!)).toEqual(exclude);
      writeFileSync(join(other, "AGENTS.md"), authoredAgents);
      expectShown(other, "AGENTS.md", authoredAgents);
      expect(() => preview.apply(writer)).toThrow();
      expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
      expect(readFileSync(excludeFile(root)!)).toEqual(exclude);
      expect(readFileSync(join(other, "AGENTS.md"))).toEqual(authoredAgents);
      expectShown(other, "AGENTS.md", authoredAgents);
      expect(excludeText(root)).not.toContain("/AGENTS.md");
      expectAuthoredNeighbors(root);
    });
  });

  it.each(["git", "direct", "heal"] as const)("sibling journal keeps A's private H2 hidden from B after A's receipt returns to H1 (%s)", how => {
    const { root } = setup();
    const pair = staleSiblingJournal(root);
    withRegisteredWriter(pair.home, writer => {
      expect(writer.checkout(pair.aReal)!.project_id).toBe(pair.projectId);
      expect(writer.checkout(pair.bReal)!.project_id).toBe(pair.projectId);
      const { h2 } = rewriteAThenRestoreH1(pair, writer);
      const excludeH2 = readFileSync(excludeFile(pair.a)!);
      expectHidden(pair.a, "AGENTS.md", h2);
      expect(excludeText(pair.a)).toContain("\n/AGENTS.md\n");

      actFromB(how, pair, writer);

      expect(existsSync(join(pair.a, "AGENTS.md"))).toBe(true);
      expect(readFileSync(join(pair.a, "AGENTS.md"))).toEqual(h2);
      expectHidden(pair.a, "AGENTS.md", h2);
      expect(listed(pair.a, "AGENTS.md")).toBe(false);
      expect(readFileSync(excludeFile(pair.a)!)).toEqual(excludeH2);
      expect(excludeText(pair.a)).toContain("\n/AGENTS.md\n");
      expect(excludeText(pair.b)).toContain("\n/AGENTS.md\n");
      expect(realPath(excludeFile(pair.a)!)).toBe(realPath(excludeFile(pair.b)!));
      expect(readFileSync(join(pair.a, ".gitignore"))).toEqual(authoredIgnore);
      expectAuthoredNeighbors(pair.a);
      expect(readFileSync(join(pair.b, "notes/AGENTS.md"))).toEqual(authoredNotes);
      expectShown(pair.b, "notes/AGENTS.md", authoredNotes);
    });
  });

  it.each(["direct", "heal"] as const)("sibling journal releases only A's MEX root exclusion after a manual edit on A (%s)", how => {
    const { root } = setup();
    const pair = staleSiblingJournal(root);
    withRegisteredWriter(pair.home, writer => {
      expect(writer.checkout(pair.aReal)!.project_id).toBe(pair.projectId);
      expect(writer.checkout(pair.bReal)!.project_id).toBe(pair.projectId);
      const { h2 } = rewriteAThenRestoreH1(pair, writer);
      const edited = Buffer.concat([h2, Buffer.from("Edited by the person.\n")]);
      writeFileSync(join(pair.a, "AGENTS.md"), edited);
      expect(readFileSync(join(pair.a, "AGENTS.md"))).toEqual(edited);
      expectHidden(pair.a, "AGENTS.md", edited);

      actFromB(how, pair, writer);

      expect(readFileSync(join(pair.a, "AGENTS.md"))).toEqual(edited);
      expectShown(pair.a, "AGENTS.md", edited);
      expect(listed(pair.a, "AGENTS.md")).toBe(true);
      expect(excludeText(pair.a)).not.toContain("/AGENTS.md");
      expect(excludeText(pair.b)).not.toContain("/AGENTS.md");
      expect(readFileSync(excludeFile(pair.a)!).subarray(0, authoredExclude.length)).toEqual(authoredExclude);
      expect(excludeText(pair.a)).toContain("*.secret");
      expect(readFileSync(join(pair.a, ".gitignore"))).toEqual(authoredIgnore);
      expectAuthoredNeighbors(pair.a);
      expect(readFileSync(join(pair.b, "notes/AGENTS.md"))).toEqual(authoredNotes);
      expectShown(pair.b, "notes/AGENTS.md", authoredNotes);
    });
  });

  it.each(["apply", "edit"] as const)("sibling journal preview of B's local root plan uses a live apply writer after the reader closes (%s)", how => {
    const { root } = setup();
    const pair = staleSiblingJournal(root);
    const h2 = withRegisteredWriter(pair.home, writer => rewriteAThenRestoreH1(pair, writer).h2);
    const plan = rootPlan(pair.b);
    expect(plan.files.map(file => file.path)).toContain("AGENTS.md");
    const excludeH2 = readFileSync(excludeFile(pair.a)!);
    const preview = new NativeWritePreview();
    const reader = openRecordReadOnly({ home: pair.home, isNetwork: () => false });
    expect(reader).toBeDefined();
    try {
      const previewed = writeNative(plan, {
        root: pair.b, projectDirectory: pair.project, preview, reader: reader!, siblingCheckouts: [pair.aReal],
      });
      expect(previewed.written).toContain("AGENTS.md");
    } finally { reader!.close(); }
    expect(existsSync(join(pair.b, "AGENTS.md"))).toBe(false);
    expect(readFileSync(join(pair.a, "AGENTS.md"))).toEqual(h2);
    expectHidden(pair.a, "AGENTS.md", h2);
    if (how === "edit") {
      const edited = Buffer.concat([h2, Buffer.from("Edited by the person.\n")]);
      writeFileSync(join(pair.a, "AGENTS.md"), edited);
      withRegisteredWriter(pair.home, writer => { expect(() => preview.apply(writer)).toThrow(); });
      expect(existsSync(join(pair.b, "AGENTS.md"))).toBe(false);
      expect(readFileSync(join(pair.a, "AGENTS.md"))).toEqual(edited);
      expect(readFileSync(excludeFile(pair.a)!)).toEqual(excludeH2);
      return;
    }
    withRegisteredWriter(pair.home, writer => { preview.apply(writer); });
    expect(readFileSync(join(pair.a, "AGENTS.md"))).toEqual(h2);
    expectHidden(pair.a, "AGENTS.md", h2);
    const written = readFileSync(join(pair.b, "AGENTS.md"));
    expect(written.toString("utf8")).toContain(`Note ${rootNote}.`);
    expectHidden(pair.b, "AGENTS.md", written);
    expect(excludeText(pair.a)).toContain("\n/AGENTS.md\n");
    expectAuthoredNeighbors(pair.a);
    expect(readFileSync(join(pair.b, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expectShown(pair.b, "notes/AGENTS.md", authoredNotes);
  });
});
