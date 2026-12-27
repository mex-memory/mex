/**
 * Existing rule files (CLAUDE.md, AGENTS.md, Cursor, Copilot, Gemini) read as
 * entries. Each section becomes one entry with a section check, tagged with
 * the agents that already load the file, so delivery can give each agent only
 * what it doesn't load itself. Disagreements and stale mentions go to Review.
 */
import { nestedRepoMatcher } from "../repo-start/nested-repos.js";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { classifyGitError, gitMissSentence, runGit } from "../git-run.js";
import { bindGitCheckout } from "../record/git-checkout.js";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import { parse as parseYaml } from "yaml";
import { KNOWLEDGE_LIMITS } from "./contract.js";
import { validateEntry, type KnowledgeEntry } from "./entry.js";
import { fileHash, sections, textHash } from "./sections.js";
import { containedDirectory, readBoundedTextFile } from "./files.js";
import { realPath } from "../record/project.js";
import { earlyAgentsEnabled } from "../model-runner/agents.js";

export const AGENTS = ["claude-code", "codex", "cursor", "copilot", "gemini", "opencode"] as const;
export type Agent = (typeof AGENTS)[number];

/** MEX's own text inside rule files: never read back as a source. */
export const GENERATED_MARK = "<!-- mex:generated";
const MANAGED_BLOCK = /<!--\s*mex-agent:[\w-]+:start\s*-->[\s\S]*?<!--\s*mex-agent:[\w-]+:end\s*-->/gu;

const MAX_RULE_FILES = 200;
export const MAX_RULE_FILE_BYTES = 256 * 1024;
const EARLY_RULE_DIRECTORIES = [".github/instructions", ".cursor/rules", ".kiro/steering", ".agent/rules", ".agents/rules"];
export const earlyRuleDirectory = (path: string): boolean => EARLY_RULE_DIRECTORIES.some(dir => path.startsWith(dir + "/"));

export interface RuleFile {
  path: string;
  format: "claude" | "claude-rules" | "agents" | "cursor-rules" | "cursorrules" | "copilot" | "copilot-instructions" | "gemini";
  /** Agents that load this file themselves. */
  agents: Agent[];
  scope: string[];
  hash: string;
}
export interface RuleEntry { path: string; agents: Agent[]; entry: KnowledgeEntry; }
export interface ReviewItem { kind: "conflict" | "stale" | "note"; paths: string[]; heading: string; message: string; }
export interface RuleScan { files: RuleFile[]; entries: RuleEntry[]; review: ReviewItem[]; /** Set when git didn't list files, so this scan is not "there are no rule files". */ note?: string; }

/** Which format a repository path is, if it is a rule file. */
export function ruleFormat(path: string): RuleFile["format"] | undefined {
  const name = basename(path);
  if (name === "CLAUDE.md" || name === "CLAUDE.local.md") return "claude";
  if (name === "AGENTS.md" || name === "AGENTS.override.md") return "agents";
  if (name === "GEMINI.md") return "gemini";
  if (path === ".cursorrules") return "cursorrules";
  if (path === ".github/copilot-instructions.md") return "copilot";
  if (/^\.github\/instructions\/.+\.instructions\.md$/u.test(path)) return "copilot-instructions";
  if (/^\.claude\/rules\/.+\.md$/u.test(path)) return "claude-rules";
  if (/^\.cursor\/rules\/.+\.mdc?$/u.test(path)) return "cursor-rules";
  return undefined;
}

export function releaseRuleFormat(path: string, env = process.env): RuleFile["format"] | undefined {
  const format = ruleFormat(path);
  if (!format || earlyAgentsEnabled(env)) return format;
  if (!earlyRuleDirectory(path) && (format === "claude" || format === "claude-rules" || format === "agents")) return format;
}

const LIST_ARGS = ["ls-files", "--cached", "--others", "--exclude-standard", "-z"];
const LIST_MAX_BUFFER = 64 * 1024 * 1024;
/** Same weight as the setup file list: one look, not a second walk of the tree. */
const FILE_LIST_MS = 15_000;
const SKIPPED_WALK_NAMES = new Set([".git", "node_modules", "__pycache__", ".venv"]);

/** One finished file list. `note` is set when this list is already the answer and must not be started again. */
export interface RepositoryFileList { files: string[]; note?: string }

/**
 * The same list as the scan reads, started without waiting: finding untracked files walks the
 * whole tree, about half a second for 12,000 files on Windows, so a caller starts it early and
 * does other work meanwhile. One git look. A miss, a refusal, or a folder that is not a
 * repository is finished here, so the scan does not start a second look.
 */
