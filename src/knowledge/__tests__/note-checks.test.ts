import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { setCheckoutEnabled } from "../../controls/index.js";
import { buildIndex } from "../../file-index/build.js";
import { behaviorHookBinary } from "../../hooks/__tests__/fixtures/behavior-hook.js";
import { openRecord } from "../../record/index.js";
import { AGENT_VARIABLES } from "../../repo-start/caller.js";
import { serializeEntry } from "../entry.js";
import { deriveNoteChecks } from "../note-checks.js";

let base: string, root: string, options: { projectId: string; recordDirectory: string };
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe", windowsHide: true });
beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-note-checks-")));
  root = join(base, "repo");
  vi.stubEnv("MEX_HOOK_BINARY", await behaviorHookBinary(base));
  for (const key of AGENT_VARIABLES) vi.stubEnv(key, undefined);
  vi.stubEnv("MEX_HOME", base);
  vi.stubEnv("MEX_BACKGROUND", "0");
  vi.stubEnv("MEX_OFFLINE", "1");
  const source = "export const PORT = 3000;\n";
  for (const folder of ["src/jsx", "src/empty", ".hidden", "src/secrets"]) mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, "src/jsx/index.ts"), "export const render = () => 'jsx';\n");
  writeFileSync(join(root, "src/config.ts"), source + "export const RETRY_RATE = 3.5;\n");
  writeFileSync(join(root, "src/secrets/config.ts"), source);
  writeFileSync(join(root, ".hidden/config.ts"), source);
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { verify: "node -e \"require('fs').writeFileSync('ran', 'yes')\"" } }));
  git("init", "-qb", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", ".");
  git("-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const writer = openRecord({ home: join(base, ".mex"), projectPath: root, isNetwork: () => false });
  try {
    const checkout = setCheckoutEnabled(writer, root, true);
    options = { projectId: checkout.project_id, recordDirectory: writer.location.directory };
    await buildIndex({ root, ...options, workers: 0 });
  } finally { writer.close(); }
}, 300_000);
afterAll(() => {
  vi.unstubAllEnvs();
  if (base) rmSync(base, { recursive: true, force: true });
});

function derive(text: string, ...scope: string[]) {
  return deriveNoteChecks(text, root, { ...options, scope });
}

it("records only supporting evidence for the indexed JSX folder on a new or revised note", () => {
  const expected = [{ kind: "scope", role: "supporting", target: { glob: "src/jsx/**" }, saw: { count: 1 }, files: {} }];
  expect(derive("Prefer the JSX helpers.", "src/jsx/**")).toEqual(expected);
  expect(derive("Reuse helpers in `src/jsx/**`.", "**")).toEqual(expected);
  expect(derive("Look in src/jsx.", "src/jsx/**")).toEqual(expected);
  expect(derive("Look in ./src/jsx/")).toEqual(expected);
  expect(derive("Prefer the JSX helpers.", "**")).toEqual([]);
});

it("resolves a specific file without manufacturing a statement about its contents", () => {
  const expected = [{ kind: "scope", role: "supporting", target: { glob: "src/jsx/index.ts" }, saw: { count: 1 }, files: {} }];
  expect(derive("Read src/jsx/index.ts first.")).toEqual(expected);
  expect(derive("Prefer this helper.", "src/jsx/index.ts")).toEqual(expected);
});

it("keeps current values and fingerprints stronger than scope, excluding stale and partial numbers", () => {
  expect(derive("In src/config.ts set PORT to 3000.", "src/**")).toMatchObject([
    { kind: "value", role: "complete", target: { file: "src/config.ts", symbol: "PORT" }, saw: { value: 3000 } },
  ]);
  expect(derive("Keep RETRY_RATE at 3.5.", "src/config.ts")).toMatchObject([
    { kind: "value", role: "complete", target: { file: "src/config.ts", symbol: "RETRY_RATE" }, saw: { value: 3.5 } },
  ]);
  for (const value of ["3001", "30000", "-3000", "3000.5", "4.3000", "src/3000/foo.ts"]) {
    expect(derive("Set PORT to " + value + " in src/config.ts.", "src/**")).toMatchObject([
      { kind: "symbol", role: "supporting", target: { file: "src/config.ts", symbol: "PORT" } },
    ]);
  }
});

