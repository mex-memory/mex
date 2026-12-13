import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { realPath } from "../src/record/project.js";
import { KILL_AT_VARIABLE, KILL_POINTS } from "../src/repo-start/command.js";
import { AGENT_VARIABLES } from "../src/repo-start/caller.js";
import { note } from "../src/knowledge/store.js";
import { openRecord } from "../src/record/index.js";

const cli = resolve("dist/cli.js"), temps: string[] = [];
afterEach(() => { for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" }).trim();
}
function fixture() {
  const base = realPath(mkdtempSync(join(tmpdir(), "mex-repo-start-"))); temps.push(base);
  const root = join(base, "repo"); mkdirSync(root);
  git(root, "init", "-q");
  writeFileSync(join(root, "README.md"), "# demo\n");
  git(root, "add", "."); git(root, "commit", "-qm", "init");
  const env: NodeJS.ProcessEnv = { ...process.env, MEX_HOME: base, HOME: base, USERPROFILE: base, MEX_TELEMETRY: "0", MEX_BACKGROUND: "0", MEX_INSTALL_AUTO: "0", MEX_OFFLINE: "1" };
  // Tests run from inside agents too: none of their variables may make this run an agent's.
  for (const key of AGENT_VARIABLES) delete env[key];
  delete env.NO_COLOR;
  const exclude = join(root, ".git", "info", "exclude");
  return {
    base, root, env, exclude, home: join(base, ".mex"),
    run: (args: string[] = [], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}) =>
      spawnSync(process.execPath, [cli, ...args], { cwd: options.cwd ?? root, env: { ...env, ...options.env }, encoding: "utf8", timeout: options.timeout ?? 20_000 }),
    status: (cwd = root) => git(cwd, "status", "--porcelain", "--untracked-files=all"),
  };
}
/** What MEX and 0.8 setups leave under .mex/ in a checkout: all local. */
function localState(root: string): void {
  mkdirSync(join(root, ".mex", "local"), { recursive: true });
  writeFileSync(join(root, ".mex", "local", "state.json"), "{}\n");
  writeFileSync(join(root, ".mex", "graph.db"), "");
  writeFileSync(join(root, ".mex", "wiki.db-wal"), "");
}
/**
 * A run stopped by `process.kill(pid, "SIGKILL")`: Windows ends it with exit code 1 and no signal.
 * The header is already up; the run never got to "Done".
 */
function expectKilled(result: ReturnType<typeof spawnSync>, setup = true): void {
  if (process.platform === "win32") {
    expect(result.signal).toBeNull();
    expect(result.status).toBe(1);
  } else expect(result.signal).toBe("SIGKILL");
  // The name is on screen before the slow steps. A kill there still must not look finished.
  // Only bare setup draws the header; `mex jobs run` has none.
  if (setup) expect(String(result.stdout)).toMatch(/^MEX - repo/u);
  expect(String(result.stdout)).not.toMatch(/^Done in |Ran \d+ batch/mu);
}
function leftovers(f: ReturnType<typeof fixture>): string[] {
  const found = readdirSync(join(f.root, ".git", "info")).filter(name => name.startsWith(".mex-"));
  const projects = join(f.home, "projects");
  if (existsSync(projects)) for (const id of readdirSync(projects)) {
    found.push(...readdirSync(join(projects, id)).filter(name => /^\.(setup|recipes|code-facts)\.json\./u.test(name)));
  }
  return found;
}

