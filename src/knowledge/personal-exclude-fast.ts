/**
 * Decides whether a personal rule's exclude entry needs attention, using only
 * the filesystem. A prompt must not start Git when every recorded file is
 * still where the exclude block says it is.
 *
 * The block lists exact paths. A bare `AGENTS.md` line, or a `!` line, hides
 * or reveals files MEX did not write, so either one needs a repair.
 */
import { Buffer } from "node:buffer";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { realPath, shortHash } from "../record/project.js";

const EXCLUDE_START = "# mex: local rule files (generated, personal)";
const EXCLUDE_END = "# mex: end";
const PROJECT_ID = /^[gf]-[a-f0-9]{24}$/u;

export function mexHomeFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.MEX_HOME?.trim() || homedir();
  return join(base, ".mex");
}

/**
 * Git reads `* ? [` as wildcards, strips an unescaped trailing space, and
 * treats `\` as an escape. These bytes are written with a backslash so the
 * line names one path. `!` and `#` only change a line when they are first;
 * escaping them keeps that path exact there too.
 */
const ESCAPED = new Set(["\\", "*", "?", "[", "]", " ", "\"", "'", "!", "#"]);

export function isSafeRel(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.includes("\0") || rel.includes("\n") || rel.includes("\r") || rel.includes("\uFFFD")) return false;
  // On Windows `\` is a separator, so a component that contains one would leave the repo.
  if (process.platform === "win32" && (rel.includes("\\") || rel.includes(":"))) return false;
  const parts = rel.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") return false;
    for (let i = 0; i < part.length; i++) {
      const code = part.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return false;
    }
  }
  return true;
}

function escapePath(rel: string): string {
  let out = "";
  for (const ch of rel) out += ESCAPED.has(ch) ? `\\${ch}` : ch;
  return out;
}

/** The exclude line for this repo-relative path, or undefined when it cannot be one exact line. */
export function canonicalExcludeLine(rel: string): string | undefined {
  if (!isSafeRel(rel)) return undefined;
  return `/${escapePath(rel)}`;
}

/** The path a canonical exclude line names. Anything Git would widen is not a path. */
export function exactExcludePath(line: string): string | undefined {
  if (!line.startsWith("/") || line.includes("\0") || line.includes("\n") || line.includes("\r")) return undefined;
  const body = line.slice(1);
  let rel = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "\\") {
      const next = body[++i];
      if (next === undefined || !ESCAPED.has(next)) return undefined;
      rel += next;
      continue;
    }
    if (ESCAPED.has(ch)) return undefined;
    rel += ch;
  }
  if (!isSafeRel(rel) || escapePath(rel) !== body) return undefined;
  return rel;
}

export function exactAgentsRel(line: string): string | undefined {
  const rel = exactExcludePath(line);
  if (!rel || (rel !== "AGENTS.md" && !rel.endsWith("/AGENTS.md"))) return undefined;
  return rel;
}

/** Pattern text. The exclude file is stored byte for byte; a line is UTF-8. */
export function decodePatternLine(line: string): string {
  if (!/[^\u0000-\u007f]/u.test(line)) return line;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(line, "latin1")); }
  catch { return line; }
}

