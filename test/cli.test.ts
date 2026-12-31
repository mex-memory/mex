import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { InvalidArgumentError } from "commander";
import { exec, spawnSync } from "node:child_process";
import {
  lstatSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { REMOVED_COMMANDS } from "../src/removed-commands.js";

let parseIntArg: typeof import("../src/cli.js").parseIntArg;
let parsePositiveIntArg: typeof import("../src/cli.js").parsePositiveIntArg;

beforeAll(async () => {
  const originalArgv = process.argv;
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  process.argv = ["node", "mex", "completion", "bash"];
  try {
    ({ parseIntArg, parsePositiveIntArg } = await import("../src/cli.js"));
  } finally {
    process.argv = originalArgv;
    logSpy.mockRestore();
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CLI argument parsers", () => {
  it("parses non-negative integers", () => {
    expect(parseIntArg("0")).toBe(0);
    expect(parseIntArg("12")).toBe(12);
  });

  it("parses positive integers", () => {
    expect(parsePositiveIntArg("1")).toBe(1);
    expect(parsePositiveIntArg("12")).toBe(12);
  });

  it("rejects non-positive and non-numeric values for positive integers", () => {
    for (const value of ["0", "-1", "foo"]) {
      expect(() => parsePositiveIntArg(value)).toThrow(InvalidArgumentError);
    }
  });
});

describe("built CLI main-module guard", () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const cliPath = join(repoRoot, "dist", "cli.js");
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string };
  const yieldToVitestRpc = () => new Promise<void>((resolve) => setImmediate(resolve));

  beforeAll(async () => {
    // Allow preserved-dist investigations without rebuilding shared CLI assets.
    if (process.env.MEX_TEST_PREBUILT === "1") return;
    // Vitest 3's fork worker RPC has a fixed 60-second response deadline, so
    // the production build runs asynchronously instead of blocking the worker.
    // A build killed part-way leaves dist without its Hub assets for every
    // later suite, so its bound is generous rather than tight.
    // Vitest sets NODE_ENV=test. The build must still select React's production
    // condition and must not leave a development Hub bundle in dist/.
    await new Promise<void>((resolve, reject) => {
      exec("npm run build", {
        cwd: repoRoot,
        env: { ...process.env, NODE_ENV: "test" },
        timeout: 240_000,
        maxBuffer: 16 * 1024 * 1024,
      }, (error) => (error ? reject(error) : resolve()));
    });
  }, 245_000);

  beforeEach(async () => {
    // The cases below intentionally use synchronous child processes to exercise
    // the real CLI boundary. Let Vitest acknowledge the pending task update
    // before each case starts blocking this worker again.
    await yieldToVitestRpc();
  });

  it("parses argv when invoked through a symlinked bin (npm/npx layout)", (ctx) => {
    const binDir = mkdtempSync(join(tmpdir(), "mex-bin-"));
    const symlinkedCli = join(binDir, "mex");
    try {
      try {
        symlinkSync(cliPath, symlinkedCli);
      } catch (error) {
        if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
          // Windows can deny symlink creation without Developer Mode or elevated rights.
          ctx.skip();
          return;
        }
        throw error;
      }
      const result = spawnSync(process.execPath, [symlinkedCli, "--version"], {
        encoding: "utf8",
        env: { ...process.env, NO_COLOR: "1" },
      });
      expect(result.status).toBe(0);
      expect((result.stdout ?? "").trim()).toBe(pkg.version);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("answers old agent wiki instructions and rejects Relay writes without changing existing files", () => {
    const project = mkdtempSync(join(tmpdir(), "mex-retired-cli-"));
    const home = mkdtempSync(join(tmpdir(), "mex-retired-home-"));
    try {
      mkdirSync(join(project, ".mex", "relays"), { recursive: true });
      writeFileSync(join(project, ".mex", "config.json"), '{"aiTools":["claude"]}\n');
      writeFileSync(join(project, ".mex", "ROUTER.md"), "# Existing router\n");
      writeFileSync(join(project, ".mex", "relays", "draft.md"), "Unpublished draft.\n");
      const before = snapshotProcessTree(project);
      const env = { ...process.env, HOME: home, USERPROFILE: home, MEX_HOME: home, AI_AGENT: "1", NO_COLOR: "1" };
      const query = spawnSync(process.execPath, [cliPath, "wiki", "query", "setup", "--json"], {
        cwd: project, encoding: "utf8", env,
      });
      expect(query.status, query.stderr).toBe(0);
      expect(query.stderr).toBe("");
      expect(JSON.parse(query.stdout)).toMatchObject({ ok: true, skipped: true, message: expect.stringContaining("mex upgrade") });

      const apply = spawnSync(process.execPath, [cliPath, "relay", "apply", "missing-preview.json"], {
        cwd: project, encoding: "utf8", env,
      });
      expect(apply.status).toBe(1);
      expect(apply.stdout).toBe("");
      expect(apply.stderr.trim()).toBe(REMOVED_COMMANDS.relay);
      expect(snapshotProcessTree(project)).toEqual(before);
      expect(readdirSync(home)).toEqual([]);
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);

  it("does not auto-parse when dist/cli.js is imported as a module", () => {
    const fixture = mkdtempSync(join(tmpdir(), "mex-cli-import-"));
    try {
      const result = spawnSync(
        process.execPath,
        ["-e", `import(${JSON.stringify(pathToFileURL(cliPath).href)}).then(() => console.log('imported'))`],
        {
          cwd: fixture,
          encoding: "utf8",
          timeout: 10_000,
          env: { ...process.env, HOME: fixture, MEX_HOME: fixture },
        },
      );
      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe("imported\n");
      expect(result.stderr).toBe("");
      expect(readdirSync(fixture)).toEqual([]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("saves log as a personal note without changing scaffold identity", () => {
    const fixture = mkdtempSync(join(tmpdir(), "mex-migrate-"));
    try {
      const mexPath = join(fixture, ".mex");
      mkdirSync(mexPath, { recursive: true });
      writeFileSync(join(mexPath, "ROUTER.md"), "");
      writeFileSync(join(mexPath, "config.json"), JSON.stringify({ aiTools: ["claude"] }));

      const result = spawnSync(process.execPath, [cliPath, "log", "Explicit project note"], {
        cwd: fixture,
        encoding: "utf8",
        env: { ...process.env, MEX_HOME: join(fixture, "user"), MEX_BACKGROUND: "0", MEX_TELEMETRY: "0", NO_COLOR: "1" },
      });
      expect(result.status).toBe(0);

      const raw = JSON.parse(readFileSync(join(mexPath, "config.json"), "utf8")) as {
        aiTools: string[];
        scaffold_id?: string;
      };
      expect(raw.scaffold_id).toBeUndefined();
      expect(result.stdout).toContain("Saved personal note mx_");
      expect(raw.aiTools).toEqual(["claude"]); // existing keys preserved
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 10_000);
});

describe("mex --version", () => {
  it("reports the version from package.json (guards against hard-coded drift)", async () => {
    // cli.js is imported (and parsed with a safe argv) in beforeAll; this
    // returns the cached module, so we read the version commander was configured with.
    const { program } = await import("../src/cli.js");

    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const { version } = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };

    expect(program.version()).toBe(version);
    expect(program.version()).not.toBe("0.3.5"); // the original bug (#48)
  });
});

describe("snapshotProcessTree", () => {
  it("skips an entry that disappears after listing without hiding a dangling-link error", () => {
    const fixture = mkdtempSync(join(tmpdir(), "mex-snapshot-race-"));
    try {
      const transient = join(fixture, "maintenance.lock");
      writeFileSync(transient, "locked");
      expect(readdirSync(fixture)).toContain("maintenance.lock");
      rmSync(transient);

      expect(readFileOrDirectory(transient)).toBeUndefined();

      const dangling = join(fixture, "dangling");
      symlinkSync(join(fixture, "missing-target"), dangling);
      let danglingError: unknown;
      try {
        readFileOrDirectory(dangling);
      } catch (error) {
        danglingError = error;
      }
      expect(danglingError).toMatchObject({ code: "ENOENT" });
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("excludes only Git's transient maintenance lock", () => {
    const fixture = mkdtempSync(join(tmpdir(), "mex-snapshot-git-lock-"));
    try {
      mkdirSync(join(fixture, ".git", "objects"), { recursive: true });
      writeFileSync(join(fixture, ".git", "objects", "maintenance.lock"), "transient");
      writeFileSync(join(fixture, ".git", "objects", "other.lock"), "object lock");
      writeFileSync(join(fixture, ".git", "maintenance.lock"), "different path");
      writeFileSync(join(fixture, "maintenance.lock"), "project file");

      const snapshot = snapshotProcessTree(fixture);

      expect(snapshot[".git/objects/maintenance.lock"]).toBeUndefined();
      expect(snapshot[".git/objects/other.lock"]).toBe(
        Buffer.from("object lock").toString("base64"),
      );
      expect(snapshot[".git/maintenance.lock"]).toBe(
        Buffer.from("different path").toString("base64"),
      );
      expect(snapshot["maintenance.lock"]).toBe(
        Buffer.from("project file").toString("base64"),
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});

function snapshotProcessTree(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (directory: string, prefix: string): void => {
    let names: string[];
    try {
      names = readdirSync(directory).sort();
    } catch (error) {
      // A child directory can disappear after it was classified below. The root
      // itself must always remain readable, and no other filesystem error is safe
      // to interpret as a transient Git-maintenance race.
      if (prefix.length > 0 && isFileSystemError(error, "ENOENT")) return;
      throw error;
    }
    for (const name of names) {
      const absolute = join(directory, name);
      const relative = prefix.length === 0 ? name : `${prefix}/${name}`;
      // `git maintenance run --auto --detach` can outlive the fixture's Git
      // command and create/remove this lock between the before/after snapshots.
      // Exclude this one Git-owned transient path while retaining every other
      // project, Git, and lock file in the non-mutation comparison.
      if (relative === ".git/objects/maintenance.lock") continue;
      const entry = readFileOrDirectory(absolute);
      if (entry === undefined) continue;
      result[relative] = entry.kind === "file" ? entry.bytes : "directory";
      if (entry.kind === "directory") visit(absolute, relative);
    }
  };
  visit(root, "");
  return result;
}

function readFileOrDirectory(path: string):
  | { kind: "file"; bytes: string }
  | { kind: "directory" }
  | undefined {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(path);
  } catch (error) {
    // The parent directory was just listed, so ENOENT here proves that this
    // entry disappeared during the snapshot (for example Git's maintenance
    // lock). Permission, I/O, and malformed-path errors must still fail loudly.
    if (isFileSystemError(error, "ENOENT")) return undefined;
    throw error;
  }
  if (stats.isDirectory()) return { kind: "directory" };

  try {
    return { kind: "file", bytes: readFileSync(path).toString("base64") };
  } catch (error) {
    if (isFileSystemError(error, "ENOENT")) {
      try {
        lstatSync(path);
      } catch (currentError) {
        if (isFileSystemError(currentError, "ENOENT")) return undefined;
        throw currentError;
      }
    }
    throw error;
  }
}

function isFileSystemError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}
