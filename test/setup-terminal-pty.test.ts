import { execFile, execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { CI_VARIABLES } from "../src/repo-start/caller.js";

const repo = fileURLToPath(new URL("..", import.meta.url));
const cli = join(repo, "dist/cli.js");
const harness = join(repo, "test/helpers/setup-pty.py");
const python = process.platform === "win32" ? undefined : spawnSync("python3", ["-c", "import pty, termios, sys; print(sys.executable)"], { encoding: "utf8", timeout: 3000 });
const pythonPath = python?.status === 0 ? python.stdout.trim() : undefined;
const skipReason = process.platform === "win32" ? "requires a POSIX PTY; Windows runs setup-terminal-conpty" : !pythonPath ? "requires Python 3 with pty/termios" : undefined;
const fixtures: Fixture[] = [];

interface Fixture { root: string; project: string; record: string; env: NodeJS.ProcessEnv; cli?: string; workerRecord?: string }
interface Action { expect?: string; regex?: boolean; missing?: string[]; quietMs?: number; input?: string; signal?: string; probe?: boolean }
interface Result { exitCode: number; output: string; raw: string; error: string | null; events: { match?: string; quietOutput?: string; connected?: boolean }[] }
interface AgentRecord { pid: number; agent: string; stdinTTY: boolean; stdoutTTY: boolean; stderrTTY: boolean; canonical: boolean; echo: boolean; input?: string; argv: string[]; promptExists: boolean }

beforeAll(() => {
  if (!skipReason && !existsSync(cli)) throw new Error("Build dist/cli.js with npm run build before running the terminal PTY acceptance tests.");
});
afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    if (existsSync(fixture.record)) {
      const record = agentRecord(fixture);
      // Only a failed acceptance can leave its fake agent behind.
      if (isAlive(record.pid)) { try { process.kill(record.pid, "SIGKILL"); } catch {} }
    }
    if (fixture.workerRecord && existsSync(fixture.workerRecord)) {
      const record = JSON.parse(readFileSync(fixture.workerRecord, "utf8")) as { pid: number };
      if (isAlive(record.pid)) { try { process.kill(record.pid, "SIGKILL"); } catch {} }
    }
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

describe.skipIf(Boolean(skipReason))(`built terminal setup acceptance${skipReason ? ` (${skipReason})` : ""}`, { timeout: 35_000 }, () => {
  it.each([
    { entry: "bare mex", command: [] as string[] },
    { entry: "mex setup", command: ["setup"] },
  ])("$entry with the terminal chosen draws the rich first screen at 80x24 and adds nothing to git", async ({ command }) => {
    const f = fixture("incomplete");
    Object.assign(f.env, { MEX_HOME: f.root, HOME: f.root, MEX_INSTALL_AUTO: "0", MEX_BACKGROUND: "0", MEX_OFFLINE: "1" });
    chooseTerminal(f);
    delete f.env.CLAUDECODE; delete f.env.CODEX_THREAD_ID;
    execFileSync("git", ["-c", "init.templateDir=", "init", "--quiet"], { cwd: f.project, stdio: "pipe", env: f.env });
    const result = await terminal(f, [], { columns: 80, rows: 24, command });
    expect(result.exitCode, result.output).toBe(0);
    // The rich screen: steps settle into an aligned list, and the mascot sums up the run at the end.
    // The header names only the repository; git status below proves nothing was added to git.
    expect(result.output).toMatch(/MEX\s+project\n/u);
    expect(result.output).toMatch(/✓ Your code\s+\d+ files? indexed/u);
    expect(result.output).toMatch(/✓ Git history\s+no commits yet/u);
    expect(result.output).toMatch(/Read project in \d+\.\d s\./u);
    expect(result.output).toMatch(/To undo: mex off turns MEX off in this repo · mex uninstall removes MEX from\s+this computer\./u);
    expect(result.raw).toMatch(/\x1b\[/u);
    expect(result.output).not.toContain("Choose your AI tools");
    expect(spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: f.project, encoding: "utf8" }).stdout).toBe("");
  });

  it.each([
    { answer: "y", on: true },
    { answer: "n", on: false },
  ])("a person in a folder without git is asked sheet 59's question once; answering $answer", async ({ answer, on }) => {
    const f = fixture("incomplete");
    Object.assign(f.env, { MEX_HOME: f.root, HOME: f.root, MEX_INSTALL_AUTO: "0", MEX_BACKGROUND: "0", MEX_OFFLINE: "1" });
    chooseTerminal(f);
    delete f.env.CLAUDECODE; delete f.env.CODEX_THREAD_ID;
    const result = await terminal(f, [{ expect: "Turn on here? [y/n]", input: `${answer}\r` }], { columns: 100, rows: 30, command: [], unset: ["CLAUDECODE", "CODEX_THREAD_ID"] });
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain("Not a git repo. MEX can remember notes, rules and recipes for agents here,");
    expect(result.output.split("Turn on here? [y/n]").length).toBe(2);
    if (on) {
      expect(result.output).toMatch(/MEX\s+project\n/u);
      expect(existsSync(join(f.project, ".mex", "project.json"))).toBe(true);
    } else {
      expect(result.output).toContain("MEX stays off here.");
      expect(readdirSync(f.project)).toEqual([]);
    }
  });

  it.each([
    { answer: "y", started: true },
    { answer: "n", started: false },
  ])("a person is asked the paid offer and only yes starts it ($answer)", async ({ answer, started }) => {
    const f = fixture("incomplete");
    const marker = join(f.root, "offer-started");
    Object.assign(f.env, { MEX_HOME: f.root, HOME: f.root, MEX_INSTALL_AUTO: "0", MEX_BACKGROUND: "0", MEX_OFFLINE: "1", MEX_TEST_FAKE_OFFER: marker });
    chooseTerminal(f);
    delete f.env.CLAUDECODE; delete f.env.CODEX_THREAD_ID;
    execFileSync("git", ["-c", "init.templateDir=", "init", "--quiet"], { cwd: f.project, stdio: "pipe", env: f.env });
    const result = await terminal(f, [{ expect: "Learn this repo more deeply from its history? about $0.10 (test). [y/n]", input: `${answer}\r` }], { columns: 100, rows: 30, command: [], unset: ["CLAUDECODE", "CODEX_THREAD_ID"] });
    expect(result.exitCode, result.output).toBe(0);
    expect(existsSync(marker)).toBe(started);
    expect(result.output).toContain(started ? "Started the test offer." : "Not started. `mex test-fake-offer --start` starts it later.");
  });
});

