import { exec, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, expect, it } from "vitest";
import { recoveryFile, installAgents, type InstallOptions } from "../src/install/index.js";
import { HOOKS_SCHEMA_VERSION, RECORD_SCHEMA_VERSION } from "../src/record/schema.js";
import { AGENT_VARIABLES } from "../src/repo-start/caller.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = join(repoRoot, "dist", "cli.js");
const temps: string[] = [];

beforeAll(async () => {
  // Allow preserved-dist investigations without rebuilding shared CLI assets.
  if (process.env.MEX_TEST_PREBUILT === "1") {
    if (!existsSync(cliPath)) throw new Error("dist/cli.js is missing — run `npm run build` first.");
    return;
  }
  // Vitest 3's fork worker RPC has a fixed 60-second response deadline, so
  // the production build runs asynchronously instead of blocking the worker.
  await new Promise<void>((resolve, reject) => {
    exec("npm run build", {
      cwd: repoRoot,
      env: { ...process.env, NODE_ENV: "test" },
      timeout: 240_000,
      maxBuffer: 16 * 1024 * 1024,
    }, (error) => (error ? reject(error) : resolve()));
  });
  if (!existsSync(cliPath)) throw new Error("dist/cli.js is missing after `npm run build`.");
}, 245_000);

afterEach(() => {
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function write(path: string, value: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

function sidecars(home: string): string[] {
  return existsSync(home) ? readdirSync(home).filter(name => /\.db-(?:wal|shm|journal)$/u.test(name)).sort() : [];
}

function mainUserVersion(path: string): number {
  return readFileSync(path).readUInt32BE(60);
}

function settleClosedWal(path: string): void {
  expect(existsSync(path)).toBe(true);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
  const wal = `${path}-wal`;
  if (existsSync(wal)) expect(statSync(wal).size).toBe(0);
  rmSync(wal, { force: true });
  rmSync(`${path}-shm`, { force: true });
  rmSync(`${path}-journal`, { force: true });
  const header = readFileSync(path);
  expect(header.subarray(0, 16).toString("latin1")).toBe("SQLite format 3\0");
  expect(header[18]).toBe(2);
  expect(header[19]).toBe(2);
  expect(existsSync(`${path}-wal`)).toBe(false);
  expect(existsSync(`${path}-shm`)).toBe(false);
}

function writeClosedWal(path: string, version: number, seed?: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL");
    if (seed) db.exec(seed);
    db.exec(`PRAGMA user_version=${version}`);
  } finally { db.close(); }
  settleClosedWal(path);
  expect(mainUserVersion(path)).toBe(version);
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (dir: string, prefix: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      // Node's compile cache is not MEX state; keep it off the mutation snapshot.
      if (!prefix && name === "node-cache") continue;
      const path = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const info = statSync(path);
      if (info.isDirectory()) {
        out[`${rel}/`] = "dir";
        visit(path, rel);
      } else out[rel] = readFileSync(path).toString("base64");
    }
  };
  visit(root, "");
  return out;
}

function isolatedEnv(base: string, user: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [...AGENT_VARIABLES, "MEX_OFF", "MEX_BACKGROUND", "MEX_RECORD_HOME", "MEX_DEV", "DO_NOT_TRACK"]) {
    delete env[key];
  }
  const local = join(base, "local");
  const roaming = join(base, "roaming");
  const cache = join(base, "cache");
  const config = join(base, "config");
  const data = join(base, "data");
  const compile = join(base, "node-cache");
  for (const dir of [local, roaming, cache, config, data, compile, join(user, ".claude"), join(user, ".codex"), join(user, ".copilot")]) {
    mkdirSync(dir, { recursive: true });
  }
  Object.assign(env, {
    HOME: user,
    USERPROFILE: user,
    MEX_HOME: user,
    CLAUDE_CONFIG_DIR: join(user, ".claude"),
    CODEX_HOME: join(user, ".codex"),
    COPILOT_HOME: join(user, ".copilot"),
    LOCALAPPDATA: local,
    APPDATA: roaming,
    XDG_CACHE_HOME: cache,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: data,
    NODE_COMPILE_CACHE: compile,
    MEX_TELEMETRY: "0",
    MEX_INSTALL_AUTO: "0",
    MEX_OFFLINE: "1",
    MEX_SETUP_BACKGROUND_AGENTS: "0",
    NO_COLOR: "1",
  });
  expect(env.MEX_OFF).toBeUndefined();
  expect(env.MEX_BACKGROUND).toBeUndefined();
  expect(env.MEX_HOME).toBe(user);
  expect(env.HOME).toBe(user);
  expect(env.USERPROFILE).toBe(user);
  expect(env.CLAUDE_CONFIG_DIR).toBe(join(user, ".claude"));
  expect(env.CODEX_HOME).toBe(join(user, ".codex"));
  expect(env.MEX_TELEMETRY).toBe("0");
  return env;
}