export function listRepositoryFilesAsync(root: string): Promise<RepositoryFileList> {
  return new Promise(resolve => {
    const finish = (error: unknown, stdout: unknown, stderr: unknown) => {
      if (!error) {
        resolve({ files: String(stdout ?? "").split("\0").filter(Boolean) });
        return;
      }
      const failed = error as { stdout?: unknown; stderr?: unknown };
      if (failed.stdout === undefined) failed.stdout = stdout;
      if (failed.stderr === undefined) failed.stderr = stderr;
      const result = classifyGitError(error);
      const notARepo = result.kind === "exit" && /not a git repository/i.test(result.stderr);
      // No index to ask. The ignore files on disk are the whole rule, when we can apply them.
      if (notARepo || result.kind === "missing") {
        const walked = listWithoutGit(root);
        if (walked !== undefined) { resolve({ files: walked }); return; }
      }
      resolve({ files: [], note: gitMissSentence(result, "list this repo's files") });
    };
    const checkout = bindGitCheckout(root, LIST_ARGS);
    try {
      execFile("git", checkout.args, { encoding: "utf8", maxBuffer: LIST_MAX_BUFFER, timeout: FILE_LIST_MS, windowsHide: true },
        (error, stdout, stderr) => {
          let out = "", errText = "";
          try {
            out = checkout.rewrite(String(stdout ?? ""));
            errText = checkout.rewrite(String(stderr ?? ""));
          } finally { checkout.close(); }
          finish(error, out, errText);
        });
    } catch (error) { checkout.close(); finish(error, "", ""); }
  });
}

interface IgnoreRule { negative: boolean; expression: RegExp }

/** Turn one gitignore line into a match against a path relative to that file. Unsupported lines abort the walk. */
function compileIgnoreLine(line: string): IgnoreRule | "skip" | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return "skip";
  if (/[\[\\]/.test(trimmed)) return undefined;
  let body = trimmed;
  let negative = false;
  if (body.startsWith("!")) {
    negative = true;
    body = body.slice(1);
    if (!body) return undefined;
  }
  const directoryOnly = body.endsWith("/");
  if (directoryOnly) body = body.slice(0, -1);
  if (!body) return undefined;
  const anchored = body.startsWith("/") || body.includes("/");
  if (body.startsWith("/")) body = body.slice(1);
  let source = "";
  let index = 0;
  while (index < body.length) {
    if (body.startsWith("**/", index)) { source += "(?:.*/)?"; index += 3; continue; }
    if (body.startsWith("**", index)) { source += ".*"; index += 2; continue; }
    const char = body[index]!;
    index += 1;
    if (char === "*") { source += "[^/]*"; continue; }
    if (char === "?") { source += "[^/]"; continue; }
    source += /[.+^${}()|]/.test(char) ? `\\${char}` : char;
  }
  const tail = directoryOnly ? "(?:/.+)$" : "(?:/.*)?$";
  try {
    const expression = anchored ? new RegExp(`^${source}${tail}`, "u") : new RegExp(`^(?:.*/)?${source}${tail}`, "u");
    return { negative, expression };
  } catch { return undefined; }
}

function readIgnoreRules(directory: string): IgnoreRule[] | undefined | null {
  let text: string;
  try { text = readFileSync(join(directory, ".gitignore"), "utf8"); }
  catch { return null; }
  const rules: IgnoreRule[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const compiled = compileIgnoreLine(line);
    if (compiled === undefined) return undefined;
    if (compiled !== "skip") rules.push(compiled);
  }
  return rules;
}

/**
 * Files a checkout holds when git cannot list them because this folder is not a
 * repository. A pattern this walk can't apply means the list is abandoned:
 * publishing a guess would include ignored paths. `undefined` is that abandon.
 */
