import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openRecord, openRecordReadOnly } from "../src/record/index.js";
import { getSetting, getUi, setSetting } from "../src/settings/index.js";

let base: string, home: string, first: string, second: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "mex-dashboard-settings-"));
  home = join(base, ".mex");
  first = join(base, "first");
  second = join(base, "second");
  mkdirSync(first);
  mkdirSync(second);
});

it("accepts the four monthly limits as a computer-wide percentage", () => {
  expect(config(first, "get", "model.capPercent").stdout.trim()).toBe("3");
  for (const value of ["1", "3", "5", "10"]) {
    const saved = config(first, "set", "model.capPercent", value);
    expect(saved.status, saved.stderr).toBe(0);
    expect(getSetting("model.capPercent", { home })).toBe(Number(value));
  }
  const invalid = config(first, "set", "model.capPercent", "4");
  expect(invalid.status).toBe(1);
  expect(invalid.stderr.trim()).toBe("Choose 1, 3, 5 or 10 percent.");
  expect(config(first, "set", "model.capPercent", "1", "--project").stderr).toContain("whole computer");
  expect(config(second, "get", "model.capPercent").stdout.trim()).toBe("10");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function config(cwd: string, ...args: string[]) {
  return mex(cwd, "config", ...args);
}

function mex(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
    cwd, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, MEX_HOME: base, MEX_BACKGROUND: "0", MEX_TELEMETRY: "0", MEX_INSTALL_AUTO: "0", MEX_OFFLINE: "1",
      CLAUDE_CONFIG_DIR: join(base, "claude"), CODEX_HOME: join(base, "codex") },
  });
}

it("shares the machine hint lifetime with the existing hints refresh command", () => {
  const key = "knowledge.hint_expiry_months";
  expect(config(first, "get", key).stdout.trim()).toBe("6");
  for (const invalid of ["0", "121", "1.5", "forever"]) {
    const result = config(first, "set", key, invalid);
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe("Choose a whole number between 1 and 120 months.");
  }
  expect(config(first, "set", key, "1", "--project").stderr).toContain("whole computer");
  expect(config(first, "set", key, "1").status).toBe(0);
  expect(getSetting(key, { home })).toBe(1);
  expect(config(second, "get", key).stdout.trim()).toBe("1");
  const invalidRefresh = mex(first, "hints", "refresh", "--expiry-months", "forever", "--json");
  expect(invalidRefresh.status).toBe(1);
  expect(JSON.parse(invalidRefresh.stdout)).toMatchObject({
    error: { code: "INVALID_SETTING", message: "Choose a whole number between 1 and 120 months." },
  });
  const refresh = mex(first, "hints", "refresh", "--expiry-months", "120");
  expect(refresh.status, refresh.stderr).toBe(0);
  expect(config(second, "get", key).stdout.trim()).toBe("120");
});

it("sets weekly refresh only for the registered repository", () => {
  const setup = openRecord({ home, projectPath: first });
  const project = setup.checkout(first)!.project_id;
  setup.close();
  expect(config(first, "get", "learning.weekly", "--project").stdout.trim()).toBe("on");
  expect(config(first, "set", "learning.weekly", "off").stderr).toContain("use --project");
  expect(config(first, "set", "learning.weekly", "maybe", "--project").stderr.trim()).toBe("Choose on or off.");
  expect(config(second, "set", "learning.weekly", "off", "--project").stderr).toContain("Run mex in this repository");
  const saved = config(first, "set", "learning.weekly", "off", "--project");
  expect(saved.status, saved.stderr).toBe(0);
  const other = openRecord({ home, projectPath: second });
  try {
    expect(other.setting(project, "learning.weekly")).toBe("off");
    expect(other.setting("global", "learning.weekly")).toBeUndefined();
    expect(getSetting("learning.weekly", { home, projectPath: first })).toBe("off");
    expect(config(second, "get", "learning.weekly", "--project").stdout.trim()).toBe("on");
    setSetting("learning.weekly", "on", { home, projectPath: first });
    expect(config(first, "get", "learning.weekly", "--project").stdout.trim()).toBe("on");
  } finally { other.close(); }
});