it("prefers a script key over a scope and never executes the script", () => {
  expect(derive("Before posting, run npm run verify.", "src/jsx/**")).toMatchObject([
    { kind: "key", role: "supporting", target: { file: "package.json", pointer: "/scripts/verify" } },
  ]);
  expect(existsSync(join(root, "ran"))).toBe(false);
});

it("refuses broad, hidden, redirected, missing, or unindexed paths", () => {
  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "config.ts"), "export const PORT = 3000;\n");
  writeFileSync(join(outside, "package.json"), JSON.stringify({ scripts: { unsafe: "do-not-run" } }));
  symlinkSync(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  for (const path of ["**", "**/*", "src/*", "src/**/index.ts", "src/empty/**", "missing/**", ".hidden/config.ts",
    "src/secrets/config.ts", "linked/config.ts", "../outside/config.ts", "src/../src/config.ts", join(outside, "config.ts")]) {
    expect(derive("PORT is 3000 in `" + path + "`.", path)).toEqual([]);
  }
  expect(deriveNoteChecks("Run npm run unsafe.", join(root, "linked"), options)).toEqual([]);
  expect(deriveNoteChecks("Use src/jsx/**.", root, { scope: ["src/jsx/**"] })).toEqual([]);
  expect(deriveNoteChecks("Use src/jsx/**.", root, { ...options, recordDirectory: outside })).toEqual([]);
});

it("checks disk presence before using an exact path in a stale index", () => {
  const file = join(root, "src/jsx/index.ts");
  const moved = join(base, "moved.ts");
  renameSync(file, moved);
  try { expect(derive("See src/jsx/index.ts.")).toEqual([]); }
  finally { renameSync(moved, file); }
});

it("delivers an edited Deep analysis rule only on a matching file read", () => {
  const id = "mx_deep" + "a".repeat(32), text = "Keep the JSX event helpers together.";
  const directory = join(base, ".mex", "projects", options.projectId, "notes");
  mkdirSync(directory, { recursive: true });
  const scope = ["src/jsx/**"];
  const checks = derive(text, ...scope);
  expect(checks).toMatchObject([{ kind: "scope", target: { glob: "src/jsx/**" } }]);
  writeFileSync(join(directory, id + ".md"), serializeEntry({ text, mex: {
    id, kind: "rule", status: "active", scope, one_line: text, created: "2026-12-18", evidence: "person",
    source: { type: "person", ref: "mex edit 2026-12-18T12:00:00.000Z", quote: text }, checks,
  } }));
  const hook = (name: string, extra: Record<string, unknown>) => execFileSync(process.env.MEX_HOOK_BINARY!, ["claude-code", name], {
    cwd: root, encoding: "utf8", timeout: 20_000, windowsHide: true,
    input: JSON.stringify({ session_id: "edited-note", cwd: root, hook_event_name: name, ...extra }),
  });
  const read = (path: string) => hook("PostToolBatch", { tool_calls: [{
    tool_name: "Read", tool_use_id: "read-" + path, tool_input: { file_path: join(root, path) }, tool_response: "export {};",
  }] });
  expect(hook("SessionStart", { source: "startup" })).not.toContain(text);
  expect(read("src/config.ts")).not.toContain(text);
  expect(read("src/jsx/index.ts")).toContain(text);
}, 60_000);

it("declines to record from an index behind the current commit", async () => {
  git("-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "advance head");
  try { expect(derive("Use JSX helpers.", "src/jsx/**")).toEqual([]); }
  finally { await buildIndex({ root, ...options, workers: 0 }); }
});