function listWithoutGit(root: string): string[] | undefined {
  const rootRules = readIgnoreRules(root);
  if (rootRules === undefined) return undefined;
  const layers: Array<{ prefix: string; rules: IgnoreRule[] }> = [{ prefix: "", rules: rootRules ?? [] }];
  const out: string[] = [];
  const ignored = (path: string): boolean => {
    let skip = false;
    for (const layer of layers) {
      const relative = layer.prefix === "" ? path : path === layer.prefix || path.startsWith(`${layer.prefix}/`)
        ? path.slice(layer.prefix.length).replace(/^\//u, "") : null;
      if (relative === null || relative === "") continue;
      for (const rule of layer.rules) if (rule.expression.test(relative)) skip = !rule.negative;
    }
    return skip;
  };
  const walk = (dir: string, depth: number): void => {
    if (depth > 8 || out.length > 20_000) return;
    let children;
    try { children = readdirSync(join(root, dir), { withFileTypes: true }); }
    catch { return; }
    if (dir && children.some(child => child.name === ".git")) return;
    const folder = dir ? join(root, dir) : root;
    let pushed = false;
    if (dir) {
      const own = readIgnoreRules(folder);
      // A nested ignore file we can't read safely: leave the whole folder out.
      if (own === undefined) return;
      if (own && own.length > 0) { layers.push({ prefix: dir, rules: own }); pushed = true; }
    }
    try {
      for (const child of children) {
        if (child.isSymbolicLink() || SKIPPED_WALK_NAMES.has(child.name) || child.name === ".gitignore") continue;
        const path = dir ? `${dir}/${child.name}` : child.name;
        if (ignored(path)) continue;
        if (child.isDirectory()) walk(path, depth + 1);
        else if (child.isFile()) out.push(path);
      }
    } finally { if (pushed) layers.pop(); }
  };
  walk("", 0);
  return out;
}

/** Repository files git would list, without ignored ones. A miss does not walk the disk. */
function listFiles(root: string): { files: string[]; note?: string } {
  const result = runGit({
    args: ["-C", root, ...LIST_ARGS],
    mode: "once", timeoutMs: FILE_LIST_MS, maxBuffer: LIST_MAX_BUFFER,
  });
  if (result.kind === "ok") return { files: result.stdout.split("\0").filter(Boolean) };
  const notARepo = result.kind === "exit" && /not a git repository/i.test(result.stderr);
  // No index to ask. The ignore files on disk are the whole rule, when we can apply them.
  if (notARepo || result.kind === "missing") {
    const walked = listWithoutGit(root);
    if (walked !== undefined) return { files: walked };
  }
  return { files: [], note: gitMissSentence(result, "list this repo's files") };
}

/** Agent files can be loaded even when Git ignores them. */
export function listRuleSources(root: string, listed?: readonly string[]): string[] {
  const files = new Set(listed ?? listFiles(root).files);
  for (const name of ["AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md",
    "GEMINI.md", ".cursorrules", ".github/copilot-instructions.md"]) files.add(name);
  let walked = 0;
  function walk(folder: string, depth: number): void {
    if (!depth || walked >= MAX_RULE_FILES) return;
    try {
      const directory = containedDirectory(root, folder.split("/"));
      if (!directory) return;
      for (const child of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (++walked > MAX_RULE_FILES) break;
        const name = folder + "/" + child.name;
        if (child.isDirectory()) walk(name, depth - 1);
        else if (child.isFile()) files.add(name);
      }
    } catch { /* the rule scanner skips redirected or unreadable files */ }
  }
  walk(".claude/rules", 8);
  if (earlyAgentsEnabled()) {
    for (const dir of EARLY_RULE_DIRECTORIES) walk(dir, 8);
  }
  const nested = nestedRepoMatcher(root);
  return [...files].filter(file => !nested(file));
}

export function ruleBody(text: string): string {
  return frontmatter(text).body.replace(MANAGED_BLOCK, "");
}

function frontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(text);
  if (!match) return { data: {}, body: text };
  try {
    const data = parseYaml(match[1], { maxAliasCount: 0 }) as unknown;
    return { data: data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {}, body: text.slice(match[0].length) };
  } catch { return { data: {}, body: text.slice(match[0].length) }; }
}

