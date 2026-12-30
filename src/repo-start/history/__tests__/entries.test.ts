import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { behaviorHookBinary } from "../../../hooks/__tests__/fixtures/behavior-hook.js";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildIndex } from "../../../file-index/build.js";
import { indexDirectory, readPatterns } from "../../../file-index/store.js";
import { runNative } from "../../../knowledge/check.js";
import { parseEntry, type EntryCheck, type KnowledgeEntry } from "../../../knowledge/entry.js";
import type { ObserveChecks } from "../../../knowledge/gate.js";
import { readNotes } from "../../../knowledge/personal-store.js";
import { openRecord } from "../../../record/index.js";
import { ownerId, runOneBatch } from "../../../record/jobs.js";
import { queueJob } from "../../../record/background.js";
import type { RecordLocation } from "../../../record/location.js";
import { realPath } from "../../../record/project.js";
import { writeFactFile } from "../../facts.js";
import { scanRecipes } from "../../recipes/index.js";
import { actionsPathGlob, ignoreStyleGlob, proposeCodeFacts } from "../entries.js";
import { ENTRIES_KEY, ENTRIES_VERSION } from "../freshness.js";
import { buildCodeFacts } from "../job.js";
import { generatedMarker, hasGeneratedMarker } from "../mine.js";

const temps: string[] = [];
afterAll(() => { for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}
function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
}
function commit(root: string, files: Record<string, string>, message: string): void {
  write(root, files);
  git(root, "add", "-A"); git(root, "commit", "-qm", message);
}

interface Fixture { root: string; projectId: string; location: RecordLocation; }
/** A repository in a temp folder, registered with a MEX home beside it. `history` pads it past the small-repo bar. */
function fixture(files: Record<string, string>, options: { history?: boolean; commits?: Array<Record<string, string>> } = {}): Fixture {
  const base = realPath(mkdtempSync(join(tmpdir(), "mex-fact-entries-"))); temps.push(base);
  const root = join(base, "repo"); mkdirSync(root);
  git(root, "init", "-q"); git(root, "config", "core.autocrlf", "false");
  const pad: Record<string, string> = {};
  if (options.history) for (let i = 0; i < 30; i++) pad[`misc/pad${i}.ts`] = `export const pad${i} = ${i};\n`;
  commit(root, { ...files, ...pad }, "init");
  for (const [i, change] of (options.commits ?? []).entries()) commit(root, change, `change ${i}`);
  if (options.history) for (let i = 0; i < 50; i++) git(root, "commit", "-q", "--allow-empty", "-m", `pad ${i}`);
  const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
  try { return { root, projectId: writer.checkout(root)!.project_id, location: writer.location }; } finally { writer.close(); }
}

/** What `mex` does before the code-facts job: the file index and recipes.json. */
async function prepare(f: Fixture, binary: string | null = null): Promise<void> {
  await buildIndex({ root: f.root, projectId: f.projectId, recordDirectory: f.location.directory, workers: 0 });
  writeFactFile(f.location, f.projectId, "recipes.json", scanRecipes({ root: f.root, binary, projectId: f.projectId, recordDirectory: f.location.directory }));
}
async function mine(f: Fixture) {
  let commits: Array<{ files: string[] }> | undefined;
  const facts = await buildCodeFacts(f.root, f.projectId, f.location, undefined, read => { commits = read; });
  return { facts, commits };
}

const FAKE_HASH = `sha256:${"1".repeat(64)}`;
/** The evaluator's stand-in: echoes stated observations and makes up the rest. */
const observeChecks: ObserveChecks = checks => checks.map(check => {
  const command = check.kind === "command" && check.target.checkScript ? { exists: true, hash: FAKE_HASH } : { exists: true };
  const saw = check.saw ?? ({ key: { value: "observed" }, command, quote: { hash: FAKE_HASH }, source: { hash: FAKE_HASH }, pattern: { count: 0 } } as Record<string, unknown>)[check.kind];
  return { check: { ...check, saw, files: {} } as EntryCheck };
});

async function run(f: Fixture, now = new Date("2026-11-20T12:00:00Z")) {
  const { facts, commits } = await mine(f);
  return proposeCodeFacts({ checkout: f.root, projectId: f.projectId, location: f.location, facts, commits }, { observeChecks, now });
}
function stored(f: Fixture): KnowledgeEntry[] {
  return [...readNotes(f.location.home, f.projectId).files.values()].map(parseEntry).filter(entry => entry.mex.source.producer === "code-facts");
}
const active = (f: Fixture) => stored(f).filter(entry => entry.mex.status === "active");
const byScope = (entries: KnowledgeEntry[], scope: string) => entries.find(entry => entry.mex.scope.includes(scope));
const accepted = (results: unknown[] | undefined) => (results ?? []).filter(result => (result as { status: string }).status === "accepted").length;

describe("glob dialects", () => {
  it("turns .gitattributes and CODEOWNERS patterns into scope globs only when they mean the same files", () => {
    expect(ignoreStyleGlob("*.snap", false)).toBe("**/*.snap");
    expect(ignoreStyleGlob("/gen/**", false)).toBe("gen/**");
    expect(ignoreStyleGlob("docs/api/*.md", false)).toBe("docs/api/*.md");
    expect(ignoreStyleGlob("/apps/api/", true)).toBe("apps/api/**");
    expect(ignoreStyleGlob("/docs", true)).toBe("docs/**");
    expect(ignoreStyleGlob("apps/", true)).toBe("**/apps/**");
    expect(ignoreStyleGlob("[ab].ts", true)).toBeUndefined();
    expect(ignoreStyleGlob("a**b/c", true)).toBeUndefined();
    expect(actionsPathGlob("src/**")).toBe("src/**");
    expect(actionsPathGlob("**.go")).toBe("**/*.go");
    expect(actionsPathGlob("docs/")).toBe("docs/**");
    expect(actionsPathGlob("!src/legacy/**")).toBeUndefined();
    expect(actionsPathGlob("src/v?.ts")).toBeUndefined();
    expect(actionsPathGlob("**")).toBeUndefined();
  });

  it("reads explicit auto-generated headers, never the bare word", () => {
    expect(generatedMarker("/* This file is auto-generated from schema.json */\n")).toBe("This file is auto-generated");
    expect(generatedMarker("// Code generated by protoc-gen-go. DO NOT EDIT.\n")).toBe("DO NOT EDIT");
    expect(generatedMarker("// Auto-generated by protoc-gen-foo\n")).toBe("Auto-generated by");
    expect(generatedMarker("# auto-generated file, do not change\n")).toBe("auto-generated file");
    // Mid-sentence it is prose about something else, not a header.
    expect(hasGeneratedMarker("// ids are auto-generated by the database\n")).toBe(false);
    expect(hasGeneratedMarker("/**\n * User model. Ids are auto-generated by the database.\n */\n")).toBe(false);
    expect(hasGeneratedMarker("// the id is auto-generated\nexport const x = 1;\n")).toBe(false);
  });

  it("counts markers only in comments, never in code or quotes", () => {
    // A generator writes the header from a string literal: it is not generated itself.
    expect(hasGeneratedMarker("import fs from 'node:fs';\nconst head = \"// Code generated by openapi-gen. DO NOT EDIT.\\n\";\n")).toBe(false);
    expect(hasGeneratedMarker("// Writes every file with a \"DO NOT EDIT\" header.\nimport fs from 'node:fs';\n")).toBe(false);
    expect(hasGeneratedMarker("print('@generated')\n")).toBe(false);
    // Comments in their usual forms still count, apostrophes in words included.
    expect(generatedMarker("/*\n  Code generated by sqlc. DO NOT EDIT.\n*/\n")).toBe("DO NOT EDIT");
    expect(generatedMarker('"""Generated by protoc. DO NOT EDIT."""\n')).toBe("DO NOT EDIT");
    expect(generatedMarker("<!-- @generated -->\n")).toBe("@generated");
    expect(generatedMarker("# Don't touch: DO NOT EDIT, it's regenerated\n")).toBe("DO NOT EDIT");
  });
});