it("shares weekly refresh across linked worktrees of the same repository", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
  git(first, "init", "-q");
  git(first, "-c", "user.email=fixture@example.test", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", "Initial commit");
  git(first, "worktree", "add", "--detach", second);
  for (const projectPath of [first, second]) openRecord({ home, projectPath }).close();

  setSetting("learning.weekly", "off", { home, projectPath: first });
  expect(config(second, "get", "learning.weekly", "--project").stdout.trim()).toBe("off");
  const saved = config(second, "set", "learning.weekly", "on", "--project");
  expect(saved.status, saved.stderr).toBe(0);
  expect(getSetting("learning.weekly", { home, projectPath: first })).toBe("on");
});

it("makes CLI and dashboard writes visible to a live reader without replacing other settings", () => {
  setSetting("ui", "terminal", { home });
  const reader = openRecordReadOnly({ home })!;
  const version = () => reader.get<{ data_version: number }>("PRAGMA data_version")!.data_version;
  try {
    const before = version();
    const saved = config(first, "set", "model.capPercent", "5");
    expect(saved.status, saved.stderr).toBe(0);
    const afterCli = version();
    expect(afterCli).not.toBe(before);
    expect(reader.setting("global", "model.capPercent")).toBe("5");

    expect(setSetting("knowledge.hint_expiry_months", 12, { home })).toBe(12);
    expect(version()).not.toBe(afterCli);
    expect(config(second, "get", "knowledge.hint_expiry_months").stdout.trim()).toBe("12");
    expect(reader.setting("global", "ui")).toBe("terminal");
    expect(reader.setting("global", "model.capPercent")).toBe("5");
  } finally { reader.close(); }
});

it("changes the machine's existing background work switch", () => {
  expect(config(first, "get", "background.enabled").stdout.trim()).toBe("on");
  expect(config(first, "set", "background.enabled", "maybe").stderr.trim()).toBe("Choose on or off.");
  expect(config(first, "set", "background.enabled", "off", "--project").stderr).toContain("whole computer");
  expect(config(first, "set", "background.enabled", "off").status).toBe(0);
  const reader = openRecordReadOnly({ home })!;
  try {
    expect(reader.setting("background", "enabled")).toBe("false");
    expect(reader.setting("global", "background.enabled")).toBeUndefined();
    expect(getSetting("background.enabled", { home })).toBe("off");
    setSetting("background.enabled", "on", { home });
    expect(reader.setting("background", "enabled")).toBe("true");
    expect(config(second, "get", "background.enabled").stdout.trim()).toBe("on");
  } finally { reader.close(); }
});

it("shares the UI preference across the CLI, the launch getter and all repositories", () => {
  // The dashboard is the default until the person picks the terminal.
  expect(getUi({ home })).toBe("browser");
  expect(config(first, "get", "ui").stdout.trim()).toBe("browser");
  expect(existsSync(home)).toBe(false);
  const invalid = config(first, "set", "ui", "desktop");
  expect(invalid.status).toBe(1);
  expect(invalid.stderr.trim()).toBe("Choose browser or terminal.");
  expect(openRecordReadOnly({ home })).toBeUndefined();
  expect(config(first, "set", "ui", "terminal", "--project").stderr).toContain("whole computer");

  const saved = config(first, "set", "ui", "terminal");
  expect(saved.status, saved.stderr).toBe(0);
  expect(getUi({ home })).toBe("terminal");
  expect(config(second, "get", "ui").stdout.trim()).toBe("terminal");
  const writer = openRecord({ home });
  try {
    writer.db.prepare("INSERT INTO settings VALUES('global','unrelated','keep')").run();
    expect(writer.setting("global", "ui")).toBe("terminal");
    setSetting("ui", "browser", { home });
    expect(writer.setting("global", "unrelated")).toBe("keep");
  } finally { writer.close(); }
  expect(config(first, "get", "ui").stdout.trim()).toBe("browser");
});

it("keeps both terminal setup flags to one invocation", () => {
  expect(config(first, "set", "ui", "browser").status).toBe(0);
  const once = mex(first, "setup", "--terminal", "--folder", "--no-wait");
  expect(once.status, once.stderr).toBe(0);
  expect(once.stdout).toContain("MEX - first");
  expect(getUi({ home })).toBe("browser");

  const bare = mex(second, "--terminal", "--folder", "--no-wait");
  expect(bare.status, bare.stderr).toBe(0);
  expect(bare.stdout).toContain("MEX - second");
  expect(getUi({ home })).toBe("browser");
});
