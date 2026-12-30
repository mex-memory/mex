import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";

const FIXED_GIT_DATE = "2026-08-01T00:00:00Z";
const MAX_PROCESS_OUTPUT_BYTES = 4 * 1024 * 1024;

export const RELEASE_FIXTURE_PROFILES = Object.freeze({
  small: Object.freeze({ sourceFiles: 4, personalNotes: 4 }),
  medium: Object.freeze({ sourceFiles: 16, personalNotes: 16 }),
  large: Object.freeze({ sourceFiles: 48, personalNotes: 48 }),
});

export function createReleaseFixture({
  destination,
  profileName,
  cliPath,
  environment,
}) {
  const profile = RELEASE_FIXTURE_PROFILES[profileName];
  if (!profile) throw new Error(`Unknown release benchmark profile: ${profileName}`);
  if (existsSync(destination)) throw new Error(`Fixture destination already exists: ${destination}`);

  const root = resolve(destination);
  mkdirSync(join(root, "src"), { recursive: true });

  writeFileSync(join(root, "package.json"), `${JSON.stringify({
    name: `mex-release-benchmark-${profileName}`,
    private: true,
    type: "module",
  }, null, 2)}\n`);
  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify({
    compilerOptions: {
      module: "NodeNext",
      moduleResolution: "NodeNext",
      noEmit: true,
      strict: true,
      target: "ES2022",
    },
    include: ["src/**/*.ts"],
  }, null, 2)}\n`);
  writeFileSync(join(root, ".gitignore"), "node_modules/\n");

  for (let index = 0; index < profile.sourceFiles; index += 1) {
    const suffix = String(index).padStart(4, "0");
    const previous = String(Math.max(0, index - 1)).padStart(4, "0");
    writeFileSync(join(root, "src", `module-${suffix}.ts`), sourceModule(index, suffix, previous));
  }

  initializeReleaseFixtureGit(root, environment);
  run(process.execPath, [cliPath, "graph", "rebuild", "--root", root, "--json"], root, environment, 180_000);
  return { profileName, root, profile, input: fixtureInputSizes(root) };
}

export function initializeReleaseFixtureGit(root, environment) {
  run("git", ["init", "--quiet", "--initial-branch=benchmark", "--object-format=sha1"], root, environment);
  run("git", ["config", "user.name", "MEX Release Benchmark"], root, environment);
  run("git", ["config", "user.email", "release-benchmark@example.invalid"], root, environment);
  const paths = [".gitignore", "package.json", "tsconfig.json", "src"];
  if (existsSync(join(root, ".mex"))) paths.push(".mex");
  run("git", ["add", "--", ...paths], root, environment);
  run("git", ["commit", "--quiet", "--no-gpg-sign", "--message", "release benchmark fixture"], root, {
    ...environment,
    GIT_AUTHOR_DATE: FIXED_GIT_DATE,
    GIT_AUTHOR_EMAIL: "release-benchmark@example.invalid",
    GIT_AUTHOR_NAME: "MEX Release Benchmark",
    GIT_COMMITTER_DATE: FIXED_GIT_DATE,
    GIT_COMMITTER_EMAIL: "release-benchmark@example.invalid",
    GIT_COMMITTER_NAME: "MEX Release Benchmark",
  });
  return run("git", ["rev-parse", "HEAD"], root, environment).trim();
}

/**
 * Copy a fixture to a new checkout and give it a current code graph. The graph
 * lives in the MEX home, keyed by checkout path, so a copied folder starts
 * without one; `mex graph` reuses the source checkout's base for the copy.
 */
export function copyReleaseFixture(source, destination, { cliPath, environment }) {
  if (existsSync(destination)) throw new Error(`Fixture copy destination already exists: ${destination}`);
  cpSync(source, destination, { recursive: true, preserveTimestamps: true });
  const root = resolve(destination);
  run(process.execPath, [cliPath, "graph", "--root", root, "--json"], root, environment, 180_000);
  return root;
}

export function toggleSourceRefreshMarker(root, relativePath = "src/module-0000.ts") {
  toggleMarker(join(root, relativePath), "source");
}

export function fixtureInputSizes(root) {
  const graphPaths = graphInputFiles(root);
  return {
    graphBytes: totalBytes(graphPaths),
    graphFiles: graphPaths.length,
  };
}

function graphInputFiles(root) {
  const ignoredDirectories = new Set([
    ".git",
    ".mex",
    ".next",
    "build",
    "coverage",
    "dist",
    "node_modules",
    "out",
  ]);
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !ignoredDirectories.has(entry.name)) visit(path);
        continue;
      }
      if (!entry.isFile() || entry.name.startsWith(".")) continue;
      if (/\.(?:[cm]?[jt]sx?|py|rs)$/u.test(entry.name)
        || entry.name === "package.json"
        || /^(?:ts|js)config[^/]*\.json$/u.test(entry.name)) {
        files.push(path);
      }
    }
  };
  visit(root);
  return files.sort();
}

export function sqliteFamilySize(databasePath) {
  return [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]
    .filter(existsSync)
    .reduce((total, path) => total + statSync(path).size, 0);
}

const SQLITE_READER_COORDINATION_PATHS = new Set([
  ".mex/graph.db-shm",
]);

/**
 * Exact ordinary-read proof captured after Hub startup (the explicit local
 * write boundary) and before any maintenance job. SQLite shared-memory files
 * carry reader coordination bits, so bind the durable database and WAL bytes
 * while inventorying the complete family separately.
 */
export function snapshotReleaseReadState(root, environment) {
  const mexRoot = join(root, ".mex");
  const files = filesUnder(mexRoot)
    .map((path) => ({ path, relativePath: toPosix(relative(root, path)) }))
    .filter(({ relativePath }) => !SQLITE_READER_COORDINATION_PATHS.has(relativePath))
    .map(({ path, relativePath }) => {
      const stats = statSync(path);
      return {
        path: relativePath,
        bytes: stats.size,
        mode: stats.mode,
        mtimeMs: stats.mtimeMs,
        sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
      };
    });
  const sqliteFamilies = filesUnder(mexRoot)
    .map((path) => toPosix(relative(root, path)))
    .filter((path) => /graph\.db(?:-wal|-shm)?$/u.test(path))
    .sort();
  return {
    gitHead: run("git", ["rev-parse", "--verify", "HEAD"], root, environment).trim(),
    gitBranch: run("git", ["rev-parse", "--abbrev-ref", "HEAD"], root, environment).trim(),
    gitStatus: run(
      "git",
      ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      root,
      environment,
    ),
    files,
    sqliteFamilies,
  };
}

function sourceModule(index, suffix, previous) {
  const dependency = index === 0
    ? ""
    : `import { releaseBenchmarkNeedle${previous} } from \"./module-${previous}.js\";\n\n`;
  const upstream = index === 0 ? "input + 17" : `releaseBenchmarkNeedle${previous}(input)`;
  return `${dependency}`
    + (index === 0 ? "// benchmark-source-state:A\n" : "")
    + `export interface BenchmarkPayload${suffix} {\n`
    + "  readonly id: number;\n"
    + "  readonly label: string;\n"
    + "  readonly values: readonly number[];\n"
    + "}\n\n"
    + `export function releaseBenchmarkNeedle${suffix}(input: number): number {\n`
    + `  const upstream = ${upstream};\n`
    + `  const payload: BenchmarkPayload${suffix} = { id: ${index}, label: \"release-benchmark-${suffix}\", values: [upstream, upstream + 1] };\n`
    + "  return payload.values.reduce((total, value) => total + value, payload.id);\n"
    + "}\n\n"
    + `export const benchmarkDescriptor${suffix} = Object.freeze({ key: \"release-benchmark-needle\", run: releaseBenchmarkNeedle${suffix} });\n`;
}

