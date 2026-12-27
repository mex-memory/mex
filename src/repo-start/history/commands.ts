/**
 * Commands that are a repo's full check, beyond a package script.
 *
 * A runner counts only where a command starts. Text inside `echo`, a comment,
 * or an argument does not. Nothing here runs a command. Coverage (whether
 * running the command already exercised the tests) is decided separately:
 * a lint-only `make check` is still the check the agent was told to run.
 */
import { parse as parseYaml } from "yaml";
import { linePurpose } from "../recipes/ci.js";
import { pointer, record, type RepoFiles } from "../recipes/source.js";

const UMBRELLA = new Set(["check", "checks", "verify", "ci", "validate", "precheck", "pre-commit", "precommit", "all"]);
const READS = 8;
const DEPTH = 2;

export interface CommandHit {
  command: string;
  file: string;
  /** JSON pointer, or `/` when the file itself is the evidence. */
  pointer: string;
}

/** The line with Actions expressions removed, so the recorded command is one a person can type. */
export function normalizeCiLine(line: string): string {
  return normalize(line);
}

/** The command CI should record when `line` is a full check this repo defines and a package script does not already name it. */
export function ciCheckCommand(files: RepoFiles, line: string, directory = ""): string | undefined {
  return ciCheckHit(files, line, directory)?.command;
}

/** A directly executed script is evidence alongside the workflow that invokes it. */
export function ciCheckHit(files: RepoFiles, line: string, directory: string): Hit | undefined {
  return classify(files, line, "ci", directory);
}

/** Where a finish-line command is defined, when it is not a package script or Makefile target. */
export function finishHit(files: RepoFiles, line: string): CommandHit | undefined {
  const hit = classify(files, line, "finish", "");
  if (!hit?.file) return undefined;
  return { command: hit.command, file: hit.file, pointer: hit.pointer ?? "/" };
}

interface Hit { command: string; file?: string; pointer?: string }
type Mode = "ci" | "finish";

class Budget {
  private seen = new Set<string>();
  constructor(private files: RepoFiles) {}
  read(path: string): string | undefined {
    const rel = clean(path);
    if (rel === undefined) return undefined;
    if (!this.seen.has(rel)) {
      if (this.seen.size >= READS) return undefined;
      this.seen.add(rel);
    }
    return this.files.read(rel);
  }
  exists(path: string): boolean {
    const rel = clean(path);
    return rel !== undefined && this.files.isFile(rel);
  }
}

function classify(files: RepoFiles, line: string, mode: Mode, directory: string): Hit | undefined {
  const text = normalize(line);
  if (!text || text.length > 2000) return undefined;
  const budget = new Budget(files);
  for (const segment of segments(text)) {
    const words = commandWords(segment);
    if (words.length === 0 || isEcho(words[0]!)) continue;
    const hit = commandHit(budget, files, words, mode, directory, 0, new Set());
    // Keep the typed command (`bundle exec rake`), not the unwrapped runner.
    // Drop `VAR=value` prefixes CI adds (`PATH=$HOME/go/bin make richtest`). The
    // command the person runs is what follows.
    if (hit) return { command: stripEnv(segment.trim()), file: hit.file, pointer: hit.pointer };
  }
  return undefined;
}

function commandHit(budget: Budget, files: RepoFiles, words: string[], mode: Mode, directory: string, depth: number, seen: Set<string>): Hit | undefined {
  if (depth > DEPTH) return undefined;
  const bare = unwrap(words);
  if (bare.length === 0 || packageScript(bare)) return undefined;
  const tool = toolName(bare[0]!);
  if (isMaven(tool)) return mavenHit(bare, files, mode, directory);
  if (isGradle(tool)) return gradleHit(bare, files, mode, directory);
  if (tool === "cargo") return cargoHit(budget, bare, files, mode, directory, depth, seen);
  if (tool === "go") return goHit(bare, files, mode, directory);
  if (tool === "dotnet") return dotnetHit(bare, files, mode, directory);
  if (tool === "composer" || tool === "composer.phar") return composerHit(budget, bare, files, mode, directory, depth, seen);
  if (tool === "rake") return rakeHit(budget, bare, files, mode, directory);
  if (tool === "make" || tool === "gmake") return makeHit(budget, bare, files, mode, directory, depth, seen);
  if (tool === "just") return justHit(budget, bare, files, mode, directory, depth, seen);
  if (tool === "task") return taskHit(budget, bare, files, mode, directory, depth, seen);
  if (tool === "turbo") return turboHit(bare);
  if (tool === "nx") return nxHit(bare);
  if (directRunner(bare)) return runnerHit(bare, files, mode, directory);
  const file = scriptFile(bare);
  if (!file) return undefined;
  const rel = joinDir(directory, file);
  if (!budget.exists(rel)) return undefined;
  if (mode === "finish" || UMBRELLA.has(stem(file)) || stem(file) === "test" || stem(file) === "tests" || fileRunsTests(budget, rel, depth, seen)) {
    return { command: bare.join(" "), file: rel, pointer: "/" };
  }
  return undefined;
}

function runnerHit(words: string[], files: RepoFiles, mode: Mode, directory: string): Hit | undefined {
  const command = words.join(" ");
  if (mode === "ci") return { command };
  const file = runnerFile(files, words, directory);
  return file ? { command, file, pointer: "/" } : undefined;
}

/** A file a finish-line check can point at. CI points at the workflow instead. */
function runnerFile(files: RepoFiles, words: string[], directory: string): string | undefined {
  const tool = toolName(words[0]!);
  const candidates = isGradle(tool) ? ["gradlew", "gradlew.bat", "build.gradle", "build.gradle.kts", "settings.gradle"]
    : isMaven(tool) ? ["pom.xml"]
    : tool === "cargo" ? ["Cargo.toml"]
    : tool === "go" ? ["go.mod", "go.work"]
    : tool === "dotnet" ? dotnetFile(files, directory)
    : tool === "pytest" || tool === "py.test" || tool === "tox" || tool === "nox" || pythonModule(words)
      ? ["pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg", "noxfile.py", "setup.py"]
    : tool === "phpunit" || tool.endsWith("phpunit") ? ["phpunit.xml", "phpunit.xml.dist", "composer.json"]
    : tool === "ctest" ? ["CMakeLists.txt"]
    : tool === "rake" ? ["Rakefile", "rakefile"]
    : [];
  if (typeof candidates === "string") return candidates;
  if (!Array.isArray(candidates)) return undefined;
  for (const name of candidates) {
    const rel = joinDir(directory, name);
    if (files.isFile(rel)) return rel;
  }
  return tool === "dotnet" ? undefined : undefined;
}

function dotnetFile(files: RepoFiles, directory: string): string | undefined {
  const names = files.filesIn(directory);
  const found = names.find(name => /\.(?:csproj|fsproj|vbproj|sln)$/iu.test(name));
  return found ? joinDir(directory, found) : undefined;
}

