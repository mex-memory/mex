/**
 * Decides whether a personal rule's exclude entry needs attention, using only
 * the filesystem. A prompt must not start Git when every recorded file is
 * still where the exclude block says it is.
 *
 * The block lists exact paths. A bare `AGENTS.md` line, or a `!` line, hides
 * or reveals files MEX did not write, so either one needs a repair.
 * A recorded path keeps a MEX exclusion only while it is a regular contained
 * file whose raw bytes match the manifest hash and still carry the generated
 * marker. The same proof covers a scoped `.gitignore` MEX wrote.
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { absolutePath, realPath, shortHash } from "../record/project.js";

const EXCLUDE_START = "# mex: local rule files (generated, personal)";
const EXCLUDE_END = "# mex: end";
const PROJECT_ID = /^[gf]-[a-f0-9]{24}$/u;
const GENERATED_MARK = Buffer.from("<!-- mex:generated");
const AGENTS_LIMIT = 1024 * 1024;
const IGNORE_LIMIT = 64 * 1024;

/** SHA-256 of the bytes on disk, including CRLF. */
export function rawSha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** The scoped Git ignore file MEX writes when the folder had none. */
export function generatedScopeIgnore(root: string, path: string): string {
  return `# mex: personal rules ${rawSha256(Buffer.from(`${root}\0${path}`, "utf8"))}\n/AGENTS.md\n/.gitignore\n/.mex-install-*\n`;
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function isMissing(error: unknown): boolean {
  const code = errnoCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Regular-file bytes, or undefined when the path is missing, a link, unreadable, or too large. */
export function readRegularBytes(path: string, maxBytes: number): Buffer | undefined {
  const found = readRegularState(path, maxBytes);
  return found.kind === "bytes" ? found.bytes : undefined;
}

/** Distinguishes a missing path from an unreadable one. Unknown is not proof of change. */
export function readRegularState(path: string, maxBytes: number): { kind: "bytes"; bytes: Buffer } | { kind: "missing" | "other" | "unknown" } {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return { kind: "other" };
    const bytes = readFileSync(path);
    return bytes.length > maxBytes ? { kind: "other" } : { kind: "bytes", bytes };
  } catch (error) {
    return isMissing(error) ? { kind: "missing" } : { kind: "unknown" };
  }
}

function agentsFullPath(root: string, rel: string): string {
  return join(root, ...rel.split("/"));
}

function scopedIgnoreRel(rel: string): string | undefined {
  return rel.endsWith("/AGENTS.md") ? `${rel.slice(0, -"AGENTS.md".length)}.gitignore` : undefined;
}

const GENERATED_IGNORE = /^# mex: personal rules sha256:[a-f0-9]{64}\n\/AGENTS\.md\n\/\.gitignore\n\/\.mex-install-\*\n$/u;

/** True when these bytes look like a scoped Git ignore file MEX wrote. Ownership still needs the exact original-path bytes. */
export function isGeneratedScopeIgnore(bytes: Uint8Array | string): boolean {
  const text = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
  return GENERATED_IGNORE.test(text);
}

/** The Git exclude file identity two checkouts share, or undefined when that cannot be proved. */
export function gitExcludeIdentity(root: string): string | undefined {
  const file = gitExcludePath(root);
  if (!file) return undefined;
  try { return realPath(file); }
  catch {
    try { return join(realPath(dirname(file)), "exclude"); }
    catch {
      try { return join(realPath(dirname(dirname(file))), "info", "exclude"); }
      catch { return absolutePath(file); }
    }
  }
}

/** True only when both checkouts are proved to use the same Git exclude file. Separate clones are not siblings. */
export function sharesGitExclude(left: string, right: string): boolean {
  const a = gitExcludeIdentity(left);
  const b = gitExcludeIdentity(right);
  return !!a && !!b && a === b;
}

/** True when every existing ancestor of this scoped ignore is a real directory inside the checkout. */
export function scopedIgnoreContained(root: string, agentsRel: string): boolean {
  if (!agentsRel.endsWith("/AGENTS.md") || !isSafeRel(agentsRel)) return false;
  const parts = agentsRel.split("/").slice(0, -1);
  let current = root;
  try {
    const base = realPath(root);
    for (const part of parts) {
      current = join(current, part);
      const st = lstatSync(current);
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
      const actual = realPath(current);
      const within = relative(base, actual);
      if (actual !== absolutePath(current) || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) return false;
    }
    return true;
  } catch (error) {
    return isMissing(error);
  }
}

/** The generated ignore text in this AGENTS.md folder, when MEX still owns that file. */
export function readGeneratedScopeIgnore(root: string, agentsRel: string): string | undefined {
  const ignoreRel = scopedIgnoreRel(agentsRel);
  if (!ignoreRel) return undefined;
  const found = readRegularState(join(root, ...ignoreRel.split("/")), IGNORE_LIMIT);
  if (found.kind !== "bytes") return undefined;
  const text = found.bytes.toString("utf8");
  return isGeneratedScopeIgnore(text) ? text : undefined;
}

export type PersonalLocate = "here" | "missing" | "case" | "unknown";
export type PersonalPresence = "absent" | "present" | "unknown";

/** True when this recorded AGENTS.md is still the regular file MEX wrote. */
export function personalAgentsStillOwned(root: string, rel: string, digest: string): boolean {
  if (spelledPersonalPath(root, rel) !== rel) return false;
  const found = readRegularState(agentsFullPath(root, rel), AGENTS_LIMIT);
  return found.kind === "bytes" && rawSha256(found.bytes) === digest && found.bytes.includes(GENERATED_MARK);
}

/**
 * Known ownership of a recorded AGENTS.md. `unknown` means the path could not
 * be read; that is not proof the person changed it.
 */
export function personalAgentsState(root: string, rel: string, digest: string): "owned" | "edited" | "missing" | "unknown" | "case" {
  const located = locatePersonalFile(root, rel);
  if (located === "unknown") return "unknown";
  if (located === "missing") {
    const presence = personalPathPresence(root, rel);
    if (presence === "unknown") return "unknown";
    return presence === "present" ? "edited" : "missing";
  }
  if (located === "case") {
    const spelled = spelledPersonalPath(root, rel);
    if (!spelled) return "unknown";
    const found = readRegularState(agentsFullPath(root, spelled), AGENTS_LIMIT);
    if (found.kind === "unknown") return "unknown";
    if (found.kind !== "bytes") return "edited";
    return rawSha256(found.bytes) === digest && found.bytes.includes(GENERATED_MARK) ? "case" : "edited";
  }
  const found = readRegularState(agentsFullPath(root, rel), AGENTS_LIMIT);
  if (found.kind === "unknown") return "unknown";
  if (found.kind === "missing") return "missing";
  if (found.kind !== "bytes") return "edited";
  return rawSha256(found.bytes) === digest && found.bytes.includes(GENERATED_MARK) ? "owned" : "edited";
}

/** True when MEX's scoped `.gitignore` still hides this folder's AGENTS.md. Bytes must match this checkout and the original or current path. */
export function generatedIgnoreHides(root: string, agentsRel: string, originalRel = agentsRel): boolean {
  const current = readGeneratedScopeIgnore(root, agentsRel);
  if (!current) return false;
  return current === generatedScopeIgnore(root, originalRel)
    || current === generatedScopeIgnore(root, agentsRel);
}

/** True when info/exclude or MEX's scoped ignore still hides this path. Unknown ignore reads stay hidden. */
export function personalAgentsStillHidden(root: string, rel: string, originalRel = rel): boolean {
  const lines = nativeExcludeLines(root);
  const line = canonicalExcludeLine(rel);
  if (lines && line && lines.includes(line)) return true;
  const ignoreRel = scopedIgnoreRel(rel);
  if (ignoreRel) {
    const found = readRegularState(join(root, ...ignoreRel.split("/")), IGNORE_LIMIT);
    if (found.kind === "unknown") return true;
  }
  return generatedIgnoreHides(root, rel, originalRel);
}

function recordedFolderGone(root: string, rel: string): boolean {
  const parts = rel.split("/").slice(0, -1);
  if (!parts.length) return false;
  try {
    const st = lstatSync(join(root, ...parts));
    return !st.isDirectory() || st.isSymbolicLink();
  } catch (error) { return isMissing(error); }
}

function recordedFolderUnknown(root: string, rel: string): boolean {
  const parts = rel.split("/").slice(0, -1);
  if (!parts.length) return false;
  try {
    lstatSync(join(root, ...parts));
    return false;
  } catch (error) { return !isMissing(error); }
}

export function personalPathPresence(root: string, rel: string): PersonalPresence {
  try { lstatSync(agentsFullPath(root, rel)); return "present"; }
  catch (error) { return isMissing(error) ? "absent" : "unknown"; }
}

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
function inspectPersonalPath(root: string, rel: string): { spelled?: string; state: PersonalLocate } {
  if (!isSafeRel(rel)) return { state: "missing" };
  const parts = rel.split("/");
  const actual: string[] = [];
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    let names: string[];
    try { names = readdirSync(current); }
    catch (error) { return { state: isMissing(error) ? "missing" : "unknown" }; }
    let chosen = names.find(name => name === part);
    if (!chosen) {
      const folded = names.filter(name => name.toLowerCase() === part.toLowerCase());
      if (folded.length !== 1) return { state: "missing" };
      chosen = folded[0];
    }
    const full = join(current, chosen);
    let info;
    try { info = lstatSync(full); }
    catch (error) { return { state: isMissing(error) ? "missing" : "unknown" }; }
    if (info.isSymbolicLink()) return { state: "missing" };
    const last = i === parts.length - 1;
    if (last ? !info.isFile() : !info.isDirectory()) return { state: "missing" };
    actual.push(chosen);
    current = full;
  }
  const spelled = actual.join("/");
  return { spelled, state: spelled === rel ? "here" : "case" };
}