/** The dashboard is the default; these cases cover a person who chose the terminal. */
function chooseTerminal(f: Fixture): void {
  execFileSync(process.execPath, [cli, "config", "set", "ui", "terminal"], { cwd: f.root, env: f.env, stdio: "pipe" });
}

function fixture(mode: "incomplete" | "failed" | "complete" | "hold"): Fixture {
  const root = mkdtempSync(join(tmpdir(), "mex-setup-pty-"));
  const project = join(root, "project");
  const bin = join(root, "bin");
  const record = join(root, "agent.json");
  mkdirSync(project); mkdirSync(bin);
  // Both launchable agents are fake, including when a selection regression
  // chooses Claude instead of the highlighted Codex integration.
  for (const command of ["codex", "claude"]) {
    const executable = join(bin, command);
    writeFileSync(executable, `#!${pythonPath}\n${FAKE_AGENT}`);
    chmodSync(executable, 0o755);
  }
  // A --no-open regression must never launch the developer's actual browser.
  for (const command of ["open", "xdg-open"]) {
    const launcher = join(bin, command);
    writeFileSync(launcher, `#!${pythonPath}\nimport os, pathlib\npathlib.Path(os.environ["MEX_PTY_BROWSER_RECORD"]).write_text("unexpected browser launch")\n`);
    chmodSync(launcher, 0o755);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: [bin, dirname(process.execPath), process.env.PATH].join(":"), TERM: "xterm-256color", MEX_TELEMETRY: "0", DO_NOT_TRACK: "1", MEX_PTY_FAKE_MODE: mode, MEX_PTY_RECORD: record, MEX_PTY_BROWSER_RECORD: join(root, "browser-open") };
  // The harness applies this env after unsetEnv, so a CI variable left here would come back:
  // on GitHub's runners GITHUB_ACTIONS made the person at this terminal look like a script.
  for (const name of CI_VARIABLES) delete env[name];
  delete env.NO_COLOR; delete env.FORCE_COLOR;
  const f = { root, project, record, env };
  fixtures.push(f);
  return f;
}