function mavenHit(words: string[], files: RepoFiles, mode: Mode, directory: string): Hit | undefined {
  if (!mavenRunsTests(words)) return undefined;
  return runnerHit(words, files, mode, directory);
}
function gradleHit(words: string[], files: RepoFiles, mode: Mode, directory: string): Hit | undefined {
  if (!gradleRunsTests(words)) return undefined;
  return runnerHit(words, files, mode, directory);
}
function goHit(words: string[], files: RepoFiles, mode: Mode, directory: string): Hit | undefined {
  if (words[1] !== "test" || words.includes("-c")) return undefined;
  return runnerHit(words, files, mode, directory);
}
function dotnetHit(words: string[], files: RepoFiles, mode: Mode, directory: string): Hit | undefined {
  if (words[1] !== "test") return undefined;
  return runnerHit(words, files, mode, directory);
}

function cargoHit(budget: Budget, words: string[], files: RepoFiles, mode: Mode, directory: string, depth: number, seen: Set<string>): Hit | undefined {
  const sub = cargoSub(words);
  if (sub === "test" || sub === "nextest") return runnerHit(words, files, mode, directory);
  const task = words.slice(2).find(word => !word.startsWith("-") && !word.startsWith("+"));
  if (!task) return undefined;
  if (sub === "make") {
    const key = `cargo-make\n${task}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    if (!cargoMakeTask(budget, task, directory)) return undefined;
    if (mode === "finish" || UMBRELLA.has(task) || cargoMakeRunsTests(budget, task, directory, depth, seen)) {
      const file = joinDir(directory, "Makefile.toml");
      return mode === "finish" ? { command: words.join(" "), file, pointer: "/" } : { command: words.join(" ") };
    }
  }
  if (sub === "xtask") {
    if (!cargoXtask(budget, files, directory)) return undefined;
    if (mode === "finish" || UMBRELLA.has(task) || xtaskRunsTests(budget, directory)) {
      const file = files.isFile(joinDir(directory, "xtask/Cargo.toml")) ? joinDir(directory, "xtask/Cargo.toml") : joinDir(directory, "Cargo.toml");
      return mode === "finish" ? { command: words.join(" "), file, pointer: "/" } : { command: words.join(" ") };
    }
  }
  return undefined;
}

function composerHit(budget: Budget, words: string[], files: RepoFiles, mode: Mode, directory: string, depth: number, seen: Set<string>): Hit | undefined {
  const name = composerScript(words);
  if (!name) return undefined;
  const manifest = joinDir(directory, "composer.json");
  const body = composerBody(budget, manifest, name);
  if (body === undefined) return undefined;
  const runs = UMBRELLA.has(name) || name === "test" || name === "tests" || bodyRunsTests(budget, body, directory, depth, seen);
  if (!runs && mode === "ci") return undefined;
  return { command: words.join(" "), file: manifest, pointer: pointer("scripts", name) };
}

function rakeHit(budget: Budget, words: string[], files: RepoFiles, mode: Mode, directory: string): Hit | undefined {
  const task = words.slice(1).find(word => !word.startsWith("-")) ?? "";
  const file = ["Rakefile", "rakefile"].map(name => joinDir(directory, name)).find(name => files.isFile(name));
  if (!file) return mode === "ci" && (task === "spec" || task === "test") ? { command: words.join(" ") } : undefined;
  const text = budget.read(file) ?? "";
  if (!rakeIsCheck(text, task) && mode === "ci") return undefined;
  if (!rakeIsCheck(text, task) && task !== "" && task !== "spec" && task !== "test" && !UMBRELLA.has(task)) return undefined;
  return mode === "finish" ? { command: words.join(" "), file, pointer: "/" } : { command: words.join(" ") };
}

function makeHit(budget: Budget, words: string[], files: RepoFiles, mode: Mode, directory: string, depth: number, seen: Set<string>): Hit | undefined {
  const makefile = makefilePath(budget, words, directory);
  if (!makefile) return undefined;
  const target = makeTargetName(words);
  const text = budget.read(makefile);
  if (text === undefined || !makeDefines(text, target || firstTarget(text))) return undefined;
  const name = target || firstTarget(text);
  if (!name) return undefined;
  if (mode === "ci" && !UMBRELLA.has(name) && !makeRunsTests(budget, text, makefile, name, directory, depth, seen)) return undefined;
  return { command: target ? words.join(" ") : `make ${name}` };
}

function justHit(budget: Budget, words: string[], files: RepoFiles, mode: Mode, directory: string, depth: number, seen: Set<string>): Hit | undefined {
  const file = ["justfile", "Justfile", ".justfile"].map(name => joinDir(directory, name)).find(name => budget.exists(name));
  if (!file) return undefined;
  const text = budget.read(file);
  if (text === undefined) return undefined;
  const target = words.slice(1).find(word => !word.startsWith("-")) ?? firstJust(text);
  const lines = target ? justRecipe(text, target) : undefined;
  if (!target || !lines) return undefined;
  if (mode === "ci" && !UMBRELLA.has(target) && !recipeRunsTests(budget, lines, directory, depth, seen)) return undefined;
  return mode === "finish" ? { command: words.join(" "), file, pointer: "/" } : { command: words.join(" ") };
}

function taskHit(budget: Budget, words: string[], files: RepoFiles, mode: Mode, directory: string, depth: number, seen: Set<string>): Hit | undefined {
  const file = ["Taskfile.yml", "Taskfile.yaml", "taskfile.yml"].map(name => joinDir(directory, name)).find(name => budget.exists(name));
  if (!file) return undefined;
  const target = taskName(words) || "default";
  const body = taskBody(budget, file, target);
  if (body === undefined) return undefined;
  if (mode === "ci" && !UMBRELLA.has(target) && target !== "default" && !bodyRunsTests(budget, body, directory, depth, seen)) return undefined;
  return mode === "finish" ? { command: words.join(" "), file, pointer: "/" } : { command: words.join(" ") };
}

/** `turbo run test` is the check. Which package's script that is, coverage reads. */
function turboHit(words: string[]): Hit | undefined {
  const task = turboTask(words);
  return task === "test" || task === "tests" || (task !== undefined && UMBRELLA.has(task)) ? { command: words.join(" ") } : undefined;
}
function nxHit(words: string[]): Hit | undefined {
  const task = nxTask(words);
  return task === "test" || task === "tests" || (task !== undefined && UMBRELLA.has(task)) ? { command: words.join(" ") } : undefined;
}

// ── runners ──

function directRunner(words: string[]): boolean {
  const tool = toolName(words[0]!);
  if (tool === "go") return words[1] === "test" && !words.includes("-c");
  if (tool === "richgo") return words[1] === "test";
  if (tool === "gotestsum") return true;
  if (tool === "cargo") { const sub = cargoSub(words); return sub === "test" || sub === "nextest"; }
  if (tool === "dotnet") return words[1] === "test";
  if (tool === "deno" || tool === "vp" || tool === "bun") return words[1] === "test";
  if (tool === "ctest") return !words.includes("-N") && !words.includes("--show-only");
  if (["pytest", "py.test", "tox", "nox", "vitest", "jest", "mocha", "rspec", "phpunit"].includes(tool) || tool.endsWith("phpunit")) return true;
  if (tool === "node" || tool === "nodejs") return nodeTestMode(words);
  if (tool === "npx") return Boolean(execOf(words.slice(1)));
  if (isGradle(tool)) return gradleRunsTests(words);
  if (isMaven(tool)) return mavenRunsTests(words);
  if (pythonTool(tool) && pythonModule(words)) return true;
  if ((tool === "pnpm" || tool === "yarn" || tool === "npm") && execOf(words)) return true;
  if (tool === "php" && words.slice(1).some(word => toolName(word).endsWith("phpunit"))) return true;
  if (tool === "rake") { const task = words.slice(1).find(word => !word.startsWith("-")); return task === "spec" || task === "test"; }
  return false;
}

function gradleRunsTests(words: string[]): boolean {
  let skip = false;
  const tasks: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word === "-x" || word === "--exclude-task") { if (taskLeaf(words[++i] ?? "") === "test") skip = true; continue; }
    if (word.startsWith("-x=")) { if (taskLeaf(word.slice(3)) === "test") skip = true; continue; }
    if (word.startsWith("-")) continue;
    tasks.push(taskLeaf(word));
  }
  return !skip && tasks.some(task => task === "check" || task === "build" || task === "test");
}
function mavenRunsTests(words: string[]): boolean {
  if (mavenSkips(words)) return false;
  const goals = words.slice(1).filter(word => !word.startsWith("-")).map(goal => goal.slice(goal.lastIndexOf(":") + 1));
  return goals.some(goal => goal === "verify" || goal === "install" || goal === "package" || goal === "test");
}
function mavenSkips(words: string[]): boolean {
  return words.some(word => {
    if (word === "-DskipTests" || word === "-Dmaven.test.skip") return true;
    const match = /^-D(?:skipTests|maven\.test\.skip)=(.+)$/u.exec(word);
    return Boolean(match && match[1]!.toLowerCase() !== "false");
  });
}

export interface CheckSpan {
  kind: "full" | "extra" | "narrow" | "side";
  /** A few words after "also runs,", when `kind` is `extra`. */
  note?: string;
  /** A package script, so a direct runner in the same workflow is the one to show. */
  script?: boolean;
  /** `npm run check`: kept even when a direct runner is the test command. */
  umbrella?: boolean;
}

/**
 * Whether a command is the repo's whole check, a whole run plus a feature,
 * a filtered subset, or a lint or build step beside the check.
 */
export function checkSpan(command: string): CheckSpan {
  const words = unwrap(commandWords(firstSegment(normalize(command))));
  if (words.length === 0) return { kind: "side" };
  return scriptSpan(words) ?? runnerSpan(words) ?? purposeSpan(words);
}

export interface CiKnown {
  env: Record<string, string>;
  matrix: Record<string, string[]>;
}

/**
 * The folder a workflow step runs in, from the root: the step's `working-directory`, else the
 * job's default. "" is the root. Undefined when a person could not type it (an expression, a
 * space, a parent folder).
 */
export function ciStepFolder(job: Record<string, unknown>, step: Record<string, unknown>): string | undefined {
  const raw = step["working-directory"] ?? record(record(job.defaults)?.run)?.["working-directory"];
  if (typeof raw !== "string") return "";
  const folder = raw.trim().replace(/^\.(?:\/+|$)/u, "").replace(/\/+$/u, "");
  if (!folder) return "";
  return /^[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)*$/u.test(folder) && !folder.split("/").includes("..") ? folder : undefined;
}

/** A command that runs in a folder, written the way a person runs it from the root. */
export function inCiFolder(folder: string, command: string): string {
  return folder ? `cd ${folder} && ${command}` : command;
}

/** Env and matrix literals a step can fill into a command. A key with several values is left out. */
export function ciKnownFrom(workflow: Record<string, unknown>, job: Record<string, unknown>, step: Record<string, unknown>): CiKnown {
  const matrix = matrixLiterals(record(record(job.strategy)?.matrix));
  const env: Record<string, string> = {};
  for (const source of [workflow.env, job.env, step.env]) absorbEnv(env, source, matrix);
  return { env, matrix };
}

/**
 * The command a person can type. Actions expressions and shell variables are
 * filled from `known` when they have one value. Undefined when a `$VAR` is
 * still there: that command is not runnable, so it is not recorded.
 */
export function resolveCiLine(line: string, known: CiKnown = { env: {}, matrix: {} }): string | undefined {
  const expanded = expandActions(line, known);
  const command = stripEnv(expanded);
  const filled = fillShell(command, known.env);
  if (filled === undefined) return undefined;
  const normalized = normalize(filled);
  if (!normalized || unresolvedShell(normalized)) return undefined;
  return normalized;
}

/** Script and run strings from Azure Pipelines, GitLab CI, or CircleCI. */
export function collectCiScripts(doc: unknown): string[] {
  const out: string[] = [];
  const add = (value: unknown) => { if (typeof value === "string" && value.trim()) out.push(value); };
  const steps = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const step of list) {
      const body = record(step);
      if (!body) continue;
      add(body.script); add(body.bash); add(body.pwsh); add(body.powershell); add(body.run);
      add(record(body.run)?.command);
      add(record(body.inputs)?.script);
    }
  };
  const root = record(doc);
  if (!root) return out;
  steps(root.steps);
  const jobs = Array.isArray(root.jobs) ? root.jobs : Object.values(record(root.jobs) ?? {});
  for (const job of jobs) {
    const body = record(job);
    if (!body) continue;
    add(body.script);
    if (Array.isArray(body.script)) for (const line of body.script) add(line);
    steps(body.steps);
  }
  for (const [key, value] of Object.entries(root)) {
    if (key === "jobs" || key === "steps" || key.startsWith(".") || GITLAB_KEYS.has(key)) continue;
    const body = record(value);
    if (!body) continue;
    add(body.script);
    if (Array.isArray(body.script)) for (const line of body.script) add(line);
    steps(body.steps);
  }
  const stages = Array.isArray(root.stages) ? root.stages : [];
  for (const stage of stages) {
    const stageJobs = record(stage)?.jobs;
    const list = Array.isArray(stageJobs) ? stageJobs : Object.values(record(stageJobs) ?? {});
    for (const job of list) {
      const body = record(job);
      if (!body) continue;
      steps(body.steps);
    }
  }
  return out;
}

const GITLAB_KEYS = new Set(["stages", "variables", "default", "include", "workflow", "image", "services", "before_script", "after_script", "cache", "pages"]);
const SIDE_TARGET = /^(?:lint|fmt|format|build|typecheck|type-check|generate|codegen|compile|doc|docs|spelling|black)$/u;
const FULL_PATH = new Set([".", "tests", "test"]);

function scriptSpan(words: string[]): CheckSpan | undefined {
  const tool = toolName(words[0] ?? "");
  if (tool !== "npm" && tool !== "pnpm" && tool !== "yarn" && tool !== "bun") return undefined;
  if (tool === "bun" && words[1] === "test") return positionalFilter(words.slice(2)) ? { kind: "narrow" } : { kind: "full" };
  // `pnpm exec pytest` is the runner, not a package script.
  if (words.includes("exec") || words.includes("dlx")) return undefined;
  let filtered = false;
  const args: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word === "--filter" || word === "-F" || word === "--workspace" || word === "-w" || word === "workspace") { filtered = true; if (!word.includes("=")) i++; continue; }
    if (word.startsWith("--filter=") || word.startsWith("-F=") || word.startsWith("--workspace=") || word.startsWith("-w=")) { filtered = true; continue; }
    if (word === "run" || word === "run-script" || word === "exec" || word === "dlx") continue;
    if (word.startsWith("-")) continue;
    args.push(word);
  }
  const script = args[0];
  if (!script) return undefined;
  if (filtered || (script.includes(":") && !UMBRELLA.has(script))) return { kind: "narrow" };
  if (UMBRELLA.has(script)) return { kind: "full", script: true, umbrella: true };
  if (script === "test" || script === "tests") return { kind: "full", script: true };
  if (/^(?:lint|format|fmt|build|typecheck|type-check|check-types|generate|codegen|compile)/u.test(script)) return { kind: "side" };
  // An unknown script is not the suite. `pnpm exec pytest` never reaches here.
  return { kind: "side" };
}

function runnerSpan(words: string[]): CheckSpan | undefined {
  const tool = toolName(words[0] ?? "");
  if (tool === "pytest" || tool === "py.test") return pytestSpan(words);
  if (pythonTool(tool)) return pythonSpan(words);
  if (tool === "cargo") return cargoSpan(words);
  if (tool === "go" || tool === "richgo") return goSpan(words);
  if (isMaven(tool)) return mavenSpan(words);
  if (isGradle(tool)) return gradleSpan(words);
  if (tool === "dotnet") return words[1] === "test" ? dotnetSpan(words) : undefined;
  if (tool === "ctest") return ctestSpan(words);
  if (tool === "deno" || tool === "bun") return words[1] === "test" ? (positionalFilter(words.slice(2)) ? { kind: "narrow" } : { kind: "full" }) : undefined;
  if (tool === "phpunit" || tool.endsWith("phpunit")) return phpunitSpan(words);
  if (tool === "make" || tool === "gmake" || tool === "just" || tool === "task") return targetSpan(words);
  const file = scriptFile(words);
  if (file && (UMBRELLA.has(stem(file)) || stem(file) === "test" || stem(file) === "tests")) return { kind: "full" };
  return undefined;
}

function purposeSpan(words: string[]): CheckSpan {
  const purpose = linePurpose(words.join(" "));
  if (purpose === "lint" || purpose === "build" || purpose === "typecheck" || purpose === "format") return { kind: "side" };
  if (purpose === "test") return { kind: "full", script: packageScript(words) };
  return { kind: "full" };
}

function pytestSpan(words: string[]): CheckSpan {
  const positionals: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word === "-k" || word === "--keyword" || word === "-m" || word === "--markers" || word === "--lf" || word === "--last-failed") return { kind: "narrow" };
    if (word.startsWith("-k=") || word.startsWith("--keyword=") || word.startsWith("-m=")) return { kind: "narrow" };
    if (word.startsWith("-")) continue;
    positionals.push(word);
  }
  return positionals.some(path => !FULL_PATH.has(path)) ? { kind: "narrow" } : { kind: "full" };
}

function pythonSpan(words: string[]): CheckSpan | undefined {
  const flag = words.indexOf("-m");
  if (flag >= 0 && words[flag + 1] === "unittest") return unittestSpan(words.slice(flag + 2));
  if (flag >= 0 && (words[flag + 1] === "pytest" || words[flag + 1] === "py.test")) return pytestSpan(["pytest", ...words.slice(flag + 2)]);
  const fileAt = words.findIndex((word, index) => index > 0 && !word.startsWith("-") && ext(word) === ".py");
  if (fileAt < 0) return undefined;
  const file = words[fileAt]!;
  if (!file.endsWith("runtests.py") && !file.endsWith("manage.py")) return positionalFilter(words.slice(fileAt + 1)) ? { kind: "narrow" } : { kind: "full" };
  let label = false;
  for (let i = fileAt + 1; i < words.length; i++) {
    const word = words[i]!;
    if (/^--(?:playwright|tag|exclude-tag|start-at|start-after)(?:=|$)/u.test(word)) return { kind: "narrow" };
    if (word === "--verbosity" || word === "--settings" || word === "--parallel" || word === "-v") { if (!word.includes("=")) i++; continue; }
    if (word.startsWith("-")) continue;
    label = true;
  }
  return label ? { kind: "narrow" } : { kind: "full" };
}

function unittestSpan(words: string[]): CheckSpan {
  let narrow = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === "-s" || word === "--start-directory") {
      const dir = words[++i] ?? "";
      if (dir && !FULL_PATH.has(dir.replace(/\/+$/u, ""))) narrow = true;
      continue;
    }
    if (word === "discover" || word === "-v" || word === "--verbose") continue;
    if (word.startsWith("-")) continue;
    narrow = true;
  }
  return narrow ? { kind: "narrow" } : { kind: "full" };
}

function cargoSpan(words: string[]): CheckSpan | undefined {
  const sub = cargoSub(words);
  if (sub !== "test" && sub !== "nextest") return undefined;
  let narrow = false;
  let all = false;
  const features: string[] = [];
  const positionals: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word.startsWith("+") || word === "test" || word === "nextest") continue;
    if (word === "-p" || word === "--package" || word === "--bin" || word === "--example" || word === "--test" || word === "--bench" || word === "--exclude" || word === "--manifest-path") {
      narrow = true; i++; continue;
    }
    if (word === "--lib" || word === "--bins" || word === "--examples" || word === "--tests" || word === "--benches" || word === "--doc") { narrow = true; continue; }
    if (word === "--features") { const value = words[++i]; if (value) features.push(value); continue; }
    if (word.startsWith("--features=")) { features.push(word.slice("--features=".length)); continue; }
    if (word === "--all-features") { all = true; continue; }
    if (word.startsWith("-")) continue;
    positionals.push(word);
  }
  if (positionals.length) narrow = true;
  if (narrow) return { kind: "narrow" };
  if (all || features.length) return { kind: "extra", note: all && !features.length ? "with all features" : featureNote(features) };
  return { kind: "full" };
}

function featureNote(features: string[]): string {
  const names = features.flatMap(feature => feature.split(/[,\s]+/u).filter(Boolean));
  if (names.length <= 1) return `with the ${names[0] ?? "extra"} feature`;
  return `with the ${names.slice(0, -1).join(", ")} and ${names.at(-1)} features`;
}

function goSpan(words: string[]): CheckSpan | undefined {
  if (words[1] !== "test") return undefined;
  if (words.some(word => word === "-run" || word === "-bench" || word === "-fuzz" || word.startsWith("-run=") || word.startsWith("-bench="))) return { kind: "narrow" };
  const packages = words.slice(2).filter(word => !word.startsWith("-") && !word.includes("="));
  if (packages.some(pkg => pkg !== "./...")) return { kind: "narrow" };
  return { kind: "full" };
}

function mavenSpan(words: string[]): CheckSpan | undefined {
  if (!mavenRunsTests(words)) return undefined;
  for (const word of words) {
    if (word === "-pl" || word === "--projects") return { kind: "narrow" };
    if (word.startsWith("-pl=") || word.startsWith("--projects=")) return { kind: "narrow" };
    if (/^-D(?:it\.)?test=/u.test(word)) return { kind: "narrow" };
  }
  return { kind: "full" };
}

function gradleSpan(words: string[]): CheckSpan | undefined {
  if (!gradleRunsTests(words)) return undefined;
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word === "-p" || word === "--project-dir") return { kind: "narrow" };
    if (!word.startsWith("-") && word.includes(":")) return { kind: "narrow" };
  }
  return { kind: "full" };
}

function dotnetSpan(words: string[]): CheckSpan {
  return words.slice(2).some(word => !word.startsWith("-") && /\.(?:csproj|fsproj|vbproj)$/iu.test(word)) ? { kind: "narrow" } : { kind: "full" };
}

function ctestSpan(words: string[]): CheckSpan {
  for (const word of words.slice(1)) {
    if (word === "-R" || word === "-L" || word === "-E" || word === "-I" || word === "--tests-regex" || word === "--label-regex" || word === "--exclude-regex") return { kind: "narrow" };
    if (word.startsWith("-R") && word !== "-R" && !word.startsWith("--")) return { kind: "narrow" };
  }
  return { kind: "full" };
}

function phpunitSpan(words: string[]): CheckSpan {
  let narrow = false;
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word === "--filter" || word === "--testsuite" || word === "--group") { narrow = true; i++; continue; }
    if (word.startsWith("--filter=") || word.startsWith("--testsuite=")) return { kind: "narrow" };
    if (!word.startsWith("-") && (word.includes("/") || ext(word) !== "")) narrow = true;
  }
  return narrow ? { kind: "narrow" } : { kind: "full" };
}

function targetSpan(words: string[]): CheckSpan {
  const target = toolName(words[0]!) === "task" ? taskName(words) : makeTargetName(words);
  if (!target) return { kind: "full" };
  if (SIDE_TARGET.test(target)) return { kind: "side" };
  if (target.includes(":") && !UMBRELLA.has(target)) return { kind: "narrow" };
  return { kind: "full" };
}

function positionalFilter(words: string[]): boolean {
  return words.some(word => !word.startsWith("-") && word !== "--");
}

function matrixLiterals(matrix: Record<string, unknown> | undefined): Record<string, string[]> {
  if (!matrix) return {};
  const out: Record<string, string[]> = {};
  for (const [key, raw] of Object.entries(matrix)) {
    if (key === "include" || key === "exclude" || !Array.isArray(raw)) continue;
    const values = raw.filter(item => typeof item === "string" || typeof item === "number" || typeof item === "boolean").map(String);
    const unique = [...new Set(values)];
    if (unique.length === 1 && values.length === raw.length) out[key] = unique;
  }
  return out;
}

function absorbEnv(env: Record<string, string>, source: unknown, matrix: Record<string, string[]>): void {
  const body = record(source);
  if (!body) return;
  for (const [key, value] of Object.entries(body)) {
    if (typeof value === "number" || typeof value === "boolean") { env[key] = String(value); continue; }
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed.includes("${{")) { if (!trimmed.includes("$")) env[key] = trimmed; continue; }
    const whole = /^\$\{\{\s*([\s\S]+?)\s*\}\}$/u.exec(trimmed);
    if (!whole) continue;
    const resolved = evalExpr(whole[1]!, { env, matrix });
    if (resolved !== undefined && !resolved.includes("${{") && !unresolvedShell(resolved)) env[key] = resolved;
  }
}

function expandActions(line: string, known: CiKnown): string {
  return line.replace(/\$\{\{\s*([^}]+?)\s*\}\}/gu, (_all, expr: string) => {
    const value = evalExpr(expr.trim(), known);
    // Keep an unknown operand in its own slot until normalize checks selectors.
    return value || "\0";
  });
}

function evalExpr(expr: string, known: CiKnown): string | undefined {
  const trimmed = expr.trim();
  const quoted = /^(['"])(.*)\1$/u.exec(trimmed);
  if (quoted) return quoted[2];
  // `inputs.task || 'refresh'` has one value when the input is absent. A boolean
  // expression (`matrix.analysis && 'coverage' || '--no-coverage'`) is not that:
  // taking the else branch would invent a flag the other cells do not use.
  const or = /^(.+?)\s*\|\|\s*(['"])(.*)\2$/u.exec(trimmed);
  if (or && /^(?:env|matrix|inputs|github)\.[A-Za-z_][\w.-]*$/u.test(or[1]!.trim())) {
    const left = evalExpr(or[1]!.trim(), known);
    return left ? left : or[3];
  }
  const env = /^env\.([A-Za-z_][A-Za-z0-9_]*)$/u.exec(trimmed);
  if (env) {
    if (Object.prototype.hasOwnProperty.call(known.env, env[1]!)) return known.env[env[1]!];
    if (env[1] === "CARGO") return "cargo";
    return undefined;
  }
  const matrix = /^matrix\.([A-Za-z_][A-Za-z0-9_-]*)$/u.exec(trimmed);
  if (matrix) {
    const values = known.matrix[matrix[1]!];
    return values?.length === 1 ? values[0] : undefined;
  }
  return undefined;
}

function fillShell(command: string, env: Record<string, string>): string | undefined {
  const replaced = command.replace(/"\$([A-Za-z_][A-Za-z0-9_]*)"|'\$([A-Za-z_][A-Za-z0-9_]*)'|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu, (all, quoted1: string, quoted2: string, braced: string, bare: string) => {
    const name = quoted1 || quoted2 || braced || bare;
    if (!Object.prototype.hasOwnProperty.call(env, name)) return all;
    const value = env[name] ?? "";
    if (/[\s"'\\$]/u.test(value)) return all;
    return value;
  });
  return unresolvedShell(replaced) ? undefined : replaced;
}

function unresolvedShell(command: string): boolean {
  return /\$[{(A-Za-z_]/u.test(command);
}

/** True when the line is an ecosystem command that does not run the repo's tests, so a later line in the step can. */
export function isNotFullCheck(line: string): boolean {
  const words = commandWords(firstSegment(normalize(line)));
  if (words.length === 0) return false;
  const tool = toolName(words[0]!);
  if (isMaven(tool)) return !mavenRunsTests(words);
  if (isGradle(tool)) return !gradleRunsTests(words);
  if (tool === "go") return words[1] === "test" && words.includes("-c");
  if (tool === "cargo") { const sub = cargoSub(words); return sub !== "" && sub !== "test" && sub !== "nextest" && sub !== "make" && sub !== "xtask"; }
  if (tool === "dotnet") return words[1] !== undefined && words[1] !== "test";
  if (tool === "ctest") return words.includes("-N") || words.includes("--show-only");
  return false;
}

// ── bodies ──

function fileRunsTests(budget: Budget, rel: string, depth: number, seen: Set<string>): boolean {
  if (depth > DEPTH || seen.has(`file\n${rel}`)) return false;
  seen.add(`file\n${rel}`);
  const text = budget.read(rel);
  if (text === undefined) return false;
  if (rel.endsWith(".py") && pythonImportsTests(text)) return true;
  return bodyRunsTests(budget, text, directoryOf(rel), depth, seen);
}

function bodyRunsTests(budget: Budget, text: string, directory: string, depth: number, seen: Set<string>): boolean {
  if (text.length > 1 << 16) text = text.slice(0, 1 << 16);
  for (const raw of text.replace(/\r\n/gu, "\n").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    if (spawnRunsTests(line)) return true;
    for (const segment of segments(line)) {
      const words = unwrap(commandWords(segment));
      if (words.length === 0 || isEcho(words[0]!)) continue;
      if (directRunner(words)) return true;
      const nested = scriptFile(words);
      if (nested && fileRunsTests(budget, joinDir(directory, nested), depth + 1, seen)) return true;
    }
  }
  return false;
}

function pythonImportsTests(text: string): boolean {
  return text.replace(/\r\n/gu, "\n").split("\n").some(raw => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return false;
    return /^(?:from|import)\s+(?:django\.test|unittest|pytest)\b/u.test(line)
      || /\bpytest\.main\s*\(/u.test(line) || /\bunittest\.main\s*\(/u.test(line) || /\bget_runner\s*\(/u.test(line);
  });
}

function spawnRunsTests(line: string): boolean {
  if (isEcho(line.split(/\s+/u)[0] ?? "")) return false;
  if (!/\b(?:execFileSync|execSync|spawnSync|spawn|Popen|os\.system)\s*\(/u.test(line)) return false;
  return /(?:^|[^A-Za-z0-9_])--test(?:[^A-Za-z0-9_-]|$)/u.test(line)
    || /['"](?:vitest|jest|mocha|pytest|phpunit|ctest)['"]/u.test(line);
}

function makeRunsTests(budget: Budget, text: string, file: string, target: string, directory: string, depth: number, seen: Set<string>): boolean {
  const key = `make\n${file}\n${target}`;
  if (depth > DEPTH || seen.has(key)) return false;
  seen.add(key);
  const rule = parseMake(text).get(target);
  if (!rule) return false;
  const dir = directoryOf(file);
  for (const prereq of rule.prereqs) {
    if (parseMake(text).has(prereq) && makeRunsTests(budget, text, file, prereq, dir, depth + 1, seen)) return true;
  }
  return recipeRunsTests(budget, rule.recipes, dir || directory, depth, seen);
}

function recipeRunsTests(budget: Budget, recipes: string[], directory: string, depth: number, seen: Set<string>): boolean {
  for (const recipe of recipes) {
    const words = unwrap(commandWords(recipe));
    if (words.length === 0 || isEcho(words[0]!)) continue;
    if (directRunner(words)) return true;
    const tool = toolName(words[0]!);
    if (tool === "make" || tool === "gmake") {
      const file = makefilePath(budget, words, directory);
      const text = file ? budget.read(file) : undefined;
      const target = makeTargetName(words) || (text ? firstTarget(text) : "");
      if (file && text && target && makeRunsTests(budget, text, file, target, directory, depth + 1, seen)) return true;
      continue;
    }
    const nested = scriptFile(words);
    if (nested && fileRunsTests(budget, joinDir(directory, nested), depth + 1, seen)) return true;
  }
  return false;
}

interface MakeRule { prereqs: string[]; recipes: string[] }
function parseMake(text: string): Map<string, MakeRule> {
  const rules = new Map<string, MakeRule>();
  const vars = new Map<string, string>();
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  let current: MakeRule | undefined;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    if (line.startsWith("#")) { current = undefined; continue; }
    while (line.endsWith("\\") && i + 1 < lines.length) line = `${line.slice(0, -1)} ${lines[++i]!.trim()}`;
    if (line.startsWith("\t")) {
      const recipe = expandMake(line.slice(1).replace(/^@+/u, ""), vars).trim();
      if (current && recipe && !recipe.startsWith("#")) current.recipes.push(recipe);
      continue;
    }
    current = undefined;
    const assign = /^([A-Za-z_][A-Za-z0-9_]*)\s*[:?+]?=\s*(.*)$/u.exec(line);
    if (assign && !/^[^:=]*::?(?:[^=]|$)/u.test(line)) { vars.set(assign[1]!, assign[2]!.trim()); continue; }
    const rule = /^([A-Za-z0-9_.%/-]+(?:\s+[A-Za-z0-9_.%/-]+)*)\s*::?(?!=)\s*(.*)$/u.exec(line);
    if (!rule) continue;
    const names = rule[1]!.split(/\s+/u);
    const rest = rule[2]!.split("|")[0] ?? "";
    const prereqs = rest.split(/\s+/u).filter(part => part && !part.startsWith("#"));
    const made: MakeRule = { prereqs, recipes: [] };
    for (const name of names) {
      if (!name.startsWith(".")) rules.set(name, made);
      else rules.set(name, made);
    }
    current = made;
  }
  return rules;
}
function makeDefines(text: string, target: string): boolean {
  return target !== "" && parseMake(text).has(target);
}
function firstTarget(text: string): string {
  for (const name of parseMake(text).keys()) if (!name.startsWith(".")) return name;
  return "";
}
function expandMake(line: string, vars: Map<string, string>): string {
  return line.replace(/\$\(([^)]+)\)|\$\{([^}]+)\}/gu, (_all, a: string, b: string) => {
    const name = a ?? b;
    if (name === "MAKE") return "make";
    if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) return vars.get(name) ?? "";
    return "";
  });
}
function makefilePath(budget: Budget, words: string[], directory: string): string | undefined {
  let file = "Makefile";
  let dir = directory;
  for (let i = 1; i < words.length; i++) {
    if (words[i] === "-f" || words[i] === "--file" || words[i] === "--makefile") file = words[++i] ?? file;
    else if (words[i] === "-C") dir = joinDir(dir, words[++i] ?? "");
  }
  const rel = joinDir(dir, file);
  if (budget.exists(rel)) return rel;
  for (const name of ["makefile", "GNUmakefile"]) {
    const alt = joinDir(dir, name);
    if (budget.exists(alt)) return alt;
  }
  return undefined;
}
function makeTargetName(words: string[]): string {
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word === "-C" || word === "-f" || word === "--file" || word === "--makefile" || word === "-o" || word === "-j") { if (!word.startsWith("-j") || word === "-j") i++; continue; }
    if (word.startsWith("-") || word.includes("=")) continue;
    return word;
  }
  return "";
}

function firstJust(text: string): string {
  for (const line of text.replace(/\r\n/gu, "\n").split("\n")) {
    if (/^[A-Za-z0-9_-]+\s*(?:\s.*)?:+/u.test(line) && !line.startsWith("set ")) return line.split(/[\s:]/u)[0]!;
  }
  return "";
}
function justRecipe(text: string, target: string): string[] | undefined {
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const recipes: string[] = [];
  let on = false;
  let found = false;
  for (const line of lines) {
    if (!line.startsWith(" ") && !line.startsWith("\t")) {
      if (on) break;
      const name = /^([A-Za-z0-9_-]+)\s*(?:\s.*)?:+/u.exec(line)?.[1];
      if (name === target) { on = true; found = true; }
      continue;
    }
    if (on) recipes.push(line.trim());
  }
  return found ? recipes : undefined;
}

function taskBody(budget: Budget, file: string, target: string): string | undefined {
  const text = budget.read(file);
  if (text === undefined) return undefined;
  let parsed: unknown;
  try { parsed = parseYaml(text); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const lines = taskLines(parsed as Record<string, unknown>, target, new Set());
  return lines === undefined ? undefined : lines.join("\n");
}
function taskLines(doc: Record<string, unknown>, target: string, seen: Set<string>): string[] | undefined {
  if (seen.has(target)) return [];
  const tasks = doc.tasks;
  if (!tasks || typeof tasks !== "object") return undefined;
  const task = (tasks as Record<string, unknown>)[target];
  if (!task || typeof task !== "object") return undefined;
  seen.add(target);
  const lines: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string") lines.push(value);
    else if (value && typeof value === "object" && typeof (value as Record<string, unknown>).cmd === "string") lines.push((value as Record<string, unknown>).cmd as string);
    else if (value && typeof value === "object" && typeof (value as Record<string, unknown>).task === "string") {
      const nested = taskLines(doc, (value as Record<string, unknown>).task as string, seen);
      if (nested) lines.push(...nested);
    }
  };
  const record = task as Record<string, unknown>;
  const cmds = record.cmds;
  if (Array.isArray(cmds)) cmds.forEach(add);
  else add(cmds);
  const deps = record.deps;
  if (Array.isArray(deps)) deps.forEach(dep => add(typeof dep === "string" ? { task: dep } : dep));
  return lines;
}
function taskName(words: string[]): string {
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word === "--") continue;
    if (word.startsWith("-")) { if (word === "-t" || word === "--task") return words[++i] ?? ""; continue; }
    return word;
  }
  return "";
}

function composerBody(budget: Budget, manifest: string, name: string): string | undefined {
  const text = budget.read(manifest);
  if (text === undefined) return undefined;
  try {
    const scripts = (JSON.parse(text) as { scripts?: Record<string, unknown> }).scripts;
    const body = scripts?.[name];
    if (typeof body === "string") return body;
    if (Array.isArray(body)) return body.map(item => typeof item === "string" ? item.replace(/^@/u, "") : "").filter(Boolean).join("\n");
  } catch { return undefined; }
  return undefined;
}

function rakeIsCheck(text: string, task: string): boolean {
  const name = task || rakeDefault(text);
  if (!name) return false;
  if ((name === "test" || name === "spec") && rakeHelper(text, name)) return true;
  if (name === "default") return rakeIsCheck(text, rakeDefault(text));
  return false;
}
function rakeDefault(text: string): string {
  const named = /task\s+:?default\s*(?::|=>)\s*:?([A-Za-z0-9_]+)/u.exec(text);
  if (named) return named[1]!;
  const list = /task\s+:?default\s*(?::|=>)\s*\[:([A-Za-z0-9_]+)/u.exec(text);
  return list?.[1] ?? (rakeHelper(text, "test") ? "test" : "");
}
function rakeHelper(text: string, task: string): boolean {
  if (task === "test" && /Minitest::TestTask\.create|Rake::TestTask\.new/u.test(text)) return true;
  if (task === "spec" && /RSpec::Core::RakeTask\.new/u.test(text)) return true;
  return false;
}

function cargoMakeTask(budget: Budget, task: string, directory: string): boolean {
  const text = budget.read(joinDir(directory, "Makefile.toml"));
  return text !== undefined && new RegExp(`^\\[tasks\\.${task.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\]`, "mu").test(text);
}
function cargoMakeRunsTests(budget: Budget, task: string, directory: string, depth: number, seen: Set<string>): boolean {
  const text = budget.read(joinDir(directory, "Makefile.toml"));
  if (text === undefined) return false;
  const section = sectionAfter(text, `[tasks.${task}]`);
  if (/run_task\s*=\s*"test"/u.test(section) || /\bcargo\s+test\b/u.test(section)) return true;
  // cargo-make splits the runner and the argument: command = "cargo", args = ["test"].
  if (/command\s*=\s*"cargo"/u.test(section) && /"test"/u.test(section)) return true;
  const dep = /dependencies\s*=\s*\[([^\]]*)\]/u.exec(section);
  if (!dep) return false;
  return dep[1]!.split(",").some(name => cargoMakeRunsTests(budget, name.replace(/["\s]/gu, ""), directory, depth + 1, seen));
}
function cargoXtask(budget: Budget, files: RepoFiles, directory: string): boolean {
  if (files.isFile(joinDir(directory, "xtask/Cargo.toml"))) return true;
  for (const name of [".cargo/config.toml", ".cargo/config"]) {
    const text = budget.read(joinDir(directory, name));
    if (text && /^\s*xtask\s*=/mu.test(text)) return true;
  }
  return false;
}
function xtaskRunsTests(budget: Budget, directory: string): boolean {
  const text = budget.read(joinDir(directory, "xtask/src/main.rs"));
  if (text === undefined) return false;
  const code = text.replace(/\r\n/gu, "\n").split("\n").filter(line => !line.trim().startsWith("//")).join("\n");
  return /\bcargo\s+test\b/u.test(code) || /"cargo"[\s\S]{0,200}"test"/u.test(code);
}

function turboTask(words: string[]): string | undefined {
  const at = words.findIndex(word => word === "run");
  const task = at >= 0 ? words[at + 1] : words.find(word => !word.startsWith("-") && word !== words[0]);
  return task && !task.startsWith("-") ? task : undefined;
}
function nxTask(words: string[]): string | undefined {
  const args = words.slice(1).filter(word => word !== "run" && word !== "run-many" && word !== "--");
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === "-t" || word === "--target") return args[i + 1];
    if (word.startsWith("-")) continue;
    if (word === "test" || word === "tests" || UMBRELLA.has(word)) return word;
    const colon = word.lastIndexOf(":");
    if (colon > 0) return word.slice(colon + 1);
  }
  return undefined;
}

// ── words ──

/** Drop GitHub Actions expressions a person cannot type. `env.CARGO` is the cargo command. */
function stripEnv(command: string): string {
  const stripped = command.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/u, "");
  return stripped || command;
}

// An unresolved selector is not an optional extra flag. Dropping it could
// turn a later positional argument into the environment or test filter.
function missingSelector(segment: string): boolean {
  let words = commandWords(segment);
  if (pythonTool(toolName(words[0] ?? "")) && words[1] === "-m") words = words.slice(2);
  const tool = toolName(words[0] ?? "");
  const selector = tool === "tox" ? /^(?:-e|--env|--envlist)$/u
    : tool === "nox" ? /^(?:-s|--session|--sessions|-k)$/u
    : tool === "pytest" || tool === "py.test" ? /^(?:-k|-m)$/u : undefined;
  if (!selector) return false;
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word === "--") break;
    // Short flags may take an attached operand, as in `tox -epy311`.
    if (selector.test(word.slice(0, 2)) && word.includes("\0")) return true;
    const [flag, value] = word.split("=", 2);
    if (!selector.test(flag!)) continue;
    const operand = value ?? words[++i];
    if (!operand?.trim() || operand.startsWith("-") || operand.includes("\0") || unresolvedShell(operand)) return true;
  }
  return false;
}

function normalize(line: string): string {
  const marked = line
    .replace(/\$\{\{\s*env\.CARGO\s*\}\}/gu, "cargo")
    .replace(/\$\{\{[^}]+\}\}/gu, "\0")
    // A command substitution cannot sit inside the entry's own backticks.
    .replace(/`[^`]*`/gu, "\0");
  if (/(?:tox|nox|py\.?test)\b/iu.test(marked) && segments(marked).some(missingSelector)) return "";
  const typed = marked.replaceAll("\0", " ")
    .replace(/\s+/gu, " ")
    .trim();
  // `-C ${{ matrix.build_type }}` leaves a flag with no value. Drop only those.
  return typed.replace(/(?:^|\s)(?:-C|--build-config|--test-dir)(?=\s+-|$)/gu, " ").replace(/\s+/gu, " ").trim();
}
function firstSegment(text: string): string { return segments(text)[0] ?? ""; }
function segments(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) { cur += ch; if (ch === quote) quote = ""; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    const background = ch === "&" && text[i + 1] !== "&";
    if (ch === "\n" || ch === ";" || ch === "|" || (ch === "&" && !background)) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      if ((ch === "&" || ch === "|") && text[i + 1] === ch) i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
function commandWords(segment: string): string[] {
  const words = splitWords(segment);
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[i]!)) i++;
  return unwrap(words.slice(i));
}
export function splitWords(segment: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  for (const ch of segment) {
    if (quote) { if (ch === quote) quote = ""; else cur += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === " " || ch === "\t") { if (cur) { out.push(cur); cur = ""; } continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}
function unwrap(words: string[]): string[] {
  const out = [...words];
  while (out.length) {
    const tool = toolName(out[0]!);
    if (tool === "bundle" && out[1] === "exec") { out.splice(0, 2); continue; }
    if ((tool === "uv" || tool === "poetry" || tool === "pipenv") && out[1] === "run") { out.splice(0, 2); continue; }
    if (tool === "command") { out.shift(); continue; }
    if (tool === "npx") { out.shift(); continue; }
    if ((tool === "pnpm" || tool === "yarn") && (out[1] === "exec" || out[1] === "dlx")) { out.splice(0, 2); continue; }
    break;
  }
  return out;
}
function toolName(word: string): string {
  return word.replace(/^.*[/\\]/u, "").replace(/^\.\//u, "").replace(/\.(?:bat|cmd|exe)$/iu, "").toLowerCase();
}
function isEcho(word: string): boolean { return toolName(word) === "echo" || toolName(word) === "printf"; }
function isMaven(tool: string): boolean { return tool === "mvn" || tool === "mvnw"; }
function isGradle(tool: string): boolean { return tool === "gradle" || tool === "gradlew"; }
function pythonTool(tool: string): boolean { return tool === "python" || tool === "python3" || tool === "py" || /^python3\.\d+$/u.test(tool); }
function taskLeaf(task: string): string { const at = task.lastIndexOf(":"); return (at >= 0 ? task.slice(at + 1) : task).toLowerCase(); }
function cargoSub(words: string[]): string {
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word.startsWith("+")) continue;
    if (word.startsWith("-")) { if (word === "--manifest-path" || word === "-p" || word === "--package") i++; continue; }
    return word;
  }
  return "";
}
function packageScript(words: string[]): boolean {
  const tool = toolName(words[0] ?? "");
  if (tool !== "npm" && tool !== "pnpm" && tool !== "yarn" && tool !== "bun") return false;
  if (tool === "bun" && words[1] === "test") return false;
  if (words[1] === "exec" || words[1] === "dlx") return false;
  return true;
}
function execOf(words: string[]): boolean {
  const rest = words[0] === "exec" || words[0] === "dlx" ? words.slice(1) : words;
  const name = rest.find(word => !word.startsWith("-"));
  return Boolean(name && ["vitest", "jest", "mocha", "pytest", "phpunit"].includes(toolName(name)));
}
function nodeTestMode(words: string[]): boolean {
  for (const word of words.slice(1)) {
    if (word === "--") return false;
    if (word === "--test") return true;
    if (word.startsWith("-")) continue;
    return false;
  }
  return false;
}
function pythonModule(words: string[]): boolean {
  const flag = words.indexOf("-m");
  const mod = flag >= 0 ? words[flag + 1] : "";
  return mod === "pytest" || mod === "unittest";
}
function composerScript(words: string[]): string | undefined {
  const args = words.slice(1).filter(word => !word.startsWith("-"));
  const name = args[0] === "run" || args[0] === "run-script" ? args[1] : args[0];
  if (!name || ["install", "update", "require", "remove", "dump-autoload", "validate", "outdated"].includes(name)) return undefined;
  return name;
}
function scriptFile(words: string[]): string | undefined {
  const tool = toolName(words[0] ?? "");
  if (tool === "node" || tool === "nodejs") return nodeTestMode(words) ? undefined : firstFile(words.slice(1));
  if (pythonTool(tool)) return pythonModule(words) ? undefined : firstFile(skipFlags(words.slice(1), new Set(["-W", "-X"])));
  if (tool === "bash" || tool === "sh" || tool === "dash") {
    if (words[1] === "-c") return undefined;
    return firstFile(words.slice(1));
  }
  if (words.length === 1 && (words[0]!.startsWith("./") || words[0]!.includes("/")) && ext(words[0]!) !== "") return clean(words[0]!);
  return undefined;
}
function firstFile(words: string[]): string | undefined {
  for (const word of words) {
    if (word === "--") continue;
    if (word.startsWith("-")) continue;
    const rel = clean(word);
    if (rel && ext(rel) !== "") return rel;
    return undefined;
  }
  return undefined;
}
function skipFlags(words: string[], valued: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (valued.has(word)) { i++; continue; }
    out.push(word);
  }
  return out;
}
function stem(file: string): string { const base = file.slice(file.lastIndexOf("/") + 1); const dot = base.lastIndexOf("."); return dot > 0 ? base.slice(0, dot) : base; }
function ext(file: string): string { const base = file.slice(file.lastIndexOf("/") + 1); const dot = base.lastIndexOf("."); return dot > 0 ? base.slice(dot) : ""; }
function directoryOf(file: string): string { const at = file.lastIndexOf("/"); return at < 0 ? "" : file.slice(0, at); }
function joinDir(dir: string, file: string): string {
  const rel = clean(file);
  if (rel === undefined) return "";
  if (!dir) return rel;
  return `${dir}/${rel}`;
}
function clean(file: string): string | undefined {
  const rel = file.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (!rel || rel === "." || rel.startsWith("/") || /^[A-Za-z]:/u.test(rel) || rel.split("/").includes("..")) return undefined;
  return rel;
}
function sectionAfter(text: string, header: string): string {
  const at = text.indexOf(header);
  if (at < 0) return "";
  const rest = text.slice(at + header.length);
  const next = rest.search(/^\[/mu);
  return next < 0 ? rest : rest.slice(0, next);
}

