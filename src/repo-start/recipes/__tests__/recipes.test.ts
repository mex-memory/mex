import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { behaviorHookBinary } from "../../../hooks/__tests__/fixtures/behavior-hook.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkName, ciMatch, firstPurposeLine, linePurpose } from "../ci.js";
import { conflictingTests, recipeSummary, recordChecks, scanRecipes, type RecipesFile } from "../index.js";
import { buildOrder, onlyPrints, scriptCommand } from "../node.js";
import { gradleProjects, makeTargets, toxEnvs } from "../other.js";
import { parseIni, RepoFiles } from "../source.js";

const temps: string[] = [];
afterAll(() => { for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true }); });
function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "mex-recipes-")); temps.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** One repository with every source the readers know. */
const FIXTURE: Record<string, string> = {
  "package.json": json({ name: "demo", private: true, packageManager: "pnpm@9.0.0", scripts: { test: "vitest run", build: "turbo build", lint: "eslint .", "check-types": "tsc --noEmit" } }),
  "pnpm-workspace.yaml": "packages:\n  - packages/*\n  - '!packages/ignored'\n",
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "yarn.lock": "# old\n",
  "packages/dal/package.json": json({ name: "@demo/dal", scripts: { build: "tsc -b", test: "vitest" } }),
  "packages/api/package.json": json({ name: "@demo/api", dependencies: { "@demo/dal": "workspace:*" }, scripts: { test: "jest", fmt: "prettier --write ." } }),
  "packages/ignored/package.json": json({ name: "@demo/ignored", scripts: { test: "x" } }),
  "Makefile": "test:\n\tpnpm test\n\nlint: deps\n\tpnpm lint\n",
  "tox.ini": "[tox]\nenvlist = py311, lint\n\n[testenv]\ncommands = pytest {posargs}\n\n[testenv:lint]\ncommands = ruff check .\n",
  "pyproject.toml": "[project]\nname = \"demo-py\"\n\n[tool.mypy]\nstrict = true\n",
  "Cargo.toml": "[workspace]\nmembers = [\"crates/*\"]\n",
  "crates/core/Cargo.toml": "[package]\nname = \"demo-core\"\nversion = \"0.1.0\"\n",
  "crates/cli/Cargo.toml": "[package]\nname = \"demo-cli\"\nversion = \"0.1.0\"\n",
  "gradlew": "#!/bin/sh\n",
  "gradle/wrapper/gradle-wrapper.properties": "distributionUrl=https\\://services.gradle.org/distributions/gradle-8.9-bin.zip\n",
  "settings.gradle.kts": "rootProject.name = \"demo\"\ninclude(\":app\")\n",
  ".github/workflows/ci.yml": [
    "on: [push, pull_request]",
    "env:",
    "  TOKEN: ${{ secrets.DEPLOY_TOKEN }}",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: actions/checkout@v4",
    "      - run: pnpm install --frozen-lockfile",
    "      - run: pnpm test",
    "      - run: node scripts/report.mjs --out test-results/report.json",
    "  e2e:",
    "    runs-on: ubuntu-latest",
    "    services:",
    "      postgres:",
    "        image: postgres:16",
    "    steps:",
    "      - run: npx playwright test",
    "  publish:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: |",
    "          echo building",
    "          ./scripts/release.sh build --token $TOKEN",
    "  skipped:",
    "    if: false",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: go test ./...",
    "",
  ].join("\n"),
  ".github/workflows/manual.yml": "on: workflow_dispatch\njobs:\n  bench:\n    runs-on: ubuntu-latest\n    steps:\n      - run: cargo bench --no-run && cargo build --release\n",
  ".gitlab-ci.yml": "stages: [test]\nservices: [redis:7]\nunit:\n  stage: test\n  script:\n    - pip install -e .\n    - pytest -x\n.hidden:\n  script: [make test]\n",
};

function project(file: RecipesFile) {
  return file.recipes.map(recipe => [recipe.purpose, recipe.package, recipe.command, recipe.local, recipe.origin.map(origin => origin.file).join("+")].join(" | ")).sort();
}