function globs(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return raw.filter((v): v is string => typeof v === "string").map(v => v.trim().replace(/^\.\//u, "")).filter(Boolean);
}

/** The area a file applies to: its folder for nested files, its own globs for scoped formats. */
function scopeOf(path: string, format: RuleFile["format"], data: Record<string, unknown>): string[] {
  const folder = posix.dirname(path);
  switch (format) {
    case "claude": case "agents": case "gemini":
      return folder === "." ? ["**"] : [`${folder}/**`];
    case "claude-rules": return globs(data.paths).length ? globs(data.paths) : ["**"];
    case "cursor-rules": return data.alwaysApply === true || !globs(data.globs).length ? ["**"] : globs(data.globs);
    case "copilot-instructions": return globs(data.applyTo).length && !globs(data.applyTo).includes("**") ? globs(data.applyTo) : ["**"];
    default: return ["**"];
  }
}

const CLAUDE_FILES = ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md"];

/**
 * Whether Claude Code reads the AGENTS.md files of this folder ("" is the
 * root). By default it reads AGENTS.md only when no CLAUDE.md, CLAUDE.local.md
 * or .claude/CLAUDE.md is in the working directory or above it, and a
 * subfolder's only when that subfolder has none of its own. Every folder from
 * the root down is checked, so a repo with a root CLAUDE.md gets MEX's own
 * Claude rule files instead of an AGENTS.md that Claude never reads.
 */
export function claudeReadsAgentsIn(root: string, folder: string): boolean {
  const parts = folder && folder !== "." ? folder.split("/") : [];
  for (let i = 0; i <= parts.length; i++) {
    const dir = parts.slice(0, i).join("/");
    if (CLAUDE_FILES.some(name => existsSync(join(root, dir, name)))) return false;
  }
  return true;
}

/** Who loads a file. Claude reads AGENTS.md only with no CLAUDE.md at the root or on the way. OpenCode reads only the root AGENTS.md. */
function agentsFor(root: string, path: string, format: RuleFile["format"]): Agent[] {
  const folder = posix.dirname(path);
  switch (format) {
    case "claude": case "claude-rules": return ["claude-code"];
    case "agents": {
      const agents: Agent[] = ["codex", "cursor", "copilot"];
      if (folder === ".") agents.push("opencode");
      if (basename(path) === "AGENTS.md" && claudeReadsAgentsIn(root, folder === "." ? "" : folder)) agents.unshift("claude-code");
      return agents;
    }
    case "cursor-rules": case "cursorrules": return ["cursor"];
    case "copilot": case "copilot-instructions": return ["copilot"];
    case "gemini": return ["gemini"];
  }
}

/** `listed` is the repository's file list when the caller already has it (see listRepositoryFilesAsync). */
export function discoverRuleFiles(root: string, listed?: readonly string[], env = process.env, unreadable?: (path: string) => void): Array<RuleFile & { text: string; data: Record<string, unknown> }> {
  root = realPath(root);
  const all = listed ? [...listed] : listFiles(root).files;
  const nested = nestedRepoMatcher(root);
  const out: Array<RuleFile & { text: string; data: Record<string, unknown> }> = [];
  for (const path of all.sort()) {
    const format = releaseRuleFormat(path, env);
    // MEX's own folder holds entries, not agent rules. A 0.8 anchor left there
    // (.mex/AGENTS.md) was imported by the upgrade and describes the old workflow.
    if (!format || path.startsWith(".mex/") || nested(path)) continue;
    if (out.length >= MAX_RULE_FILES) break;
    const full = join(root, path);
    let text: string;
    try {
      const parent = posix.dirname(path);
      if (parent !== "." && !containedDirectory(root, parent.split("/"))) continue;
      const read = readBoundedTextFile(full, MAX_RULE_FILE_BYTES);
      if (read === undefined) continue;
      text = read;
    } catch { unreadable?.(path); continue; }
    if (text.includes(GENERATED_MARK)) continue; // MEX wrote it; the entries are the source.
    const { data } = frontmatter(text);
    out.push({ path, format, agents: agentsFor(root, path, format), scope: scopeOf(path, format, data), hash: fileHash(Buffer.from(text)), text, data });
  }
  return out;
}

const COMMANDISH = /^\s*(?:\$\s+)?(?:npm|pnpm|yarn|npx|bun|node|python3?|pip3?|go|cargo|make|uv|poetry|gradle|mvn|dotnet)\s/u;

function kindOf(body: string): "recipe" | "rule" {
  const fenced = /```/u.test(body);
  const lines = body.split("\n").filter(l => l.trim());
  const commands = lines.filter(l => COMMANDISH.test(l.replace(/^[-*]\s+`?/u, ""))).length;
  return fenced || (lines.length > 0 && commands * 2 >= lines.length) ? "recipe" : "rule";
}

/**
 * Markdown markers off, identifiers intact: an underscore is emphasis only
 * when it wraps words at a word edge, so NODE_ENV and snake_case survive.
 */
function plain(line: string): string {
  return line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "").replace(/[*`]/gu, "")
    .replace(/(^|[^\p{L}\p{N}_])_{1,2}(?=[^\s_])(.+?)(?<=[^\s_])_{1,2}(?![\p{L}\p{N}_])/gu, "$1$2").trim();
}

/**
 * The claim in one line: the first sentence of the body's prose when it is
 * short; for a section that is only a code block, its first command; else the
 * heading. A fenced block is never prose (its language tag is not a claim).
 */
function oneLine(heading: string, body: string, path: string): string {
  let fenced = false, first = "", code = "";
  for (const raw of body.split("\n")) {
    if (/^\s*(?:```|~~~)/u.test(raw)) { fenced = !fenced; continue; }
    const text = raw.trim();
    if (fenced) {
      if (!code && text && !/^(?:#|\/\/)/u.test(text)) code = text.replace(/^\$\s+/u, "");
      continue;
    }
    const prose = plain(raw);
    if (!first && prose && !prose.startsWith("<!--")) first = prose;
  }
  const sentence = /^(.{8,280}?[.!?])(?:\s|$)/u.exec(first)?.[1] ?? (first.length <= 280 ? first : "");
  const title = heading ? `${heading}: ` : "";
  const line = sentence ? `${title}${sentence}`
    : code && !code.includes("`") && code.length <= 160 ? `${title}\`${code}\`` : heading || basename(path);
  return line.length <= KNOWLEDGE_LIMITS.oneLineCharacters ? line : heading || basename(path);
}

export function stableId(path: string, heading: string, occurrence: number): string {
  return `mx_r${createHash("sha256").update(`${path}\n${heading}\n${occurrence}`).digest("hex").slice(0, 20)}`;
}