function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "mex-uninstall-preflight-cli-"))); temps.push(base);
  const user = join(base, "user");
  const home = join(user, ".mex");
  const repo = join(base, "repo");
  mkdirSync(user); mkdirSync(repo);
  const entry = join(base, "cli.js"); write(entry, "// fixture cli\n");
  const fallback = join(base, "hook-fallback.cjs"); write(fallback, "// fixture fallback\n");
  const binary = join(base, "native"); write(binary, "fixture native");
  const claude = join(user, ".claude", "settings.json");
  const original = Buffer.from('{\r\n  "env": {"FIXTURE": "preserved"}, "hooks": {"Notification": [{"hooks": [{"type": "command", "command": "user-hook"}]}]}\r\n}\r\n');
  write(claude, original);
  const options: InstallOptions = {
    home, userHome: user, cwd: repo, entry, fallbackFile: fallback, nativeBinary: binary,
    selfTest: () => ({ ok: true }), available: agent => agent === "claude-code" || agent === "codex", env: {},
  };
  return { base, user, home, repo, claude, original, options, env: isolatedEnv(base, user) };
}

async function installedClosedWal() {
  const f = fixture();
  await installAgents(f.options);
  const installedClaude = readFileSync(f.claude);
  expect(installedClaude.equals(f.original)).toBe(false);
  const recovery = recoveryFile(f.home);
  expect(existsSync(recovery)).toBe(true);
  expect(JSON.parse(readFileSync(recovery, "utf8")).rows.length).toBeGreaterThan(0);
  settleClosedWal(join(f.home, "record.db"));
  expect(sidecars(f.home)).toEqual([]);
  return { ...f, installedClaude, recovery, record: join(f.home, "record.db"), hooks: join(f.home, "hooks.db") };
}

function guidance(text: string): void {
  expect(text).toContain("Current agent hooks were left intact.");
  expect(text).toContain("same or a newer compatible mex version that wrote this data");
  expect(text).toContain("mex uninstall --dry-run");
  expect(text).toContain("mex uninstall");
  expect(text).toContain("before removing the package");
}