describe("readers", () => {
  it("parse INI like the evaluator", () => {
    expect(parseIni("top=1\r\n[a]\nk: v\n  more\n; c\nk2 = \n  first\n[a]\nk = last\n")).toEqual({ top: "1", a: { k: "last", k2: "first" } });
  });

  it("expand tox envlists, Gradle includes and Makefile targets", () => {
    expect(toxEnvs("py{310,311}, lint\n  docs")).toEqual(["py310", "py311", "lint", "docs"]);
    expect(gradleProjects("include(\":app\", \":lib:core\")\ninclude ':web'\n")).toEqual(["app", "lib:core", "web"]);
    expect([...makeTargets("all test: deps\n\techo\nVAR := 1\n.PHONY: lint\n")]).toEqual(["all", "test", ".PHONY"]);
  });

  it("classify CI lines and match them to the config they run", () => {
    expect(linePurpose("pnpm run test:unit")).toBe("test");
    expect(linePurpose("node x.mjs --report test-results/a.json")).toBeUndefined();
    expect(linePurpose("npm ci")).toBeUndefined();
    expect(linePurpose("RESULT=$(npm test)")).toBeUndefined();
    expect(linePurpose("npx tsc --noEmit")).toBe("typecheck");
    expect(linePurpose("tsc -b")).toBe("build");
    expect(linePurpose("npm run check")).toBeUndefined();
    expect(linePurpose("npm run check-types")).toBe("typecheck");
    expect(checkName("npm run check", [], "")).toBe("script::check");
    expect(checkName("pnpm run checks", [], "")).toBe("script::checks");
    expect(checkName("make ci", [], "")).toBe("make::ci");
    expect(checkName("npm run check-types", [], "")).toBeUndefined();
    expect(checkName("npm run check:fix", [], "")).toBeUndefined();
    expect(checkName("pnpm run test", [], "")).toBeUndefined();
    expect(firstPurposeLine("echo hi\nmake lint \\\n")).toEqual({ line: "make lint", purpose: "lint" });
    const packages = [{ path: "packages/api", name: "@demo/api", kind: "node" as const }];
    expect(ciMatch("pnpm --filter @demo/api test", packages, "")).toBe("script:packages/api:test");
    expect(ciMatch("npm run build -w packages/api", packages, "")).toBe("script:packages/api:build");
    expect(ciMatch("pnpm --filter absent run test", packages, "")).toBeUndefined();
    expect(ciMatch("pnpm -w run test", packages, "packages/api")).toBe("script::test");
    expect(ciMatch("npm run test -- --filter text", packages, "")).toBe("script::test");
    expect(ciMatch("yarn workspace absent run test", packages, "")).toBeUndefined();
    expect(ciMatch("npm run test -w @demo/api -w other", packages, "")).toBeUndefined();
    expect(ciMatch("./gradlew :app:test", packages, "")).toBe("gradle:app:test");
    expect(ciMatch("tox -e lint", packages, "")).toBe("tox:lint");
  });

  it("orders internal dependencies first and builds manager-specific commands", () => {
    expect(buildOrder([{ path: "a", name: "a", deps: ["b"] }, { path: "b", name: "b", deps: ["c", "react"] }, { path: "c", name: "c", deps: [] }, { path: "d", name: "d", deps: [] }])).toEqual(["c", "b", "a"]);
    const pkg = { path: "packages/api", name: "@demo/api", kind: "node" as const };
    expect(["npm", "pnpm", "yarn", "bun"].map(manager => scriptCommand(manager as never, "test", pkg))).toEqual([
      "npm run test --workspace packages/api", "pnpm --filter @demo/api run test", "yarn workspace @demo/api run test", "bun run --filter @demo/api test",
    ]);
  });

  it("never follows a linked folder or reads past the depth bound", () => {
    const root = repo({ "a/b/c/d/e/f/g/package.json": "{}" });
    expect(new RepoFiles(root).glob("**")).not.toContain("a/b/c/d/e/f/g");
  });
});