describe("bare mex in a repository", () => {
  it("silences the command used by the old post-commit hook", () => {
    const f = fixture();
    mkdirSync(join(f.root, ".mex"));
    writeFileSync(join(f.root, ".mex", "ROUTER.md"), "# Old router\n");
    const normal = f.run(["check"]);
    expect(normal.stdout).toContain("0.8 scaffold");
    // The 0.8 hook prints whatever comes back unless it is a perfect score.
    for (const [flags, stdout] of [[["--quiet"], "100/100\n"], [["--quiet", "--json"], ""]] as const) {
      const quiet = f.run(["check", ...flags]);
      expect(quiet.status).toBe(0);
      expect(quiet.stdout).toBe(stdout);
      expect(quiet.stderr).toBe("");
    }
  });

  it("gives agent callers the short next step", () => {
    const f = fixture();
    // The dashboard is the default; this checks terminal setup, the saved ui=terminal choice.
    expect(f.run(["config", "set", "ui", "terminal"]).status).toBe(0);
    const result = f.run([], { env: { CLAUDECODE: "1" } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Saved notes reach new sessions; mex note "<fact>" adds one.');
    expect(result.stdout).not.toContain("Try it");
    expect(result.stdout).not.toContain("Undo:");
  });
  it("turns the repo on, shows the first screen and leaves nothing in git status", () => {
    const f = fixture();
    const before = readFileSync(f.exclude);
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    // The time is on the closing line only, once everything is done.
    expect(lines[0]).toBe("MEX - repo");
    expect(lines).toContain("ok No test or build commands found in config");
    // `mex` waits for the file index and git history, then says what they found.
    expect(lines).toContainEqual(expect.stringMatching(/^ok Indexed \d+ files?$/u));
    expect(lines).toContain("ok Git history (1 commit): no files change together often enough yet");
    expect(lines.at(-1)).toMatch(/^Done in \d+\.\d s - \$0$/u);
    expect(lines.join("\n")).not.toContain("in the background");
    expect(result.stdout).not.toMatch(/\x1b\[/u);
    localState(f.root);
    expect(f.status()).toBe("");
    // What `mex share` commits stays visible.
    mkdirSync(join(f.root, ".mex", "learned"));
    writeFileSync(join(f.root, ".mex", "learned", "mx_1.md"), "note\n");
    writeFileSync(join(f.root, ".mex", "config.json"), "{}\n");
    expect(f.status().split("\n").sort()).toEqual(["?? .mex/config.json", "?? .mex/learned/mx_1.md"]);
    expect(readFileSync(f.exclude, "utf8").startsWith(before.toString("utf8"))).toBe(true);

    const setup = JSON.parse(readFileSync(join(f.home, "projects", readdirSync(join(f.home, "projects"))[0]!, "setup.json"), "utf8"));
    expect(setup).toMatchObject({ version: 1, caller: "script", exclude: { file: f.exclude, block: true } });
    expect(Number.isInteger(setup.ms)).toBe(true);

    // `mex setup` is an alias; a second run journals nothing new. An agent gets the dashboard
    // unless terminal setup is the saved choice.
    expect(f.run(["config", "set", "ui", "terminal"]).status).toBe(0);
    const again = f.run(["setup"], { env: { CLAUDECODE: "1" } });
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout.split("\n")[0]).toBe("MEX - repo");

    // Uninstall gives the exclude file back byte for byte.
    const uninstall = f.run(["uninstall"]);
    expect(uninstall.status, uninstall.stderr).toBe(0);
    expect(uninstall.stdout).toContain(f.exclude);
    expect(readFileSync(f.exclude).equals(before)).toBe(true);
  });

  it("lists recipes from config on the screen and saves recipes.json outside the repo", () => {
    const f = fixture();
    writeFileSync(join(f.root, "package.json"), JSON.stringify({ name: "demo", workspaces: ["packages/*"], scripts: { test: "vitest run", build: "tsc -b" } }));
    mkdirSync(join(f.root, "packages", "core"), { recursive: true });
    mkdirSync(join(f.root, "packages", "web"), { recursive: true });
    writeFileSync(join(f.root, "packages", "core", "package.json"), JSON.stringify({ name: "@demo/core", scripts: { build: "tsc" } }));
    writeFileSync(join(f.root, "packages", "web", "package.json"), JSON.stringify({ name: "@demo/web", dependencies: { "@demo/core": "*" }, scripts: { test: "vitest" } }));
    git(f.root, "add", "."); git(f.root, "commit", "-qm", "workspace");
    const result = f.run([], { env: { MEX_HOOK_BINARY: join(f.base, "missing-hook") } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("ok Test and build commands for 3 packages (build @demo/core first)");
    const projects = join(f.home, "projects");
    const recipes = JSON.parse(readFileSync(join(projects, readdirSync(projects)[0]!, "recipes.json"), "utf8"));
    expect(recipes).toMatchObject({ version: 1, manager: "npm", build_order: ["packages/core", "packages/web"], checks: "no evaluator" });
    expect(recipes.recipes.map((recipe: { command: string }) => recipe.command).sort()).toEqual([
      "npm run build", "npm run build --workspace packages/core", "npm run test", "npm run test --workspace packages/web",
    ]);
    const setup = JSON.parse(readFileSync(join(projects, readdirSync(projects)[0]!, "setup.json"), "utf8"));
    expect(setup.found).toMatchObject({ packages: 3, recipes: 4 });
    expect(f.status()).toBe("");
  });

  it("mines git history in the background; a job killed mid-batch is redone and leaves no half-written file", () => {
    const f = fixture();
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(f.root, "schema.ts"), `export const v = ${i};\n`);
      writeFileSync(join(f.root, "types.ts"), `export type V = ${i};\n`);
      git(f.root, "add", "."); git(f.root, "commit", "-qm", `change ${i}`);
    }
    // --no-wait leaves the work to the background, as before.
    const first = f.run(["--no-wait"]);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain(".. Git history and the file index: in the background (`mex jobs`)");
    // Not waiting, the header keeps the time to the first screen.
    expect(first.stdout).toMatch(/^MEX - repo$/mu);
    expect(first.stdout).not.toContain("Done in");
    const projects = join(f.home, "projects");
    const facts = () => join(projects, readdirSync(projects)[0]!, "code-facts.json");
    // `jobs run` also builds the code map setup queued after code facts, so it gets longer.
    const killed = f.run(["jobs", "run"], { env: { [KILL_AT_VARIABLE]: "code-facts" }, timeout: 90_000 });
    expectKilled(killed, false);
    expect(existsSync(facts())).toBe(false);
    const again = f.run(["jobs", "run"], { timeout: 90_000 });
    expect(again.status, again.stderr).toBe(0);
    const mined = JSON.parse(readFileSync(facts(), "utf8"));
    expect(mined).toMatchObject({ version: 1, skipped: null, commits_read: 5 });
    expect(mined.change_together).toContainEqual({ a: "schema.ts", b: "types.ts", confidence: 1, support: 4, kind: "related" });
    expect(leftovers(f)).toEqual([]);
    expect(f.status()).toBe("");
  }, 200_000);

  it("stops waiting at its time cap and leaves the rest to the background, where it finishes", () => {
    const f = fixture();
    const result = f.run([], { env: { MEX_TEST_WAIT_CAP_MS: "0" } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/finishes in the background \(`mex jobs` shows it\)/);
    expect(result.stdout).not.toContain("The rest finishes");
    expect(result.stdout).not.toContain("Done in");
    const finished = f.run(["jobs", "run"]);
    expect(finished.stdout).toMatch(/^Ran \d+ batch/mu);
    const projects = join(f.home, "projects");
    expect(existsSync(join(projects, readdirSync(projects)[0]!, "code-facts.json"))).toBe(true);
    expect(f.status()).toBe("");
  });

  it("says a shallow clone skips git history", () => {
    const f = fixture();
    writeFileSync(join(f.root, "b.txt"), "b\n"); git(f.root, "add", "."); git(f.root, "commit", "-qm", "second");
    const shallow = join(f.base, "shallow");
    git(f.base, "clone", "-q", "--depth", "1", `file://${f.root}`, shallow);
    const result = f.run([], { cwd: shallow });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("!! Git history: skipped, this is a shallow clone (`git fetch --unshallow` to add it)");
    expect(result.stdout).toMatch(/^ok Indexed \d+ files?$/mu);
    expect(result.stdout).not.toContain("ok Git history");
    const projects = join(f.home, "projects");
    expect(JSON.parse(readFileSync(join(projects, readdirSync(projects)[0]!, "code-facts.json"), "utf8"))).toMatchObject({ skipped: "shallow clone" });
  });

  it("lists the rule files read and the ones that disagree", () => {
    const f = fixture();
    writeFileSync(join(f.root, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "vitest run" } }));
    writeFileSync(join(f.root, "CLAUDE.md"), "# Project\n\n## Testing\n\nRun `npm test` before every commit.\n");
    writeFileSync(join(f.root, "AGENTS.md"), "# Project\n\n## Testing\n\nTests are optional; run them in CI only.\n");
    git(f.root, "add", "."); git(f.root, "commit", "-qm", "rules");
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("ok 2 rule files read (AGENTS.md, CLAUDE.md)");
    const projects = join(f.home, "projects");
    const id = readdirSync(projects)[0]!;
    expect(existsSync(join(projects, id, "rule-files.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(projects, id, "setup.json"), "utf8")).found).toMatchObject({ rule_files: 2, rule_conflicts: 1 });
    expect(f.status()).toBe("");
  });

  it("covers the repository's other worktrees and keeps them clean", () => {
    const f = fixture();
    const wt = join(f.base, "wt");
    git(f.root, "worktree", "add", "-q", wt, "-b", "wt");
    expect(f.run([], { cwd: wt }).status).toBe(0);
    localState(f.root); localState(wt);
    expect(f.status()).toBe("");
    expect(f.status(wt)).toBe("");
    // Both checkouts are registered; `mex off` in one now works without "Run `mex` first".
    const off = f.run(["off"]);
    expect(off.status, off.stderr).toBe(0);
  });

  it("keeps a 0.8 scaffold's tracked files and hides its local ones, and points to the upgrade preview", () => {
    const f = fixture();
    mkdirSync(join(f.root, ".mex", "context"), { recursive: true });
    writeFileSync(join(f.root, ".mex", "ROUTER.md"), "# Router\n");
    writeFileSync(join(f.root, ".mex", "context", "architecture.md"), "# Architecture\n");
    writeFileSync(join(f.root, ".mex", ".gitignore"), "graph.db*\nwiki.db*\nlocal/\n");
    git(f.root, "add", "."); git(f.root, "commit", "-qm", "0.8 scaffold");
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("This repo has MEX 0.8 files.");
    expect(result.stdout).toContain("See the full preview with mex upgrade.");
    expect(existsSync(f.home)).toBe(false);
    localState(f.root);
    expect(f.status()).toBe("");
    writeFileSync(join(f.root, ".mex", "ROUTER.md"), "# Router, edited\n");
    expect(f.status()).toBe("M .mex/ROUTER.md");
  });

  it("sets up a teammate's checkout of a merged upgrade, whose config records it, as a 0.9 repo", () => {
    const f = fixture();
    mkdirSync(join(f.root, ".mex", "context"), { recursive: true });
    writeFileSync(join(f.root, ".mex", "ROUTER.md"), "# Router\n");
    writeFileSync(join(f.root, ".mex", "context", "architecture.md"), "# Architecture\n");
    writeFileSync(join(f.root, ".mex", "config.json"), JSON.stringify({ knowledge: { version: 1, shared: true }, upgrade: { from: "0.8" } }, null, 2) + "\n");
    git(f.root, "add", "."); git(f.root, "commit", "-qm", "upgraded from 0.8");
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("MEX 0.8 files");
    expect(existsSync(f.home)).toBe(true);
  });

  it("never turns an off repo back on and leaves its exclude file alone", () => {
    const f = fixture();
    expect(f.run().status).toBe(0);
    expect(f.run(["off"]).status).toBe(0);
    const uninstall = f.run(["uninstall"]);
    expect(uninstall.status).toBe(0);
    const before = readFileSync(f.exclude);
    const result = f.run();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("MEX is off for this repo. Run `mex on` to turn it back on.");
    expect(readFileSync(f.exclude).equals(before)).toBe(true);
  });

  it("refuses the home folder and does nothing in a folder that isn't a repo", () => {
    const f = fixture();
    const home = f.run([], { env: { HOME: f.root, USERPROFILE: f.root } });
    expect(home.status).toBe(1);
    expect(home.stdout).toContain("doesn't turn on in your home folder");
    const plain = join(f.base, "plain"); mkdirSync(plain);
    const folder = f.run([], { cwd: plain });
    expect(folder.status).toBe(0);
    // Shown as the folder is spelled on disk, even where MEX compares paths lowercased (Windows).
    expect(folder.stdout).toBe(`${realpathSync.native(plain)} isn't a git repo, so MEX didn't turn it on. To turn it on for this folder, run: mex --folder\n`);
    expect(folder.stdout).not.toContain("Git didn't answer");
    expect(existsSync(join(f.home, "record.db"))).toBe(false);
    expect(existsSync(join(plain, ".mex"))).toBe(false);
  });

  it("turns a folder without git on with --folder, by its real path, and uninstall removes its marker", () => {
    const f = fixture();
    const plain = join(f.base, "notes"); mkdirSync(plain);
    writeFileSync(join(plain, "package.json"), JSON.stringify({ name: "notes", scripts: { test: "node --test" } }));
    const on = f.run(["--folder"], { cwd: plain });
    expect(on.status, on.stderr).toBe(0);
    const lines = on.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("MEX - notes");
    // Saved for the agents only where the native evaluator is installed.
    expect(lines).toContainEqual(expect.stringMatching(/^ok Test and build commands for this folder( · your agents get these from now on)?$/u));
    expect(lines).toContainEqual(expect.stringMatching(/^ok Indexed \d+ files?$/u));
    expect(lines.join("\n")).not.toContain("Git history");
    const marker = JSON.parse(readFileSync(join(plain, ".mex", "project.json"), "utf8"));
    expect(marker.project_id).toMatch(/^f-[a-f0-9]{24}$/u);
    const facts = JSON.parse(readFileSync(join(f.home, "projects", marker.project_id, "code-facts.json"), "utf8"));
    expect(facts).toMatchObject({ skipped: "no git" });
    // Once on, no question and no flag are needed.
    const again = f.run([], { cwd: plain });
    expect(again.stdout.split("\n")[0]).toBe("MEX - notes");
    // A subfolder is not covered yet: it gets its own question.
    mkdirSync(join(plain, "sub"));
    expect(f.run([], { cwd: join(plain, "sub") }).stdout).toContain("run: mex --folder");
    const uninstall = f.run(["uninstall"], { cwd: plain });
    expect(uninstall.status, uninstall.stderr).toBe(0);
    expect(uninstall.stdout).toContain(join(plain, ".mex", "project.json"));
    expect(existsSync(join(plain, ".mex"))).toBe(false);
  });

  it("hands the folder question to an agent through `mex setup next`", () => {
    const f = fixture();
    const plain = join(f.base, "plain"); mkdirSync(plain);
    const result = f.run(["setup", "next"], { cwd: plain, env: { CLAUDECODE: "1" } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Ask the person: "Not a git repo. MEX can remember notes, rules and recipes for agents here, but can\'t learn from history, index code by git, or share. Turn on here?"');
    expect(result.stdout).toContain("On yes, run: mex --folder");
    expect(existsSync(join(f.home, "record.db"))).toBe(false);
  });

  it("never starts a paid offer for an agent or a script; it prints the command and `setup next` hands it over", () => {
    const f = fixture();
    const started = join(f.base, "offer-started");
    const script = f.run([], { env: { MEX_TEST_FAKE_OFFER: started } });
    expect(script.status, script.stderr).toBe(0);
    expect(script.stdout).toContain("Learn this repo more deeply from its history? (about $0.10 (test)). Nothing paid was started; to start it, run: mex test-fake-offer --start");
    const agent = f.run(["setup", "next"], { env: { MEX_TEST_FAKE_OFFER: started, CLAUDECODE: "1" } });
    expect(agent.stdout).toContain('Ask the person: "Learn this repo more deeply from its history?" (about $0.10 (test))');
    expect(agent.stdout).toContain("On yes, run: mex test-fake-offer --start");
    expect(existsSync(started)).toBe(false);
    const quiet = f.run(["setup", "next"], { env: { CLAUDECODE: "1" } });
    expect(quiet.stdout.trimEnd().split("\n").at(-1)).toBe("Nothing to ask; MEX is on here.");
    expect(f.status()).toBe("");
  });

  it.each(KILL_POINTS)("an interruption after %s leaves a clean state and the next run finishes", (point) => {
    const f = fixture();
    const before = readFileSync(f.exclude);
    const killed = f.run([], { env: { [KILL_AT_VARIABLE]: point } });
    expectKilled(killed);
    expect(leftovers(f)).toEqual([]);
    expect(f.status()).toBe("");
    const after = readFileSync(f.exclude);
    expect(after.equals(before) || after.toString("utf8").includes("# mex: repo-start end\n")).toBe(true);
    const next = f.run();
    expect(next.status, next.stderr).toBe(0);
    expect(next.stdout).toMatch(/^MEX - repo\r?\n/u);
    // The work a killed wait left behind is picked up and finished.
    expect(next.stdout).toMatch(/^Done in /mu);
    localState(f.root);
    expect(f.status()).toBe("");
    expect(f.run(["uninstall"]).status).toBe(0);
    expect(readFileSync(f.exclude).equals(before)).toBe(true);
  });
});

describe("cleaning up moved personal rules", () => {
  it.each(["off", "uninstall"])("mex %s removes generated files and restores the exclude file byte for byte", command => {
    const f = fixture();
    const area = join(f.root, "src/original");
    mkdirSync(area, { recursive: true });
    mkdirSync(join(f.root, ".codex"));
    writeFileSync(join(area, "model.ts"), "export const value = 1;\n");
    git(f.root, "add", "src/original/model.ts");
    git(f.root, "commit", "-qm", "Add a scoped source file.");

    const beforeRules = Buffer.from("# Own ignores\r\n*.log");
    writeFileSync(f.exclude, beforeRules);
    const options = { projectPath: f.root, home: f.home };
    openRecord(options).close();
    note({ text: "Keep generated models consistent with the schema.", scope: ["src/original/**"] }, options);
    note({ text: "Use small commits so they are easier to review." }, options);
    const run = (...args: string[]) => {
      const result = f.run(args, { env: { MEX_SETUP_BACKGROUND_AGENTS: "0" } });
      expect(result.status, result.stderr || result.stdout).toBe(0);
    };
    run("rules", "--write", "--now");
    expect(existsSync(join(area, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(f.root, "AGENTS.md"))).toBe(true);
    git(f.root, "mv", "src/original", "src/moved");
    git(f.root, "add", "-A");
    expect(git(f.root, "diff", "--cached", "--name-only").split("\n")).toEqual(["src/moved/model.ts"]);

    run(command);
    expect(existsSync(join(f.root, "src/moved/AGENTS.md"))).toBe(false);
    expect(existsSync(join(f.root, "src/moved/.gitignore"))).toBe(false);
    expect(existsSync(join(f.root, "AGENTS.md"))).toBe(false);
    expect(readFileSync(f.exclude)).toEqual(beforeRules);
  });

  it.each(["off", "uninstall"])("mex %s removes a generated ignore file, leaves an existing one, and restores exclude bytes", command => {
    const f = fixture();
    git(f.root, "config", "core.autocrlf", "false");
    const trackedIgnore = Buffer.from("# Tracked\r\n*.log");
    const looseIgnore = Buffer.from("# Loose\r\n*.tmp");
    mkdirSync(join(f.root, "src/tracked"), { recursive: true });
    mkdirSync(join(f.root, "src/loose"), { recursive: true });
    mkdirSync(join(f.root, "src/clean"), { recursive: true });
    mkdirSync(join(f.root, ".codex"));
    writeFileSync(join(f.root, "src/tracked/.gitignore"), trackedIgnore);
    writeFileSync(join(f.root, "src/loose/.gitignore"), looseIgnore);
    git(f.root, "add", "src/tracked/.gitignore");
    git(f.root, "commit", "-qm", "Track one scope ignore.");
    const beforeRules = Buffer.from("# Own ignores\r\n*.log");
    writeFileSync(f.exclude, beforeRules);
    const options = { projectPath: f.root, home: f.home };
    openRecord(options).close();
    note({ text: "Keep the tracked scope consistent.", scope: ["src/tracked/**"] }, options);
    note({ text: "Keep the loose scope consistent.", scope: ["src/loose/**"] }, options);
    note({ text: "Keep the clean scope consistent.", scope: ["src/clean/**"] }, options);
    const run = (...args: string[]) => {
      const result = f.run(args, { env: { MEX_SETUP_BACKGROUND_AGENTS: "0" } });
      expect(result.status, result.stderr || result.stdout).toBe(0);
      return result;
    };
    const wrote = run("rules", "--write", "--now");
    expect(wrote.stdout).not.toContain("needs its own Git ignore file");
    expect(wrote.stdout).not.toContain("personal rules were not written");
    for (const area of ["src/tracked", "src/loose", "src/clean"]) expect(existsSync(join(f.root, area, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(f.root, "src/clean/.gitignore"))).toBe(true);
    expect(readFileSync(join(f.root, "src/tracked/.gitignore"))).toEqual(trackedIgnore);
    expect(readFileSync(join(f.root, "src/loose/.gitignore"))).toEqual(looseIgnore);
    const exclude = readFileSync(f.exclude, "utf8");
    expect(exclude).toContain("\n/src/tracked/AGENTS.md\n");
    expect(exclude).toContain("\n/src/loose/AGENTS.md\n");
    expect(exclude).not.toContain("/src/clean/AGENTS.md");
    git(f.root, "add", "-A");
    const staged = git(f.root, "diff", "--cached", "--name-only").split("\n").filter(Boolean);
    expect(staged).not.toContain("src/tracked/AGENTS.md");
    expect(staged).not.toContain("src/loose/AGENTS.md");
    expect(staged).not.toContain("src/clean/AGENTS.md");
    expect(staged).not.toContain("src/clean/.gitignore");
    expect(staged).toContain("src/loose/.gitignore");
    expect(staged).not.toContain("src/tracked/.gitignore");

    run(command);
    for (const area of ["src/tracked", "src/loose", "src/clean"]) expect(existsSync(join(f.root, area, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(f.root, "src/clean/.gitignore"))).toBe(false);
    expect(readFileSync(join(f.root, "src/tracked/.gitignore"))).toEqual(trackedIgnore);
    expect(readFileSync(join(f.root, "src/loose/.gitignore"))).toEqual(looseIgnore);
    expect(readFileSync(f.exclude)).toEqual(beforeRules);
  });
});
