/**
 * Checks for a note written with `mex note`, derived at save time with no
 * model: when the note names a file and a symbol in it, and the symbol's
 * current value appears in the note ("port 3000, set by PORT in
 * src/config.ts"), the note gets a complete value check; a named symbol
 * without a matching value gets a supporting fingerprint; a named package
 * script gets a supporting key check. A concrete path or scope alone can
 * support a note when the file index covers it. The native evaluator records each one
 * against today's code, so a later change makes the note changed or broken
 * and delivery holds it back. A note that names nothing checkable keeps no
 * checks and goes to the background filter as before.
 */
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { absolutePath, realPath } from "../record/project.js";
import { containedDirectory, readBoundedTextFile } from "./files.js";
import { repoFile } from "./references.js";
import { CheckSchema, type EntryCheck } from "./entry.js";
import { nativeBinary } from "./check.js";

const MAX_FILES = 3, MAX_CANDIDATES = 32, MAX_SYMBOLS = 4, MAX_CHECKS = 4, MAX_FILE_BYTES = 512 * 1024;
const PATH = /(?:^|[\s\x60'"(])((?:[\w.-]+\/)+(?:[\w.-]+|\*\*)?|[\w-]+(?:\.[\w-]+)+)(?=\.?(?:$|[\s\x60'"),:;]))/gu;
const UNSAFE = /(?:^|[-_.])(?:node_modules|vendor|secrets?|credentials?|passwords?|passwd|private|tokens?|env|id_(?:rsa|dsa|ed25519|ecdsa)|pem|keys?|p12|pfx|keystore)(?:[-_.]|$)/iu;
const SCRIPT = /\b(?:npm run|npm run-script|pnpm run|pnpm|yarn run|yarn|bun run)\s+([\w:.-]+)|\bnpm (test|start)\b/gu;
const WORDS = new Set(["the", "and", "for", "with", "this", "that", "because", "use", "run", "set", "from", "into", "when", "before", "after"]);

/** A word that reads as code: CONSTANT_CASE, camelCase, snake_case, dotted, or quoted in backticks. */
function codeLike(word: string, quoted: boolean): boolean {
  if (word.length < 3 || WORDS.has(word.toLowerCase())) return false;
  return quoted || /^[A-Z][A-Z0-9_]{2,}$/u.test(word) || /[a-z][A-Z]/u.test(word) || /[a-z]_[a-z]/iu.test(word) || /^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$.]*$/u.test(word);
}

export function symbolsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)`/gu)) if (codeLike(m[1], true)) out.add(m[1]);
  for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\b/gu)) if (codeLike(m[1], false)) out.add(m[1]);
  return [...out];
}

/** Only literal files or folders inside this checkout. No wildcard expansion or directory walk. */
function targetsIn(text: string, root: string, scope: readonly string[]): string[] {
  const targets = new Set<string>();
  function add(raw: string) {
    const folder = raw.endsWith("/") || raw.endsWith("/**");
    const ref = raw.replace(/^\.\//u, "").replace(/\/(?:\*\*)?$/u, "");
    const parts = ref.split("/");
    if (!ref || ref.length > 509 || parts.some(p => !/^[\w-][\w.-]*$/u.test(p) || p.endsWith(".") || UNSAFE.test(p))) return;
    try {
      const parent = containedDirectory(root, parts.slice(0, -1));
      if (!parent) return;
      const path = join(parent, parts.at(-1)!);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || realPath(path) !== absolutePath(path)) return;
      if (stat.isDirectory()) targets.add(ref + "/**");
      else if (!folder && stat.isFile()) targets.add(ref);
    } catch { /* missing, redirected or inaccessible */ }
  }
  let candidates = 0;
  for (const m of text.matchAll(PATH)) {
    if (++candidates > MAX_CANDIDATES) break;
    add(m[1].replace(/\.$/u, ""));
    if (targets.size >= MAX_FILES) break;
  }
  for (const raw of scope) {
    if (targets.size >= MAX_FILES) break;
    add(raw);
  }
  return [...targets];
}

function scriptsIn(text: string, root: string): string[] {
  const mentioned = [...text.matchAll(SCRIPT)];
  if (!mentioned.length) return [];
  let scripts: Record<string, unknown>;
  try {
    const file = repoFile(root, "package.json");
    const content = file && readBoundedTextFile(file, MAX_FILE_BYTES);
    if (!content) return [];
    scripts = (JSON.parse(content) as { scripts?: Record<string, unknown> }).scripts ?? {};
  } catch { return []; }
  const out = new Set<string>();
  for (const m of mentioned) {
    const raw = m[1] ?? m[2];
    const name = Object.hasOwn(scripts, raw) ? raw : raw.replace(/\.$/u, "");
    if (name && Object.hasOwn(scripts, name)) out.add(name);
    if (out.size >= MAX_CHECKS) break;
  }
  return [...out];
}

/** The value as the note would write it: `3000`, `"x"` or `x`. */
function valueText(value: unknown): string[] {
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  if (typeof value === "string") return value.length >= 2 ? [value] : [];
  return [];
}

interface Item { kind: "value" | "symbol" | "key" | "scope"; role: "complete" | "supporting"; target: Record<string, string>; }

export function deriveNoteChecks(text: string, root: string, options: {
  scope?: readonly string[];
  /** When title and body differ, each must state a value before it can verify the whole claim. */
  valueClaims?: readonly string[];
  projectId?: string;
  recordDirectory?: string;
  env?: NodeJS.ProcessEnv;
} = {}): EntryCheck[] {
  const binary = nativeBinary(options.env);
  if (!binary) return [];
  const items: Item[] = [];
  const targets = targetsIn(text, root, options.scope ?? []);
  // Exclude file names as evidence while preserving dotted symbols and decimal literals.
  const withoutPaths = (claim: string) => claim.replace(PATH, (match, ref: string) =>
    ref.includes("/") || targets.includes(ref.replace(/\.$/u, "")) ? " " : match);
  const prose = withoutPaths(text);
  const claims = [prose, ...(options.valueClaims ?? []).map(withoutPaths)];
  const symbols = symbolsIn(prose);
  for (const file of targets) {
    if (file.endsWith("/**")) continue;
    let content = "";
    try { content = readBoundedTextFile(join(root, file), MAX_FILE_BYTES) ?? ""; } catch { continue; }
    for (const symbol of symbols.filter(s => new RegExp(`\\b${s.split(".").at(-1)!.replace(/\$/gu, "\\$")}\\b`, "u").test(content)).slice(0, MAX_SYMBOLS)) {
      items.push({ kind: "value", role: "complete", target: { file, symbol } }, { kind: "symbol", role: "supporting", target: { file, symbol } });
    }
  }
  for (const name of scriptsIn(text, root)) items.push({ kind: "key", role: "supporting", target: { file: "package.json", pointer: `/scripts/${name}` } });
  if (options.projectId && options.recordDirectory) {
    for (const glob of targets) items.push({ kind: "scope", role: "supporting", target: { glob } });
  }
  if (!items.length) return [];
  const result = spawnSync(binary, ["--check-run"], {
    input: JSON.stringify({ action: "record-batch", checkout: root, ...(options.projectId ? { project_id: options.projectId } : {}),
      ...(options.recordDirectory ? { record_directory: options.recordDirectory } : {}), items }),
    encoding: "utf8", timeout: 10_000, windowsHide: true, env: { ...(options.env ?? process.env), MEX_BACKGROUND: "1" },
  });
  if (result.status !== 0) return [];
  let parsed: { ok?: boolean; results?: Array<{ ok?: boolean; check?: unknown }> };
  try { parsed = JSON.parse(result.stdout || "{}") as typeof parsed; } catch { return []; }
  if (!parsed?.ok || !Array.isArray(parsed.results) || parsed.results.length !== items.length) return [];
  const out: EntryCheck[] = [], scopes: EntryCheck[] = [], valued = new Set<string>();
  parsed.results.forEach((r, i) => {
    const item = items[i];
    if (!r?.ok || out.length >= MAX_CHECKS) return;
    const check = CheckSchema.safeParse(r.check);
    if (!check.success || check.data.kind !== item.kind || check.data.role !== item.role) return;
    const target = check.data.target as Record<string, unknown>;
    if (Object.keys(target).length !== Object.keys(item.target).length || Object.keys(item.target).some(k => target[k] !== item.target[k])) return;
    if (check.data.kind === "scope") {
      if (check.data.saw.count > 0) scopes.push(check.data);
      return;
    }
    const key = `${item.target.file}#${item.target.symbol ?? item.target.pointer}`;
    if (check.data.kind === "value") {
      // A substring of another number (including its sign or fractional part) is not a match.
      const saw = check.data.saw.value;
      if (!valueText(saw).some(v => {
        const literal = new RegExp(`(^|[^\\w.+-])${v.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?!\\w|\\.\\w)`, "u");
        return claims.every(claim => literal.test(claim));
      })) return;
      valued.add(key);
      out.push(check.data);
    } else if (check.data.kind === "symbol") {
      if (!valued.has(key)) out.push(check.data);
    } else out.push(check.data);
  });
  // A scope proves only that indexed paths still exist. It must never dilute a failed stronger check.
  return out.length ? out : scopes;
}