describe("generated files and headers", () => {
  let f: Fixture;
  const marker = (tool: string, body: string) => `// Code generated by ${tool}. DO NOT EDIT.\n${body}\n`;
  beforeAll(async () => {
    f = fixture({
      "gen/a.ts": marker("protoc-gen-ts", "export const a = 1;"), "gen/b.ts": marker("protoc-gen-ts", "export const b = 1;"),
      "gen/nested/c.ts": marker("protoc-gen-ts", "export const c = 1;"),
      "src/api.pb.go": marker("protoc-gen-go", "package src"), "lib/x.pb.go": marker("protoc-gen-go", "package lib"),
      "lib/keep.go": "package lib\n", "pkg/y.pb.go": marker("protoc-gen-go", "package pkg"),
      "src/one.ts": "/* This file is auto-generated from schema.json */\nexport const one = 1;\n", "src/main.ts": "export const main = 1;\n",
      ".gitattributes": "*.snap linguist-generated\n/docs/** -diff\n", "ui/a.snap": "x\n", "ui/b/c.snap": "y\n",
      "proto/api.proto": "syntax = \"proto3\";\n", "out/api.ts": "export {};\n",
    }, {
      history: true,
      commits: [0, 1].map(i => ({ "proto/api.proto": `syntax = "proto3"; // ${i}\n`, "out/api.ts": `export {}; // ${i}\n` })),
    });
    await prepare(f);
  }, 120_000);

  it("groups by folder and suffix, reads .gitattributes, and ignores a history-only co-change", { timeout: 60_000 }, async () => {
    const result = await run(f);
    expect(result.complete).toBe(true);
    expect(result.summary).toMatch(/^entries: generated 4 saved, 0 to Review, 0 dropped; layer 0 saved/u);
    const entries = active(f);
    expect(entries.map(entry => entry.mex.scope[0]).sort()).toEqual(["**/*.pb.go", "**/*.snap", "gen/**", "src/one.ts"]);
    expect(byScope(entries, "out/api.ts")).toBeUndefined();
    for (const entry of entries) {
      expect(entry.mex).toMatchObject({ kind: "pitfall", evidence: "mined", source: { producer: "code-facts" } });
      expect(entry.mex.source.label).toMatch(/^mined from code, \d+ of \d+ /u);
      expect(`${entry.mex.one_line} ${entry.text}`).toMatch(/generated/u);
      expect(entry.mex.checks.map(check => check.role)).toEqual(["complete"]);
    }
    expect(byScope(entries, "gen/**")).toMatchObject({
      text: "Files under `gen/` are generated (each carries a \"DO NOT EDIT\" header, written by `protoc-gen-ts`). Don't edit them by hand; change what generates them and regenerate.",
      mex: { source: { label: "mined from code, 3 of 3 files carry a generated header" },
        checks: [{ kind: "pattern", target: { scope: "gen/**", pattern: "DO NOT EDIT" }, saw: { count: 3 } }] },
    });
    expect(byScope(entries, "**/*.pb.go")!.mex.checks[0]).toMatchObject({ target: { scope: "**/*.pb.go", pattern: "DO NOT EDIT" }, saw: { count: 3 } });
    expect(byScope(entries, "src/one.ts")!.mex.checks[0]).toMatchObject({ target: { scope: "src/one.ts", pattern: "This file is auto-generated" }, saw: { count: 1 } });
    expect(byScope(entries, "**/*.snap")).toMatchObject({
      mex: { source: { ref: ".gitattributes", label: "mined from code, 2 of 2 matching files marked generated" },
        checks: [{ kind: "pattern", target: { scope: ".gitattributes", pattern: "*.snap linguist-generated" }, saw: { count: 1 } }] },
    });
    // The literals are counted by the file index the evaluator reads.
    expect(readPatterns(indexDirectory(f.location.directory, f.projectId)).map(item => item.pattern)).toEqual(
      expect.arrayContaining(["DO NOT EDIT", "This file is auto-generated", "*.snap linguist-generated"]));
  });

  it("changes nothing on a re-run and retires an entry whose fact is gone", { timeout: 60_000 }, async () => {
    const again = await run(f);
    expect(again.results.generated!.every(result => result.status === "accepted" && result.change === "unchanged")).toBe(true);
    commit(f.root, { ".gitattributes": "/docs/** -diff\n" }, "no generated snapshots");
    await buildIndex({ root: f.root, projectId: f.projectId, recordDirectory: f.location.directory, workers: 0 });
    const after = await run(f);
    expect(accepted(after.results.generated)).toBe(3);
    const gone = stored(f).find(entry => entry.mex.scope.includes("**/*.snap"))!;
    expect(gone.mex).toMatchObject({ status: "retired", retired: { by: "mex code-facts refresh" } });
    expect(active(f)).toHaveLength(3);
  });

  it("saves an 'Auto-generated by' header, ignores the phrase in prose, and still sweeps", { timeout: 60_000 }, async () => {
    const g = fixture({
      "gen/a.ts": "// @generated\nexport const a = 1;\n", "gen/b.ts": "// @generated\nexport const b = 1;\n",
      "proto/p.ts": "// Auto-generated by protoc-gen-foo\nexport const p = 1;\n",
      "src/models/user.ts": "/**\n * User model. Ids are auto-generated by the database.\n */\nexport interface User { id: number }\n",
      "scripts/openapi-gen.mjs": "import fs from \"node:fs\";\nconst head = \"// Code generated by openapi-gen. DO NOT EDIT.\\n\";\nfs.writeFileSync(\"gen/c.ts\", head);\n",
    });
    await prepare(g);
    const first = await run(g);
    expect(first.summary).toMatch(/^entries: generated 2 saved, 0 to Review, 0 dropped;/u);
    expect(byScope(active(g), "proto/p.ts")).toMatchObject({
      text: "`proto/p.ts` is generated (it carries a \"Auto-generated by\" header, written by `protoc-gen-foo`). Don't edit it by hand; change what generates it and regenerate.",
      mex: { checks: [{ kind: "pattern", target: { scope: "proto/p.ts", pattern: "Auto-generated by" }, saw: { count: 1 } }] },
    });
    expect(byScope(active(g), "src/models/user.ts")).toBeUndefined();
    // The generator that writes the header from a string is not generated.
    expect(byScope(active(g), "scripts/openapi-gen.mjs")).toBeUndefined();
    // The gen/ markers go: nothing is dropped, so the sweep retires that entry.
    commit(g.root, { "gen/a.ts": "export const a = 1;\n", "gen/b.ts": "export const b = 1;\n" }, "hand-written now");
    await buildIndex({ root: g.root, projectId: g.projectId, recordDirectory: g.location.directory, workers: 0 });
    const second = await run(g);
    expect(second.summary).toMatch(/^entries: generated 1 saved, 0 to Review, 0 dropped;/u);
    expect(stored(g).find(entry => entry.mex.scope.includes("gen/**"))!.mex).toMatchObject({ status: "retired", retired: { by: "mex code-facts refresh" } });
  });
});

describe("layer rules", () => {
  it("bans the precise import literals of the upper layer, and counts the relative imports of a folder", { timeout: 120_000 }, async () => {
    const importDb = (name: string) => `import { db } from "@acme/db";\nexport const ${name} = db;\n`;
    const f = fixture({
      "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }),
      "packages/db/package.json": JSON.stringify({ name: "@acme/db" }), "packages/db/index.ts": "export const db = 1;\n",
      "packages/api/package.json": JSON.stringify({ name: "@acme/api" }),
      "packages/api/a.ts": importDb("a"), "packages/api/b.ts": importDb("b"), "packages/api/c.ts": importDb("c"),
      "core/model.ts": "export const model = 1;\n",
      ...Object.fromEntries([1, 2, 3].map(i => [`app/m${i}.ts`, `import { model } from "../core/model";\nexport const m${i} = model;\n`])),
    }, { history: true });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("layer 2 saved, 0 to Review, 0 dropped;");
    const rules = active(f).filter(entry => entry.mex.kind === "rule");
    const rule = rules.find(entry => entry.mex.scope.includes("packages/db/**"));
    // core is reached only by relative paths: no literal names it, so a relation check counts
    // the imports the file index resolves, and the gate proved there are none today.
    const relative = rules.find(entry => entry.mex.scope.includes("core/**"));
    expect(relative!.mex).toMatchObject({
      evidence: "mined", source: { type: "mined", producer: "code-facts", label: "mined from code: 3 imports go app→core, none core→app" },
      checks: [{ kind: "relation", role: "complete", target: { query: "imports", from: "core/**", to: "app/**" }, saw: { count: 0 } }],
    });
    expect(relative!.mex.when ?? []).toEqual([]);
    expect(relative!.text).toBe("`core` never imports `app`: 3 imports go from `app` into `core` and none go back. Keep the dependency one-way.");
    const literals = ["'@acme/api'", "\"@acme/api\"", "'@acme/api/", "\"@acme/api/"];
    expect(rule!.mex).toMatchObject({
      scope: ["packages/db/**"], evidence: "mined",
      source: { type: "mined", producer: "code-facts", label: "mined from code: 3 imports go api→db, none db→api" },
      when: literals.map(pattern => ({ type: "anti", match: "literal", pattern })),
      checks: literals.map(pattern => ({ kind: "pattern", role: "complete", target: { scope: "packages/db/**", pattern }, saw: { count: 0 } })),
    });
    expect(rule!.text).toBe("`packages/db` never imports `@acme/api` (`packages/api`): 3 imports go from `packages/api` into `packages/db` and none go back. Keep the dependency one-way.");
  });

  it("keeps a rule when an edit the index saw was reverted outside a session before the re-mine", { timeout: 120_000 }, async () => {
    const importDb = (name: string) => `import { db } from "@acme/db";\nexport const ${name} = db;\n`;
    const original = "export const db = 1;\n";
    const f = fixture({
      "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }),
      "packages/db/package.json": JSON.stringify({ name: "@acme/db" }), "packages/db/index.ts": original,
      "packages/api/package.json": JSON.stringify({ name: "@acme/api" }),
      "packages/api/a.ts": importDb("a"), "packages/api/b.ts": importDb("b"), "packages/api/c.ts": importDb("c"),
    }, { history: true });
    await prepare(f);
    await run(f);
    const rule = () => stored(f).find(entry => entry.mex.kind === "rule");
    expect(rule()!.mex.status).toBe("active");
    // An agent adds the banned import and the index re-reads the file (as a hook-seen edit does)...
    write(f.root, { "packages/db/index.ts": `import { a } from "@acme/api";\n${original}` });
    await buildIndex({ root: f.root, projectId: f.projectId, recordDirectory: f.location.directory, workers: 0 });
    // ...then `git checkout` puts it back outside any session, so nothing tells the index.
    git(f.root, "checkout", "--", "packages/db/index.ts");
    const { facts } = await mine(f);
    expect(facts.layer_rules).toEqual([{ from: "packages/db", to: "packages/api", imports: 3 }]);
    await run(f);
    expect(rule()!.mex.status).toBe("active");
  });

  it("never makes the root package a layer, even when recipes.json names it '.'", { timeout: 120_000 }, async () => {
    // Hono: pnpm's `packages: ['.', 'adapters/*']` once gave the root the path "." and rules like "`.` never imports @hono/bun".
    const f = fixture({
      "package.json": JSON.stringify({ name: "hono" }), "pnpm-workspace.yaml": "packages:\n  - '.'\n  - 'adapters/*'\n", "pnpm-lock.yaml": "",
      "src/index.ts": "export const hono = 1;\n",
      "adapters/bun/package.json": JSON.stringify({ name: "@hono/bun" }),
      ...Object.fromEntries(["a", "b", "c"].map(name => [`adapters/bun/${name}.ts`, `import { hono } from "hono";\nexport const ${name} = hono;\n`])),
    }, { history: true });
    await prepare(f);
    // A recipes.json written before '.' was read as the root.
    const recipes = JSON.parse(readFileSync(join(f.location.home, "projects", f.projectId, "recipes.json"), "utf8")) as { packages: Array<{ path: string }> };
    recipes.packages = recipes.packages.map(pkg => pkg.path === "" ? { ...pkg, path: "." } : pkg);
    writeFactFile(f.location, f.projectId, "recipes.json", recipes);
    const { facts } = await mine(f);
    expect(facts.layer_rules.filter(rule => rule.from === "." || rule.to === ".")).toEqual([]);
  });
});