describe("edge cases from real repositories", () => {
  it("filters negated workspace globs without walking the tree", () => {
    const deep = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`${"d/".repeat(i + 1)}x.txt`, ""]));
    const root = repo({
      ...deep,
      "package.json": json({ name: "r", scripts: { test: "t" } }),
      "pnpm-workspace.yaml": "packages:\n  - packages/*\n  - '!**/test/**'\n",
      "pnpm-lock.yaml": "",
      "packages/a/package.json": json({ name: "a", scripts: { test: "t" } }),
      "packages/test/package.json": json({ name: "t", scripts: { test: "t" } }),
    });
    const file = scanRecipes({ root, binary: null });
    expect(file.partial).toBe(false);
    expect(file.packages.map(pkg => pkg.path)).toEqual(["", "packages/a"]);
  });

  it("reads a workspace listing '.' as the root, not a package at '.'", () => {
    // Hono's pnpm-workspace.yaml: `packages: ['.', 'adapters/*']`.
    const root = repo({
      "package.json": json({ name: "hono", scripts: { test: "vitest" } }),
      "pnpm-workspace.yaml": "packages:\n  - '.'\n  - './adapters/*'\n",
      "pnpm-lock.yaml": "",
      "adapters/bun/package.json": json({ name: "@hono/bun", scripts: { test: "t" } }),
    });
    expect(scanRecipes({ root, binary: null }).packages.map(pkg => [pkg.path, pkg.name])).toEqual([["", "hono"], ["adapters/bun", "@hono/bun"]]);
  });

  it("flags two test commands only within one tool family", () => {
    const django = scanRecipes({ root: repo({
      "package.json": json({ name: "django", scripts: { test: "grunt test" } }),
      "tox.ini": "[tox]\nenvlist = py3\n\n[testenv]\ncommands = python runtests.py\n",
    }), binary: null });
    expect(django.review).toEqual([]);
    const wrapped = scanRecipes({ root: repo({
      "package.json": json({ name: "app", scripts: { test: "vitest run" } }),
      "Makefile": "test:\n\tnpm test\n",
    }), binary: null });
    expect(wrapped.review.map(item => item.message)).toEqual(["2 different test commands for the root: `npm run test`, `make test`"]);
    expect(conflictingTests(["npm run test", "tox -e py3"])).toBe(false);
    expect(conflictingTests(["pnpm run test", "npx vitest run"])).toBe(true);
    expect(conflictingTests(["cargo test", "./gradlew test", "pytest"])).toBe(false);
  });

  it("marks steps after a background server or containers as needing services", () => {
    const root = repo({
      ".github/workflows/e2e.yml": "on: push\njobs:\n  e2e:\n    runs-on: x\n    steps:\n      - run: npm run build\n      - run: |\n          node dist/main.js &\n      - run: npm run test:e2e\n",
    });
    expect(project(scanRecipes({ root, binary: null }))).toEqual([
      "build |  | npm run build | yes | .github/workflows/e2e.yml",
      "test |  | npm run test:e2e | needs services | .github/workflows/e2e.yml",
    ]);
  });
});