export function spelledPersonalPath(root: string, rel: string): string | undefined {
  return inspectPersonalPath(root, rel).spelled;
}

export function locatePersonalFile(root: string, rel: string): PersonalLocate {
  return inspectPersonalPath(root, rel).state;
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

/** AGENTS.md hashes this checkout's manifest still claims. Undefined when the manifest cannot be found. */
export function ownedAgentHashes(root: string, home = mexHomeFromEnv()): Record<string, string> | undefined {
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
  const owned: Record<string, string> = {};
  for (const [path, digest] of Object.entries(hashes)) {
    if ((path === "AGENTS.md" || path.endsWith("/AGENTS.md")) && isSafeRel(path)) owned[path] = digest;
  }
  return owned;
}

/** AGENTS.md paths this checkout's manifest still claims. Undefined when the manifest cannot be found. */
export function ownedAgentPaths(root: string, home = mexHomeFromEnv()): Set<string> | undefined {
  const hashes = ownedAgentHashes(root, home);
  return hashes ? new Set(Object.keys(hashes)) : undefined;
}

/**
 * True when the block hides more than the files MEX wrote, a recorded
 * AGENTS.md is no longer the bytes MEX wrote, or a moved generated ignore
 * still needs its new path recorded. `owned` undefined means the manifest
 * could not be read: only a blanket pattern is repaired, so a missing path
 * that belongs to another worktree does not start a search on every command.
 */
export function personalExcludeNeedsWork(root: string, owned: Readonly<Record<string, string>> | undefined): boolean {
  const lines = nativeExcludeLines(root);
  if (lines?.some(line => line === "AGENTS.md" || line.startsWith("!"))) return true;
  if (!owned) return false;
  for (const [rel, digest] of Object.entries(owned)) {
    const state = personalAgentsState(root, rel, digest);
    if (state === "unknown") return true;
    if (state === "owned") {
      if (!personalAgentsStillHidden(root, rel)) return true;
      const ignoreRel = rel.endsWith("/AGENTS.md") ? `${rel.slice(0, -"AGENTS.md".length)}.gitignore` : undefined;
      if (ignoreRel && readRegularState(join(root, ...ignoreRel.split("/")), IGNORE_LIMIT).kind === "unknown") return true;
      continue;
    }
    if (state === "case") return true;
    if (state === "edited") {
      if (personalAgentsStillHidden(root, rel)) return true;
      const actual = spelledPersonalPath(root, rel);
      if (actual && actual !== rel && personalAgentsStillHidden(root, actual, rel)) return true;
      continue;
    }
    // A generated ignore left behind after AGENTS.md disappeared still hides a later authored file.
    if (personalAgentsStillHidden(root, rel) || recordedFolderGone(root, rel) || recordedFolderUnknown(root, rel)) return true;
  }
  if (lines) {
    for (const line of lines) {
      const rel = exactAgentsRel(line);
      if (!rel || !Object.hasOwn(owned, rel)) continue;
      const located = locatePersonalFile(root, rel);
      if (located !== "here") return true;
    }
  }
  return false;
}

export function commandNeedsPersonalExcludeHeal(cwd: string): boolean {
  try {
    const found = gitRoot(cwd);
    if (!found) return false;
    const root = realPath(found);
    const lines = nativeExcludeLines(root);
    if (lines?.some(line => line === "AGENTS.md" || line.startsWith("!"))) return true;
    const owned = ownedAgentHashes(root);
    if (!owned || !Object.keys(owned).length) return parkedPersonalExclude(root);
    return personalExcludeNeedsWork(root, owned) || parkedPersonalExclude(root);
  } catch { return false; }
}