function runUninstall(f: { repo: string; env: NodeJS.ProcessEnv }, args: string[], root: string[] = []) {
  const argv = [...root, "uninstall", ...args];
  const result = spawnSync(process.execPath, [cliPath, ...argv], {
    cwd: f.repo, env: f.env, encoding: "utf8", timeout: 30_000, windowsHide: true,
  });
  if (result.error || result.signal || result.status === null) {
    throw new Error(
      `mex ${argv.join(" ")} did not exit normally\n` +
      `error: ${result.error?.message ?? "none"}\n` +
      `signal: ${result.signal ?? "none"}\n` +
      `stderr:\n${result.stderr ?? ""}`,
    );
  }
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function expectUnchanged(f: {
  base: string; home: string; repo: string; claude: string; recovery: string; record: string; hooks: string;
}, before: { tree: Record<string, string>; repo: Record<string, string>; record: Buffer; recovery: Buffer; claude: Buffer; hooks: Buffer | null }) {
  expect(snapshotTree(f.base)).toEqual(before.tree);
  expect(snapshotTree(f.repo)).toEqual(before.repo);
  expect(readFileSync(f.record)).toEqual(before.record);
  expect(readFileSync(f.recovery)).toEqual(before.recovery);
  expect(readFileSync(f.claude)).toEqual(before.claude);
  if (before.hooks) expect(readFileSync(f.hooks)).toEqual(before.hooks);
  expect(sidecars(f.home)).toEqual([]);
  expect(existsSync(`${f.record}-wal`)).toBe(false);
  expect(existsSync(`${f.record}-shm`)).toBe(false);
  expect(existsSync(`${f.hooks}-wal`)).toBe(false);
  expect(existsSync(`${f.hooks}-shm`)).toBe(false);
  expect(existsSync(join(f.home, "telemetry-id"))).toBe(false);
  expect(existsSync(join(f.home, "config.json"))).toBe(false);
}

function capture(f: { base: string; repo: string; record: string; recovery: string; claude: string; hooks: string }) {
  return {
    tree: snapshotTree(f.base),
    repo: snapshotTree(f.repo),
    record: readFileSync(f.record),
    recovery: readFileSync(f.recovery),
    claude: readFileSync(f.claude),
    hooks: existsSync(f.hooks) ? readFileSync(f.hooks) : null,
  };
}

function refuse(f: Awaited<ReturnType<typeof installedClosedWal>>, args: string[], root: string[] = []) {
  const before = capture(f);
  const result = runUninstall(f, args, root);
  expect(result.status, result.stderr || result.stdout).not.toBe(0);
  guidance(`${result.stderr}\n${result.stdout}`);
  expect(result.stdout).not.toMatch(/"dryRun"\s*:\s*true/u);
  expectUnchanged(f, before);
}

async function newerClosedWalRecord() {
  const f = await installedClosedWal();
  writeClosedWal(f.record, RECORD_SCHEMA_VERSION + 1);
  expect(mainUserVersion(f.record)).toBe(RECORD_SCHEMA_VERSION + 1);
  expect(existsSync(f.recovery)).toBe(true);
  return f;
}

async function currentRecordFutureHooks(rewriteHooks: boolean) {
  const f = await installedClosedWal();
  writeClosedWal(f.hooks, HOOKS_SCHEMA_VERSION + 1, "CREATE TABLE preserved(id TEXT PRIMARY KEY); INSERT INTO preserved VALUES('keep-me');");
  settleClosedWal(f.record);
  if (rewriteHooks) {
    writeFileSync(f.claude, f.original);
    expect(readFileSync(f.claude)).toEqual(f.original);
    expect(readFileSync(f.claude).equals(f.installedClaude)).toBe(false);
  }
  expect(sidecars(f.home)).toEqual([]);
  expect(mainUserVersion(f.record)).toBe(RECORD_SCHEMA_VERSION);
  expect(mainUserVersion(f.hooks)).toBe(HOOKS_SCHEMA_VERSION + 1);
  return f;
}

it("refuses uninstall --dry-run --json for a newer closed WAL record and creates no sidecars", async () => {
  const f = await newerClosedWalRecord();
  refuse(f, ["--dry-run", "--json"]);
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
}, 60_000);

it("refuses root --port 3000 uninstall --dry-run --json for a newer closed WAL record and creates no sidecars", async () => {
  const f = await newerClosedWalRecord();
  refuse(f, ["--dry-run", "--json"], ["--port", "3000"]);
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
}, 60_000);

it("refuses actual uninstall for a newer closed WAL record and leaves recovery and agent paths unchanged", async () => {
  const f = await newerClosedWalRecord();
  refuse(f, []);
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
  expect(JSON.parse(readFileSync(f.claude, "utf8")).hooks.Notification[0].hooks[0].command).toBe("user-hook");
}, 60_000);

it("refuses uninstall --dry-run --json for a current record beside a future closed WAL hooks store", async () => {
  const f = await currentRecordFutureHooks(false);
  const hooks = readFileSync(f.hooks);
  refuse(f, ["--dry-run", "--json"]);
  expect(readFileSync(f.hooks)).toEqual(hooks);
  expect(mainUserVersion(f.hooks)).toBe(HOOKS_SCHEMA_VERSION + 1);
}, 60_000);

it("refuses actual uninstall when rewritten hooks would be restored without observe-only", async () => {
  const f = await currentRecordFutureHooks(true);
  const rewritten = readFileSync(f.claude);
  refuse(f, ["--json"]);
  expect(readFileSync(f.claude)).toEqual(rewritten);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(readFileSync(f.claude).equals(f.installedClaude)).toBe(false);
  expect(mainUserVersion(f.record)).toBe(RECORD_SCHEMA_VERSION);
  expect(mainUserVersion(f.hooks)).toBe(HOOKS_SCHEMA_VERSION + 1);
}, 60_000);