function terminal(f: Fixture, actions: Action[], options: { columns?: number; rows?: number; command: string[]; unset?: string[] }): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = execFile(pythonPath!, [harness], { encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) { reject(new Error(`PTY harness failed: ${error.message}\n${stderr}\n${stdout.slice(-4000)}`)); return; }
      try {
        const result = JSON.parse(stdout) as Result;
        if (result.error) throw new Error(`${result.error} (CLI exit ${result.exitCode})\nCompleted actions: ${JSON.stringify(result.events)}\n${result.output.slice(-4000)}`);
        resolve(result);
      } catch (error) { reject(error); }
    });
    child.stdin!.end(JSON.stringify({ command: [process.execPath, f.cli ?? cli, ...options.command], cwd: f.project, env: f.env, unsetEnv: [...CI_VARIABLES, "NO_COLOR", "FORCE_COLOR", ...(options.unset ?? [])], columns: options.columns ?? 140, rows: options.rows ?? 40, actions, timeoutMs: 25_000 }));
  });
}

function agentRecord(f: Fixture): AgentRecord { return JSON.parse(readFileSync(f.record, "utf8")); }
function isAlive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }
const FAKE_AGENT = String.raw`
import json, os, pathlib, re, signal, sys, termios

target = pathlib.Path(os.environ["MEX_PTY_RECORD"])
mode = os.environ["MEX_PTY_FAKE_MODE"]
flags = termios.tcgetattr(0)[3]
pointer = re.search(r"\x60([^\x60]+prompt\.md)\x60", " ".join(sys.argv[1:]))
record = {
    "pid": os.getpid(), "agent": pathlib.Path(sys.argv[0]).name, "argv": sys.argv[1:],
    "stdinTTY": os.isatty(0), "stdoutTTY": os.isatty(1), "stderrTTY": os.isatty(2),
    "canonical": bool(flags & termios.ICANON), "echo": bool(flags & termios.ECHO),
    "promptExists": bool(pointer and pathlib.Path(pointer.group(1)).is_file()),
}
target.write_text(json.dumps(record))
print("MEX_PTY_CHILD_READY", flush=True)
if mode == "hold":
    signal.pause()
else:
    record["input"] = sys.stdin.readline().rstrip("\r\n")
    target.write_text(json.dumps(record))
    if mode == "complete":
        for path in pathlib.Path(".mex").rglob("*.md"):
            content = path.read_text().replace("[Project Name]", "PTY fixture").replace("[Agent / Workspace Name]", "PTY fixture").replace("[YYYY-MM-DD]", "2026-01-01")
            slot = __import__("re").search(r"^## (?:What This Is|Current (?:Project|Operational) State)[^\n]*\n", content, __import__("re").M)
            at = slot.end() if slot else len(content)
            path.write_text(content[:at] + "\nAuthored project guidance from source inspection.\n" + content[at:])
    print("MEX_PTY_CHILD_DONE", flush=True)
    sys.exit(7 if mode == "failed" else 0)
`;