function toggleMarker(path, label) {
  const before = readFileSync(path, "utf8");
  const stateA = `benchmark-${label}-state:A`;
  const stateB = `benchmark-${label}-state:B`;
  const from = before.includes(stateA) ? stateA : stateB;
  const to = from.endsWith("A") ? stateB : stateA;
  const after = before.replace(from, to);
  if (after === before || Buffer.byteLength(after) !== Buffer.byteLength(before)) {
    throw new Error(`The ${label} refresh marker could not be toggled byte-for-byte.`);
  }
  writeFileSync(path, after, "utf8");
}

function filesUnder(root) {
  if (!existsSync(root)) return [];
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  visit(root);
  return files.sort();
}

function totalBytes(paths) {
  return paths.reduce((total, path) => total + statSync(path).size, 0);
}

function run(command, args, cwd, environment, timeout = 30_000) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: environment,
    killSignal: "SIGKILL",
    maxBuffer: MAX_PROCESS_OUTPUT_BYTES,
    shell: false,
    timeout,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args[0] ?? ""} failed with status ${String(result.status)}: ${bounded(result.stderr || result.stdout)}`);
  }
  return result.stdout;
}

function bounded(value) {
  const text = String(value ?? "").trim();
  return text.length <= 2_000 ? text : `${text.slice(0, 2_000)}…`;
}

function toPosix(path) {
  return path.replaceAll("\\", "/");
}
