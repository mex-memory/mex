import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { checkoutKey, writeLocator } from "../../file-index/store.js";
import { recordLocation } from "../../record/location.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runGraphStatus } from "../cli-status.js";
import { inspectRepoState } from "../status.js";
import { longPathLimitSentence } from "../../record/git-checkout.js";
import { realPath } from "../../record/project.js";
import { graphLocation } from "../storage.js";
import { formatStatus, readCodeMap, type StatusView } from "../../status.js";

const scripted = vi.hoisted(() => ({ stderr: "fatal: Filename too long\n", calls: 0 }));

vi.mock("node:child_process", async importOriginal => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const run = promisify(real.execFile);
  const refused = () => Object.assign(new Error("git"), { status: 128, code: 128, signal: null, stderr: scripted.stderr });
  return {
    ...real,
    execFileSync: (file: string, args: readonly string[] = [], options?: object) => {
      if (file === "git" && args.includes("rev-parse")) {
        scripted.calls += 1;
        throw refused();
      }
      return real.execFileSync(file, args, options as never);
    },
    execFile: Object.assign(real.execFile.bind(null), {
      [promisify.custom]: (file: string, args: readonly string[], options: object) => {
        if (file === "git" && args.includes("status")) {
          scripted.calls += 1;
          return Promise.reject(refused());
        }
        return run(file, args, options);
      },
    }),
  };
});

const PATH_LIMIT = [
  "fatal: Filename too long\n",
  "fatal: Invalid path 'C:/src/checkout': Filename too long\n",
  "fatal: cannot change to 'C:/src/checkout': Filename too long\n",
];

const roots: string[] = [];
const observedAt = "2026-11-01T00:00:00.000Z";

function checkout(): string {
  const base = mkdtempSync(join(tmpdir(), "mex-long-refusal-"));
  roots.push(base);
  const root = join(base, "checkout");
  mkdirSync(join(root, ".git"), { recursive: true });
  vi.stubEnv("MEX_HOME", join(base, "mex"));
  vi.stubEnv("HOME", join(base, "home"));
  vi.stubEnv("USERPROFILE", join(base, "home"));
  return root;
}

function view(): StatusView {
  return {
    version: "0",
    repository: { state: "off", capture: "off" },
    agents: [],
    binary: { state: "native", version: "0" },
    hookErrors: null,
    knowledge: null,
    background: { waiting: 0, running: 0 },
    modelUse: { runs: 0, percent: null, capPercent: 5, estimated: true },
  };
}

afterEach(() => {
  scripted.calls = 0;
  scripted.stderr = PATH_LIMIT[0]!;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("doctor says the path is past the Windows limit and does not call the map missing", async () => {
  for (const stderr of PATH_LIMIT) {
    scripted.calls = 0;
    scripted.stderr = stderr;
    const root = checkout();
    const line = await readCodeMap({ cwd: root, home: join(root, "..", "mex") });
    const sentence = longPathLimitSentence(realPath(root).length);
    expect(line).toMatchObject({ plain: true, detail: sentence });
    expect(scripted.calls).toBe(1);
    const text = formatStatus(view(), { doctor: true, codeMap: line, now: Date.parse(observedAt) });
    expect(text).toContain(`! ${sentence}`);
    expect(text).not.toContain("Code map:");
    expect(text).not.toContain("isn't a git repo");
    expect(text).not.toContain("folder without Git");
    expect(text).not.toContain("not tracked");
    expect(text).not.toContain("no HEAD");
    expect(text).not.toContain("run mex graph");
  }
});

it("doctor still says the map is missing when the folder is not a repository", async () => {
  scripted.stderr = "fatal: not a git repository: this folder\n";
  const root = checkout();
  const line = await readCodeMap({ cwd: root, home: join(root, "..", "mex") });
  expect(line?.detail).toContain("missing");
  expect(line?.detail).not.toContain("Windows limit");
  expect(line?.plain).toBeUndefined();
});

it("graph status does not read a path limit as an empty repository", async () => {
  for (const stderr of PATH_LIMIT) {
    scripted.calls = 0;
    scripted.stderr = stderr;
    const root = checkout();
    const observed = await inspectRepoState(root, observedAt);
    expect(observed.complete).toBe(false);
    expect(observed.diagnostics).toEqual([{
      code: "GRAPH_REPO_PATH_TOO_LONG",
      severity: "warning",
      message: longPathLimitSentence(root.length),
    }]);
    expect(observed.diagnostics[0]?.message).not.toContain("folder without Git");
    expect(scripted.calls).toBe(1);
    expect(() => graphLocation(root)).toThrow(longPathLimitSentence(realPath(root).length));
    const known = "g-0123456789abcdef01234567";
    const rootPath = realPath(root);
    writeLocator(recordLocation().directory, checkoutKey(rootPath), known, rootPath);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
    await runGraphStatus({ root });
    const text = lines.join("\n");
    expect(text).not.toContain("f-");
    expect(text).toContain("Repository: Git state unavailable");
    expect(text).toContain("Last successful index: not inspected");
    expect(text).not.toContain("0 changed");
    expect(text).toContain(longPathLimitSentence(root.length));
    expect(text).not.toContain("no HEAD");
    expect(text).not.toContain("detached/no branch");
    expect(text).not.toContain("folder without Git");
  }
});

it("graph status still treats a folder that is not a repository as having no Git state to show", async () => {
  scripted.stderr = "fatal: not a git repository: this folder\n";
  const observed = await inspectRepoState(checkout(), observedAt);
  expect(observed).toMatchObject({ complete: true, diagnostics: [] });
  expect(observed.diagnostics.some(item => item.code === "GRAPH_REPO_PATH_TOO_LONG")).toBe(false);
});