describe("CI path obligations", () => {
  it("turns a workflow path filter and its local commands into one procedure", { timeout: 60_000 }, async () => {
    const workflow = (on: string, run = "npm test") => `on:\n${on}\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci\n      - run: ${run}\n`;
    const f = fixture({
      "package.json": JSON.stringify({ name: "app", scripts: { test: "vitest run", lint: "eslint .", generate: "node scripts/gen.js", build: "tsc -p ." } }),
      "src/index.ts": "export const x = 1;\n",
      ".github/workflows/ci.yml": `on:\n  pull_request:\n    paths: ["src/**", "package.json"]\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci\n      - run: npm test\n      - run: npm run lint\n      - run: npm run generate\n      - if: false\n        run: npm run build\n`,
      ".github/workflows/ignore.yml": workflow("  push:\n    paths-ignore: [\"docs/**\"]"),
      ".github/workflows/negated.yml": workflow("  pull_request:\n    paths: [\"src/**\", \"!src/legacy/**\"]"),
      ".github/workflows/remote.yml": workflow("  push:\n    paths: [\"deploy/**\"]", "./deploy.sh test"),
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("CI 2 saved, 0 to Review, 0 dropped (1 skipped: paths filter without an exact scope; 1 skipped: no local command for its CI steps)");
    expect(result.summary).toContain("small repo: 1 commit, 1 source file; mined facts skipped");
    const procedure = active(f).find(entry => entry.mex.source.ref === ".github/workflows/ci.yml");
    const ignored = active(f).find(entry => entry.mex.source.ref === ".github/workflows/ignore.yml");
    expect(ignored?.text).toBe("CI runs `npm test` on matching push events (`.github/workflows/ignore.yml`). Locally, run `npm run test`.");
    expect(ignored?.text).not.toContain("docs");
    expect(ignored?.mex.scope).toEqual(["**"]);
    const text = "After changes in `src/**` and `package.json`, run `npm run test`, `npm run lint` and `npm run generate` locally. CI runs `npm test`, `npm run lint` and `npm run generate` in `.github/workflows/ci.yml`.";
    expect(procedure).toMatchObject({ text, mex: {
      scope: ["src/**", "package.json"], one_line: text, evidence: "mined",
      source: { type: "ci", ref: ".github/workflows/ci.yml", label: "mined from code, 3 of 3 CI steps in ci.yml run locally" },
      checks: [
        { kind: "key", role: "complete", target: { file: ".github/workflows/ci.yml", pointer: "/on/pull_request/paths" } },
        { kind: "command", role: "supporting", target: { run: "npm run test", file: "package.json", pointer: "/scripts/test" } },
        { kind: "command", role: "supporting", target: { run: "npm run lint", file: "package.json", pointer: "/scripts/lint" } },
        { kind: "command", role: "supporting", target: { run: "npm run generate", file: "package.json", pointer: "/scripts/generate", checkScript: true } },
        ...[2, 3, 4].map(index => ({ kind: "command", role: "complete", target: {
          file: ".github/workflows/ci.yml", pointer: `/jobs/check/steps/${index}/run`, checkScript: true,
        } })),
      ],
    } });
  });

  it("names the package a generate step runs in, and skips a step in a folder that isn't a package", { timeout: 60_000 }, async () => {
    const workflow = (paths: string, directory: string) => `on:\n  pull_request:\n    paths: ["${paths}"]\njobs:\n  gen:\n    runs-on: ubuntu-latest\n    defaults:\n      run:\n        working-directory: ${directory}\n    steps:\n      - run: npm run generate\n`;
    const f = fixture({
      "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"], scripts: { generate: "node root-gen.js" } }),
      "packages/api/package.json": JSON.stringify({ name: "@acme/api", scripts: { generate: "node gen.js" } }),
      "tools/package.json": JSON.stringify({ name: "tools", scripts: { generate: "node gen.js" } }),
      ".github/workflows/api.yml": workflow("packages/api/**", "packages/api"),
      ".github/workflows/tools.yml": workflow("tools/**", "tools"),
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("CI 1 saved, 0 to Review, 0 dropped (1 skipped: CI step in a folder that is not a package)");
    const [procedure] = active(f).filter(entry => entry.mex.kind === "procedure");
    expect(procedure).toMatchObject({
      text: "After changes in `packages/api/**`, run `npm run -w packages/api generate` locally. CI runs `cd packages/api && npm run generate` in `.github/workflows/api.yml`.",
      mex: { checks: [
        { kind: "key", target: { file: ".github/workflows/api.yml", pointer: "/on/pull_request/paths" } },
        { kind: "command", role: "supporting", target: { run: "npm run -w packages/api generate", file: "packages/api/package.json", pointer: "/scripts/generate" } },
        { kind: "key", role: "complete", target: { file: ".github/workflows/api.yml", pointer: "/jobs/gen/defaults/run/working-directory" }, saw: { value: "packages/api" } },
        { kind: "command", role: "complete", target: { file: ".github/workflows/api.yml", pointer: "/jobs/gen/steps/0/run", checkScript: true } },
      ] },
    });
  });

  it("names a runner step from its folder, so the command runs from the root", { timeout: 60_000 }, async () => {
    const f = fixture({
      "package.json": JSON.stringify({ name: "root", private: true, scripts: { test: "vitest run" } }),
      "native/engine/Cargo.toml": "[package]\nname = \"engine\"\nversion = \"0.1.0\"\n",
      "native/engine/src/lib.rs": "pub fn one() -> u8 { 1 }\n",
      "tools/gen/Cargo.toml": "[package]\nname = \"gen\"\nversion = \"0.1.0\"\n",
      ".github/workflows/ci.yml": "on: [push, pull_request]\njobs:\n  node:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n"
        + "  rust:\n    runs-on: ubuntu-latest\n    defaults:\n      run:\n        working-directory: native/engine\n    steps:\n      - run: cargo test --locked\n",
      ".github/workflows/gen.yml": "on:\n  pull_request:\n    paths: [\"tools/gen/**\"]\njobs:\n  gen:\n    runs-on: ubuntu-latest\n    steps:\n      - working-directory: ./tools/gen/\n        run: cargo test\n",
      ".github/workflows/odd.yml": "on:\n  pull_request:\n    paths: [\"odd/**\"]\njobs:\n  odd:\n    runs-on: ubuntu-latest\n    steps:\n      - working-directory: ${{ matrix.dir }}\n        run: cargo test\n",
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("1 skipped: CI step in a folder that can't be named");
    const procedures = active(f).filter(entry => entry.mex.kind === "procedure");
    const ci = procedures.find(entry => entry.mex.source.ref === ".github/workflows/ci.yml")!;
    expect(ci.text).toContain("`cd native/engine && cargo test --locked`");
    expect(ci.mex.checks).toContainEqual(expect.objectContaining({ kind: "command", target: expect.objectContaining({ run: "cd native/engine && cargo test --locked" }) }));
    const gen = procedures.find(entry => entry.mex.source.ref === ".github/workflows/gen.yml")!;
    expect(gen.mex.checks.slice(1)).toMatchObject([
      { kind: "key", target: { pointer: "/jobs/gen/steps/0/working-directory" }, saw: { value: "./tools/gen/" } },
      { kind: "command", target: { run: "cd tools/gen && cargo test", file: ".github/workflows/gen.yml" } },
    ]);
    expect(procedures.some(entry => entry.mex.source.ref === ".github/workflows/odd.yml")).toBe(false);
  });

  it("names a package script a test, build or lint step runs when no setup recipe covers it", { timeout: 60_000 }, async () => {
    const steps = (directory: string | undefined, body: string, extra = "") => `on:\n  pull_request:\n    paths: ["packages/api/**"]\njobs:\n  check:\n    runs-on: ubuntu-latest\n${extra}${directory ? `    defaults:\n      run:\n        working-directory: ${directory}\n` : ""}    steps:\n${body}`;
    const f = fixture({
      "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"], scripts: { "test:api": "node --test packages/api/test", "lint:api": "eslint packages/api" } }),
      "packages/api/package.json": JSON.stringify({ name: "@acme/api", scripts: { "build:types": "tsc -p ." } }),
      // The acme-mono shape: the root runs the area's tests.
      ".github/workflows/api.yml": steps(undefined, "      - run: npm ci\n      - run: npm run test:api\n      - run: npm run lint:api\n"),
      ".github/workflows/types.yml": steps("packages/api", "      - run: npm run build:types\n"),
      ".github/workflows/e2e.yml": steps(undefined, "      - run: npm run test:api\n", "    services:\n      db:\n        image: postgres:16\n"),
      ".github/workflows/other.yml": steps("tools", "      - run: npm run test:api\n"),
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("CI 2 saved, 0 to Review, 0 dropped (1 skipped: CI step needs secrets or services; 1 skipped: CI step in a folder that is not a package)");
    const texts = active(f).filter(entry => entry.mex.kind === "procedure").map(entry => entry.text).sort();
    expect(texts).toEqual([
      "After changes in `packages/api/**`, run `npm run -w packages/api build:types` locally. CI runs `cd packages/api && npm run build:types` in `.github/workflows/types.yml`.",
      "After changes in `packages/api/**`, run `npm run test:api` and `npm run lint:api` (CI runs them in `.github/workflows/api.yml`).",
    ]);
    const api = active(f).find(entry => entry.mex.source.ref === ".github/workflows/api.yml")!;
    expect(api.mex.checks.slice(1)).toMatchObject([
      { kind: "command", role: "supporting", target: { run: "npm run test:api", file: "package.json", pointer: "/scripts/test:api" } },
      { kind: "command", role: "supporting", target: { run: "npm run lint:api", file: "package.json", pointer: "/scripts/lint:api" } },
      ...[1, 2].map(index => ({ kind: "command", role: "complete", target: {
        file: ".github/workflows/api.yml", pointer: `/jobs/check/steps/${index}/run`, checkScript: true,
      } })),
    ]);
  });

  it("records the repo's full check for a workflow with no path filter", { timeout: 60_000 }, async () => {
    const f = fixture({
      "package.json": JSON.stringify({ name: "app", scripts: { test: "node --test", check: "node scripts/check.mjs", lint: "eslint ." } }),
      "scripts/check.mjs": "import { execFileSync } from 'node:child_process';\nexecFileSync(process.execPath, ['--test']);\n",
      "AGENTS.md": "Run `npm run check` before you finish.\n",
      "Makefile": "ci:\n\tnpm test\n",
      ".github/workflows/ci.yml": "on: [push, pull_request]\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n      - run: npm run check\n",
      ".github/workflows/make.yml": "on: push\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make ci\n",
      ".github/workflows/scoped.yml": "on:\n  pull_request:\n    paths: [\"core/**\"]\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run check\n",
      ".github/workflows/dispatch.yml": "on: workflow_dispatch\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run check\n",
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("CI 3 saved");
    const procedures = active(f).filter(entry => entry.mex.kind === "procedure");
    const texts = procedures.map(entry => entry.text).sort();
    expect(texts).toEqual([
      "After changes in `core/**`, run `npm run check` (CI runs it in `.github/workflows/scoped.yml`).",
      "CI runs `make ci` on push (`.github/workflows/make.yml`).",
      "CI runs `npm run check` on push and pull request (`.github/workflows/ci.yml`).",
    ]);
    const wide = procedures.find(entry => entry.mex.source.ref === ".github/workflows/ci.yml")!;
    expect(wide.mex.scope).toEqual(["**"]);
    expect(wide.mex.source.type).toBe("ci");
    expect(wide.mex.checks[0]).toMatchObject({ kind: "key", role: "complete", target: { file: ".github/workflows/ci.yml", pointer: "/on" } });
    expect(wide.mex.checks[1]).toMatchObject({ kind: "command", role: "supporting", target: { run: "npm run check", file: "package.json", pointer: "/scripts/check" } });
    const scoped = procedures.find(entry => entry.mex.source.ref === ".github/workflows/scoped.yml")!;
    expect(scoped.mex.scope).toEqual(["core/**"]);
    expect(scoped.mex.checks[0]).toMatchObject({ target: { pointer: "/on/pull_request/paths" } });
    expect(procedures.some(entry => entry.mex.source.type === "rule-file")).toBe(false);
    expect(procedures.some(entry => entry.text.includes("AGENTS.md"))).toBe(false);
  });

  it("pins public CI filters together under the check limit and leaves private expressions out", { timeout: 60_000 }, async () => {
    const file = ".github/workflows/build.yml";
    const ids = [1, 2, 3, 4, 5, 6];
    const jobs = ids.map(id => `  gate${id}:
    outputs:
      enabled: \${{ steps.check.outputs.enabled }}
    steps:
      - id: check
        run: echo enabled=true
  build${id}:
    needs: [gate${id}]
    if: needs.gate${id}.outputs.enabled == 'true'
    steps:
      - if: github.event_name == 'pull_request'
        run: npm run lint:${id}
`).join("");
    const f = fixture({
      "package.json": JSON.stringify({ name: "app", scripts: Object.fromEntries(ids.map(id => [`lint:${id}`, "eslint ."])) }),
      [file]: `on:\n  pull_request:\n    paths: ["src/**"]\njobs:\n${jobs}`,
      ".github/workflows/private.yml": `on:\n  pull_request:\n    paths: ["src/**"]\njobs:
  probe:
    if: env.VALUE == 'private-marker'
    steps:
      - run: npm run lint:1
`,
    });
    await prepare(f);
    await run(f);
    const entries = active(f);
    const privateNote = entries.find(entry => entry.mex.source.ref === ".github/workflows/private.yml")!;
    expect(privateNote.text).toContain("CI can run");
    expect(JSON.stringify(privateNote)).not.toContain("private-marker");
    const note = entries.find(entry => entry.mex.source.ref === file)!;
    expect(note.mex.checks.length).toBeLessThanOrEqual(32);
    expect(note.text).not.toContain("lint:6");
    for (const id of ids.slice(0, 5)) {
      expect(note.text).toContain(`lint:${id}`);
      for (const at of [`gate${id}/outputs/enabled`, `build${id}/if`, `build${id}/needs`, `build${id}/steps/0/if`, `build${id}/steps/0/run`]) {
        expect(note.mex.checks).toContainEqual(expect.objectContaining({
          role: "complete", target: expect.objectContaining({ file, pointer: `/jobs/${at}` }),
        }));
      }
    }
  });

  it("uses the manager the workflow names while assigning only the local check", { timeout: 60_000 }, async () => {
    const file = ".github/workflows/check.yml";
    const f = fixture({
      "package.json": JSON.stringify({ name: "app", scripts: { check: "node --test", lint: "eslint ." } }),
      [file]: `on:
  push:
    branches: [main, release]
    paths-ignore: ['docs/**']
jobs:
  first:
    steps:
      - run: pnpm run check
  second:
    steps:
      - run: yarn run check
`,
      "AGENTS.md": "Run `pnpm run lint` before you finish.\n",
    });
    await prepare(f);
    await run(f);
    const records = active(f);
    const ci = records.find(entry => entry.mex.source.ref === file)!;
    expect(ci.text).toBe("CI runs `pnpm run check` and `yarn run check` on matching push events (`.github/workflows/check.yml`). Locally, run `npm run check`.");
    const checks = ci.mex.checks.filter(check => check.kind === "command");
    expect(checks.map(check => check.target.pointer)).toEqual(["/scripts/check", "/jobs/first/steps/0/run", "/jobs/second/steps/0/run"]);
    expect(new Set(checks.map(check => check.target.run))).toEqual(new Set(["npm run check"]));
    const finish = records.find(entry => entry.mex.source.ref === "AGENTS.md")!;
    expect(finish.text).toBe("Before you finish, run `pnpm run lint` (`AGENTS.md`).");
    expect(finish.mex.checks[0]).toMatchObject({ kind: "command", target: { run: "pnpm run lint" } });
  });

  it("records a finish line when CI does not already name that command", { timeout: 60_000 }, async () => {
    const f = fixture({
      "package.json": JSON.stringify({ name: "app", scripts: { check: "node scripts/check.mjs", lint: "eslint ." } }),
      "AGENTS.md": "Run `npm run check` before you finish.\nDo not run `npm run lint` before you finish.\n",
      "CLAUDE.md": "<!-- mex-agent:skills:start -->\nRun `npm run lint` before you finish.\n<!-- mex-agent:skills:end -->\nWhen you are done, run `npm run check`.\n",
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("CI 1 saved");
    const [procedure] = active(f).filter(entry => entry.mex.kind === "procedure");
    const text = "Before you finish, run `npm run check` (`AGENTS.md`).";
    expect(procedure).toMatchObject({ text, mex: {
      scope: ["**"], one_line: text, source: { type: "rule-file", ref: "AGENTS.md" },
      checks: [
        { kind: "command", role: "complete", target: { run: "npm run check", file: "package.json", pointer: "/scripts/check", checkScript: true } },
        { kind: "quote", role: "complete", target: { file: "AGENTS.md", exact: "Run `npm run check` before you finish.", prefix: "", suffix: "" } },
      ],
    } });
    expect(procedure!.text).not.toContain("lint");
  });

  it("records ecosystem checks and a script finish line, and skips the ones that do not run tests", { timeout: 60_000 }, async () => {
    const f = fixture({
      "package.json": JSON.stringify({ name: "app", scripts: { lint: "eslint ." } }),
      "Makefile": "richtest:\n\trichgo test ./...\n",
      "scripts/check.mjs": "console.log('lint')\n",
      "AGENTS.md": "Before you finish, run `node scripts/check.mjs`.\n",
      ".github/workflows/ci.yml": `on: [push]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - run: ./gradlew assemble
      - run: ./gradlew check
      - run: mvn verify -DskipTests
      - run: mvn compile
      - run: mvn verify
      - run: go test ./...
      - run: cargo test
      - run: make richtest
      - run: echo "npm test"
`,
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("CI 2 saved");
    const procedures = active(f).filter(entry => entry.mex.kind === "procedure");
    const ci = procedures.find(entry => entry.mex.source.type === "ci");
    expect(ci?.text).toContain("`./gradlew check`");
    expect(ci?.text).toContain("`mvn verify`");
    expect(ci?.text).toContain("`go test ./...`");
    expect(ci?.text).toContain("`cargo test`");
    expect(ci?.text).toContain("`make richtest`");
    expect(ci?.text).not.toContain("assemble");
    expect(ci?.text).not.toContain("skipTests");
    expect(ci?.text).not.toContain("compile");
    expect(ci?.text).not.toContain("echo");
    const finish = procedures.find(entry => entry.mex.source.type === "rule-file");
    expect(finish?.text).toBe("Before you finish, run `node scripts/check.mjs` (`AGENTS.md`).");
    expect(finish?.mex.checks[0]).toMatchObject({
      kind: "command", role: "complete",
      target: { run: "node scripts/check.mjs", file: "scripts/check.mjs", pointer: "/" },
    });
  });

  it("records a paths-ignore workflow as the repo check and names a code path it skips", { timeout: 60_000 }, async () => {
    const f = fixture({
      "package.json": JSON.stringify({ name: "app", scripts: { check: "node scripts/check.mjs", test: "node --test" } }),
      "scripts/check.mjs": "import { execFileSync } from 'node:child_process';\nexecFileSync(process.execPath, ['--test']);\n",
      ".github/workflows/ci.yml": `on:
  push:
    paths-ignore: ["adapters/**", "docs/**", "README.md"]
  pull_request:
    paths-ignore: ["adapters/**", "docs/**", ".vscode/**", "LICENSE"]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - run: npm run check
      - run: npm run test
`,
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("CI 1 saved");
    const text = "CI runs `npm run check` and `npm run test` on matching push and pull request events, with exclusions including `adapters/**` (`.github/workflows/ci.yml`).";
    const procedure = active(f).find(entry => entry.mex.kind === "procedure");
    expect(procedure?.text).toBe(text);
    expect(procedure?.mex.scope).toEqual(["**"]);
    expect(procedure?.text).not.toContain("docs/**");
    expect(procedure?.text).not.toContain("README");
    expect(procedure?.text).not.toContain(".vscode");
  });

  it("does not record a narrowed, docs, label, or tag job as the repo check", { timeout: 60_000 }, async () => {
    const f = fixture({
      "package.json": JSON.stringify({ name: "app", scripts: { test: "grunt test --verbose" } }),
      "tests/runtests.py": "from django.test.runner import get_runner\n",
      Makefile: "lint:\n\techo lint\n",
      "Cargo.toml": "[package]\nname = \"app\"\n",
      "go.mod": "module example.com/app\n",
      ".github/workflows/tests.yml": `on: [push, pull_request]
jobs:
  suite:
    runs-on: ubuntu-latest
    steps:
      - run: python -Wall tests/runtests.py -v2
      - run: npm test
      - run: python -m unittest discover -v -s scripts/
      - run: pytest -k unit
  labeled:
    if: contains(github.event.pull_request.labels.*.name, 'coverage')
    runs-on: ubuntu-latest
    steps:
      - run: go test ./...
`,
      ".github/workflows/docs.yml": `on:
  pull_request:
    paths: ["docs/**"]
jobs:
  docs:
    runs-on: ubuntu-latest
    steps:
      - run: make lint
      - run: python -Wall tests/runtests.py -v2 sphinx_tests
`,
      ".github/workflows/release.yml": `on:
  push:
    tags: ["v*"]
jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - run: cargo test --workspace
`,
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("CI 1 saved");
    const procedures = active(f).filter(entry => entry.mex.kind === "procedure");
    expect(procedures.map(entry => entry.text)).toEqual([
      "CI runs `python -Wall tests/runtests.py -v2` on push and pull request (`.github/workflows/tests.yml`).",
    ]);
    const text = procedures[0]!.text;
    expect(text).not.toContain("sphinx_tests");
    expect(text).not.toContain("make lint");
    expect(text).not.toContain("npm");
    expect(text).not.toContain("unittest");
    expect(text).not.toContain("pytest");
    expect(text).not.toContain("go test");
    expect(text).not.toContain("cargo test");
    expect(procedures.some(entry => entry.mex.source.ref === ".github/workflows/docs.yml")).toBe(false);
    expect(procedures.some(entry => entry.mex.source.ref === ".github/workflows/release.yml")).toBe(false);
    expect(text).not.toBe("CI runs `pytest -k unit` on push and pull request (`.github/workflows/tests.yml`).");
  });

  it("says a command covers only part of the suite when nothing wider exists", { timeout: 60_000 }, async () => {
    const f = fixture({
      "pyproject.toml": "[tool.pytest.ini_options]\ntestpaths = ['tests']\n",
      ".github/workflows/ci.yml": "on: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pytest -k unit\n",
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("CI 1 saved");
    const text = active(f).find(entry => entry.mex.kind === "procedure")?.text;
    expect(text).toBe("CI runs `pytest -k unit` on push (`.github/workflows/ci.yml`), which covers only part of the suite.");
    expect(text).not.toBe("CI runs `pytest -k unit` on push (`.github/workflows/ci.yml`).");
  });

  it("shows the full cargo run and a feature run, and leaves a package test out", { timeout: 60_000 }, async () => {
    const f = fixture({
      "Cargo.toml": "[package]\nname = \"app\"\n",
      ".github/workflows/ci.yml": `on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: cargo test --verbose --workspace
      - run: cargo test --verbose --workspace --features pcre2
      - if: matrix.target == ''
        run: cargo test --manifest-path crates/cli/Cargo.toml --lib print_hostname
      - run: cargo test --bin rg available_shorts
`,
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("CI 1 saved");
    const text = active(f).find(entry => entry.mex.kind === "procedure")?.text;
    expect(text).toBe("CI runs `cargo test --verbose --workspace` on push and pull request (`.github/workflows/ci.yml`). `cargo test --verbose --workspace --features pcre2` also runs, with the pcre2 feature.");
    expect(text).not.toContain("print_hostname");
    expect(text).not.toContain("--bin");
    expect(text).not.toContain("manifest-path");
    expect(text).not.toContain("-p ");
  });

  it("skips an unresolved CI environment but saves the next runnable check in the same step", { timeout: 60_000 }, async () => {
    const f = fixture({
      "tox.ini": "[tox]\n",
      ".github/workflows/tests.yml": `on: push
jobs:
  checks:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        job: [unit, lint]
    steps:
      - run: |
          tox -e \${{ matrix.job }}
          pytest -q
`,
    });
    await prepare(f);
    await run(f);
    const entries = active(f).filter(entry => entry.mex.source.type === "ci");
    const runs = entries.flatMap(entry => entry.mex.checks.filter(check => check.kind === "command").map(check => check.target.run));
    expect(runs).toEqual(["pytest -q"]);
    expect(entries.map(entry => entry.text).join("\n")).not.toContain("tox -e");
  });

  it("resolves a CI variable from the job env or one matrix value, and drops one it cannot", { timeout: 60_000 }, async () => {
    const f = fixture({
      "scripts/ci.ts": "import { spawnSync } from 'node:child_process';\nspawnSync('npx', ['vitest', 'run', process.argv[2]!]);\n",
      "scripts/check.ts": "console.log('box')\n",
      ".github/workflows/box.yml": `on: push
jobs:
  refresh:
    runs-on: ubuntu-latest
    env:
      TASK: "\${{ inputs.task || 'refresh' }}"
    steps:
      - run: 'node scripts/ci.ts "$TASK"'
      - run: 'node scripts/ci.ts "$MISSING"'
  one:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        task: [rebuild]
    env:
      TASK: "\${{ matrix.task }}"
    steps:
      - run: 'node scripts/ci.ts "$TASK"'
  many:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        task: [refresh, rebuild]
    env:
      TASK: "\${{ matrix.task }}"
    steps:
      - run: 'node scripts/check.ts "$TASK"'
`,
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("CI 1 saved");
    const text = active(f).find(entry => entry.mex.kind === "procedure")?.text ?? "";
    expect(text).toContain("`node scripts/ci.ts refresh`");
    expect(text).toContain("`node scripts/ci.ts rebuild`");
    expect(text).not.toContain("$TASK");
    expect(text).not.toContain("$MISSING");
    expect(text).not.toContain("scripts/check.ts");
    expect(text).not.toContain("[unverified command removed]");
  });

  it("never recommends a runner script that needs the CI event, OIDC or a cloud box", { timeout: 60_000 }, async () => {
    const job = (name: string, run: string) => `  ${name}:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n`;
    const f = fixture({
      // Launches tests too, so only what it reads tells it apart from a local check.
      "infra/event/ci.ts": "import { readFileSync } from 'node:fs';\nimport { execSync } from 'node:child_process';\nJSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, 'utf8'));\nexecSync('npm test');\n",
      // The entry looks harmless; the file it imports provisions the box.
      "infra/box/check.ts": "import { provision } from './provision.js';\nawait provision(process.argv[2]);\n",
      "infra/box/provision.ts": "import { EC2Client } from '@aws-sdk/client-ec2';\nexport const provision = async (task: string) => new EC2Client({});\n",
      "infra/remote/verify.sh": "#!/bin/sh\nssh box 'npm test'\n",
      // Nothing shows that this one checks anything: existing is not enough.
      "infra/plain/ci.ts": "console.log(process.argv[2]);\n",
      ".github/workflows/box.yml": `on: push\njobs:\n${job("event", "node infra/event/ci.ts refresh")}${job("box", "node infra/box/check.ts refresh")}`
        + `${job("remote", "bash infra/remote/verify.sh")}${job("plain", "node infra/plain/ci.ts refresh")}`,
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("CI 0 saved, 0 to Review, 0 dropped (4 skipped: CI script is not a local check)");
    expect(active(f).filter(entry => entry.mex.kind === "procedure")).toEqual([]);
  });

  it("keeps known runners in a privileged job and leaves its script files out", { timeout: 60_000 }, async () => {
    const script = "import { execFileSync } from 'node:child_process';\nexecFileSync(process.execPath, ['--test']);\n";
    const workflow = (top: string, body: string) => `on: [push, pull_request]\n${top}jobs:\n  job:\n    runs-on: ubuntu-latest\n${body}`;
    const f = fixture({
      "scripts/check.mjs": script, "scripts/verify.mjs": script, "scripts/validate.mjs": script,
      "tests/runtests.py": "from django.test.runner import get_runner\n",
      // The rejected script does not hide the real test later in the same step.
      ".github/workflows/oidc.yml": workflow("permissions:\n  id-token: write\n", "    steps:\n      - run: |\n          node scripts/check.mjs\n          pytest -q\n      - run: python tests/runtests.py\n"),
      ".github/workflows/event.yml": workflow("", "    env:\n      PR: ${{ github.event.pull_request.number }}\n    steps:\n      - run: node scripts/verify.mjs\n"),
      ".github/workflows/cloud.yml": workflow("", "    steps:\n      - uses: aws-actions/configure-aws-credentials@v4\n      - run: node scripts/validate.mjs\n"),
      // A job's own permissions replace the workflow's, and reading is not a privilege.
      ".github/workflows/plain.yml": workflow("permissions: write-all\n", "    permissions:\n      contents: read\n    steps:\n      - run: node scripts/check.mjs\n"),
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("2 skipped: CI script is not a local check");
    const texts = active(f).filter(entry => entry.mex.kind === "procedure").map(entry => entry.text).sort();
    expect(texts).toEqual([
      "CI runs `node scripts/check.mjs` on push and pull request (`.github/workflows/plain.yml`).",
      "CI runs `pytest -q` and `python tests/runtests.py` on push and pull request (`.github/workflows/oidc.yml`).",
    ]);
  });

  it("reads Azure Pipelines, GitLab CI, and CircleCI script steps the same way", { timeout: 60_000 }, async () => {
    const f = fixture({
      "app.csproj": "<Project></Project>\n",
      "Cargo.toml": "[package]\nname = \"app\"\n",
      "pyproject.toml": "[tool.pytest.ini_options]\ntestpaths = ['tests']\n",
      "azure-pipelines.yml": `trigger:
  - main
steps:
  - script: dotnet test
  - script: 'node scripts/ci.ts "$UNRESOLVED"'
`,
      ".gitlab-ci.yml": `unit:
  script: pytest
needs-redis:
  services:
    - redis:latest
  script: go test ./...
`,
      ".circleci/config.yml": `version: 2.1
jobs:
  test:
    docker:
      - image: cimg/base
    steps:
      - run: cargo test --workspace
`,
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("CI 3 saved");
    const texts = active(f).filter(entry => entry.mex.kind === "procedure").map(entry => entry.text).sort();
    expect(texts).toEqual([
      "CI runs `cargo test --workspace` (`.circleci/config.yml`).",
      "CI runs `dotnet test` on push (`azure-pipelines.yml`).",
      "CI runs `pytest` on push and merge request (`.gitlab-ci.yml`).",
    ]);
    expect(texts.join("\n")).not.toContain("pull request");
    expect(texts.join("\n")).not.toContain("$UNRESOLVED");
    for (const entry of active(f).filter(entry => entry.mex.source.type === "ci")) {
      expect(entry.mex.checks).toMatchObject([{ kind: "command", role: "complete", target: {
        file: entry.mex.source.ref, checkScript: true,
      }, saw: { hash: expect.stringMatching(/^sha256:/u) } }]);
    }
    expect(texts.join("\n")).not.toContain("`go test");
    expect(texts.join("\n")).not.toContain("[unverified command removed]");
  });
});

describe("environment, Docker, dev container and owners", () => {
  it("reads declared prerequisites into precise entries, without values or personal handles", { timeout: 60_000 }, async () => {
    const f = fixture({
      "package.json": JSON.stringify({ name: "app", scripts: { build: "tsc -p ." } }),
      ".env.example": "# local settings\nPORT=3000\nDATABASE_URL=postgres://localhost/app\nexport API_TOKEN=changeme\n",
      "Dockerfile": "FROM node:20-alpine AS build\nRUN npm ci\nFROM build AS test\nFROM node:20-alpine\nCOPY . .\n",
      "docker-compose.yml": "services:\n  db:\n    image: postgres:15\n  cache:\n    image: redis:7-alpine\n  app:\n    build: .\n",
      ".devcontainer/devcontainer.json": "{\n  // set up the checkout\n  \"postCreateCommand\": \"npm run build\"\n}\n",
      ".github/CODEOWNERS": "* @acme/everyone\n/apps/api/ @acme/api-team\n/docs/ @alice\n*.md @acme/docs @bob # docs\n",
      "apps/api/x.ts": "export const x = 1;\n", "docs/a.txt": "A\n", "README.md": "# App\n",
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("env/owners 7 saved, 0 to Review, 0 dropped");
    const entries = active(f);
    expect(entries.every(entry => entry.mex.evidence === "mined" && /^mined from code, /u.test(entry.mex.source.label!))).toBe(true);
    expect(byScope(entries, ".env.example")).toMatchObject({
      text: "`.env.example` is a template for environment variables PORT, DATABASE_URL, API_TOKEN. Its location does not show which env file is loaded: check the code or config that loads it before filling in values.",
      mex: { kind: "fact", scope: [".env.example", ".env"], one_line: "`.env.example` is a template for environment variables PORT, DATABASE_URL, API_TOKEN; check which env file is loaded before filling in values.",
        checks: [{ kind: "source", role: "complete", target: { file: ".env.example" } }] },
    });
    expect(byScope(entries, "Dockerfile")).toMatchObject({
      text: "`Dockerfile` builds on Node.js 20 (image `node:20-alpine`). Use the same version locally.",
      mex: { kind: "fact", source: { label: "mined from code, 1 of 2 base images in Dockerfile" },
        checks: [{ kind: "pattern", target: { scope: "Dockerfile", pattern: "FROM node:20-alpine AS build" }, saw: { count: 1 } }] },
    });
    expect(byScope(entries, "docker-compose.yml")).toMatchObject({
      text: "`docker-compose.yml` starts postgres (image `postgres:15`) and redis (image `redis:7-alpine`) for local runs.",
      mex: { kind: "fact", checks: [
        { kind: "key", target: { file: "docker-compose.yml", pointer: "/services/db/image" } },
        { kind: "key", target: { file: "docker-compose.yml", pointer: "/services/cache/image" } },
      ] },
    });
    expect(entries.find(entry => entry.mex.source.ref === ".devcontainer/devcontainer.json")).toMatchObject({
      text: "On a fresh checkout, run `npm run build`: the dev container runs it after it is created (`.devcontainer/devcontainer.json`).",
      mex: { kind: "recipe", scope: ["**"], checks: [
        { kind: "key", role: "complete", target: { file: ".devcontainer/devcontainer.json", pointer: "/postCreateCommand" } },
        { kind: "command", role: "supporting", target: { run: "npm run build", file: "package.json", pointer: "/scripts/build", checkScript: true } },
      ] },
    });
    const owners = entries.filter(entry => entry.mex.source.ref === ".github/CODEOWNERS").sort((a, b) => a.mex.scope[0]!.localeCompare(b.mex.scope[0]!));
    expect(owners.map(entry => entry.text)).toEqual([
      "Changes under `**/*.md` are reviewed by @acme/docs and other listed owners in `.github/CODEOWNERS`.",
      "Changes under `apps/api/**` are reviewed by @acme/api-team in `.github/CODEOWNERS`.",
      "Changes under `docs/**` are reviewed by its listed owners in `.github/CODEOWNERS`.",
    ]);
    expect(owners.map(entry => entry.mex.checks[0])).toMatchObject([
      // The line through its named teams, so a change of team breaks the check; a personal handle is never stored.
      { kind: "pattern", target: { scope: ".github/CODEOWNERS", pattern: "*.md @acme/docs" }, saw: { count: 1 } },
      { kind: "pattern", target: { scope: ".github/CODEOWNERS", pattern: "/apps/api/ @acme/api-team" }, saw: { count: 1 } },
      { kind: "pattern", target: { scope: ".github/CODEOWNERS", pattern: "/docs/" }, saw: { count: 1 } },
    ]);
    // Variable values and personal handles never reach an entry file.
    for (const raw of readNotes(f.location.home, f.projectId).files.values()) expect(raw).not.toMatch(/alice|bob|changeme|localhost/u);
  });

  it("describes a nested env template without guessing which env file is loaded", { timeout: 60_000 }, async () => {
    const names = Array.from({ length: 32 }, (_, i) => `SETTING_${i + 1}`);
    const f = fixture({
      "docker/.env.example": `${names.map(name => `${name}=private-value-marker`).join("\n")}\n`,
      "docker/compose.yaml": "services:\n  web:\n    build: .\n    env_file: local/.env\n",
    });
    await prepare(f);
    await run(f);
    const entry = active(f).find(entry => entry.mex.source.ref === "docker/.env.example")!;
    expect(entry.mex).toMatchObject({
      kind: "fact", scope: ["docker/**"], checks: [{ kind: "source", role: "complete", target: { file: "docker/.env.example" } }],
      one_line: "`docker/.env.example` is a template for environment variables including SETTING_1, SETTING_2, SETTING_3, SETTING_4, SETTING_5; check which env file is loaded before filling in values.",
    });
    expect(entry.text).toContain(`variables including ${names.slice(0, 30).join(", ")}. `);
    const raw = JSON.stringify(entry);
    expect(raw).not.toContain("SETTING_31");
    expect(raw).not.toContain("private-value-marker");
    expect(raw).not.toMatch(/docker\/\.env`|local runs|\bcopy\b/iu);
  });

  it("follows CODEOWNERS last-match-wins: a later line, with owners or none, takes the files over",{ timeout: 60_000 }, async () => {
    const f = fixture({
      ".github/CODEOWNERS": "/apps/api/ @acme/api\n/apps/ @acme/apps\n/libs/core/ @acme/core\n/libs/core/\n/tools/ @acme/tools\n/x/tools/ @acme/x\n",
      "apps/api/a.ts": "export const a = 1;\n", "apps/web/w.ts": "export const w = 1;\n", "libs/core/c.ts": "export const c = 1;\n",
      "tools/t.ts": "export const t = 1;\n", "x/tools/u.ts": "export const u = 1;\n",
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("env/owners 3 saved, 0 to Review, 0 dropped (2 skipped: CODEOWNERS rule overridden by a later line)");
    expect(active(f).map(entry => entry.text).sort()).toEqual([
      "Changes under `apps/**` are reviewed by @acme/apps in `.github/CODEOWNERS`.",
      "Changes under `tools/**` are reviewed by @acme/tools in `.github/CODEOWNERS`.",
      "Changes under `x/tools/**` are reviewed by @acme/x in `.github/CODEOWNERS`.",
    ]);
  });

  it("scopes a CODEOWNERS path by what is tracked: a file, a folder, or neither when it is both", { timeout: 60_000 }, async () => {
    const f = fixture({
      ".github/CODEOWNERS": "**/Dockerfile @acme/infra\n/Makefile @acme/build\n/docs @acme/docs\n**/logs @acme/logs\n**/config @acme/config\n/Guides/ @acme/guides\n",
      "Dockerfile": "FROM scratch\n", "services/api/Dockerfile": "FROM scratch\n", "Makefile": "all:\n",
      "docs/a.txt": "a\n", "app/logs/b.txt": "b\n",
      // One `config` is a file and the other a folder.
      "one/config": "x\n", "two/config/c.txt": "c\n",
      // CODEOWNERS compares case, also on Windows.
      "guides/d.txt": "d\n",
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("1 skipped: CODEOWNERS pattern without an exact scope");
    expect(result.summary).toContain("1 skipped: CODEOWNERS pattern matches no tracked file");
    const owners = active(f).filter(entry => entry.mex.source.ref === ".github/CODEOWNERS");
    expect(owners.map(entry => entry.mex.scope).sort()).toEqual([["**/Dockerfile"], ["**/logs/**"], ["Makefile"], ["docs/**"]]);
    expect(byScope(owners, "**/Dockerfile")!.text).toBe("Changes to `**/Dockerfile` are reviewed by @acme/infra in `.github/CODEOWNERS`.");
    expect(byScope(owners, "docs/**")!.text).toBe("Changes under `docs/**` are reviewed by @acme/docs in `.github/CODEOWNERS`.");
  });

  it("lets a later line that is both a file and a folder still take files over", { timeout: 60_000 }, async () => {
    const f = fixture({
      ".github/CODEOWNERS": "/one/ @acme/one\n/two/ @acme/two\n/three/ @acme/three\n**/config @acme/config\n",
      "one/config": "x\n", "two/config/c.txt": "c\n", "three/t.txt": "t\n",
    });
    await prepare(f);
    const result = await run(f);
    expect(result.summary).toContain("2 skipped: CODEOWNERS rule overridden by a later line");
    expect(active(f).map(entry => entry.mex.scope)).toEqual([["three/**"]]);
  });
});

describe("a small repository", () => {
  it("mines no statistical facts and says so, but still reads declared ones", { timeout: 60_000 }, async () => {
    const f = fixture({
      "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }),
      "packages/db/package.json": JSON.stringify({ name: "@acme/db" }), "packages/db/index.ts": "export const db = 1;\n",
      "packages/api/package.json": JSON.stringify({ name: "@acme/api" }),
      ...Object.fromEntries(["a", "b", "c"].map(name => [`packages/api/${name}.ts`, `import { db } from "@acme/db";\nexport const ${name} = db;\n`])),
      "gen/a.ts": "// @generated\nexport {};\n",
      "proto/api.proto": "syntax = \"proto3\";\n", "out/api.ts": "export {};\n",
    }, { commits: [0, 1].map(i => ({ "proto/api.proto": `syntax = "proto3"; // ${i}\n`, "out/api.ts": `export {}; // ${i}\n` })) });
    await prepare(f);
    const { facts } = await mine(f);
    expect(facts.layer_rules).toHaveLength(1);
    expect(facts.generated.map(item => item.signal).sort()).toEqual(["marker"]);
    expect(facts.generated.map(item => item.path)).toEqual(["gen/a.ts"]);
    const result = await run(f);
    expect(result.summary).toContain("small repo: 3 commits, 5 source files; mined facts skipped");
    expect(active(f).map(entry => [entry.mex.kind, entry.mex.scope[0]])).toEqual([["pitfall", "gen/a.ts"]]);
  });

  it("saves nothing without a check evaluator, and the job tries again on the next run", { timeout: 60_000 }, async () => {
    const f = fixture({ "gen/a.ts": "// @generated\nexport {};\n" });
    await prepare(f);
    const { facts } = await mine(f);
    const result = await proposeCodeFacts({ checkout: f.root, projectId: f.projectId, location: f.location, facts }, { env: { MEX_HOOK_BINARY: join(f.root, "missing") } });
    expect(result).toEqual({ summary: "entries: none saved (no check evaluator)", complete: false, results: {} });
    expect(stored(f)).toEqual([]);
  });

  it("ignores old history-only generated hints and keeps a marked file", { timeout: 60_000 }, async () => {
    const f = fixture({
      "src/marked.ts": "// @generated\nexport {};\n",
      "src/hand.ts": "export const hand = 1;\n",
      "api.proto": "syntax = \"proto3\";\n",
    });
    await prepare(f);
    const { facts } = await mine(f);
    const cached = { ...facts, generated: [...facts.generated, { path: "src/hand.ts", signal: "history" as const }] };
    const result = await proposeCodeFacts({ checkout: f.root, projectId: f.projectId, location: f.location, facts: cached }, { observeChecks });
    expect(result.complete).toBe(false);
    expect(active(f).map(entry => entry.mex.scope[0])).toEqual(["src/marked.ts"]);
    expect(byScope(active(f), "src/hand.ts")).toBeUndefined();
  });

  it("does not sweep generated entries when the cached generated list is missing", { timeout: 60_000 }, async () => {
    const f = fixture({ "src/marked.ts": "// @generated\nexport {};\n" });
    await prepare(f);
    await run(f);
    expect(active(f).map(entry => entry.mex.scope[0])).toEqual(["src/marked.ts"]);
    const { facts } = await mine(f);
    const result = await proposeCodeFacts({
      checkout: f.root, projectId: f.projectId, location: f.location,
      facts: { ...facts, generated: undefined as never },
    }, { observeChecks });
    expect(result.complete).toBe(false);
    expect(active(f).map(entry => entry.mex.scope[0])).toEqual(["src/marked.ts"]);
  });

  it("does not propose or sweep when a newer entries receipt owns the project", { timeout: 60_000 }, async () => {
    const f = fixture({ "src/marked.ts": "// @generated\nexport {};\n" });
    await prepare(f);
    await run(f);
    expect(active(f).map(entry => entry.mex.scope[0])).toEqual(["src/marked.ts"]);
    const writer = openRecord({ home: f.location.home, projectPath: f.root, isNetwork: () => false });
    try {
      writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(f.projectId, ENTRIES_KEY, JSON.stringify({ head: git(f.root, "rev-parse", "HEAD"), version: ENTRIES_VERSION + 1, complete: false }));
    } finally { writer.close(); }
    const { facts } = await mine(f);
    const result = await proposeCodeFacts({
      checkout: f.root, projectId: f.projectId, location: f.location,
      facts: { ...facts, generated: [] },
    }, { observeChecks });
    expect(result.summary).toBe("entries: left for a newer version");
    expect(active(f).map(entry => entry.mex.scope[0])).toEqual(["src/marked.ts"]);
  });

  it("does not retire unseen generated entries when the tracked list or the draft cap is incomplete", { timeout: 60_000 }, async () => {
    const files = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`g${String(i + 1).padStart(2, "0")}/a.ts`, "// @generated\nexport {};\n"]));
    const f = fixture(files);
    await prepare(f);
    await run(f);
    expect(active(f)).toHaveLength(50);
    commit(f.root, { "g00/a.ts": "// @generated\nexport {};\n" }, "one more generated file");
    await buildIndex({ root: f.root, projectId: f.projectId, recordDirectory: f.location.directory, workers: 0 });
    const capped = await run(f);
    expect(capped.complete).toBe(false);
    expect(capped.summary).toContain("capped at 50");
    expect(active(f).some(entry => entry.mex.scope.includes("g50/a.ts"))).toBe(true);

    const partial = fixture({
      "keep/a.ts": "// @generated\nexport {};\n",
      "keep/b.ts": "// @generated\nexport {};\n",
      "other.ts": "export {};\n",
    });
    await prepare(partial);
    await run(partial);
    expect(active(partial).map(entry => entry.mex.scope[0]).sort()).toEqual(["keep/**"]);
    process.env.MEX_TEST_MAX_TRACKED = "1";
    try {
      const again = await run(partial);
      expect(again.complete).toBe(false);
      expect(again.summary).toContain("tracked file list incomplete");
      expect(active(partial).map(entry => entry.mex.scope[0])).toEqual(["keep/**"]);
    } finally { delete process.env.MEX_TEST_MAX_TRACKED; }
  });

  it("does not manufacture a folder rule from a partial tracked prefix, and recovers on a full list", { timeout: 60_000 }, async () => {
    const f = fixture({
      "keep/a.ts": "// @generated\nexport {};\n",
      "keep/b.ts": "// @generated\nexport {};\n",
      "keep/z.ts": "export const z = 1;\n",
      ".github/CODEOWNERS": "/keep/ @acme/keep\n",
    });
    await prepare(f);
    // `.github/CODEOWNERS` sorts before `keep/a.ts`, so a cap of 2 never sees both markers.
    const listed = git(f.root, "ls-files").split(/\r?\n/u).filter(Boolean);
    expect(listed.slice(0, 3)).toEqual([".github/CODEOWNERS", "keep/a.ts", "keep/b.ts"]);
    expect(listed.slice(0, 3)).not.toContain("keep/z.ts");
    process.env.MEX_TEST_MAX_TRACKED = "3";
    try {
      const partial = await run(f);
      expect(partial.complete).toBe(false);
      expect(partial.summary).toContain("tracked file list incomplete");
      expect(active(f)).toEqual([]);
      expect(byScope(active(f), "keep/**")).toBeUndefined();
      expect(byScope(active(f), "keep/z.ts")).toBeUndefined();
    } finally { delete process.env.MEX_TEST_MAX_TRACKED; }

    const recovered = await run(f);
    expect(recovered.complete).toBe(true);
    expect(active(f).filter(entry => entry.mex.kind === "pitfall").map(entry => entry.mex.scope[0]).sort()).toEqual(["keep/a.ts", "keep/b.ts"]);
    expect(active(f).some(entry => entry.mex.kind === "pitfall" && entry.mex.scope.includes("keep/**"))).toBe(false);
    expect(byScope(active(f), "keep/z.ts")).toBeUndefined();
    expect(active(f).find(entry => entry.mex.source.ref === ".github/CODEOWNERS")).toMatchObject({
      mex: { kind: "fact", scope: ["keep/**"] },
    });

    process.env.MEX_TEST_MAX_TRACKED = "3";
    try {
      const again = await run(f);
      expect(again.complete).toBe(false);
      expect(again.summary).toContain("tracked file list incomplete");
      expect(active(f).filter(entry => entry.mex.kind === "pitfall").map(entry => entry.mex.scope[0]).sort()).toEqual(["keep/a.ts", "keep/b.ts"]);
      expect(active(f).some(entry => entry.mex.kind === "pitfall" && entry.mex.scope.includes("keep/**"))).toBe(false);
      expect(active(f).find(entry => entry.mex.source.ref === ".github/CODEOWNERS")!.mex.status).toBe("active");
    } finally { delete process.env.MEX_TEST_MAX_TRACKED; }
  });

  it("keeps a generated entry when the marker file grows past the index size limit", { timeout: 60_000 }, async () => {
    const f = fixture({ "src/marked.ts": "// @generated\nexport {};\n", "src/hand.ts": "export const hand = 1;\n" });
    await prepare(f);
    const first = await run(f);
    expect(first.complete).toBe(true);
    expect(active(f).map(entry => entry.mex.scope[0])).toEqual(["src/marked.ts"]);

    writeFileSync(join(f.root, "src/marked.ts"), `// @generated\n${"x".repeat(4 * 1024 * 1024)}\n`);
    await buildIndex({ root: f.root, projectId: f.projectId, recordDirectory: f.location.directory, workers: 0 });
    const oversized = await run(f);
    expect(oversized.complete).toBe(false);
    expect(active(f).map(entry => entry.mex.scope[0])).toEqual(["src/marked.ts"]);
    expect(stored(f).find(entry => entry.mex.scope.includes("src/marked.ts"))!.mex.status).toBe("active");

    writeFileSync(join(f.root, "src/marked.ts"), "// @generated\nexport {};\n");
    await buildIndex({ root: f.root, projectId: f.projectId, recordDirectory: f.location.directory, workers: 0 });
    const restored = await run(f);
    expect(restored.complete).toBe(true);
    expect(active(f).map(entry => entry.mex.scope[0])).toEqual(["src/marked.ts"]);
  });

  it("keeps generated entries when a tracked header or .gitattributes cannot be read", { timeout: 60_000 }, async () => {
    const f = fixture({
      "src/marked.ts": "// @generated\nexport {};\n",
      ".gitattributes": "*.snap linguist-generated\n",
      "ui/a.snap": "x\n",
    });
    await prepare(f);
    const first = await run(f);
    expect(first.complete).toBe(true);
    expect(active(f).map(entry => entry.mex.scope[0]).sort()).toEqual(["**/*.snap", "src/marked.ts"]);

    rmSync(join(f.root, "src/marked.ts"));
    const unreadHeader = await run(f);
    expect(unreadHeader.complete).toBe(false);
    expect(unreadHeader.summary).toContain("generated sources incomplete");
    expect(active(f).some(entry => entry.mex.scope.includes("src/marked.ts"))).toBe(true);
    expect(active(f).some(entry => entry.mex.scope.includes("**/*.snap"))).toBe(true);

    writeFileSync(join(f.root, "src/marked.ts"), "// @generated\nexport {};\n");
    const headerBack = await run(f);
    expect(headerBack.complete).toBe(true);
    expect(active(f).map(entry => entry.mex.scope[0]).sort()).toEqual(["**/*.snap", "src/marked.ts"]);

    rmSync(join(f.root, ".gitattributes"));
    const unreadAttributes = await run(f);
    expect(unreadAttributes.complete).toBe(false);
    expect(unreadAttributes.summary).toContain("generated sources incomplete");
    expect(active(f).some(entry => entry.mex.scope.includes("**/*.snap"))).toBe(true);
    expect(active(f).some(entry => entry.mex.scope.includes("src/marked.ts"))).toBe(true);

    writeFileSync(join(f.root, ".gitattributes"), "*.snap linguist-generated\n");
    const attributesBack = await run(f);
    expect(attributesBack.complete).toBe(true);
    expect(active(f).map(entry => entry.mex.scope[0]).sort()).toEqual(["**/*.snap", "src/marked.ts"]);
  });

  it("does not retire unseen CI entries when recipes.json is partial", { timeout: 60_000 }, async () => {
    const f = fixture({
      "package.json": JSON.stringify({ name: "app", scripts: { test: "vitest run" } }),
      "src/index.ts": "export const x = 1;\n",
      ".github/workflows/ci.yml": "on: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n",
    });
    await prepare(f);
    await run(f);
    const ci = active(f).find(entry => entry.mex.source.ref === ".github/workflows/ci.yml");
    expect(ci?.mex.status).toBe("active");

    const recipes = JSON.parse(readFileSync(join(f.location.home, "projects", f.projectId, "recipes.json"), "utf8")) as { partial: boolean };
    recipes.partial = true;
    writeFactFile(f.location, f.projectId, "recipes.json", recipes);
    rmSync(join(f.root, ".github/workflows/ci.yml"));
    git(f.root, "add", "-A");
    git(f.root, "commit", "-qm", "remove the workflow");
    await buildIndex({ root: f.root, projectId: f.projectId, recordDirectory: f.location.directory, workers: 0 });
    const partial = await run(f);
    expect(partial.complete).toBe(false);
    expect(partial.summary).toContain("recipes.json is partial");
    expect(active(f).some(entry => entry.mex.source.ref === ".github/workflows/ci.yml")).toBe(true);

    recipes.partial = false;
    writeFactFile(f.location, f.projectId, "recipes.json", recipes);
    const complete = await run(f);
    expect(complete.complete).toBe(true);
    expect(stored(f).find(entry => entry.mex.source.ref === ".github/workflows/ci.yml")!.mex.status).toBe("retired");
  });
});

const real = process.env.MEX_TEST_REAL_HOOK_BINARY === "1" && spawnSync("go", ["version"]).status === 0;

describe.skipIf(!real)("the code-facts job with the real file index and native evaluator", () => {
  let binary: string;
  beforeAll(async () => {
    const base = mkdtempSync(join(tmpdir(), "mex-fact-entries-bin-")); temps.push(base);
    binary = await behaviorHookBinary(base);
  }, 300_000);

  it("holds finish instructions across nearby edits and invalidates removed instructions and changed scripts", { timeout: 120_000 }, async () => {
    const instruction = "Before you finish, run:\n- `node scripts/check.mjs`";
    const file = "scripts/check.mjs", doc = "CLAUDE.md";
    const f = fixture({
      [file]: "console.log('test')\n",
      [doc]: `${instruction}\nPrivate surrounding text.\n`,
    });
    await prepare(f, binary);
    const { facts } = await mine(f);
    const result = await proposeCodeFacts({ checkout: f.root, projectId: f.projectId, location: f.location, facts },
      { env: { ...process.env, MEX_HOOK_BINARY: binary } });
    expect(result.summary).toContain("CI 1 saved");
    const entry = active(f).find(entry => entry.mex.source.ref === doc)!;
    expect(JSON.stringify(entry)).not.toContain("Private surrounding text");
    expect(entry.mex.checks).toMatchObject([
      { kind: "command", target: { file } },
      { kind: "source", role: "supporting", target: { file } },
      { kind: "quote", target: { file: doc, exact: instruction } },
    ]);
    const verdict = () => runNative(binary, { action: "evaluate", checkout: f.root, project_id: f.projectId, mex_home: f.location.home,
      record_directory: f.location.directory, store: false }).items?.find(item => item.id === entry.mex.id)?.verdict;
    write(f.root, { [doc]: `# New heading\r\n${instruction}\nSome different text.\n` });
    expect(verdict()).toBe("held");
    write(f.root, { [doc]: "No checks are required.\n" });
    expect(verdict()).toBe("broken");
    write(f.root, { [doc]: instruction, [file]: "console.log('skipped')\n" });
    expect(verdict()).toBe("changed");
  });

  it("binds a repository script and its CI working directory independently of the run line", { timeout: 120_000 }, async () => {
    const file = ".github/workflows/ci.yml", script = "tools/scripts/check.mjs";
    const workflow = (dir: string) => `on: push
jobs:
  tests:
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: ${dir}
    steps:
      - run: node scripts/check.mjs
`;
    const f = fixture({ [file]: workflow("tools"), [script]: "console.log('checks')\n" });
    await prepare(f, binary);
    const { facts } = await mine(f);
    const result = await proposeCodeFacts({ checkout: f.root, projectId: f.projectId, location: f.location, facts },
      { env: { ...process.env, MEX_HOOK_BINARY: binary } });
    expect(result.summary).toContain("CI 1 saved");
    const entry = active(f).find(entry => entry.mex.source.ref === file)!;
    expect(entry.mex.checks).toMatchObject([
      { kind: "key", target: { pointer: "/on" } },
      { kind: "source", role: "supporting", target: { file: script } },
      { kind: "key", target: { pointer: "/jobs/tests/defaults/run/working-directory" }, saw: { value: "tools" } },
      { kind: "command", target: { run: "cd tools && node scripts/check.mjs", checkScript: true } },
    ]);
    const verdict = () => runNative(binary, { action: "evaluate", checkout: f.root, project_id: f.projectId, mex_home: f.location.home,
      record_directory: f.location.directory, store: false }).items?.find(item => item.id === entry.mex.id)?.verdict;
    expect(verdict()).toBe("held");
    write(f.root, { [file]: workflow("other") });
    expect(verdict()).toBe("broken");
    write(f.root, { [file]: workflow("tools"), [script]: "console.log('replacement')\n" });
    expect(verdict()).toBe("changed");
  });

  it("keeps each CI manager distinct, pins both steps, and refreshes the same local check", { timeout: 120_000 }, async () => {
    const file = ".github/workflows/package-manager-ci.yml";
    const workflow = (first = "pnpm", second = "yarn", branch = "main") => `on:
  push:
    branches: [${branch}]
jobs:
  first:
    steps:
      - run: |
          ${first} run test:ci
  second:
    steps:
      - run: |
          ${second} run test:ci
`;
    const f = fixture({
      "package.json": JSON.stringify({ name: "app", scripts: { "test:ci": "node --test" } }),
      [file]: workflow(),
    });
    const refresh = async () => {
      await prepare(f, binary);
      const { facts } = await mine(f);
      await proposeCodeFacts({ checkout: f.root, projectId: f.projectId, location: f.location, facts },
        { env: { ...process.env, MEX_HOOK_BINARY: binary } });
      const entries = active(f).filter(entry => entry.mex.source.ref === file);
      expect(entries).toHaveLength(1);
      return entries[0]!;
    };
    const entry = await refresh();
    expect(entry.text).toContain("CI runs `pnpm run test:ci` and `yarn run test:ci` on pushes to `main`");
    expect(entry.text).toContain("Locally, run `npm run test:ci`.");
    expect(entry.mex.one_line).toBe(entry.text);
    expect(entry.mex.checks).toMatchObject([
      { kind: "key", target: { file, pointer: "/on/push" } },
      { kind: "command", target: { file: "package.json", pointer: "/scripts/test:ci", run: "npm run test:ci" } },
      ...["first", "second"].map(job => ({ kind: "command", role: "complete", target: {
        file, pointer: `/jobs/${job}/steps/0/run`, run: "npm run test:ci", checkScript: true,
      } })),
    ]);
    const verdict = () => runNative(binary, { action: "evaluate", checkout: f.root, project_id: f.projectId, mex_home: f.location.home,
      record_directory: f.location.directory, store: false }).items?.find(item => item.id === entry.mex.id)?.verdict;
    expect(verdict()).toBe("held");
    for (const change of [workflow("npm"), workflow("pnpm", "npm"), workflow("pnpm", "yarn", "release")]) {
      write(f.root, { [file]: change });
      expect(verdict()).toBe("broken");
    }
    commit(f.root, { [file]: workflow("pnpm", "npm", "release") }, "Change one package manager and the trigger");
    const updated = await refresh();
    expect(updated.mex.id).toBe(entry.mex.id);
    expect(updated.text).toContain("CI runs `pnpm run test:ci` and `npm run test:ci` on pushes to `release`");
    expect(updated.text).not.toContain("yarn");
    expect(verdict()).toBe("held");
  });

  it("tracks the exact CI invocation even when the trigger and package script survive", { timeout: 120_000 }, async () => {
    const file = ".github/workflows/ci.yml";
    const workflow = (step: string) => `on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: |
          ${step}
          echo private-body-marker
`;
    const f = fixture({
      "package.json": JSON.stringify({ name: "root", scripts: { test: "node --test", build: "tsc" } }),
      [file]: workflow("npm test"),
    });
    await prepare(f, binary);
    const { facts } = await mine(f);
    const result = await proposeCodeFacts({ checkout: f.root, projectId: f.projectId, location: f.location, facts },
      { env: { ...process.env, MEX_HOOK_BINARY: binary } });
    expect(result.summary).toContain("CI 1 saved");
    const entry = active(f).find(entry => entry.mex.source.ref === file)!;
    expect(JSON.stringify(entry)).not.toContain("private-body-marker");
    expect(entry.mex.checks).toMatchObject([
      { kind: "key", target: { pointer: "/on" } },
      { kind: "command", target: { file: "package.json", pointer: "/scripts/test", checkScript: true } },
      { kind: "command", target: { file, pointer: "/jobs/test/steps/0/run", checkScript: true } },
    ]);
    const verdict = () => runNative(binary, { action: "evaluate", checkout: f.root, project_id: f.projectId, mex_home: f.location.home,
      record_directory: f.location.directory, store: false }).items?.find(item => item.id === entry.mex.id)?.verdict;
    expect(verdict()).toBe("held");
    write(f.root, { [file]: workflow("npm test") + "# unrelated comment\n" });
    expect(verdict()).toBe("held");
    write(f.root, { [file]: workflow("npm run build") });
    expect(verdict()).toBe("broken");
    write(f.root, { [file]: workflow("npm test") });
    expect(verdict()).toBe("held");
    write(f.root, { "package.json": JSON.stringify({ name: "root", scripts: { test: "echo skipped", build: "tsc" } }) });
    expect(verdict()).toBe("changed");
  });

  it("saves held entries of every type in one run of a fresh setup, and does nothing on the next", { timeout: 240_000 }, async () => {
    const importDb = (name: string) => `import { db } from "@acme/db";\nexport const ${name} = db;\n`;
    const f = fixture({
      "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"], scripts: { test: "vitest run" } }),
      "packages/db/package.json": JSON.stringify({ name: "@acme/db" }), "packages/db/index.ts": "export const db = 1;\n",
      "packages/api/package.json": JSON.stringify({ name: "@acme/api" }),
      "packages/api/a.ts": importDb("a"), "packages/api/b.ts": importDb("b"), "packages/api/c.ts": importDb("c"),
      "gen/a.ts": "// @generated\nexport const a = 1;\n", "gen/b.ts": "// @generated\nexport const b = 1;\n",
      ".github/workflows/ci.yml": "on:\n  push:\n    paths:\n      - \"packages/**\"\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n",
      ".env.example": "PORT=3000\n",
      "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n",
      ".github/CODEOWNERS": "/packages/db/ @acme/data\n",
    }, { history: true });
    const previous = process.env.MEX_HOOK_BINARY;
    process.env.MEX_HOOK_BINARY = binary;
    const writer = openRecord({ home: f.location.home, projectPath: f.root, isNetwork: () => false });
    try {
      // A fresh `mex`: the file index is built before any code-fact literal is listed.
      await prepare(f, binary);
      const queued = queueJob(writer, { kind: "code-facts", projectId: f.projectId, params: { checkout: f.root } }).job;
      const self = ownerId("foreground");
      expect(await runOneBatch(writer, self, { only: new Set([queued.id]) })).toBe("ran");
      const summary = (writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC").get(queued.id) as { summary: string }).summary;
      expect(summary).toContain("entries: generated 1 saved, 0 to Review, 0 dropped; layer 1 saved, 0 to Review, 0 dropped; CI 1 saved, 0 to Review, 0 dropped; env/owners 3 saved");
      const entries = active(f);
      expect(entries.map(entry => entry.mex.kind).sort()).toEqual(["fact", "fact", "fact", "pitfall", "procedure", "rule"]);
      expect(entries.find(entry => entry.mex.kind === "pitfall")!.mex.checks[0]).toMatchObject({ target: { scope: "gen/**", pattern: "@generated" }, saw: { count: 2 } });
      expect(entries.find(entry => entry.mex.kind === "procedure")!.mex.checks[0]).toMatchObject({ kind: "key", saw: { value: ["packages/**"] } });
      // The native evaluator holds every one of them against today's code.
      const report = runNative(binary, { action: "evaluate", checkout: f.root, project_id: f.projectId, mex_home: f.location.home, record_directory: f.location.directory, store: false });
      const verdicts = new Map((report.items ?? []).map(item => [item.id, item.verdict]));
      for (const entry of entries) expect([entry.mex.kind, verdicts.get(entry.mex.id)]).toEqual([entry.mex.kind, "held"]);

      const again = queueJob(writer, { kind: "code-facts", projectId: f.projectId, params: { checkout: f.root } }).job;
      expect(await runOneBatch(writer, self, { only: new Set([again.id]) })).toBe("ran");
      const second = (writer.db.prepare("SELECT summary FROM job_results WHERE job_id=?").get(again.id) as { summary: string }).summary;
      expect(second).toMatch(/^unchanged since [0-9a-f]{7}$/u);
      expect(readFileSync(join(f.location.home, "projects", f.projectId, "code-facts.json"), "utf8")).toContain("\"generated\"");
    } finally {
      writer.close();
      if (previous === undefined) delete process.env.MEX_HOOK_BINARY; else process.env.MEX_HOOK_BINARY = previous;
    }
  });
});