/** The work tree that contains `start`, when it is a Git checkout. */
export function gitRoot(start: string): string | undefined {
  let dir = resolve(start);
  for (let i = 0; i < 40; i++) {
    try {
      const st = lstatSync(join(dir, ".git"));
      if (st.isDirectory() || st.isFile() || st.isSymbolicLink()) return dir;
    } catch { /* walk up */ }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

/** `info/exclude` from `.git`, without asking Git. Linked worktrees keep it in the common dir. */
export function gitExcludePath(root: string): string | undefined {
  const git = join(root, ".git");
  let st;
  try { st = lstatSync(git); } catch { return undefined; }
  if (st.isSymbolicLink()) {
    try { if (!statSync(git).isDirectory()) return undefined; } catch { return undefined; }
    return join(git, "info", "exclude");
  }
  if (st.isDirectory()) return join(git, "info", "exclude");
  if (!st.isFile() || st.size > 4096) return undefined;
  let text: string;
  try { text = readFileSync(git, "utf8"); } catch { return undefined; }
  const header = text.split(/\r?\n/u).find(row => row.startsWith("gitdir:"));
  if (!header) return undefined;
  let gitdir = header.slice("gitdir:".length).trim();
  if (!gitdir || gitdir.includes("\0")) return undefined;
  if (!isAbsolute(gitdir)) gitdir = resolve(root, gitdir);
  let common = gitdir;
  try {
    const pointed = readFileSync(join(gitdir, "commondir"), "utf8").trim();
    if (pointed && !pointed.includes("\0")) common = isAbsolute(pointed) ? pointed : resolve(gitdir, pointed);
  } catch { /* this directory is the common one */ }
  return join(common, "info", "exclude");
}

/** Lines inside MEX's block, or undefined when there is no closed block. */
export function nativeExcludeLines(root: string): string[] | undefined {
  const file = gitExcludePath(root);
  if (!file) return undefined;
  let st;
  try { st = lstatSync(file); } catch { return undefined; }
  if (!st.isFile() || st.isSymbolicLink() || st.size > 1024 * 1024) return undefined;
  let text: string;
  try { text = readFileSync(file, "latin1"); } catch { return undefined; }
  const rows = text.split(/\r?\n/u);
  const lines: string[] = [];
  let inside = false;
  for (const row of rows) {
    if (row === EXCLUDE_START) { inside = true; lines.length = 0; continue; }
    if (row === EXCLUDE_END) return inside ? lines : undefined;
    if (inside) lines.push(decodePatternLine(row));
  }
  return undefined;
}

/**
 * The on-disk spelling of `rel` when every component exists and the leaf is a
 * regular file. Undefined when a component is missing or is a link.
 */
export function spelledPersonalPath(root: string, rel: string): string | undefined {
  if (!isSafeRel(rel)) return undefined;
  const parts = rel.split("/");
  const actual: string[] = [];
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    let names: string[];
    try { names = readdirSync(current); } catch { return undefined; }
    let chosen = names.find(name => name === part);
    if (!chosen) {
      const folded = names.filter(name => name.toLowerCase() === part.toLowerCase());
      if (folded.length !== 1) return undefined;
      chosen = folded[0];
    }
    const full = join(current, chosen);
    let info;
    try { info = lstatSync(full); } catch { return undefined; }
    if (info.isSymbolicLink()) return undefined;
    const last = i === parts.length - 1;
    if (last ? !info.isFile() : !info.isDirectory()) return undefined;
    actual.push(chosen);
    current = full;
  }
  return actual.join("/");
}

export function locatePersonalFile(root: string, rel: string): "here" | "missing" | "case" {
  const spelled = spelledPersonalPath(root, rel);
  if (spelled === undefined) return "missing";
  return spelled === rel ? "here" : "case";
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value);
}

function isFileMap(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every(isHash);
}

/** Personal-file hashes for this checkout. Undefined when the manifest cannot be read. */
export function personalFileHashes(manifestText: string, root: string): Record<string, string> | undefined {
  let parsed: { version?: unknown; files?: unknown; checkouts?: unknown };
  try { parsed = JSON.parse(manifestText) as typeof parsed; } catch { return undefined; }
  if (parsed.version !== 1) return undefined;
  const checkouts = parsed.checkouts;
  if (checkouts && typeof checkouts === "object" && !Array.isArray(checkouts)) {
    const table = checkouts as Record<string, unknown>;
    if (isFileMap(table[root])) return table[root];
    for (const [key, value] of Object.entries(table)) {
      if (!isFileMap(value)) continue;
      try { if (realPath(key) === root) return value; } catch { /* that checkout is gone */ }
    }
    if (Object.keys(table).length) return {};
  }
  return isFileMap(parsed.files) ? parsed.files : {};
}

