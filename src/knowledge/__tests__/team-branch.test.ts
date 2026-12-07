import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetGitPace } from "../../git-run.js";
import { buildKnowledgeCommands } from "../cli.js";
import { type KnowledgeEntry } from "../entry.js";
import { expand, recall } from "../store.js";
import { applyTeamWrite, prepareTeamWrite } from "../team.js";

const state = vi.hoisted(() => ({ pause: "" as "" | "origin" | "hash", hashCalls: [] as string[][] }));

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFileSync = ((file: string, args?: readonly string[], options?: { input?: string }) => {
    const list = args ?? [];
    if (file === "git" && state.pause === "origin" && list.includes("ls-tree") && list.includes("refs/remotes/origin/HEAD")) {
      throw Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT", status: null, signal: "SIGTERM" });
    }
    if (file === "git" && list.includes("hash-object")) {
      const input = typeof options?.input === "string" ? options.input : "";
      state.hashCalls.push(input.split(/\r?\n/u).filter(line => line.length > 0));
      if (state.pause === "hash") {
        throw Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT", status: null, signal: "SIGTERM" });
      }
    }
    return actual.execFileSync(file, args as string[], options as never);
  }) as typeof actual.execFileSync;
  return { ...actual, execFileSync };
});

let root: string, repo: string, home: string;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: "pipe", timeout: 15000 });
const options = () => ({ projectPath: repo, home, isNetwork: () => false as const });
const fact = (id: string, text = "Fixtures are reproducible because their inputs are fixed."): KnowledgeEntry => ({
  mex: { id, kind: "rule", scope: ["**"], source: { type: "person", ref: "person typed this fact", quote: text }, evidence: "person", one_line: text, checks: [], status: "active", created: "2026-11-14" }, text,
});
const save = (entry: KnowledgeEntry) => {
  const preview = prepareTeamWrite(entry, options(), entry.mex.source.quote);
  return applyTeamWrite(preview, preview.revision, options(), entry.mex.source.quote);
};
function teamBranch(id: string): "default" | "branch" | "unknown" {
  const item = expand(id, options());
  if (item.level !== "team") throw new Error(`expected a team entry, got ${item.level}`);
  return item.branch;
}

beforeEach(() => {
  state.pause = "";
  state.hashCalls = [];
  root = mkdtempSync(join(tmpdir(), "mex-team-branch-"));
  repo = join(root, "repo");
  home = join(root, "home");
  mkdirSync(repo);
  vi.stubEnv("MEX_HOME", join(root, "mex-home"));
  vi.stubEnv("HOME", root);
  vi.stubEnv("USERPROFILE", root);
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node test.js" } }));
  git("add", "package.json");
  git("commit", "-m", "Fixture");
});
afterEach(() => {
  resetGitPace();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function printed(command: string, args: string[]): Promise<string> {
  const cmd = buildKnowledgeCommands().find(item => item.name() === command);
  if (!cmd) throw new Error(`missing command ${command}`);
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => { lines.push(parts.map(String).join(" ")); });
  const previous = process.cwd();
  process.chdir(repo);
  const exitCode = process.exitCode;
  try {
    await cmd.parseAsync(args, { from: "user" });
    return lines.join("\n");
  } finally {
    process.chdir(previous);
    process.exitCode = exitCode;
    log.mockRestore();
  }
}

describe("team note branch labels", () => {
  it("labels a CRLF checkout of the default branch as default, and a real edit as branch", async () => {
    git("config", "core.autocrlf", "true");
    save(fact("mx_team001"));
    git("add", ".mex");
    git("commit", "-m", "Share the note");
    unlinkSync(join(repo, ".mex/learned/mx_team001.md"));
    git("checkout", "--", ".mex/learned/mx_team001.md");
    const eol = git("ls-files", "--eol", ".mex/learned/mx_team001.md");
    expect(eol).toContain("i/lf");
    expect(eol).toContain("w/crlf");
    expect(recall("fixtures", options()).entries.map(item => item.branch)).toEqual(["default"]);
    expect(teamBranch("mx_team001")).toBe("default");
    const recalled = await printed("recall", ["fixtures"]);
    const expanded = await printed("expand", ["mx_team001"]);
    expect(recalled).not.toContain("not on default branch");
    expect(recalled).not.toContain("default branch unverified");
    expect(expanded).not.toContain("not verified on default branch");
    const file = join(repo, ".mex/learned/mx_team001.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("reproducible", "unstable"));
    expect(recall("fixtures", options()).entries[0]?.branch).toBe("branch");
    expect(teamBranch("mx_team001")).toBe("branch");
    const recalledEdit = await printed("recall", ["fixtures"]);
    const expandedEdit = await printed("expand", ["mx_team001"]);
    expect(recalledEdit).toContain("[not on default branch]");
    expect(expandedEdit).toContain("[not verified on default branch]");
    expect(recalledEdit).not.toContain("default branch unverified");
  });

  it("hashes every note in one git call", () => {
    save(fact("mx_note001"));
    save(fact("mx_note002", "Fixtures are shared because the team wrote them down."));
    git("add", ".mex");
    git("commit", "-m", "Share both notes");
    state.hashCalls = [];
    const found = recall("fixtures", options()).entries;
    expect(found.map(item => item.id).sort()).toEqual(["mx_note001", "mx_note002"]);
    expect(found.every(item => item.branch === "default")).toBe(true);
    expect(state.hashCalls).toEqual([[".mex/learned/mx_note001.md", ".mex/learned/mx_note002.md"]]);
  });

  it("says unknown when listing the default branch does not answer, and does not fall through to main", () => {
    git("checkout", "-b", "dev");
    save(fact("mx_team001"));
    git("add", ".mex");
    git("commit", "-m", "Share the note");
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/dev");
    expect(recall("fixtures", options()).entries[0]?.branch).toBe("default");
    state.pause = "origin";
    state.hashCalls = [];
    expect(recall("fixtures", options()).entries[0]?.branch).toBe("unknown");
    expect(teamBranch("mx_team001")).toBe("unknown");
    expect(state.hashCalls).toEqual([]);
  });

  it("says unknown when the stored-byte check does not answer", () => {
    save(fact("mx_team001"));
    git("add", ".mex");
    git("commit", "-m", "Share the note");
    state.pause = "hash";
    expect(recall("fixtures", options()).entries[0]?.branch).toBe("unknown");
    expect(teamBranch("mx_team001")).toBe("unknown");
  });
});
