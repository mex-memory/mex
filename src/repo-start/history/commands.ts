/**
 * Commands that are a repo's full check, beyond a package script.
 *
 * A runner counts only where a command starts. Text inside `echo`, a comment,
 * or an argument does not. Nothing here runs a command. Coverage (whether
 * running the command already exercised the tests) is decided separately:
 * a lint-only `make check` is still the check the agent was told to run.
 */
import { parse as parseYaml } from "yaml";
import { pointer, type RepoFiles } from "../recipes/source.js";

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
  return classify(files, line, "ci", directory)?.command;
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
  if (mode === "finish") return { command: bare.join(" "), file: rel, pointer: "/" };
  if (UMBRELLA.has(stem(file)) || stem(file) === "test" || stem(file) === "tests" || fileRunsTests(budget, rel, depth, seen)) {
    return { command: bare.join(" ") };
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

function normalize(line: string): string {
  const typed = line
    .replace(/\$\{\{\s*env\.CARGO\s*\}\}/gu, "cargo")
    .replace(/\$\{\{[^}]+\}\}/gu, " ")
    // A command substitution cannot sit inside the entry's own backticks.
    .replace(/`[^`]*`/gu, " ")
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
function splitWords(segment: string): string[] {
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