function recordDirectoryFrom(home: string): string {
  try {
    const pointer = join(home, "location");
    const st = lstatSync(pointer);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 4096) return home;
    const text = readFileSync(pointer, "utf8").trim();
    if (!text || !isAbsolute(text) || text.includes("\0")) return home;
    const resolved = realPath(text);
    if (resolved === realPath(home)) return home;
    if (existsSync(join(resolved, "hook-checkouts"))) return resolved;
  } catch { /* no pointer yet: the record is in the home folder */ }
  return home;
}

function projectIdFor(root: string, home: string): string | undefined {
  try {
    const mirror = join(recordDirectoryFrom(home), "hook-checkouts", `${shortHash(root)}.json`);
    const st = lstatSync(mirror);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 4096) return undefined;
    const parsed = JSON.parse(readFileSync(mirror, "utf8")) as { project_id?: unknown };
    if (typeof parsed.project_id !== "string" || !PROJECT_ID.test(parsed.project_id)) return undefined;
    return parsed.project_id;
  } catch { return undefined; }
}

/** A sentence from an earlier touch that could not be shown yet. */
export function parkedPersonalExclude(root: string, home = mexHomeFromEnv()): boolean {
  const projectId = projectIdFor(root, home);
  if (!projectId) return false;
  try {
    const st = lstatSync(join(home, "projects", projectId, "personal-exclude-pending.json"));
    return st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= 64 * 1024;
  } catch { return false; }
}

/** AGENTS.md paths this checkout's manifest still claims. Undefined when the manifest cannot be found. */
export function ownedAgentPaths(root: string, home = mexHomeFromEnv()): Set<string> | undefined {
  const projectId = projectIdFor(root, home);
  if (!projectId) return undefined;
  let text: string;
  try {
    const file = join(home, "projects", projectId, "native-local.json");
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 128 * 1024) return undefined;
    text = readFileSync(file, "utf8");
  } catch { return undefined; }
  const hashes = personalFileHashes(text, root);
  if (!hashes) return undefined;
  const owned = new Set<string>();
  for (const path of Object.keys(hashes)) {
    if ((path === "AGENTS.md" || path.endsWith("/AGENTS.md")) && isSafeRel(path)) owned.add(path);
  }
  return owned;
}

/**
 * True when the block hides more than the files MEX wrote, or one of this
 * checkout's recorded AGENTS.md files is no longer at that exact path.
 * `owned` undefined means the manifest could not be read: only a blanket
 * pattern is repaired, so a missing path that belongs to another worktree
 * does not start a search on every command.
 */
export function personalExcludeNeedsWork(root: string, owned: ReadonlySet<string> | undefined): boolean {
  const lines = nativeExcludeLines(root);
  if (!lines) return false;
  let blanket = false;
  for (const line of lines) {
    if (line === "AGENTS.md" || line.startsWith("!")) blanket = true;
  }
  if (blanket) return true;
  if (!owned) return false;
  for (const line of lines) {
    const rel = exactAgentsRel(line);
    if (!rel || !owned.has(rel)) continue;
    if (locatePersonalFile(root, rel) !== "here") return true;
  }
  return false;
}

export function commandNeedsPersonalExcludeHeal(cwd: string): boolean {
  try {
    const found = gitRoot(cwd);
    if (!found) return false;
    const root = realPath(found);
    // No MEX block: do not open the home folder. Most repositories never have one.
    const lines = nativeExcludeLines(root);
    if (!lines) return false;
    if (lines.some(line => line === "AGENTS.md" || line.startsWith("!"))) return true;
    if (!lines.some(line => exactAgentsRel(line))) return false;
    return personalExcludeNeedsWork(root, ownedAgentPaths(root)) || parkedPersonalExclude(root);
  } catch { return false; }
}
