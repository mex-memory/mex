/**
 * Existing rule files (CLAUDE.md, AGENTS.md, Cursor, Copilot, Gemini) read as
 * entries. Each section becomes one entry with a section check, tagged with
 * the agents that already load the file, so delivery can give each agent only
 * what it doesn't load itself. Disagreements and stale mentions go to Review.
 */
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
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
const MAX_RULE_FILE_BYTES = 256 * 1024;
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
export interface ReviewItem { kind: "conflict" | "stale"; paths: string[]; heading: string; message: string; }
export interface RuleScan { files: RuleFile[]; entries: RuleEntry[]; review: ReviewItem[]; }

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

/**
 * The same list as the scan reads, started without waiting: finding untracked files walks the
 * whole tree, about half a second for 12,000 files on Windows, so a caller starts it early and
 * does other work meanwhile. Undefined when git can't list; the scan then lists by itself.
 */
export function listRepositoryFilesAsync(root: string): Promise<string[] | undefined> {
  return new Promise(resolve => {
    try {
      execFile("git", ["-C", root, ...LIST_ARGS], { cwd: root, encoding: "utf8", maxBuffer: LIST_MAX_BUFFER, windowsHide: true },
        (error, stdout) => resolve(error ? undefined : stdout.split("\0").filter(Boolean)));
    } catch { resolve(undefined); }
  });
}

/** Repository files git would list, without ignored ones. */
function listFiles(root: string): string[] {
  try {
    return execFileSync("git", ["-C", root, ...LIST_ARGS],
      { encoding: "utf8", maxBuffer: LIST_MAX_BUFFER, stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
      .split("\0").filter(Boolean);
  } catch {
    const out: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 8 || out.length > 20_000) return;
      for (const child of readdirSync(join(root, dir), { withFileTypes: true })) {
        if (child.isSymbolicLink() || [".git", "node_modules", "__pycache__", ".venv"].includes(child.name)) continue;
        const path = dir ? `${dir}/${child.name}` : child.name;
        if (child.isDirectory()) walk(path, depth + 1); else if (child.isFile()) out.push(path);
      }
    };
    walk("", 0);
    return out;
  }
}

/** Agent files can be loaded even when Git ignores them. */
export function listRuleSources(root: string, listed: readonly string[] = listFiles(root)): string[] {
  const files = new Set(listed);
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
  return [...files];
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
export function discoverRuleFiles(root: string, listed?: readonly string[], env = process.env): Array<RuleFile & { text: string; data: Record<string, unknown> }> {
  root = realPath(root);
  const all = listed ? [...listed] : listFiles(root);
  const out: Array<RuleFile & { text: string; data: Record<string, unknown> }> = [];
  for (const path of all.sort()) {
    const format = releaseRuleFormat(path, env);
    // MEX's own folder holds entries, not agent rules. A 0.8 anchor left there
    // (.mex/AGENTS.md) was imported by the upgrade and describes the old workflow.
    if (!format || path.startsWith(".mex/")) continue;
    if (out.length >= MAX_RULE_FILES) break;
    const full = join(root, path);
    let text: string;
    try {
      const parent = posix.dirname(path);
      if (parent !== "." && !containedDirectory(root, parent.split("/"))) continue;
      const read = readBoundedTextFile(full, MAX_RULE_FILE_BYTES);
      if (read === undefined) continue;
      text = read;
    } catch { continue; }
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
      review.push({ kind: "stale", paths: [file.path], heading: s.heading, message: "This section is too long to keep as one entry; split it." });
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
      review.push({ kind: "stale", paths: [file.path], heading: s.heading, message: "This section can't be read as an entry." });
    }
  }
  return { entries, review };
}

/** The section text the Go evaluator hashes, read from the whole file (frontmatter included, as it reads it). */
function sectionFull(text: string, heading: string): string {
  return sections(text).find(s => s.level > 0 && s.heading === heading)?.full ?? "";
}

const normalize = (text: string) => text.toLowerCase().replace(/[`*_>#-]/gu, " ").replace(/\s+/gu, " ").trim();

/** Same topic, different words in two files: a person decides. Commands or paths that don't exist: stale. */
export function reviewItems(entries: RuleEntry[], root: string, listed?: readonly string[]): ReviewItem[] {
  const review: ReviewItem[] = [];
  const scripts = definedScripts(root, listed);
  const tracked = listed ?? [];
  const ignored = ignoredByRoot(root);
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
  for (const e of entries) {
    const heading = /^([^:]+):/u.exec(e.entry.mex.one_line)?.[1] ?? "";
    for (const command of missingScripts(e.entry.text, scripts)) {
      review.push({ kind: "stale", paths: [e.path], heading, message: `Names the command "${command}", which the repo doesn't define.` });
    }
    for (const match of e.entry.text.matchAll(/`([\w.-]+(?:\/[\w.-]+)+\.[a-z0-9]{1,5})`/giu)) {
      const ref = match[1].replace(/^\.\//u, "");
      // Installed dependencies and files a command in the same section writes
      // are not expected in a checkout: only a confident miss is reported.
      if (/(?:^|\/)node_modules\//u.test(ref) || writtenBy(e.entry.text, ref) || ignored(ref)) continue;
      const bases = new Set(["", dirname(e.path), ...scopeBases(e.entry.mex.scope)]);
      // A path that exists under that name somewhere in the repo is ambiguous, not missing.
      if (![...bases].some(base => exists(join(root, base, ref))) && !tracked.some(file => file.endsWith(`/${ref}`))) {
        review.push({ kind: "stale", paths: [e.path], heading, message: `Mentions ${ref}, which doesn't exist.` });
      }
    }
  }
  return review;
}

interface Scripts { npm: Set<string> | undefined; make: Set<string> | undefined; }

function exists(path: string): boolean {
  try { statSync(path); return true; } catch { return false; }
}

/**
 * Plain folder or file names the root .gitignore lists: a mention of a local,
 * ignored path (`.agents-local/README.md`) is not a stale claim. Wildcard
 * patterns are left out; this only needs to avoid confident false alarms.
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

/** Read every rule file in a checkout. Pure: writes nothing. */
export function scanRuleFiles(root: string, created = new Date().toISOString().slice(0, 10), listed?: readonly string[], readLines?: (body: string) => void, env = process.env): RuleScan {
  listed ??= listFiles(root);
  const found = discoverRuleFiles(root, listed, env);
  const entries: RuleEntry[] = [], review: ReviewItem[] = [];
  for (const file of found) {
    readLines?.(frontmatter(file.text).body.replace(MANAGED_BLOCK, ""));
    const result = fileEntries(file, created);
    entries.push(...result.entries);
    review.push(...result.review);
  }
  review.push(...reviewItems(entries, root, listed));
  return { files: found.map(({ text: _text, data: _data, ...file }) => file), entries, review };
}

/** Entries an agent doesn't already load from its own files. */
export function entriesFor(scan: RuleScan, agent: Agent): RuleEntry[] {
  return scan.entries.filter(e => !e.agents.includes(agent));
}