/** One entry per section with its own text. Managed MEX blocks are left out. */
export function fileEntries(file: RuleFile & { text: string }, created: string): { entries: RuleEntry[]; review: ReviewItem[] } {
  const entries: RuleEntry[] = [], review: ReviewItem[] = [];
  const { body } = frontmatter(file.text);
  const seen = new Map<string, number>();
  for (const s of sections(body.replace(MANAGED_BLOCK, ""))) {
    const text = s.body.trim();
    if (!text || !/[\p{L}\p{N}]/u.test(text)) continue;
    const occurrence = seen.get(s.heading) ?? 0;
    seen.set(s.heading, occurrence + 1);
    if (text.length > KNOWLEDGE_LIMITS.textCharacters) {
      // A size limit, not a stale file. Setup counts only kind "stale" as out of date.
      review.push({ kind: "note", paths: [file.path], heading: s.heading, message: "This section is too long for one entry. Split it so MEX can use the parts." });
      continue;
    }
    // A heading names the section check; the preamble and repeated headings use the file.
    const check = s.heading && occurrence === 0
      ? { kind: "section" as const, role: "complete" as const, target: { file: file.path, heading: s.heading }, saw: { hash: textHash(sectionFull(file.text, s.heading)) }, files: { [file.path]: file.hash } }
      : { kind: "source" as const, role: "supporting" as const, target: { file: file.path }, saw: { hash: textHash(file.text) }, files: { [file.path]: file.hash } };
    try {
      const entry = validateEntry({
        mex: {
          id: stableId(file.path, s.heading, occurrence), kind: kindOf(text), scope: file.scope,
          source: { type: "rule-file", ref: file.path }, evidence: "docs",
          one_line: oneLine(s.heading, text, file.path), checks: [check], status: "active", created,
        },
        text,
      });
      entries.push({ path: file.path, agents: file.agents, entry });
    } catch {
      review.push({ kind: "note", paths: [file.path], heading: s.heading, message: "This section can't be read as an entry." });
    }
  }
  return { entries, review };
}

/** The section text the Go evaluator hashes, read from the whole file (frontmatter included, as it reads it). */
function sectionFull(text: string, heading: string): string {
  return sections(text).find(s => s.level > 0 && s.heading === heading)?.full ?? "";
}

const normalize = (text: string) => text.toLowerCase().replace(/[`*_>#-]/gu, " ").replace(/\s+/gu, " ").trim();

/** Same topic, different words in two files: a person decides. A command or path is stale only when an agent would look for it and not find it. */
export function reviewItems(entries: RuleEntry[], root: string, listed?: readonly string[], staleLine?: (item: ReviewItem, line: string) => void): ReviewItem[] {
  const review: ReviewItem[] = [];
  const stale = (item: ReviewItem, line: string) => { review.push(item); staleLine?.(item, line); };
  const scripts = definedScripts(root, listed);
  const tracked = listed ?? [];
  const modules = submodulePaths(root);
  const byTopic = new Map<string, RuleEntry[]>();
  for (const e of entries) {
    const heading = /^([^:]+):/u.exec(e.entry.mex.one_line)?.[1];
    if (!heading) continue;
    const key = normalize(heading);
    byTopic.set(key, [...byTopic.get(key) ?? [], e]);
  }
  for (const group of byTopic.values()) {
    const files = new Set(group.map(e => e.path));
    if (files.size < 2) continue;
    const bodies = new Set(group.map(e => normalize(e.entry.text)));
    if (bodies.size > 1) {
      const heading = /^([^:]+):/u.exec(group[0].entry.mex.one_line)![1];
      review.push({ kind: "conflict", paths: [...files].sort(), heading, message: `${[...files].sort().join(" and ")} say different things under "${heading}".` });
    }
  }
  const pending: Array<{ path: string; heading: string; ref: string; line: string; candidates: string[] }> = [];
  for (const e of entries) {
    // A vendored tree describes that library, not this checkout.
    if (vendoredRule(e.path)) continue;
    const heading = /^([^:]+):/u.exec(e.entry.mex.one_line)?.[1] ?? "";
    for (const command of missingScripts(e.entry.text, scripts)) {
      stale({ kind: "stale", paths: [e.path], heading, message: `Names the command "${command}", which the repo doesn't define.` },
        e.entry.text.split("\n").find(line => line.includes(command)) ?? command);
    }
    for (const match of e.entry.text.matchAll(/`([\w.-]+(?:\/[\w.-]+)+\.[a-z0-9]{1,5})`/giu)) {
      const ref = match[1].replace(/^\.\//u, "");
      if (match.index === undefined || !fileShaped(ref) || placeholderPath(ref)) continue;
      // Installed dependencies and files a command in the same section writes
      // are not expected in a checkout: only a confident miss is reported.
      if (/(?:^|\/)node_modules\//u.test(ref) || writtenBy(e.entry.text, ref)) continue;
      const { line, start } = lineOf(e.entry.text, match.index);
      if (negatedMention(line, match.index - start) || otherRepository(line) || usersOwn(line) || mentionsSubmodule(line) || localDotPath(ref)) continue;
      const relative = posix.dirname(e.path) === "." ? ref : posix.join(posix.dirname(e.path), ref);
      if (underSubmodule(ref, modules) || underSubmodule(relative, modules)) continue;
      const bases = new Set(["", dirname(e.path), ...scopeBases(e.entry.mex.scope)]);
      // A path that exists under that name somewhere in the repo is ambiguous, not missing.
      if ([...bases].some(base => exists(join(root, base, ref))) || tracked.some(file => file.endsWith(`/${ref}`))) continue;
      pending.push({ path: e.path, heading, ref, line, candidates: [...new Set([ref, relative])] });
    }
  }
  const ignored = ignoredPaths(root, pending.flatMap(item => item.candidates));
  for (const item of pending) {
    if (item.candidates.some(candidate => ignored(candidate))) continue;
    stale({ kind: "stale", paths: [item.path], heading: item.heading, message: `Mentions ${item.ref}, which doesn't exist.` }, item.line);
  }
  return review;
}

