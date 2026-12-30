import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { findConfig, ensureScaffoldIdentity, getScaffoldIdentity, saveScaffoldIdentity } from "../src/config.js";

// Simulates a read failure on an otherwise replaceable config.json. Inactive unless a test sets it.
// With `once` set, only the next read fails.
const readFailure = vi.hoisted(() => ({ path: "", code: "", once: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((path: Parameters<typeof actual.readFileSync>[0], opts?: Parameters<typeof actual.readFileSync>[1]) => {
      if (readFailure.path && String(path) === readFailure.path) {
        if (readFailure.once) readFailure.path = "";
        throw Object.assign(new Error(`${readFailure.code}: simulated read failure`), { code: readFailure.code });
      }
      return actual.readFileSync(path, opts as never);
    }) as typeof actual.readFileSync,
  };
});

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "mex-config-"));
});

afterEach(() => {
  readFailure.path = "";
  readFailure.code = "";
  readFailure.once = false;
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("findConfig", () => {
  it("throws when you run it from inside the .mex/ folder", () => {
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    expect(() => findConfig(mexPath)).toThrow("You're inside the .mex/ directory");
  });

  it("throws when no git repository is found", () => {
    expect(() => findConfig(tmpDir)).toThrow("No git repository found");
  });

  it("throws when scaffold directory exists but looks incomplete", () => {
    mkdirSync(join(tmpDir, ".git"));
    mkdirSync(join(tmpDir, ".mex"));
    expect(() => findConfig(tmpDir)).toThrow(
      "Scaffold directory exists but looks incomplete. Restore .mex/ROUTER.md to check a 0.8 scaffold, or run mex upgrade to import it.",
    );
  });

  it("throws when no .mex/ scaffold found at all", () => {
    mkdirSync(join(tmpDir, ".git"));
    expect(() => findConfig(tmpDir)).toThrow("No .mex/ scaffold found. Run mex to turn MEX on here; mex doctor shows its state.");
  });

  it("works without .git if a complete scaffold exists", () => {
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    
    const config = findConfig(tmpDir);
    expect(config.projectRoot).toBe(tmpDir);
    expect(config.scaffoldRoot).toBe(mexPath);
  });

  it("does not treat the removed root context/ layout as a scaffold", () => {
    mkdirSync(join(tmpDir, ".git"));
    mkdirSync(join(tmpDir, "context"));
    expect(() => findConfig(tmpDir)).toThrow("No .mex/ scaffold found");
  });

  it("uses .mex/ even when an unrelated context/ directory exists", () => {
    mkdirSync(join(tmpDir, ".git"));
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    mkdirSync(join(tmpDir, "context"));
    const config = findConfig(tmpDir);
    expect(config.scaffoldRoot).toBe(mexPath);
  });

  it("returns empty aiTools when no config.json exists", () => {
    mkdirSync(join(tmpDir, ".git"));
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    const config = findConfig(tmpDir);
    expect(config.aiTools).toEqual([]);
  });

  it("loads aiTools from config.json when present", () => {
    mkdirSync(join(tmpDir, ".git"));
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    writeFileSync(join(mexPath, "config.json"), JSON.stringify({ aiTools: ["opencode", "claude"] }));
    const config = findConfig(tmpDir);
    expect(config.aiTools).toEqual(["opencode", "claude"]);
  });

  it("drops unknown configured tool names and keeps the valid selection", () => {
    mkdirSync(join(tmpDir, ".git"));
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    writeFileSync(join(mexPath, "config.json"), JSON.stringify({ aiTools: ["claude", "not-a-tool", 7, "codex"] }));
    const config = findConfig(tmpDir);
    expect(config.aiTools).toEqual(["claude", "codex"]);
  });

  it("treats an explicit empty aiTools list as no configured tools", () => {
    mkdirSync(join(tmpDir, ".git"));
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    writeFileSync(join(mexPath, "config.json"), JSON.stringify({ aiTools: [] }));
    const config = findConfig(tmpDir);
    expect(config.aiTools).toEqual([]);
  });
});

describe("findConfig — stalenessThresholds", () => {
  function setupScaffold(staleness: unknown): void {
    mkdirSync(join(tmpDir, ".git"));
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    writeFileSync(join(mexPath, "config.json"), JSON.stringify({ staleness }));
  }

  it("loads full thresholds from config.json", () => {
    setupScaffold({ warnDays: 14, errorDays: 60, warnCommits: 25, errorCommits: 100 });
    const config = findConfig(tmpDir);
    expect(config.stalenessThresholds).toEqual({
      warnDays: 14,
      errorDays: 60,
      warnCommits: 25,
      errorCommits: 100,
    });
  });

  it("fills missing fields from the checker defaults", () => {
    setupScaffold({ warnDays: 14 });
    const config = findConfig(tmpDir);
    expect(config.stalenessThresholds).toEqual({
      warnDays: 14,
      errorDays: 90,
      warnCommits: 50,
      errorCommits: 200,
    });
  });

  it("warns and falls back to defaults when warn exceeds error", () => {
    setupScaffold({ warnDays: 90, errorDays: 30 });
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (msg: string) => {
      warnings.push(msg);
    };
    try {
      const config = findConfig(tmpDir);
      expect(config.stalenessThresholds).toEqual({
        warnDays: 30,
        errorDays: 90,
        warnCommits: 50,
        errorCommits: 200,
      });
      expect(warnings.some((w) => w.includes("invert warn/error"))).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("warns when commit invariant is violated too", () => {
    setupScaffold({ warnCommits: 500, errorCommits: 100 });
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (msg: string) => {
      warnings.push(msg);
    };
    try {
      const config = findConfig(tmpDir);
      expect(config.stalenessThresholds).toEqual({
        warnDays: 30,
        errorDays: 90,
        warnCommits: 50,
        errorCommits: 200,
      });
      expect(warnings).toHaveLength(1);
    } finally {
      console.warn = originalWarn;
    }
  });
});

describe("findConfig — watch and heartbeat config", () => {
  function setupConfig(config: unknown): void {
    mkdirSync(join(tmpDir, ".git"));
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    writeFileSync(join(mexPath, "config.json"), JSON.stringify(config));
  }

  it("loads watch interval from config.json", () => {
    setupConfig({ watch: { intervalMinutes: 45 } });
    const config = findConfig(tmpDir);
    expect(config.watch).toEqual({ intervalMinutes: 45 });
  });

  it("loads heartbeat thresholds from config.json", () => {
    setupConfig({ heartbeat: { staleDays: 5, memoryCleanupDays: 8, dailyMemoryRetentionDays: 21 } });
    const config = findConfig(tmpDir);
    expect(config.heartbeat).toEqual({
      staleDays: 5,
      memoryCleanupDays: 8,
      dailyMemoryRetentionDays: 21,
    });
  });

  it("accepts zero for day-based heartbeat thresholds but rejects negatives (#42)", () => {
    setupConfig({ heartbeat: { staleDays: 0, memoryCleanupDays: 0, dailyMemoryRetentionDays: -3 } });
    const config = findConfig(tmpDir);
    expect(config.heartbeat).toEqual({ staleDays: 0, memoryCleanupDays: 0 });
  });

  it("ignores negative watch and heartbeat values", () => {
    setupConfig({ watch: { intervalMinutes: 0 }, heartbeat: { staleDays: -1 } });
    const config = findConfig(tmpDir);
    expect(config.watch).toBeUndefined();
    expect(config.heartbeat).toBeUndefined();
  });
});

describe("scaffold identity", () => {
  function makeMex(): string {
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath, { recursive: true });
    return mexPath;
  }

  it("mints a v4 scaffold_id, names it after the project dir, and persists it", () => {
    const mexPath = makeMex();
    const id = ensureScaffoldIdentity(mexPath, tmpDir);

    expect(id.scaffold_id).toMatch(UUID_V4);
    expect(id.scaffold_name).toBe(basename(tmpDir));
    expect(id.origin).toBeNull();
    expect(id.upstream).toBeNull();

    const raw = JSON.parse(readFileSync(join(mexPath, "config.json"), "utf-8"));
    expect(raw.scaffold_id).toBe(id.scaffold_id);
    expect(raw.scaffold_name).toBe(id.scaffold_name);
    expect(raw.origin).toBeNull();
    expect(raw.upstream).toBeNull();
  });

  it("is idempotent — never regenerates an existing id", () => {
    const mexPath = makeMex();
    const first = ensureScaffoldIdentity(mexPath, tmpDir);
    const second = ensureScaffoldIdentity(mexPath, tmpDir);
    expect(second.scaffold_id).toBe(first.scaffold_id);
  });

  it("preserves existing config keys when minting identity", () => {
    const mexPath = makeMex();
    writeFileSync(join(mexPath, "config.json"), JSON.stringify({ aiTools: ["claude"], someOther: true }));
    ensureScaffoldIdentity(mexPath, tmpDir);
    const raw = JSON.parse(readFileSync(join(mexPath, "config.json"), "utf-8"));
    expect(raw.aiTools).toEqual(["claude"]);
    expect(raw.someOther).toBe(true);
    expect(raw.scaffold_id).toMatch(UUID_V4);
  });

  it("mints distinct ids for distinct scaffolds (id is random, not path-derived)", () => {
    const a = join(tmpDir, "a", ".mex");
    const b = join(tmpDir, "b", ".mex");
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    const idA = ensureScaffoldIdentity(a, join(tmpDir, "a"));
    const idB = ensureScaffoldIdentity(b, join(tmpDir, "b"));
    expect(idA.scaffold_id).not.toBe(idB.scaffold_id);
  });

  it("swallows a write failure and still returns an identity", () => {
    // Put a file where a directory needs to be so the config write throws.
    const blocker = join(tmpDir, "blocker");
    writeFileSync(blocker, "not a directory");
    const scaffoldRoot = join(blocker, ".mex");
    const id = ensureScaffoldIdentity(scaffoldRoot, tmpDir);
    expect(id.scaffold_id).toMatch(UUID_V4);
    expect(existsSync(join(scaffoldRoot, "config.json"))).toBe(false);
  });

  it("findConfig surfaces an existing identity without minting", () => {
    mkdirSync(join(tmpDir, ".git"));
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    writeFileSync(join(mexPath, "config.json"), JSON.stringify({
      scaffold_id: "11111111-1111-4111-8111-111111111111",
      scaffold_name: "demo",
      origin: null,
      upstream: null,
    }));
    const config = findConfig(tmpDir);
    expect(config.identity).toEqual({
      scaffold_id: "11111111-1111-4111-8111-111111111111",
      scaffold_name: "demo",
      origin: null,
      upstream: null,
    });
  });

  it("findConfig stays a pure read — does not write config.json", () => {
    mkdirSync(join(tmpDir, ".git"));
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    const config = findConfig(tmpDir);
    expect(config.identity).toBeUndefined();
    expect(existsSync(join(mexPath, "config.json"))).toBe(false);
  });

  it("getScaffoldIdentity migrates a scaffold missing scaffold_id", () => {
    mkdirSync(join(tmpDir, ".git"));
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    writeFileSync(join(mexPath, "config.json"), JSON.stringify({ aiTools: ["claude"] }));

    const config = findConfig(tmpDir);
    expect(config.identity).toBeUndefined(); // not minted by the read

    const id = getScaffoldIdentity(config);
    expect(id.scaffold_id).toMatch(UUID_V4);
    expect(config.identity).toEqual(id); // accessor backfills the in-memory config

    const raw = JSON.parse(readFileSync(join(mexPath, "config.json"), "utf-8"));
    expect(raw.scaffold_id).toBe(id.scaffold_id);
    expect(raw.aiTools).toEqual(["claude"]); // existing keys untouched
  });

  it("backfills an empty scaffold_name without regenerating the id", () => {
    mkdirSync(join(tmpDir, ".git"));
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    // scaffold_id present but no scaffold_name (e.g. hand-edited / partial write)
    writeFileSync(join(mexPath, "config.json"), JSON.stringify({ scaffold_id: "keep-this-id" }));

    const id = getScaffoldIdentity(findConfig(tmpDir));
    expect(id.scaffold_id).toBe("keep-this-id"); // id preserved, never regenerated
    expect(id.scaffold_name).toBe(basename(tmpDir)); // name backfilled to the default

    const raw = JSON.parse(readFileSync(join(mexPath, "config.json"), "utf-8"));
    expect(raw.scaffold_id).toBe("keep-this-id");
    expect(raw.scaffold_name).toBe(basename(tmpDir));
  });
});

describe("identity writes — atomic config publish", () => {
  it("creates config.json when minting identity", () => {
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath, { recursive: true });
    const id = ensureScaffoldIdentity(mexPath, tmpDir);
    const raw = JSON.parse(readFileSync(join(mexPath, "config.json"), "utf-8"));
    expect(raw.scaffold_id).toBe(id.scaffold_id);
  });

  it("preserves existing config keys and configured tools when minting", () => {
    mkdirSync(join(tmpDir, ".git"));
    const mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath, { recursive: true });
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    writeFileSync(join(mexPath, "config.json"), JSON.stringify({ someOther: true, aiTools: ["codex"] }));
    const id = getScaffoldIdentity(findConfig(tmpDir));
    const raw = JSON.parse(readFileSync(join(mexPath, "config.json"), "utf-8"));
    expect(raw.scaffold_id).toBe(id.scaffold_id);
    expect(raw.aiTools).toEqual(["codex"]);
    expect(raw.someOther).toBe(true);
    expect(findConfig(tmpDir).aiTools).toEqual(["codex"]);
  });

  it("publishes atomically without following a config symlink", () => {
    const mexPath = join(tmpDir, ".mex");
    const outside = join(tmpDir, "outside.json");
    mkdirSync(mexPath, { recursive: true });
    writeFileSync(outside, JSON.stringify({ outside: true, aiTools: ["claude"] }));
    symlinkSync(outside, join(mexPath, "config.json"), "file");

    const id = ensureScaffoldIdentity(mexPath, tmpDir);

    expect(readFileSync(outside, "utf8")).toBe(JSON.stringify({ outside: true, aiTools: ["claude"] }));
    expect(lstatSync(join(mexPath, "config.json")).isSymbolicLink()).toBe(false);
    const raw = JSON.parse(readFileSync(join(mexPath, "config.json"), "utf8"));
    expect(raw.outside).toBe(true);
    expect(raw.aiTools).toEqual(["claude"]);
    expect(raw.scaffold_id).toBe(id.scaffold_id);
    expect(readdirSync(mexPath).filter((name) => name.includes("mex-stage"))).toEqual([]);
  });
});

describe("identity writes — existing config is never clobbered", () => {
  const identity = { scaffold_id: "saved-id", scaffold_name: "demo", origin: null, upstream: null };
  let mexPath: string;
  let configPath: string;

  beforeEach(() => {
    mexPath = join(tmpDir, ".mex");
    mkdirSync(mexPath);
    configPath = join(mexPath, "config.json");
  });

  const withInvalidUtf8 = (prefix: string) =>
    Buffer.concat([Buffer.from(prefix), Buffer.from([0xff, 0xfe]), Buffer.from('"}\n')]);

  const refused: Array<[string, Buffer]> = [
    ["malformed JSON", Buffer.from('{ "aiTools": ["claude"],\r\n')],
    ["trailing content", Buffer.from('{"aiTools":["claude"]}\ntrailing')],
    ["an empty file", Buffer.alloc(0)],
    ["whitespace only", Buffer.from(" \n")],
    ["a UTF-8 BOM", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"scaffold_id":"keep-this-id"}')])],
    ["invalid UTF-8 inside a JSON string", withInvalidUtf8('{"note":"')],
    ["invalid UTF-8 beside a partial identity", withInvalidUtf8('{"scaffold_id":"keep-this-id","note":"')],
    ["a JSON array", Buffer.from('["claude"]\n')],
    ["JSON null", Buffer.from("null\n")],
    ["a JSON string", Buffer.from('"claude"\n')],
    ["a JSON number", Buffer.from("42\n")],
    ["a JSON boolean", Buffer.from("false\n")],
  ];

  it.each(refused)("refuses to merge into %s and keeps its bytes", (_label, bytes) => {
    writeFileSync(configPath, bytes);

    expect(() => saveScaffoldIdentity(mexPath, identity)).toThrow("Refusing to overwrite");
    expect(readFileSync(configPath)).toEqual(bytes);

    const id = ensureScaffoldIdentity(mexPath, tmpDir);
    expect(id.scaffold_id).not.toBe("");
    expect(id.scaffold_name).toBe(basename(tmpDir));
    expect(readFileSync(configPath)).toEqual(bytes);
    expect(readdirSync(mexPath)).toEqual(["config.json"]);
  });

  it.each(["EACCES", "EPERM", "EIO", "EBUSY", "ENOTDIR"])("refuses to merge when reading fails with %s", (code) => {
    const bytes = Buffer.from('{"aiTools":["claude"]}\n');
    writeFileSync(configPath, bytes);

    readFailure.path = configPath;
    readFailure.code = code;
    expect(() => saveScaffoldIdentity(mexPath, identity)).toThrow("it cannot be read");
    expect(ensureScaffoldIdentity(mexPath, tmpDir).scaffold_id).toMatch(UUID_V4);
    readFailure.path = "";

    expect(readFileSync(configPath)).toEqual(bytes);
    expect(readdirSync(mexPath)).toEqual(["config.json"]);
  });

  it("keeps a saved identity when only the first read fails with EIO", () => {
    const saved = { ...identity, origin: "https://example.com/origin.git", upstream: "https://example.com/upstream.git" };
    const bytes = Buffer.from(JSON.stringify({ aiTools: ["claude"], ...saved }) + "\n");
    writeFileSync(configPath, bytes);

    readFailure.path = configPath;
    readFailure.code = "EIO";
    readFailure.once = true;
    expect(ensureScaffoldIdentity(mexPath, tmpDir).scaffold_id).toMatch(UUID_V4);
    expect(readFailure.path).toBe(""); // the one-off failure was consumed

    expect(readFileSync(configPath)).toEqual(bytes);
    expect(readdirSync(mexPath)).toEqual(["config.json"]);
    expect(ensureScaffoldIdentity(mexPath, tmpDir)).toEqual(saved);
  });

  it("refuses to merge when config.json is a directory", () => {
    mkdirSync(configPath);
    writeFileSync(join(configPath, "kept"), "kept");

    expect(() => saveScaffoldIdentity(mexPath, identity)).toThrow("it cannot be read");
    expect(ensureScaffoldIdentity(mexPath, tmpDir).scaffold_id).toMatch(UUID_V4);
    expect(readdirSync(configPath)).toEqual(["kept"]);
    expect(readdirSync(mexPath)).toEqual(["config.json"]);
  });

  it("keeps a dangling config symlink", () => {
    const target = join(tmpDir, "missing.json");
    symlinkSync(target, configPath, "file");

    expect(() => saveScaffoldIdentity(mexPath, identity)).toThrow("it cannot be read");
    expect(ensureScaffoldIdentity(mexPath, tmpDir).scaffold_id).toMatch(UUID_V4);
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(mexPath)).toEqual(["config.json"]);
  });

  it("keeps a config symlink whose target is malformed", () => {
    const target = join(tmpDir, "outside.json");
    writeFileSync(target, "{broken");
    symlinkSync(target, configPath, "file");

    expect(() => saveScaffoldIdentity(mexPath, identity)).toThrow("Refusing to overwrite");
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("{broken");
  });

  it("still loads config and returns an identity when config.json is malformed", () => {
    mkdirSync(join(tmpDir, ".git"));
    writeFileSync(join(mexPath, "ROUTER.md"), "");
    writeFileSync(configPath, "{broken");

    const config = findConfig(tmpDir);
    expect(config.aiTools).toEqual([]);
    expect(getScaffoldIdentity(config).scaffold_id).toMatch(UUID_V4);
    expect(readFileSync(configPath, "utf8")).toBe("{broken");
  });

  it("creates config.json, and its directory, only when it is absent", () => {
    saveScaffoldIdentity(mexPath, identity);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(identity);

    const nested = join(tmpDir, "nested", ".mex");
    saveScaffoldIdentity(nested, identity);
    expect(JSON.parse(readFileSync(join(nested, "config.json"), "utf8"))).toEqual(identity);
  });

  it("still merges into an empty object and keeps valid non-ASCII text", () => {
    writeFileSync(configPath, "{}");
    saveScaffoldIdentity(mexPath, identity);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(identity);

    writeFileSync(configPath, JSON.stringify({ note: "café ✓", aiTools: ["codex"] }));
    saveScaffoldIdentity(mexPath, identity);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ note: "café ✓", aiTools: ["codex"], ...identity });
  });
});