describe("package scripts that do nothing", () => {
  const commands = (root: string) => scanRecipes({ root, binary: null }).recipes.map(recipe => recipe.command).sort();
  const npm = (scripts: Record<string, string>) => commands(repo({ "package.json": json({ name: "app", scripts }) }));

  it.each([
    "echo 'skip test in the ci'",
    "echo \"Error: no test specified\" && exit 1",
    "echo \"$npm_package_name has no tests; nothing to run && done\"",
    "echo none >&2; exit 0",
    "true",
    ": && false",
  ])("knows %s only prints or exits", body => {
    expect(onlyPrints(body)).toBe(true);
  });

  it.each([
    "vitest run",
    "echo building && tsc",
    "echo building; tsc",
    "echo a\ntsc",
    "echo a & tsc",
    "echo export {} > dist/index.js",
    "echo 1 | node run.js",
    "echo $(node run.js)",
    "echo \"`node run.js`\"",
    "echo 'unclosed",
    "false || vitest",
    "! true || vitest",
    "true && $RUNNER",
    "if true; then vitest; else echo skip; fi",
    "if false; then echo a; else vitest; fi",
    "if node ready.js; then echo a; fi",
    "if true; then echo a",
    "for f in a b; do echo $f; done",
    "CI=1 vitest",
    "echo-cli run",
    "[ -e src ] && echo yes",
    "",
  ])("treats %j as work, or as something it can't be sure about", body => {
    expect(onlyPrints(body)).toBe(false);
  });

  it("recommends none of them, and uses the next script with the same purpose", () => {
    expect(npm({ test: "echo 'no tests'", lint: "echo \"skip\" && exit 0", build: "echo building && tsc" })).toEqual(["npm run build"]);
    expect(npm({ typecheck: "echo 'use check-types'", "check-types": "tsc --noEmit" })).toEqual(["npm run check-types"]);
  });

  it("does not offer a test command that explicitly permits an empty suite as the default check", () => {
    expect(npm({ test: "vitest run --passWithNoTests" })).toEqual([]);
    expect(npm({ test: "jest --passWithNoTests=false" })).toEqual(["npm run test"]);
  });

  it("keeps a script whose pre or post script does the work", () => {
    expect(npm({ pretest: "vitest run", test: "echo passed" })).toEqual(["npm run test"]);
    expect(npm({ build: "true", postbuild: "node copy.mjs" })).toEqual(["npm run build"]);
    expect(npm({ pretest: "echo starting", test: "echo none" })).toEqual([]);
  });

  const GUARDED = "if [ -e src ]; then npm run unit; else echo 'source not checked out'; fi";
  const workspace = (files: Record<string, string>, test = GUARDED) => repo({
    "package.json": json({ name: "root", workspaces: ["packages/*"] }),
    "packages/a/package.json": json({ name: "a", scripts: { test, unit: "vitest" } }),
    ...files,
  });
  const A = ["npm run test --workspace packages/a"];

  it("drops a script that skips because its package's source isn't checked out, until it is", () => {
    // A `src` at the root says nothing about the package's own.
    const root = workspace({ "src/index.ts": "" });
    expect(commands(root)).toEqual([]);
    mkdirSync(join(root, "packages/a/src"));
    expect(commands(root)).toEqual(A);
  });

  it("does not follow a checkout link stored in a file", () => {
    const root = workspace({ "packages/a/src": "../../.source/a/src" });
    expect(commands(root)).toEqual([]);
    mkdirSync(join(root, ".source/a/src"), { recursive: true });
    expect(commands(root)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("never follows a link to optional code", () => {
    const root = workspace({});
    symlinkSync("../../.source/a/src", join(root, "packages/a/src"));
    expect(commands(root)).toEqual([]);
    mkdirSync(join(root, ".source/a/src"), { recursive: true });
    expect(commands(root)).toEqual([]);
  });

  it("keeps a script guarded by a path that comes and goes", () => {
    for (const path of ["dist", "node_modules", ".env", "src/generated", "../../src", "$DIR"]) {
      expect(commands(workspace({}, `if [ -e ${path} ]; then vitest; else echo skip; fi`)), path).toEqual(A);
    }
  });
});

describe("Node wrappers that skip without optional sources", () => {
  const IMPORTS = "import fs from 'node:fs';\nimport path from 'path';\nimport spawn from 'cross-spawn';\nimport { fileURLToPath } from 'url';\n";
  const HERE = `${IMPORTS}const here = path.dirname(fileURLToPath(import.meta.url));\n`;
  const RUN = "spawn.sync('tsc', ['-p', 'tsconfig.json']);";
  /** The usual shape: constants, a class and a runner, then one guarded call. */
  const WRAPPER = `${IMPORTS}
const dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_PATH = path.resolve(dirname);
const NEW_LINE = '\\n';
class Logs {
  constructor() { this.lines = []; this.log = this.log.bind(this); }
  log(line) { if (line.trim().length) this.lines.push(line); }
  get joined() { return this.lines.join(NEW_LINE); }
}
function run(...args) {
  const logs = new Logs();
  return new Promise((resolve, reject) => {
    const child = spawn('pnpm', args, { cwd: ROOT_PATH, env: process.env });
    child.stdout.on('data', logs.log);
    child.on('close', code => code === 0 ? resolve(logs.joined) : reject(logs.joined));
  });
}
const hasSources = fs.existsSync(path.resolve(ROOT_PATH, 'src'));
if (hasSources) {
  await run('build:esm');
}
`;
  const BUILD = ["npm run build --workspace packages/a"];
  const commands = (root: string) => scanRecipes({ root, binary: null }).recipes.map(recipe => recipe.command).sort();
  const wrapped = (source: string, options: { file?: string; scripts?: Record<string, string>; files?: Record<string, string> } = {}) => {
    const file = options.file ?? "wrap.mjs";
    return repo({
      "package.json": json({ name: "root", workspaces: ["packages/*"] }),
      "packages/a/package.json": json({ name: "a", scripts: { build: `node ./${file}`, ...options.scripts } }),
      [`packages/a/${file}`]: source,
      ...options.files,
    });
  };

  it("drops the command until the package's own sources are checked out", () => {
    const root = wrapped(WRAPPER, { files: { "src/index.ts": "" } });
    expect(commands(root)).toEqual([]);
    mkdirSync(join(root, "packages/a/src"));
    expect(commands(root)).toEqual(BUILD);
  });

  it("reads a wrapper with CRLF line endings the same way", () => {
    expect(commands(wrapped(WRAPPER.replace(/\n/gu, "\r\n")))).toEqual([]);
  });

  it("does not take a link stored as a text file for sources", () => {
    const root = wrapped(WRAPPER, { files: { "packages/a/src": "../../.source/a/src" } });
    expect(commands(root)).toEqual([]);
    mkdirSync(join(root, ".source/a/src"), { recursive: true });
    expect(commands(root)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("does not follow a link to sources", () => {
    const root = wrapped(WRAPPER);
    symlinkSync("../../.source/a/src", join(root, "packages/a/src"));
    expect(commands(root)).toEqual([]);
  });

  it.each<[string, string, string?]>([
    ["a path from the working folder", `${IMPORTS}if (fs.existsSync('./src')) { ${RUN} }`],
    ["a named import", `import { existsSync as has } from 'fs';\nimport { join } from 'node:path';\nimport run from 'x';\nif (has(join(process.cwd(), 'src'))) run();`],
    ["a namespace import", "import * as fs from 'fs';\nimport run from 'x';\nfs.existsSync('src') && run();"],
    ["a URL", `${IMPORTS}if (fs.existsSync(new URL('./src', import.meta.url))) ${RUN}`],
    ["a join with a leading slash", `${HERE}if (fs.existsSync(path.join(here, '/src'))) ${RUN}`],
    ["an early exit", `${HERE}if (!fs.existsSync(path.join(here, 'src'))) {\n  console.log('skipped');\n  process.exit(0);\n}\n${RUN}`],
    ["an early error", `${HERE}if (!fs.existsSync(path.join(here, 'src'))) throw new Error('no sources');\n${RUN}`],
    ["a message in the else branch", `${HERE}if (fs.existsSync(path.join(here, 'src'))) { ${RUN} } else { console.log(\`skipped \${here}\`); }`],
    ["two folders", `${IMPORTS}if (fs.existsSync('src') || fs.existsSync('tests')) ${RUN}`],
    ["CommonJS", "const { existsSync } = require('fs');\nconst path = require('path');\nconst run = require('x');\nif (!existsSync(path.join(__dirname, 'src'))) return;\nrun();", "wrap.cjs"],
    ["a script in a subfolder", `${HERE}if (fs.existsSync(path.resolve(here, '..', 'src'))) ${RUN}`, "tools/wrap.mjs"],
  ])("understands %s", (_name, source, file) => {
    const root = wrapped(source, { file });
    expect(commands(root)).toEqual([]);
    mkdirSync(join(root, "packages/a/src"));
    expect(commands(root)).toEqual(BUILD);
  });

  it.each([
    ["work after the guard", `${WRAPPER}await run('build:types');`],
    ["work before the guard", `${IMPORTS}${RUN}\nif (fs.existsSync('src')) ${RUN}`],
    ["work in the else branch", `${IMPORTS}if (fs.existsSync('src')) ${RUN} else spawn.sync('node', ['fetch.mjs']);`],
    ["work when sources are missing", `${IMPORTS}if (!fs.existsSync('src')) ${RUN}`],
    ["another condition that can run it", `${IMPORTS}if (fs.existsSync('src') || process.env.FORCE) ${RUN}`],
    ["an exit that may not happen", `${IMPORTS}const has = fs.existsSync('src');\nprocess.env.SKIP && process.exit(0);\n${RUN}`],
    ["a guard on build output", `${IMPORTS}if (fs.existsSync('dist')) ${RUN}`],
    ["a guard on a file inside the sources", `${IMPORTS}if (fs.existsSync('src/generated')) ${RUN}`],
    ["a guard on another package's sources", `${HERE}if (fs.existsSync(path.resolve(here, '../b/src'))) ${RUN}`],
    ["a guard on sources outside the package", `${HERE}if (fs.existsSync(path.resolve(here, '../../src'))) ${RUN}`],
    ["a computed path", `${IMPORTS}if (fs.existsSync(process.env.DIR)) ${RUN}`],
    ["a guard only in a comment and a string", `${IMPORTS}// if (fs.existsSync('src')) {}\nconst text = "if (fs.existsSync('src')) {}";\n${RUN}`],
    ["a guard only in a function never called", `${IMPORTS}function unused() { if (fs.existsSync('src')) return; }\n${RUN}`],
    ["a local function with the same name", `import run from 'x';\nfunction existsSync() { run(); }\nif (existsSync('src')) run();`],
    ["a local object with the same name", `import run from 'x';\nconst fs = { existsSync: () => run() };\nif (fs.existsSync('src')) run();`],
    ["a reassigned result", `${IMPORTS}let has = fs.existsSync('src');\nhas = true;\nif (has) ${RUN}`],
    ["a repository file that may work on load", `${IMPORTS}import './build.mjs';\nif (fs.existsSync('src')) ${RUN}`],
    ["a re-export that may work on load", `${IMPORTS}if (!fs.existsSync('src')) process.exit(0);\nexport * from './build.mjs';`],
    ["a class that works while it is defined", `${IMPORTS}class A { static done = spawn.sync('tsc'); }\nif (fs.existsSync('src')) ${RUN}`],
    ["a file that does not parse", `${IMPORTS}if (fs.existsSync('src')) {`],
    ["no guard at all", `${IMPORTS}console.log('ready');`],
  ])("keeps a wrapper with %s", (_name, source) => {
    expect(commands(wrapped(source))).toEqual(BUILD);
  });

  it("keeps commands that do more than run the wrapper", () => {
    for (const build of ["node ./wrap.mjs && tsc", "node ./wrap.mjs --force", "node -r ./setup.cjs wrap.mjs", "node ./absent.mjs", "node ../a/wrap.mjs"]) {
      expect(commands(wrapped(WRAPPER, { scripts: { build } })), build).toEqual(BUILD);
    }
  });

  it("does not count clearing old output as the build, but keeps other pre and post work", () => {
    for (const prebuild of ["rimraf build", "rm -rf dist && npx rimraf \"lib/**\""]) {
      expect(commands(wrapped(WRAPPER, { scripts: { prebuild } })), prebuild).toEqual([]);
    }
    for (const prebuild of ["rimraf build && tsc", "rimraf build; tsc", "node generate.mjs"]) {
      expect(commands(wrapped(WRAPPER, { scripts: { prebuild } })), prebuild).toEqual(BUILD);
    }
    expect(commands(wrapped(WRAPPER, { scripts: { prebuild: "rimraf build", build: "tsc" } }))).toEqual(BUILD);
  });

  it("uses the next script with the same purpose", () => {
    const root = wrapped(WRAPPER, { scripts: { build: "true", typecheck: "node wrap.mjs", "check-types": "tsc --noEmit" } });
    expect(commands(root)).toEqual(["npm run check-types --workspace packages/a"]);
  });

  it("never runs the wrapper", () => {
    const root = wrapped("import fs from 'fs';\nfs.writeFileSync('ran.txt', '');\nfs.writeFileSync(new URL('./ran.txt', import.meta.url), '');\nif (fs.existsSync('src')) fs.writeFileSync('ran.txt', '');", { files: { "packages/a/src/index.ts": "" } });
    expect(commands(root)).toEqual(BUILD);
    expect(existsSync(join(root, "packages/a/ran.txt"))).toBe(false);
  });
});

describe("mypy's targets", () => {
  const typecheck = (files: Record<string, string>) => scanRecipes({ root: repo(files), binary: null }).recipes
    .filter(recipe => recipe.purpose === "typecheck").map(recipe => [recipe.command, `${recipe.origin[0]!.file}#${recipe.origin[0]!.pointer}`]);

  it.each([
    ["[tool.mypy]\nfiles = [\"src\", \"tests\"]\n", "files"],
    ["[tool.mypy]\nfiles = \"src, tests\"\n", "files"],
    ["[tool.mypy]\npackages = [\"demo\"]\n", "packages"],
    ["[tool.mypy]\nmodules = \"demo.main\"\n", "modules"],
  ])("leaves them to pyproject.toml: %j", (text, key) => {
    expect(typecheck({ "pyproject.toml": text })).toEqual([["mypy", `pyproject.toml#/tool/mypy/${key}`]]);
  });

  it("leaves them to setup.cfg, including a list on its own lines", () => {
    expect(typecheck({ "setup.cfg": "[mypy]\nfiles =\n    src,\n    tests\n" })).toEqual([["mypy", "setup.cfg#/mypy/files"]]);
    expect(typecheck({ "setup.cfg": "[mypy]\nstrict = True\n" })).toEqual([["mypy .", "setup.cfg#/mypy"]]);
  });

  it("names the folder when no targets are declared, since bare mypy would stop with an error", () => {
    for (const text of ["[tool.mypy]\nstrict = true\n", "[tool.mypy]\nfiles = []\n", "[tool.mypy]\nfiles = \"\"\n", "[tool.mypy]\nexclude = [\"build\"]\n\n[[tool.mypy.overrides]]\nmodule = \"x\"\nfiles = [\"src\"]\n"]) {
      expect(typecheck({ "pyproject.toml": text }), text).toEqual([["mypy .", "pyproject.toml#/tool/mypy"]]);
    }
  });

  it("follows mypy's own config file, which replaces the shared one", () => {
    const shared = "[tool.mypy]\nfiles = [\"src\"]\n";
    expect(typecheck({ "pyproject.toml": shared, "mypy.ini": "[mypy]\nstrict = True\n" })).toEqual([["mypy .", "pyproject.toml#/tool/mypy"]]);
    expect(typecheck({ "pyproject.toml": "[tool.mypy]\nstrict = true\n", ".mypy.ini": "[mypy]\nfiles = lib\n" })).toEqual([["mypy", ".mypy.ini#/mypy/files"]]);
  });

  it("still prefers a tox environment for type checks", () => {
    expect(typecheck({ "pyproject.toml": "[tool.mypy]\nfiles = [\"src\"]\n", "tox.ini": "[tox]\nenvlist = typing\n\n[testenv:typing]\ncommands = mypy\n" }))
      .toEqual([["tox -e typing", "tox.ini#/testenv:typing/commands"]]);
  });
});

describe("a repository with every source", () => {
  it("finds recipes per package, the build order, local-run labels and review items (golden)", () => {
    const root = repo(FIXTURE);
    const file = scanRecipes({ root, binary: null, now: new Date("2026-11-15T00:00:00Z") });
    expect(file.manager).toBe("pnpm");
    expect(file.checks).toBe("no evaluator");
    expect(file.build_order).toEqual(["packages/dal", "packages/api"]);
    expect(file.packages.map(pkg => `${pkg.kind}:${pkg.path || "."}:${pkg.name}`)).toEqual([
      "node:.:demo", "node:packages/api:@demo/api", "node:packages/dal:@demo/dal",
      "cargo:crates/cli:demo-cli", "cargo:crates/core:demo-core", "python:.:demo-py", "gradle:.:(root)", "gradle:app::app", "make:.:Makefile",
    ]);
    expect(project(file)).toEqual([
      "build |  | ./gradlew build | yes | gradle/wrapper/gradle-wrapper.properties",
      "build |  | ./scripts/release.sh build --token $TOKEN | needs secrets | .github/workflows/ci.yml",
      "build |  | cargo bench --no-run && cargo build --release | from CI config, not running | .github/workflows/manual.yml",
      "build |  | cargo build --workspace | yes | Cargo.toml",
      "build |  | pnpm run build | yes | package.json",
      "build | app | ./gradlew :app:build | yes | gradle/wrapper/gradle-wrapper.properties",
      "build | crates/cli | cargo build -p demo-cli | yes | crates/cli/Cargo.toml",
      "build | crates/core | cargo build -p demo-core | yes | crates/core/Cargo.toml",
      "build | packages/dal | pnpm --filter @demo/dal run build | yes | packages/dal/package.json",
      "format | packages/api | pnpm --filter @demo/api run fmt | yes | packages/api/package.json",
      "lint |  | ./gradlew check | yes | gradle/wrapper/gradle-wrapper.properties",
      "lint |  | cargo clippy --workspace | yes | Cargo.toml",
      "lint |  | make lint | yes | Makefile",
      "lint |  | pnpm run lint | yes | package.json",
      "lint |  | tox -e lint | yes | tox.ini",
      "lint | app | ./gradlew :app:check | yes | gradle/wrapper/gradle-wrapper.properties",
      "lint | crates/cli | cargo clippy -p demo-cli | yes | crates/cli/Cargo.toml",
      "lint | crates/core | cargo clippy -p demo-core | yes | crates/core/Cargo.toml",
      "test |  | ./gradlew test | yes | gradle/wrapper/gradle-wrapper.properties",
      "test |  | cargo test --workspace | yes | Cargo.toml",
      "test |  | go test ./... | from CI config, not running | .github/workflows/ci.yml",
      "test |  | make test | yes | Makefile",
      "test |  | npx playwright test | needs services | .github/workflows/ci.yml",
      "test |  | pnpm run test | yes | package.json+.github/workflows/ci.yml",
      "test |  | pytest -x | needs services | .gitlab-ci.yml",
      "test |  | tox -e py311 | yes | tox.ini",
      "test | app | ./gradlew :app:test | yes | gradle/wrapper/gradle-wrapper.properties",
      "test | crates/cli | cargo test -p demo-cli | yes | crates/cli/Cargo.toml",
      "test | crates/core | cargo test -p demo-core | yes | crates/core/Cargo.toml",
      "test | packages/api | pnpm --filter @demo/api run test | yes | packages/api/package.json",
      "test | packages/dal | pnpm --filter @demo/dal run test | yes | packages/dal/package.json",
      "typecheck |  | mypy . | yes | pyproject.toml",
      "typecheck |  | pnpm run check-types | yes | package.json",
    ]);
    expect(file.review.map(item => item.kind)).toEqual(["two-lockfiles", "two-test-commands"]);
    expect(file.review[0]!.message).toBe("Two package managers' lockfiles: pnpm-lock.yaml and yarn.lock");
    const test = file.recipes.find(recipe => recipe.command === "pnpm run test")!;
    expect(test.entry.mex).toMatchObject({ kind: "recipe", scope: ["**"], source: { type: "config", ref: "package.json#/scripts/test" }, evidence: "docs", checks: [] });
    expect(test.entry.mex.one_line).toBe("Test the repo: `pnpm run test`");
    const secret = file.recipes.find(recipe => recipe.local === "needs secrets")!;
    expect(secret.entry.mex).toMatchObject({ source: { type: "ci" }, evidence: "ci" });
    expect(secret.entry.text).toContain("It can't run on this machine as written: needs secrets.");
    expect(recipeSummary(file).line).toBe("Test and build commands for 6 packages (build @demo/dal first); 3 CI steps need secrets or services");
  });

  it("keeps entry ids stable across rescans and says when nothing was found", () => {
    const root = repo(FIXTURE);
    const ids = (file: RecipesFile) => file.recipes.map(recipe => recipe.entry.mex.id).sort();
    expect(ids(scanRecipes({ root, binary: null }))).toEqual(ids(scanRecipes({ root, binary: null })));
    const empty = scanRecipes({ root: repo({ "README.md": "# hi\n" }), binary: null });
    expect(empty.recipes).toEqual([]);
    expect(recipeSummary(empty).line).toBe("No test or build commands found in config");
  });

  it("reads a checkout with CRLF line endings (Git's autocrlf on Windows) exactly like one with LF", () => {
    const crlf = Object.fromEntries(Object.entries(FIXTURE).map(([path, text]) => [path, text.replace(/\n/gu, "\r\n")]));
    const now = new Date("2026-11-15T00:00:00Z");
    const lf = scanRecipes({ root: repo(FIXTURE), binary: null, now });
    const windows = scanRecipes({ root: repo(crlf), binary: null, now });
    expect(project(windows)).toEqual(project(lf));
    expect(windows.packages).toEqual(lf.packages);
    expect(windows.build_order).toEqual(lf.build_order);
    expect(windows.review).toEqual(lf.review);
    expect(windows.recipes.map(recipe => recipe.entry)).toEqual(lf.recipes.map(recipe => recipe.entry));
  });
});

const real = process.env.MEX_TEST_REAL_HOOK_BINARY === "1" && spawnSync("go", ["version"]).status === 0;
describe.skipIf(!real)("checks recorded through the real evaluator", () => {
  let hook: string;
  beforeAll(async () => {
    const base = mkdtempSync(join(tmpdir(), "mex-recipes-hook-")); temps.push(base);
    hook = await behaviorHookBinary(base);
  }, 300_000);

  it("records checks that hold on the fixture and no longer hold once a script is removed", () => {
    const root = repo(FIXTURE);
    const file = scanRecipes({ root, binary: hook });
    expect(file.checks).toBe("recorded");
    for (const recipe of file.recipes) expect(recipe.entry.mex.checks.length, recipe.command).toBeGreaterThan(0);
    const test = file.recipes.find(recipe => recipe.command === "pnpm --filter @demo/dal run test")!;
    expect(test.entry.mex.checks.map(check => `${check.kind}:${check.role}`)).toEqual(["command:complete", "key:supporting"]);
    expect(test.entry.mex.checks[0]).toMatchObject({ target: { checkScript: true }, saw: { exists: true, hash: expect.stringMatching(/^sha256:/u) } });
    expect(test.entry.mex.checks[1]).toMatchObject({ target: { pointer: "/name" }, saw: { value: "@demo/dal" } });
    const tox = file.recipes.find(recipe => recipe.command === "tox -e lint")!;
    expect(tox.entry.mex.checks).toMatchObject([
      { kind: "command", role: "complete", target: { checkScript: true }, saw: { exists: true, hash: expect.stringMatching(/^sha256:/u) } },
    ]);
    expect(JSON.stringify(tox.entry)).not.toContain("ruff check .");

    // Remove the script: the same targets can no longer be recorded, so the stored checks no longer hold.
    writeFileSync(join(root, "packages/dal/package.json"), json({ name: "@demo/dal", scripts: { build: "tsc -b" } }));
    writeFileSync(join(root, "tox.ini"), "[tox]\nenvlist = py311\n\n[testenv]\ncommands = pytest\n");
    const again = recordChecks(hook, root, [...test.entry.mex.checks, ...tox.entry.mex.checks].map(check => ({ kind: check.kind as "key", role: check.role, target: check.target as never })));
    expect(again).toEqual([undefined, expect.objectContaining({ saw: { value: "@demo/dal" } }), undefined]);
  });

  it("records bare mypy against the setting it needs", () => {
    const root = repo({ "pyproject.toml": "[tool.mypy]\nfiles = [\"src\"]\n" });
    const mypy = scanRecipes({ root, binary: hook }).recipes.find(recipe => recipe.command === "mypy")!;
    expect(mypy.entry.mex.checks).toMatchObject([{ kind: "command", target: { pointer: "/tool/mypy/files" }, saw: { exists: true } }]);
    writeFileSync(join(root, "pyproject.toml"), "[tool.mypy]\nstrict = true\n");
    const planned = mypy.entry.mex.checks.map(check => ({ kind: check.kind as "command", role: check.role, target: check.target as never }));
    expect(recordChecks(hook, root, planned)).toEqual([undefined]);
  });
});