/**
 * A missing path is not stale when Git would ignore it (wildcards, nested
 * `.gitignore`, info/exclude, and the global excludes file). `undefined` means
 * Git did not answer; the caller uses the plain-name fallback.
 */
function gitIgnored(root: string, refs: readonly string[]): Set<string> | undefined {
  const unique = [...new Set(refs.map(slash).filter(Boolean))];
  if (!unique.length) return new Set();
  const result = runGit({
    args: ["-C", root, "-c", "core.quotepath=off", "check-ignore", "--no-index", "-z", "--stdin"],
    input: `${unique.join("\0")}\0`, maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  // Exit 1 is "none of these paths are ignored", and it can still name the ones that are.
  if (result.kind === "ok" || result.kind === "exit" && result.status === 1) return new Set(splitNul(result.stdout));
  return undefined;
}

function splitNul(text: string): string[] {
  return text.split("\0").map(slash).filter(Boolean);
}

function slash(ref: string): string {
  return ref.replace(/\\/gu, "/").replace(/^\.\//u, "");
}

function ignoredPaths(root: string, refs: readonly string[]): (ref: string) => boolean {
  const git = gitIgnored(root, refs);
  if (git) return ref => git.has(slash(ref));
  const plain = ignoredByRoot(root);
  return plain;
}

/** `vendor/` and `third_party/` carry upstream instructions, not this repo's layout. */
function vendoredRule(path: string): boolean {
  return /(?:^|\/)(?:vendor|third_party|third-party)\//u.test(path);
}

function submodulePaths(root: string): string[] {
  try {
    const text = readFileSync(join(root, ".gitmodules"), "utf8");
    return [...text.matchAll(/^\s*path\s*=\s*(\S+)/gmu)].map(match => slash(match[1]).replace(/\/$/u, "")).filter(Boolean);
  } catch { return []; }
}

function underSubmodule(ref: string, modules: readonly string[]): boolean {
  return modules.some(mod => ref === mod || ref.startsWith(`${mod}/`));
}

/** A suffix of only digits is a version or branch (`release/v4.6`), not a file. `..` is not a path we can judge. */
function fileShaped(ref: string): boolean {
  if (ref.split("/").some(part => !part || part === "." || part === "..")) return false;
  const ext = /\.([a-z0-9]{1,5})$/iu.exec(ref)?.[1];
  return !!ext && !/^\d+$/u.test(ext);
}

/**
 * A sample name, not a file the repo is claimed to contain: `xx.ts`,
 * `NN-topic.ts`, `YYYY-MM-DD.yaml`, `MyTest.cs`.
 */
function placeholderPath(ref: string): boolean {
  return ref.split("/").some(segment => {
    const stem = segment.replace(/\.[a-z0-9]{1,5}$/iu, "");
    if (/^(?:My|Your)(?:Test|Class|File|Component|Example|App)$/u.test(stem)) return true;
    if (/^(?:x{2,}|y{2,}|n{2,}|yyyy)$/iu.test(stem)) return true;
    if (/^yyyy-mm-dd$/iu.test(stem) || /^n{2,}(?:[-_][a-z0-9]+)+$/iu.test(stem)) return true;
    return stem.split(/[-_]/u).some(part => /^(?:x{2,}|n{2,}|yyyy)$/iu.test(part));
  });
}

function lineOf(text: string, index: number): { line: string; start: number } {
  const start = index <= 0 ? 0 : text.lastIndexOf("\n", index - 1) + 1;
  const end = text.indexOf("\n", index);
  return { line: text.slice(start, end === -1 ? text.length : end).replace(/\r$/u, ""), start };
}

const NEGATION = String.raw`no longer|instead of|rather than|do not|don['’]t|dont|never|avoid|without|cannot|can['’]t|no|not`;
const RESTART = String.raw`use|run|see|read|edit|update|open|prefer|follow|keep|try|call|create|add|write|check|import|build|look`;

/** A comma or "and" followed by a new instruction ends the negation before it. */
function restarts(text: string): boolean {
  return new RegExp(String.raw`(?:,|\band\b|\bbut\b)\s+(?:\w+\s+){0,3}(?:${RESTART})\b`, "iu").test(text);
}

/**
 * The span is not a claim that the file or command exists: the line says not
 * to use it, or names it as the thing to avoid. Only the words that govern
 * this span count, so "use `new`, not `old`" still reports `new`.
 */
function negatedMention(line: string, spanStart: number): boolean {
  const before = line.slice(0, spanStart).replace(/[*]/gu, "");
  const clause = clauseBefore(before);
  const tick = clause.lastIndexOf("`");
  const prelude = tick === -1 ? clause : clause.slice(tick + 1);
  if (/^\s*(?:do not|don['’]t|dont|never|avoid)\b/iu.test(clause) && !restarts(clause)) return true;
  const re = new RegExp(String.raw`\b(?:${NEGATION})\b`, "giu");
  let last: RegExpExecArray | undefined;
  for (let match = re.exec(prelude); match; match = re.exec(prelude)) {
    if (/^not$/iu.test(match[0]) && /^\s+(?:only|just)\b/iu.test(prelude.slice(match.index + match[0].length))) continue;
    last = match;
  }
  if (!last) return false;
  const tail = prelude.slice(last.index + last[0].length);
  if (restarts(tail)) return false;
  return tail.trim().split(/\s+/u).filter(Boolean).length <= 6;
}

/** Sentence breaks outside code spans. A dot inside `file.ts` or `Node.js` is not one. */
function clauseBefore(before: string): string {
  let start = 0;
  let quote = false;
  for (let i = 0; i < before.length; i++) {
    const char = before[i];
    if (char === "`") { quote = !quote; continue; }
    if (quote) continue;
    // A colon starts the list the sentence is about ("not the variant: `path`").
    if (char === ";" || char === ":" || char === "!" || char === "?" || (char === "." && /\s/u.test(before[i + 1] ?? " "))) start = i + 1;
  }
  return before.slice(start);
}

function otherRepository(line: string): boolean {
  return /\b(?:source repository|source repo|upstream repository|upstream repo|another repository|another repo)\b/iu.test(line);
}

function usersOwn(line: string): boolean {
  return /\b(?:your own|user['’]s own|users['’] own)\b/iu.test(line);
}

/** The path is an example inside a submodule that may not be checked out, often without the submodule prefix. */
function mentionsSubmodule(line: string): boolean {
  return /\bsubmodules?\b/iu.test(line);
}

/** Hidden directories people commit. Anything else under a dot directory is local state, not a missing source file. */
const COMMITTED_HIDDEN = new Set([".github", ".gitlab", ".circleci", ".vscode", ".claude", ".cursor", ".codex", ".agents", ".agent", ".kiro", ".devcontainer", ".husky"]);

function localDotPath(ref: string): boolean {
  const first = ref.split("/")[0]?.toLowerCase() ?? "";
  return first.startsWith(".") && !COMMITTED_HIDDEN.has(first);
}

interface Scripts { npm: Set<string> | undefined; make: Set<string> | undefined; }

function exists(path: string): boolean {
  try { statSync(path); return true; } catch { return false; }
}

/**
 * Plain folder or file names the root `.gitignore` lists. Used only when Git
 * cannot answer. Wildcards, nested ignore files, and `.git/info/exclude` are
 * left to `git check-ignore`.
 */
function ignoredByRoot(root: string): (ref: string) => boolean {
  let names: string[] = [];
  try {
    names = readFileSync(join(root, ".gitignore"), "utf8").split(/\r?\n/u).map(line => line.trim())
      .filter(line => line && !line.startsWith("#") && !line.startsWith("!") && !/[*?[\]]/u.test(line))
      .map(line => line.replace(/^\/+|\/+$/gu, "")).filter(Boolean);
  } catch { /* no .gitignore */ }
  return ref => names.some(name => ref === name || ref.startsWith(`${name}/`) || (!name.includes("/") && ref.split("/").includes(name)));
}

/** The fixed folder a scope glob starts from (`apps/api/**` → `apps/api`). */
function scopeBases(scope: readonly string[] | undefined): string[] {
  return (scope ?? []).map(glob => glob.split("/").filter(Boolean)).map(parts => {
    const fixed: string[] = [];
    for (const part of parts) { if (/[*?[\]{}]/u.test(part)) break; fixed.push(part); }
    return fixed.join("/");
  }).filter(Boolean);
}

/** A path the section's own command writes (`--out x`, `--write-report x`, `> x`) is an output, not a claim. */
function writtenBy(text: string, ref: string): boolean {
  const escaped = ref.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
  return new RegExp(`(?:--?[\\w-]+[ =]|>\\s*)(?:\\./)?${escaped}`, "u").test(text);
}

/**
 * Package scripts and Makefile targets, across every tracked package in the
 * repo: a rule scoped to `apps/api` names that package's scripts. Rule files
 * can't vouch for their own commands.
 */
function definedScripts(root: string, listed?: readonly string[]): Scripts {
  const out: Scripts = { npm: undefined, make: undefined };
  const manifests = new Set(["package.json"]), makefiles = new Set(["Makefile"]);
  for (const file of listed ?? []) {
    if (/(?:^|\/)node_modules\//u.test(file)) continue;
    if (file === "package.json" || file.endsWith("/package.json")) manifests.add(file);
    if (file === "Makefile" || file.endsWith("/Makefile")) makefiles.add(file);
  }
  for (const file of [...manifests].slice(0, 2000)) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, file), "utf8")) as { scripts?: Record<string, unknown> };
      out.npm ??= new Set();
      for (const name of Object.keys(pkg.scripts ?? {})) out.npm.add(name);
    } catch { /* no package.json there: npm commands aren't judged by it */ }
  }
  for (const file of [...makefiles].slice(0, 200)) {
    try {
      const make = readFileSync(join(root, file), "utf8");
      out.make ??= new Set();
      for (const m of make.matchAll(/^([A-Za-z0-9_.-]+)\s*::?(?!=)/gmu)) out.make.add(m[1]);
    } catch { /* no Makefile there */ }
  }
  return out;
}

/** `pnpm --filter api build`, `npm run x -w api`: workspace flags are not the script. */
function withoutWorkspaceFlags(command: string): string {
  return command.replace(/\s(?:--filter|-F|--workspace|-w|--prefix|-C|--cwd|--dir)(?:=|\s+)\S+/gu, "").replace(/\s(?:-r|--recursive|--if-present|-s|--silent)(?=\s|$)/gu, "");
}

const NPM_RUN = /^(?:npm run|npm run-script|pnpm run|pnpm|yarn run|yarn|bun run)\s+([\w:.-]+)/u;
const NPM_BUILTIN = new Set(["install", "i", "ci", "add", "remove", "exec", "dlx", "init", "publish", "link", "update", "outdated", "audit", "why", "list", "ls", "version", "create", "x", "test", "start"]);

/** Commands in code spans that name a package script or make target the repo doesn't define. */
function missingScripts(text: string, scripts: Scripts): string[] {
  const missing: string[] = [];
  for (const match of text.matchAll(/`([^`\n]+)`/gu)) {
    if (match.index === undefined) continue;
    const { line, start } = lineOf(text, match.index);
    // "There is no `npm run build`" is a warning, not a script the repo forgot.
    if (negatedMention(line, match.index - start)) continue;
    const shown = match[1].trim().replace(/^\$\s+/u, ""), command = withoutWorkspaceFlags(shown);
    const npm = NPM_RUN.exec(command);
    if (npm && scripts.npm && !(NPM_BUILTIN.has(npm[1]) && !/ run /u.test(` ${command} `)) && !scripts.npm.has(npm[1])) missing.push(shown);
    const npmTest = /^npm (test|start)\b/u.exec(command);
    if (npmTest && scripts.npm && !scripts.npm.has(npmTest[1])) missing.push(shown);
    const make = /^make\s+([\w.-]+)/u.exec(command);
    if (make && scripts.make && !scripts.make.has(make[1])) missing.push(shown);
  }
  return [...new Set(missing)];
}

/** Read every rule file in a checkout. Pure: writes nothing. `note` is kept when `listed` is already a finished list, including a miss. */
export function scanRuleFiles(root: string, created = new Date().toISOString().slice(0, 10), listed?: readonly string[], readLines?: (body: string) => void, env = process.env, note?: string, diagnostic?: { unreadable: (path: string) => void; staleLine: (item: ReviewItem, line: string) => void }): RuleScan {
  if (listed === undefined) {
    const result = listFiles(root);
    listed = result.files;
    note = result.note;
  }
  const found = discoverRuleFiles(root, listed, env, diagnostic?.unreadable);
  const entries: RuleEntry[] = [], review: ReviewItem[] = [];
  for (const file of found) {
    readLines?.(frontmatter(file.text).body.replace(MANAGED_BLOCK, ""));
    const result = fileEntries(file, created);
    entries.push(...result.entries);
    review.push(...result.review);
  }
  review.push(...reviewItems(entries, root, listed, diagnostic?.staleLine));
  return { files: found.map(({ text: _text, data: _data, ...file }) => file), entries, review, ...(note ? { note } : {}) };
}

/** Entries an agent doesn't already load from its own files. */
export function entriesFor(scan: RuleScan, agent: Agent): RuleEntry[] {
  return scan.entries.filter(e => !e.agents.includes(agent));
}
