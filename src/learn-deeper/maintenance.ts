import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { buildIndex } from "../file-index/build.js";
import { langOf } from "../file-index/classify.js";
import { globToRegExp } from "../file-index/glob.js";
import { loadOxc, parseJs } from "../file-index/parse-js.js";
import { openIndex, type IndexReader, type OpenOptions } from "../file-index/read.js";
import { indexDirectory } from "../file-index/store.js";
import type { OutlineItem } from "../file-index/types.js";
import type { EntryCheck } from "../knowledge/entry.js";
import { readBoundedTextFile } from "../knowledge/files.js";
import { observeProposalChecks, toProposedCheck, type Proposal, type ProposedCheck } from "../knowledge/gate.js";
import { shortHash } from "../record/project.js";
import type { PinnedTree } from "./git.js";
import { safePath } from "./harvest/evidence.js";
import { parameterTargets, structure, type Structure } from "./maintenance-structured.js";
import { isProductionPath } from "./production-path.js";

type Subject = { review?: string; id: string; text: string; scope: readonly string[]; quote?: string };
type Flow = { examples: string[]; key: string };
type Plan = { hint?: Structure; flow?: Flow; markers: string[]; names: string[]; ops: string[]; rejected: string[]; files: string[]; callers: boolean };
type Target = { file: string; symbol: string };
type Watch = Extract<ProposedCheck, { kind: "symbol" | "pattern" | "key" }>;
const MAX_FILES = 96;
const MAX_SCOPE = 24;
// Globs matched against the whole tree. One subject has at most 32 of them.
const MAX_SCOPE_SEARCHES = 96;
const MAX_SYMBOLS = 8;
const MAX_REQUESTS = 512;
const MAX_SPANS = 16;

type Ast = { type: string; start: number; end: number; [key: string]: unknown };
function syntax(value: unknown): Ast | undefined {
  return value && typeof value === "object" && typeof (value as Ast).type === "string" ? value as Ast : undefined;
}
function walk(root: unknown, visit: (node: Ast) => void | false): void {
  const stack = [root];
  while (stack.length) {
    const value = stack.pop();
    if (!value || typeof value !== "object") continue;
    const node = syntax(value);
    if (node && visit(node) === false) continue;
    for (const child of Object.values(value)) if (child && typeof child === "object") stack.push(child);
  }
}

/** Ignore syntax that has no effect on the operation itself. */
function bare(value: unknown): Ast | undefined {
  let node = syntax(value);
  while (node && ["ChainExpression", "ParenthesizedExpression", "TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression"].includes(node.type)) {
    node = syntax(node.expression);
  }
  return node;
}
function dotted(value: unknown): string | undefined {
  const parts: string[] = [];
  let node = bare(value);
  while (node?.type === "MemberExpression" && !node.computed && parts.length < 8) {
    const property = syntax(node.property);
    if (property?.type !== "Identifier") return undefined;
    parts.unshift(String(property.name));
    node = bare(node.object);
  }
  if (node?.type === "Identifier") parts.unshift(String(node.name));
  else if (node?.type === "ThisExpression") parts.unshift("this");
  else return undefined;
  return parts.join(".");
}
function stringLiteral(value: unknown): string | undefined {
  const node = bare(value);
  return node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
}
function literalArgument(value: unknown): string | undefined {
  const node = bare(value);
  if (node?.type !== "Literal") return undefined;
  const regex = node.regex as { pattern: string; flags: string } | undefined;
  if (regex) return "/" + regex.pattern + "/" + regex.flags;
  if (typeof node.value === "string") return JSON.stringify(node.value);
  return node.value === null || ["number", "boolean"].includes(typeof node.value) ? String(node.value) : undefined;
}

/** Names for one executable operation, most specific first. The same function
 * reads claims, citations and source, so text can never stand in for code. */
function operations(node: Ast): string[] {
  switch (node.type) {
    case "CallExpression": {
      const callee = bare(node.callee);
      const property = callee?.type === "MemberExpression" ? (callee.computed ? undefined : syntax(callee.property)) : callee;
      if (property?.type !== "Identifier") return [];
      const name = String(property.name);
      const chain = dotted(callee);
      const names = chain && chain !== name ? [chain, name] : [name];
      const args = (Array.isArray(node.arguments) ? node.arguments : []).map(literalArgument);
      const signature = args.length && args.length <= 4 && args.every(arg => arg !== undefined) ? "(" + args.join(",") + ")" : "";
      return [...(signature && signature.length <= 128 ? names.map(value => "call:" + value + signature) : []),
        ...names.map(value => "call:" + value), "ref:" + name];
    }
    case "NewExpression": {
      const name = dotted(node.callee);
      return name ? ["new:" + name] : [];
    }
    case "ImportExpression": {
      const value = stringLiteral(node.source);
      return value === undefined ? [] : ["import:" + value, "cited:" + value];
    }
    case "TaggedTemplateExpression": {
      const tag = dotted(node.tag);
      if (!tag) return [];
      const values = syntax(node.quasi)?.expressions;
      return [...(Array.isArray(values) ? values : []).flatMap(value => {
        const name = dotted(value);
        return name ? ["tag:" + tag + "{" + name + "}"] : [];
      }), ...(Array.isArray(values) && values.some(value => bare(value)?.type !== "Literal") ? ["interpolate:" + tag] : []), "tag:" + tag];
    }
    case "LogicalExpression": {
      // Only link an explicit fallback carrying the same subject name as
      // the value it supplies (e.g. settings.adapters ?? [defaultAdapter()]).
      if (node.operator !== "??" && node.operator !== "||") return [];
      const property = dotted(node.left)?.split(".").at(-1)?.toLowerCase();
      let fallback = bare(node.right);
      if (!property || !fallback) return [];
      if (fallback.type === "ArrayExpression" && Array.isArray(fallback.elements) && fallback.elements.length === 1) {
        fallback = bare(fallback.elements[0]);
      }
      const value = dotted(fallback?.type === "CallExpression" ? fallback.callee : fallback);
      const name = /^default([A-Z]\w{2,})$/u.exec(value ?? "")?.[1]?.toLowerCase();
      return name && (property === name || property === name + "s") ? ["fallback:" + name] : [];
    }
    case "ForOfStatement": return ["loop:of"];
    case "ForInStatement": return ["loop:in"];
    case "BinaryExpression":
      if (!["in", "==", "!=", "===", "!=="].includes(String(node.operator))) return [];
      return [node.left, node.right].flatMap(value => {
        const text = stringLiteral(value);
        return text === undefined ? [] : ["cited:" + text];
      });
    case "SwitchCase": {
      const value = stringLiteral(node.test);
      return value === undefined ? [] : ["cited:" + value];
    }
    case "MemberExpression": {
      const name = dotted(node);
      return name ? ["member:" + name] : [];
    }
    default: return [];
  }
}

// A lone everyday word such as get() or trim() can only corroborate another operation.
const distinctive = (key: string) => !/^call:[a-z]+$/u.test(key);
const nameOf = (key: string) => key.replace(/^(?:call|ref|tag|member|new):([^({]*).*$/su, "$1");

type Span = { code: string; start: number; end: number };
function codeSpans(text: string): Span[] {
  return Array.from(text.matchAll(/(?<!\x60)(?:(\x60{3,})([\s\S]{1,4000}?)\1|(\x60{1,2})([^\r\n]{0,400}?[^\x60\r\n])\3)(?!\x60)/gu), match => {
    const at = match.index!;
    const end = at + match[0].length;
    if (match[1]) return { code: match[2]!.replace(/^[\w-]*\r?\n/u, ""), start: at, end };
    // An identifier directly before the backtick is an unescaped tagged template.
    const tag = match[3] === "\x60" ? /[a-zA-Z_$][\w$.]*$/u.exec(text.slice(Math.max(0, at - 64), at))?.[0] ?? "" : "";
    return { code: tag ? tag + match[0] : match[4]!.trim().replace(/^\??\./u, ""), start: at - tag.length, end };
  }).slice(0, MAX_SPANS);
}
const CODE = "\uFFFC";
function maskCode(text: string, spans: readonly Span[]): string {
  let masked = text;
  for (const { start, end } of spans) masked = masked.slice(0, start) + CODE.repeat(end - start) + masked.slice(end);
  return masked;
}

/** Parse a code example. Receivers are placeholders in most examples, so only
 * static ones (Object.create) and a call cited on its own keep theirs. */
function snippet(code: string): { precise: string[]; every: string[] } {
  const found = { precise: [] as string[], every: [] as string[] };
  if (!/[(\x60=]/u.test(code)) return found;
  try {
    const parsed = loadOxc()?.parseSync("snippet.ts", "async () => {\n" + code + "\n}", { preserveParens: false, lang: "ts" });
    if (!parsed || parsed.errors.length) return found;
    const body = syntax(syntax(syntax(parsed.program.body[0])?.expression)?.body)?.body;
    const only = Array.isArray(body) && body.length === 1 ? syntax(body[0]) : undefined;
    let top = only?.type === "ExpressionStatement" ? bare(only.expression) : undefined;
    if (top?.type === "AwaitExpression") top = bare(top.argument);
    walk(body, node => {
      const keys = operations(node);
      found.every.push(...keys);
      if (!keys.length || node.type === "MemberExpression") return;
      if (node.type === "TaggedTemplateExpression") { found.precise.push(...keys); return; }
      const own = keys.find(key => /^call:[\w$]+(?:\(|$)/u.test(key));
      if (!own || /^call:[A-Z]/u.test(keys[0]!) || (node === top && !own.includes("("))) found.precise.push(keys[0]!);
      else found.precise.push(own);
    });
  } catch { /* An incomplete example identifies no operation. */ }
  return found;
}

const LOOP = /\bfor\s*(?:\.{2,3}|…|-)\s*(of|in)\b|\bfor\s*(?:await\s*)?\(\s*(?:const|let|var)\s+[^;()]{1,80}?\s(of|in)\s/gu;
const REJECT = /\b(?:instead of|rather than|in place of|as opposed to|(?:do|does|did|is|are|was|were|should|must|can|could|would|wo|ca)n['’]t|cannot|not(?! only\b)|never|no longer|avoid(?:s|ed|ing)?|without|replac(?:e|es|ed|ing)|remov(?:e|es|ed|ing)|drop(?:s|ped|ping)?|stop(?:s|ped|ping)?|forbid(?:s|den)?|versus|vs|because|since|otherwise|(?:prefer|favou?r|choose)\b[^.;]*?\bover)\b/giu;

/** Whether the claim offers code as the rejected alternative or as a reason.
 * When the wording is unclear, prefer losing evidence over citing a violation. */
function isRejected(prose: string, start: number, end: number): boolean {
  if (/^[\s\uFFFC]*(?:\w+\s+){0,2}?(?:(?:is|are|was|were|do|does|did|should|must|can|could|may|will|would)(?:\s+not|n['’]t)|cannot|never|(?:should|must) be (?:avoided|removed|replaced))\b/iu
    .test(prose.slice(end, end + 120))) return true;
  const clause = prose.slice(0, start).split(/(?<!\b(?:e\.g|i\.e|vs|etc))[.!?;]\s|[\r\n]+/iu).at(-1)!;
  const cue = [...clause.matchAll(REJECT)].at(-1);
  if (!cue) return false;
  const rest = clause.slice(cue.index! + cue[0].length);
  if (/^replac/iu.test(cue[0])) return !/\b(?:with|by)\b/iu.test(rest);
  if (/^(?:instead|rather|in place|as opposed)/iu.test(cue[0]) && /[,\uFFFC].*\b(?:use|using|prefer|call|keep)\b/iu.test(rest)) return false;
  return !/(?:[,:—–]|\b(?:and|but|then)\b)\s*(?:\w+\s+){0,2}?(?:use|using|prefer|call|keep)\b/iu.test(rest);
}

/** Whether a call is only the subject of a condition on its result, such as
 * "when isReady() is not true". That neither offers nor forbids the call. */
function isCondition(prose: string, start: number, end: number): boolean {
  return /\b(?:if|when(?:ever)?|unless|while)\s+$/iu.test(prose.slice(0, start))
    && /^\s*(?:(?:is|was)(?:\s+not|n['’]t)\s+(?:true|false|null|undefined|empty|set\b|\uFFFC)|(?:does|did)(?:\s+not|n['’]t)\s+return\b)/iu.test(prose.slice(end, end + 120));
}

/** Normalize only spacing around punctuation and quote style. */
function normalizeCode(text: string): string {
  return text.replace(/"/gu, "'").replace(/\s*([^\w\s$])\s*/gu, "$1");
}
function occurs(text: string, value: string): boolean {
  if (!value) return false;
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
    if (!/[\w$]/u.test(text[at - 1] ?? "") && !(/[\w$]$/u.test(value) && /[\w$]/u.test(text[at + value.length] ?? ""))) return true;
  }
  return false;
}
function delimited(text: string, value: string): boolean {
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
    if (/["'\x60“‘]/u.test(text[at - 1] ?? "") && /["'\x60”’]/u.test(text[at + value.length] ?? "")) return true;
  }
  return false;
}
/** Find a method name used as an ordinary verb: split, splits, splitting. */
function spoken(text: string, word: string): number {
  if (word.length < 3) return -1;
  const escape = (value: string) => value.replace(/\$/gu, "\\$");
  const last = escape(word.at(-1)!);
  const form = /e$/iu.test(word) ? escape(word.slice(0, -1)) + "(?:e|es|ed|ing)"
    : escape(word) + "(?:s|es|ed|ing|" + last + "ed|" + last + "ing)?";
  return text.search(new RegExp("(?<![\\w$])" + form + "(?![\\w$])", "iu"));
}

/** Operations need independent support in both the claim and its citation.
 * Rejected ones are returned separately: they can veto, but never match. */
function operationsIn(text: string, quote?: string): { ops: string[]; rejected: string[] } {
  if (!quote) return { ops: [], rejected: [] };
  const original = quote.slice(0, 16_384);
  const citation = normalizeCode(original);
  const examples = codeSpans(original).map(span => snippet(span.code));
  const every = new Set(examples.flatMap(example => example.every));
  for (const match of original.matchAll(LOOP)) every.add("loop:" + (match[1] ?? match[2]));

  const ops = new Set<string>();
  const rejected = new Set<string>();
  const spans = codeSpans(text);
  const prose = maskCode(text, spans);
  function put(key: string, start: number, end: number, supported: boolean) {
    if (isRejected(prose, start, end)) {
      if (!key.startsWith("call:") || !isCondition(prose, start, end)) rejected.add(key);
    } else if (supported) ops.add(key);
  }
  function putLiteral(value: string, start: number, end: number) {
    if (value.length >= 3 || /^[^\w\s]{1,2}$/u.test(value)) put("cited:" + value, start, end, delimited(original, value));
  }
  for (const { code, start, end } of spans) {
    const cited = occurs(citation, normalizeCode(code));
    for (const key of snippet(code).precise) put(key, start, end, cited || every.has(key));
    if (/^[a-z_$][\w$]*[A-Z][\w$]*$/u.test(code)) put("ref:" + code, start, end, cited);
    else if (/^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)+$/u.test(code) && langOf(code) === "other") put("member:" + code, start, end, cited);
    const value = /^(["'])(.+)\1$/u.exec(code)?.[2] ?? (/^[^\w\s]{1,2}$/u.test(code) ? code : undefined);
    if (value) putLiteral(value, start, end);
  }
  for (const match of text.matchAll(LOOP)) {
    const key = "loop:" + (match[1] ?? match[2]);
    put(key, match.index!, match.index! + match[0].length, every.has(key));
  }
  for (const match of prose.matchAll(/(?<![\w$./-])[a-z_$][\w$]*[A-Z][\w$]*(?![\w$/-])/gu)) {
    put("ref:" + match[0], match.index!, match.index! + match[0].length, occurs(citation, match[0]));
  }
  for (const match of prose.matchAll(/(?<!\w)["'“‘]([^"'“”‘’\r\n\uFFFC]{1,100})["'”’](?!\w)/gu)) {
    putLiteral(match[1]!, match.index!, match.index! + match[0].length);
  }
  for (const match of prose.matchAll(/\bwildcards?\b/giu)) putLiteral("*", match.index!, match.index! + match[0].length);
  for (const match of text.matchAll(/\x60?\b([a-zA-Z_$][\w$]*)\x60?\s+(?:tag(?:s|ged)?|templates?|interpolation)\b/gu)) {
    if (original.includes(match[1]! + "\x60")) put("tag:" + match[1]!, match.index!, match.index! + match[0].length, true);
  }
  // Descriptions of a default need the setting as well as the fallback.
  // An unrelated "default" elsewhere in the module cannot supply it.
  if (/\bdefault\b/iu.test(original)) {
    for (const match of prose.matchAll(/\bdefault\s+([a-z][a-z0-9_]{2,})\b/giu)) {
      const name = match[1]!.toLowerCase();
      if (new RegExp("\\b" + name + "s?\\b", "iu").test(prose.slice(0, match.index!) + " " + prose.slice(match.index! + match[0].length))) {
        put("fallback:" + name, match.index!, match.index! + match[0].length, true);
      }
    }
  }
  // A helper suggested for escaping supplied values is anchored to real
  // interpolation, never a static template or a coincidental import.
  for (const match of text.matchAll(/\x60([a-zA-Z_$][\w$]*)\x60\s+(?:helper|tag|template)\b/gu)) {
    const action = /\b(escape|encode|saniti[sz]e|interpolate)\b/iu.exec(prose)?.[1];
    if (action && spoken(original, action) >= 0) put("interpolate:" + match[1]!, match.index!, match.index! + match[0].length, true);
  }
  // A typed options object needs both a named operation and a matching
  // parameter type. Do not watch every function merely accepting options.
  if (/\boptions\b/iu.test(original) && /\b(?:single|one|object)\b/iu.test(original)) {
    for (const match of prose.matchAll(/\b([a-z]{4,})\s+options\b/giu)) {
      const verb = match[1]!.toLowerCase().replace(/ification$/u, "ify");
      if (/\boptions object\b/iu.test(prose)) put("options:" + verb, match.index!, match.index! + match[0].length, true);
    }
  }
  // Claims often describe an example in words. Every name and word-like
  // argument must be spoken; a common verb needs a distinctive companion.
  for (const common of [false, true]) {
    if (common && ![...ops].some(distinctive)) break;
    for (const key of new Set(examples.flatMap(example => example.precise))) {
      const match = /^call:([\w$.]+)(?:\((.*)\))?$/su.exec(key);
      if (!match || distinctive(key) === common || ops.has(key) || rejected.has(key)) continue;
      const parts = match[1]!.split(".");
      const places = [...parts, ...(match[2]?.match(/[a-zA-Z_$][\w$]*/gu) ?? [])].map(word => spoken(prose, word));
      const at = places[parts.length - 1]!;
      if (places.every(place => place >= 0)) put(key, at, at + parts.at(-1)!.length, true);
    }
  }
  return {
    ops: [...ops].slice(0, 32),
    // Calling or writing a rejected member is told apart from just reading it.
    rejected: [...rejected].filter(key => distinctive(key) && !ops.has(key)).slice(0, 32)
      .flatMap(key => key.startsWith("member:") ? [key, "call:" + nameOf(key), "write:" + nameOf(key)] : [key]),
  };
}

// The claim is the authority for code names. PR prose, examples, fixes and
// reasons can describe other implementations (including the rejected one).
function namesIn(text: string, quote?: string): string[] {
  const names = new Set<string>();
  const calls = new Set<string>();
  const masked = maskCode(text, codeSpans(text));
  function put(name: string, start: number, end: number) {
    names.add(name);
    // A receiver chain can also identify its one actual call, unless rejected.
    if (/^[a-z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)+$/u.test(name) && name.length <= 128 && !isRejected(masked, start, end)) calls.add("call:" + name);
  }
  for (const match of text.matchAll(/\x60([^\x60\r\n]+)\x60/gu)) {
    const name = match[1]!.replace(/\(\)$/u, "").replace(/::/gu, ".");
    if (/^#?[a-zA-Z_$][\w$]*(?:\.#?[a-zA-Z_$][\w$]*)*$/u.test(name) && langOf(name) === "other") put(name, match.index!, match.index! + match[0].length);
  }
  // Allow distinctive identifiers in plain prose. Avoid interpreting generic
  // words, filenames, or parts of a qualified name as independent subjects.
  const prose = text.replace(/\x60[^\x60\r\n]*\x60/gu, span => " ".repeat(span.length));
  for (const match of prose.matchAll(/(?<![\w$#./-])#?[a-zA-Z_$][\w$]*(?:(?:\.|::)#?[a-zA-Z_$][\w$]*)*(?![\w$#/-])/gu)) {
    const name = match[0];
    if (langOf(name) === "other" && /#|[a-z][A-Z]|[a-z]_[a-z]|::|^[A-Z]\w*\./u.test(name)) put(name.replace(/::/gu, "."), match.index!, match.index! + name.length);
  }
  // A literal or receiver alias needs independent support in the exact
  // citation, and must still resolve to a specific operation below.
  if (quote) {
    for (const [token, value] of text.matchAll(/\x60([^\x60\r\n]{3,100})\x60/gu)) {
      if (quote.includes(token)) names.add("cited:" + value!.replace(/\(\)$/u, ""));
    }
    const bytes = new Set(quote.toLowerCase().match(/\b0x[0-9a-f]{2,8}\b/gu));
    for (const value of text.toLowerCase().match(/\b0x[0-9a-f]{2,8}\b/gu) ?? []) {
      if (bytes.has(value)) names.add("cited:" + value);
    }
  }
  return [...[...names].filter(name => name.length > 1 && name.length <= 128).slice(0, MAX_SYMBOLS), ...[...calls].slice(0, MAX_SYMBOLS)];
}

/** Told about a subject this batch had no room for, as opposed to one it
 * can't support. "budget": the batch was full, so a later batch can take it.
 * "staging": a file it needs was not copied from the pinned tree. */
export type Defer = (id: string, why: "budget" | "staging") => void;

// A review may mention an optional module, flag or directive which has
// no declaration in this checkout. Count just the exact cited spelling,
// including comments. This is a reason to recheck, never an edit trigger.
function citedMarkers(text: string, quote: string | undefined): string[] {
  if (!quote) return [];
  const token = (raw: string) => raw.replace(/^(["'])(.+)\1$/u, "$2");
  const cited = new Set(codeSpans(quote).map(span => token(span.code)));
  const matches = codeSpans(text).map(span => token(span.code)).filter(value => value.length <= 96
    && /^(?:(?:@|--)[a-zA-Z][\w-]{2,}|[a-z][\w-]*:[a-zA-Z][\w./-]+|[A-Z][A-Z\d]+(?:_[A-Z\d]+)+)$/u.test(value) && cited.has(value));
  return [...new Set(matches)].slice(0, 3);
}

// A review may identify concrete implementations of a sequence in a scope
// too large to scan. Require the same two operations, order and identifiers
// in both statements. Examples alone cannot supply the operation.
function citedFlow(text: string, quote?: string): Flow | undefined {
  if (!quote) return;
  const sequence = /\b(?:replace|write|set|assign(?: to)?)\s+\x60(\w+\.\w+)\x60\s+after\s+\x60await\s+(\w+)\(\)\x60/iu;
  const claim = sequence.exec(text), citation = sequence.exec(quote);
  if (!claim || !citation || claim[1] !== citation[1] || claim[2] !== citation[2]
    || /\b(?:not|never|avoid|don['’]t)\b/iu.test(text.slice(0, claim.index) + " " + quote.slice(0, citation.index))) return;
  const examples = [...new Set(codeSpans(quote.slice(0, citation.index)).map(span => span.code)
    .filter(value => /^[a-zA-Z]\w{3,63}$/u.test(value)))];
  if (examples.length >= 2 && examples.length <= 4) return { examples, key: "after:" + claim[2] + ":" + claim[1] };
}
const moduleKey = (value: string) => value.replace(/[-_]/gu, "").toLowerCase();
function inModule(path: string, example: string) {
  const parts = path.replace(/\.[^.]+$/u, "").split("/");
  return moduleKey(parts.at(-1) === "index" ? parts.at(-2) ?? "" : parts.at(-1)!) === moduleKey(example);
}

function plan(tree: PinnedTree, subjects: readonly Subject[], defer?: Defer) {
  const plans = new Map<string, Plan>();
  const paths = new Set<string>();
  const scopes = new Map<string, string[] | "too broad">();
  const code = (path: string) => langOf(path) !== "other" && isProductionPath(path) && safePath(path);
  function filesFor(scope: string): string[] | "too broad" | "no budget" {
    if (tree.has(scope)) return code(scope) ? [scope] : [];
    if (!scope || scope === "**") return "too broad";
    const known = scopes.get(scope);
    if (known) return known;
    if (scopes.size >= MAX_SCOPE_SEARCHES) return "no budget";
    const files: string[] = [];
    const matcher = globToRegExp(scope);
    for (const path of tree.paths()) {
      if (matcher.test(path) && code(path)) files.push(path);
      if (files.length > MAX_SCOPE) { scopes.set(scope, "too broad"); return "too broad"; }
    }
    scopes.set(scope, files);
    return files;
  }
  /** Every file of a scope that is small enough to establish a name. */
  function scopeFiles(scope: readonly string[]): string[] | "too broad" | "no budget" {
    const files = new Set<string>();
    let searched = true;
    // Keep looking without budget: an exact or known part can still rule it out.
    for (const glob of scope) {
      const found = filesFor(glob);
      if (found === "too broad") return found;
      if (found === "no budget") searched = false;
      else found.forEach(path => files.add(path));
      if (files.size > MAX_SCOPE) return "too broad";
    }
    return searched ? [...files] : "no budget";
  }

  for (const { id, text, scope, quote } of subjects) {
    const parsed = structure(text, quote, scope);
    if (parsed?.hint.kind === "setting") {
      if (parsed.files.some(file => !tree.has(file))) continue;
      if (paths.size + parsed.files.filter(file => !paths.has(file)).length > MAX_FILES) { defer?.(id, "budget"); continue; }
      parsed.files.forEach(file => paths.add(file));
      plans.set(id, { hint: parsed.hint, files: parsed.files, markers: [], names: [], ops: [], rejected: [], callers: false });
      continue;
    }
    const names = namesIn(text, quote);
    const { ops, rejected } = operationsIn(text, quote);
    const markers = scope.length === 1 && tree.has(scope[0]!) ? citedMarkers(text, quote) : [];
    const flow = scope.length === 1 && scope[0] !== "**" ? citedFlow(text, quote) : undefined;
    if (flow) names.push(flow.key);
    if ((!parsed && !names.length && !ops.length && !markers.length) || !scope.length) continue;
    const cited = Array.from(text.matchAll(/\x60(?:\.\/)?([^\x60\r\n]+)\x60/gu), m => m[1]!)
      .filter(path => tree.has(path) && code(path) && scope.some(glob => globToRegExp(glob).test(path)));
    // A sample cannot establish that the name is unambiguous. Either the
    // claim identifies a file itself or we require the entire bounded scope.
    let files = cited.length ? [...new Set(cited)] : scopeFiles(scope);
    if (flow && files === "too broad") {
      const key = "\0" + JSON.stringify([scope[0], flow.examples]);
      files = scopes.get(key) ?? "no budget";
      if (files === "no budget" && scopes.size < MAX_SCOPE_SEARCHES) {
        const matcher = globToRegExp(scope[0]!);
        files = [];
        for (const path of tree.paths()) {
          if (matcher.test(path) && code(path) && flow.examples.some(name => inModule(path, name))) files.push(path);
          if (files.length > MAX_SCOPE) break;
        }
        scopes.set(key, files);
      }
    }
    if (files === "too broad") continue;
    if (files === "no budget") { defer?.(id, "budget"); continue; }
    if (!files.length || files.length > MAX_SCOPE) continue;
    // Operations can only be established by the JavaScript parser.
    if (!parsed && !markers.length && !names.length && !files.some(path => ["js", "ts", "tsx"].includes(langOf(path)))) continue;
    if (paths.size + files.filter(path => !paths.has(path)).length > MAX_FILES) { defer?.(id, "budget"); continue; }
    files.forEach(path => paths.add(path));
    plans.set(id, { hint: parsed?.hint, flow, markers, names, ops, rejected, files, callers: /\bcall(?:ers?|[ -]?sites?)\b/iu.test(text) });
  }
  // A review can survive a checkout switch to before its change landed.
  // When no executable dependency is available, watch an explicit mention
  // of the same pull request in a pinned release log. This is a warning on
  // drift. A matching mention never proves the instruction itself.
  const references = new Map<string, string[]>();
  const log = ["CHANGELOG.md", "CHANGES.md", "CHANGES.rst", "CHANGELOG.rst", "NEWS.md", "NEWS.rst"].find(file => tree.has(file));
  if (log && (paths.has(log) || paths.size < MAX_FILES)) {
    for (const { id, review, scope, text } of subjects) {
      // A general convention can predate the review. Only consult the
      // branch log for claims about current behavior or its own scope.
      if (!review || !(scope.includes(log) || /\b(?:existing|currently|no longer|already|current (?:behavior|implementation|version))\b/iu.test(text))) continue;
      const match = /^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d{0,11}))(?:#[^\s]*)?$/u.exec(review);
      if (!match) continue;
      paths.add(log);
      const markers = ["{pr}`" + match[2] + "`", ":pr:`" + match[2] + "`", "](" + match[1] + ")"];
      references.set(id, markers);
      if (!plans.has(id)) plans.set(id, { files: [log], markers: [], names: [], ops: [], rejected: [], callers: false });
    }
  }
  return { plans, paths: [...paths], log, references };
}

function qualified(outline: OutlineItem[], at: number): string | undefined {
  const parts = [];
  for (let i: number | undefined = at; i !== undefined; i = outline[i]?.parent) {
    const item = outline[i];
    if (!item || !/^#?[a-zA-Z_$][\w$]*$/u.test(item.name) || parts.length >= 16) return undefined;
    parts.unshift(item.name);
  }
  return parts.join(".");
}

type FileSubjects = {
  // Owners of a name or operation. An empty owner is code outside any symbol:
  // it cannot be pinned, but still makes an operation ambiguous.
  definitions: Map<string, Set<string>>;
  callers: Map<string, Set<string>>;
  // Writers of a property, or the constant that supplies an operation.
  writers: Map<string, Set<string>>;
  comparisons: Map<string, Set<string>>;
  comparisonUsers: Map<string, Set<string>>;
};

function add(map: Map<string, Set<string>>, name: string, owner: string): void {
  const values = map.get(name) ?? new Set<string>();
  values.add(owner);
  map.set(name, values);
}

function bindingNames(value: unknown): string[] {
  const node = syntax(value);
  switch (node?.type) {
    case "Identifier": return [String(node.name)];
    case "AssignmentPattern": return bindingNames(node.left);
    case "RestElement": return bindingNames(node.argument);
    case "TSParameterProperty": return bindingNames(node.parameter);
    case "Property": return bindingNames(node.value);
    case "ArrayPattern": return (node.elements as unknown[]).flatMap(bindingNames);
    case "ObjectPattern": return (node.properties as unknown[]).flatMap(bindingNames);
    default: return [];
  }
}

// Private calls through another instance (e.g. other.#register) still
// belong to the declaring class. For public methods only trust this.method.
// For a local variable use the smallest indexed enclosing function: a string,
// comment or unrelated occurrence of its spelling cannot create evidence.
function jsSubjects(file: string, source: string, lang: "js" | "ts" | "tsx", names: Set<string>, facts: FileSubjects): boolean {
  const ast = loadOxc()?.parseSync(file, source, { preserveParens: false, lang: lang === "js" ? "jsx" : lang });
  if (!ast || ast.errors.length) return false;
  const parsed = parseJs(file, source, lang, { sourceSpans: true });
  if (!parsed?.sourceSpans || parsed.error) return false;
  const { outline, sourceSpans } = parsed;
  if (outline.length > 4096) return false;
  // The native reader records the first declaration whose path ends with the
  // requested one. Refuse an owner that would select different code, such as
  // a function load() after Store.load(). It merges overloads by itself.
  function addressable(i: number): string | undefined {
    const symbol = qualified(outline, i);
    if (!symbol) return undefined;
    const path = symbol.split(".").reverse();
    const first = outline.find(item => {
      let at: OutlineItem | undefined = item;
      for (const name of path) {
        if (at?.name !== name) return false;
        at = at.parent === undefined ? undefined : outline[at.parent];
      }
      return true;
    });
    const item = outline[i]!;
    return first && first.name === item.name && first.kind === item.kind && first.parent === item.parent ? symbol : undefined;
  }
  function enclosing(start: number, kinds = ["method", "function"]) {
    for (let i = outline.length - 1; i >= 0; i--) {
      const span = sourceSpans![i]!;
      if (span.start <= start && start < span.end && kinds.includes(outline[i]!.kind)) return addressable(i);
    }
    return undefined;
  }
  const operationOwner = (start: number) => enclosing(start, ["method", "function", "property", "const", "variable"]);

  // A public example like client.store.read() can use an instance name
  // rather than the class name. Require the exact same receiver chain in
  // the citation AND the adjacent API documentation of a real declaration.
  for (const [i, item] of outline.entries()) {
    if (!names.has(item.name) || item.parent === undefined || !["method", "property"].includes(item.kind)) continue;
    const start = sourceSpans[i]!.start;
    const before = source.slice(Math.max(0, start - 4096), start).trimEnd();
    if (!before.endsWith("*/")) continue;
    const doc = before.slice(before.lastIndexOf("/**"));
    if (doc.indexOf("*/") !== doc.length - 2) continue;
    for (const [chain] of doc.matchAll(/\b[a-z_$]\w*(?:\.[A-Za-z_$][\w$]*){2,}/gu)) {
      const at = chain.split(".").indexOf(item.name);
      if (at < 2) continue;
      const key = "cited:" + chain.split(".").slice(0, at + 1).join(".");
      const owner = qualified(outline, i);
      if (names.has(key) && owner) add(facts.definitions, key, owner);
    }
  }

  function observe(key: string, at: number) {
    if (names.has(key)) add(facts.definitions, key, operationOwner(at) ?? "");
  }
  // A constant is only followed when its name has one binding in the file, so
  // a parameter or a shadowing local can never be mistaken for its value.
  const constants = new Map<string, { value: string; at: number } | undefined>();
  const imports: Array<{ name: string; at: number }> = [];
  const shadowed = new Set<string>();
  const directCalls: Array<{ name: string; at: number }> = [];
  const flows = [...names].filter(name => name.startsWith("after:"));
  const typedOptions = [...names].some(key => key.startsWith("options:"));
  function bind(target: unknown, constant?: { value: string; at: number }) {
    for (const name of bindingNames(target)) {
      if (constants.has(name)) shadowed.add(name);
      constants.set(name, shadowed.has(name) ? undefined : constant);
    }
  }
  walk(ast.program.body, node => {
    for (const key of operations(node)) {
      observe(key, node.start);
      if (node.type === "BinaryExpression" && names.has(key) && /^cited:.{3,}$/u.test(key)) {
        add(facts.comparisons, key, enclosing(node.start) ?? "");
      }
    }
    if (flows.length && node.type === "BlockStatement" && Array.isArray(node.body)) {
      // A standalone await followed by a write in this block. Calls inside
      // later callbacks and awaits inside a conditional cannot establish it.
      const awaited = new Set<string>();
      for (const statement of node.body as Ast[]) {
        const expr = statement.type === "ExpressionStatement" ? bare(statement.expression) : undefined;
        const call = expr?.type === "AwaitExpression" ? bare(expr.argument) : undefined;
        if (call?.type === "CallExpression" && Array.isArray(call.arguments) && !call.arguments.length) {
          const name = dotted(call.callee);
          if (name && flows.some(key => key.startsWith("after:" + name + ":"))) awaited.add(name);
        }
        if (awaited.size) walk(statement, child => {
          if (/Function|Class/u.test(child.type)) return false;
          if (child.type !== "AssignmentExpression" || child.operator !== "=") return;
          const member = dotted(child.left);
          if (member) for (const name of awaited) observe("after:" + name + ":" + member, child.start);
        });
      }
    }
    const direct = node.type === "CallExpression" ? bare(node.callee) : undefined;
    if (direct?.type === "Identifier") directCalls.push({ name: String(direct.name), at: node.start });
    const changed = node.type === "AssignmentExpression" ? dotted(node.left)
      : node.type === "UpdateExpression" || (node.type === "UnaryExpression" && node.operator === "delete") ? dotted(node.argument) : undefined;
    if (changed) observe("write:" + changed, node.start);
    if (node.type === "VariableDeclaration") {
      for (const item of node.declarations as Ast[]) {
        const value = node.kind === "const" && syntax(item.id)?.type === "Identifier" ? stringLiteral(item.init) : undefined;
        bind(item.id, value === undefined ? undefined : { value, at: item.start });
      }
    }
    if (Array.isArray(node.params)) {
      node.params.forEach(param => bind(param));
      if (typedOptions && ["FunctionDeclaration", "ArrowFunctionExpression", "FunctionExpression"].includes(node.type)) {
        for (const param of node.params) {
          const annotation = syntax(syntax(param)?.typeAnnotation);
          const type = syntax(annotation?.typeAnnotation);
          if (!type) continue;
          for (const variant of type.type === "TSUnionType" ? type.types as Ast[] : [type]) {
            if (variant.type !== "TSTypeReference") continue;
            const ref = dotted(variant.typeName);
            const operation = /^([A-Z][a-zA-Z0-9]*)Options(?:With[A-Z]\w*)?$/u.exec(ref ?? "")?.[1]?.toLowerCase();
            if (!operation || !names.has("options:" + operation)) continue;
            const owner = enclosing(node.start);
            if (owner?.split(".").at(-1)?.toLowerCase() === operation) {
              add(facts.definitions, "options:" + operation, owner);
              const local = outline.findIndex(item => item.name === ref && item.parent === undefined && ["type", "interface"].includes(item.kind));
              if (local >= 0 && addressable(local)) add(facts.writers, "options:" + operation, ref!);
            }
          }
        }
      }
    }
    if (node.type === "CatchClause") bind(node.param);
    if (["FunctionDeclaration", "FunctionExpression", "ClassDeclaration", "ClassExpression"].includes(node.type)) bind(node.id);
    if (["ImportSpecifier", "ImportDefaultSpecifier", "ImportNamespaceSpecifier"].includes(node.type)) bind(node.local);
    const imported = node.type === "ImportExpression" ? bare(node.source) : undefined;
    if (imported?.type === "Identifier") imports.push({ name: String(imported.name), at: node.start });

    const id = syntax(node.id);
    if (node.type === "VariableDeclarator" && id?.type === "Identifier" && names.has(String(id.name))) {
      const owner = enclosing(node.start);
      if (owner) add(facts.definitions, String(id.name), owner);
    }
    if (node.type === "Literal" && source[node.start] === "0") {
      const raw = source.slice(node.start, node.end).toLowerCase();
      if (raw.startsWith("0x")) observe("cited:" + raw, node.start);
    }
    const lhs = syntax(node.left);
    const written = syntax(lhs?.property);
    if (node.type === "AssignmentExpression" && lhs?.type === "MemberExpression" && !lhs.computed
      && syntax(lhs.object)?.type === "ThisExpression" && written && names.has(String(written.name))) {
      const owner = enclosing(node.start);
      if (owner?.includes(".")) add(facts.writers, owner.slice(0, owner.lastIndexOf(".") + 1) + String(written.name), owner);
    }
    const callee = syntax(node.callee);
    const property = syntax(callee?.property);
    if (node.type === "CallExpression" && callee?.type === "MemberExpression" && !callee.computed && property) {
      // A cited key/value pair must appear together in one actual call.
      const [first, second] = node.arguments as unknown[];
      const key = stringLiteral(first);
      const argument = syntax(second);
      if (key !== undefined && argument) {
        const values = argument.type === "ConditionalExpression" ? [argument.consequent, argument.alternate] : [argument];
        for (const part of values) {
          const value = stringLiteral(part);
          if (value !== undefined) observe("cited:" + key + ": " + value, node.start);
        }
      }
      const privateMember = property.type === "PrivateIdentifier";
      const name = (privateMember ? "#" : "") + String(property.name);
      if (names.has(name) && (privateMember || syntax(callee.object)?.type === "ThisExpression")) {
        const owner = enclosing(node.start);
        if (owner?.includes(".")) {
          const target = owner.slice(0, owner.lastIndexOf(".") + 1) + name;
          if (target !== owner) add(facts.callers, target, owner);
        }
      }
    }
  });
  // Repeated literal comparisons can be parts of one operation (matching
  // and ordering, for example). Only follow unique same-file declarations
  // called by one shared owner. A shadowed local cannot establish the link.
  for (const owners of facts.comparisons.values()) {
    if (owners.size < 2 || owners.size > 3) continue;
    for (const { name, at } of directCalls) {
      if (!owners.has(name) || shadowed.has(name) || !outline.some(item =>
        item.kind === "function" && item.parent === undefined && item.name === name)) continue;
      const caller = enclosing(at);
      if (caller && !owners.has(caller)) add(facts.comparisonUsers, name, caller);
    }
  }
  for (const { name, at } of imports) {
    const constant = constants.get(name);
    if (!constant) continue;
    const key = "cited:" + constant.value;
    observe(key, at);
    const origin = operationOwner(constant.at);
    if (names.has(key) && origin && origin !== operationOwner(at)) add(facts.writers, key, origin);
  }
  return true;
}

function inspect(index: IndexReader, file: string, names: Set<string>): FileSubjects | undefined {
  const answer = index.outline(file);
  if (!("symbols" in answer) || answer.dropped) return undefined;
  const facts: FileSubjects = { definitions: new Map(), callers: new Map(), writers: new Map(), comparisons: new Map(), comparisonUsers: new Map() };
  for (const [i, item] of answer.symbols.entries()) {
    if (!names.has(item.name) || item.kind === "test") continue;
    const symbol = qualified(answer.symbols, i);
    if (!symbol) return undefined;
    // The native reader accepts suffixes of a qualified path. Account for
    // all of them so a shorter path cannot select a different declaration.
    const parts = symbol.split(".");
    for (let j = 0; j < parts.length; j++) add(facts.definitions, parts.slice(j).join("."), symbol);
  }
  const lang = langOf(file);
  if (lang === "js" || lang === "ts" || lang === "tsx") {
    const source = readBoundedTextFile(join(index.root, file), 512 << 10);
    if (!source || !jsSubjects(file, source, lang, names, facts)) return undefined;
  }
  return facts;
}

function resolve(plan: Plan, facts: Map<string, FileSubjects>): Target[] {
  if (plan.files.some(file => !facts.has(file))) return [];
  const targets = new Map<string, Target>();
  const owners = (key: string): Target[] =>
    plan.files.flatMap(file => [...(facts.get(file)!.definitions.get(key) ?? [])].map(symbol => ({ file, symbol })));
  if (plan.flow) {
    const matches = owners(plan.flow.key);
    const targets: Target[] = [];
    for (const example of plan.flow.examples) {
      const hits = matches.filter(hit => inModule(hit.file, example) && hit.symbol && !hit.symbol.includes(".")
        && (hit.symbol === example || hit.symbol.endsWith(example[0]!.toUpperCase() + example.slice(1))));
      if (!hits.length || new Set(hits.map(hit => hit.file)).size !== 1) return [];
      targets.push(...hits);
    }
    return targets;
  }
  // Code that still performs the rejected alternative cannot support the claim.
  const performs = ({ file, symbol }: Target, key: string) => facts.get(file)!.definitions.get(key)?.has(symbol) ?? false;
  const accepted = (hit: Target) => !plan.rejected.some(key => performs(hit, key));
  // A qualified call the claim asks for is stronger evidence. Merely reading a
  // member or comparing a value named in a prohibition or condition is not the
  // rejected operation; calling or writing that exact member still is.
  const acceptedCall = (hit: Target) => !plan.rejected.some(key => !/^(?:member|cited):/u.test(key) && performs(hit, key));
  function keep(key: string, hit: Target) {
    targets.set(JSON.stringify(hit), hit);
    const { writers } = facts.get(hit.file)!;
    for (const symbol of [...(writers.get(hit.symbol) ?? []), ...(writers.get(key) ?? [])]) {
      const target = { file: hit.file, symbol };
      targets.set(JSON.stringify(target), target);
    }
  }
  for (const name of plan.names) {
    const all = owners(name);
    if (name.startsWith("cited:") && all.length >= 2 && all.length <= 3) {
      const first = all[0]!;
      const site = facts.get(first.file)!;
      if (all.every(hit => hit.file === first.file && hit.symbol && accepted(hit) && site.comparisons.get(name)?.has(hit.symbol))) {
        const shared = [...(site.comparisonUsers.get(first.symbol) ?? [])].filter(caller =>
          all.every(hit => site.comparisonUsers.get(hit.symbol)?.has(caller)));
        if (shared.length === 1 && accepted({ file: first.file, symbol: shared[0]! })) {
          for (const hit of all) keep(name, hit);
          keep(name, { file: first.file, symbol: shared[0]! });
        }
      }
      continue;
    }
    const hits = all.filter(hit => hit.symbol);
    if (hits.length !== 1) continue;
    const hit = hits[0]!;
    if (name.startsWith("call:") ? !acceptedCall(hit) : name.startsWith("cited:") && !accepted(hit)) continue;
    // A call cannot settle which of several declarations a name refers to.
    if (name.startsWith("call:") && owners(nameOf(name)).length) continue;
    keep(name, hit);
    if (plan.callers || name.includes("#")) {
      for (const symbol of facts.get(hit.file)!.callers.get(hit.symbol) ?? []) {
        const target = { file: hit.file, symbol };
        targets.set(JSON.stringify(target), target);
        if (targets.size > MAX_SYMBOLS) return [];
      }
    }
  }
  // A named symbol bounds the operations: the same operation elsewhere in the
  // scope is unrelated. Without one, the whole scope must agree on one owner.
  const named = [...targets.values()];
  const same = (a: Target, b: Target) => a.file === b.file && a.symbol === b.symbol;
  const evidence = plan.ops.filter(key => nameOf(key) === key || !owners(nameOf(key)).length).map(key => ({
    key,
    hits: owners(key).filter(hit => !named.length
      || named.some(target => same(target, hit) || (target.file === hit.file && hit.symbol.startsWith(target.symbol + ".")))),
  }));
  let found = evidence.filter(({ key, hits }) => hits.length === 1 && distinctive(key));
  const present = evidence.filter(({ hits }) => hits.length);
  // Several operations can identify one function together, if none is missing.
  if (!found.length && present.length > 1
    && evidence.every(({ key, hits }) => hits.length || !/^(?:call|loop|new|import):|^tag:[^{]+$/u.test(key))) {
    const common = present[0]!.hits.filter(hit => present.every(({ hits }) => hits.some(other => same(hit, other))));
    if (common.length === 1) found = present.map(({ key }) => ({ key, hits: common }));
  }
  for (const { key, hits } of found) if (hits[0]!.symbol && accepted(hits[0]!)) keep(key, hits[0]!);

  // A named method has a narrower, more useful baseline than its whole class.
  const distinct = [...targets.values()];
  return distinct.filter(target => !distinct.some(other => target.file === other.file && other.symbol.startsWith(target.symbol + ".")));
}

// Run one native batch against the same pinned tree/index used by the gate.
// Only retain complete, reproducible sets. Missing readers, malformed code,
// staging limits and ambiguous names leave the original weak evidence intact.
function record(batch: ReturnType<typeof plan>, staged: ReadonlySet<string>, options: OpenOptions, env?: NodeJS.ProcessEnv, defer?: Defer) {
  const results = new Map<string, EntryCheck[]>();
  if (!batch.plans.size) return results;
  const index = openIndex(options);
  if (!index) {
    for (const id of batch.plans.keys()) defer?.(id, "staging");
    return results;
  }
  const facts = new Map<string, FileSubjects>();
  const parameters = new Map<string, Target[]>();
  const names = new Set([...batch.plans.values()].flatMap(p => [...p.names, ...p.ops, ...p.rejected].flatMap(key => {
    const name = nameOf(key);
    return [key, name, name.split(".").at(-1)!];
  })));
  try {
    for (const file of batch.paths) {
      if (!staged.has(file)) continue;
      try {
        const found = inspect(index, file, names);
        if (found) facts.set(file, found);
      } catch { /* This scope cannot be established on the pinned tree. */ }
    }
    for (const [id, item] of batch.plans) {
      if (item.hint?.kind !== "parameter" || !item.files.every(file => staged.has(file))) continue;
      try { parameters.set(id, parameterTargets(index, item.files.filter(file => file.endsWith(".py")), item.hint)); }
      catch { /* An unavailable parser leaves the ordinary checks intact. */ }
    }
  } finally { index.close(); }

  const { log, references } = batch;
  const release = log && references.size && staged.has(log) ? readBoundedTextFile(join(options.checkout, log), 512 << 10) : undefined;
  const requests: Watch[] = [];
  const offsets = new Map<string, number>();
  const groups = new Map<string, number[]>();
  for (const [id, item] of batch.plans) {
    if (item.files.some(file => !staged.has(file))) { defer?.(id, "staging"); continue; }
    const hint = item.hint;
    const signatures = parameters.get(id);
    const targets: Watch[] = hint?.kind === "setting"
      ? item.files.map(file => ({ kind: "key", role: "supporting", target: { file, pointer: "/" + hint.key } }))
      : (signatures?.length ? signatures : resolve(item, facts)).map(target => ({ kind: "symbol", role: "supporting", target }));
    if (!targets.length && item.files.length === 1 && facts.has(item.files[0]!)) {
      for (const pattern of item.markers) targets.push({ kind: "pattern", role: "supporting",
        target: { scope: item.files[0]!, pattern, match: "literal", expect: "exact" } });
    }
    if (!targets.length && log && release) {
      const pattern = references.get(id)?.find(literal => release.includes(literal));
      if (pattern) targets.push({ kind: "pattern", role: "supporting",
        target: { scope: log, pattern, match: "literal", expect: "exact" } });
    }
    if (!targets.length || targets.length > MAX_SYMBOLS) continue;
    if (requests.length + targets.length > MAX_REQUESTS) { defer?.(id, "budget"); continue; }
    const group: number[] = [];
    for (const target of targets) {
      const key = JSON.stringify(target);
      let at = offsets.get(key);
      if (at === undefined) {
        at = requests.push(target) - 1;
        offsets.set(key, at);
      }
      group.push(at);
    }
    groups.set(id, group);
  }
  if (!groups.size) return results;
  const observed = observeProposalChecks(requests, { checkout: options.checkout, project_id: options.projectId,
    record_directory: options.recordDirectory, mex_home: options.recordDirectory }, env);
  if (observed?.length !== requests.length) {
    for (const id of groups.keys()) defer?.(id, "staging");
    return results;
  }
  for (const [id, group] of groups) {
    const checks = group.flatMap<EntryCheck>(i => {
      const result = observed[i]!, request = requests[i]!;
      const file = request.kind === "pattern" ? request.target.scope : request.target.file;
      if (!("check" in result)) return [];
      const check = result.check;
      const hint = batch.plans.get(id)?.hint;
      if (hint?.kind === "setting" && (check.kind !== "key" || !isDeepStrictEqual(check.saw.value, hint.value))) return [];
      return check.kind === request.kind && check.role === "supporting" && isDeepStrictEqual(request.target, check.target)
        && check.files[file] ? [check] : [];
    });
    if (checks.length === group.length) results.set(id, checks);
  }
  return results;
}

/** Prepare additional dependencies for learned prose. These detect code
 * changes; they neither prove compliance nor introduce edit-time triggers. */
export function planMaintenance(tree: PinnedTree, proposals: readonly Proposal[]) {
  const batch = plan(tree, proposals.flatMap((proposal, i) => {
    if (proposal.producer !== "learn-deeper" || proposal.practice || proposal.anchors?.symbols?.length
      || proposal.anchors?.when?.some(trigger => trigger.type === "hand-in") || !["docs", "review"].includes(proposal.source.type)
      || proposal.checks?.some(check => !["scope", "quote", "source"].includes(check.kind)
        && !(check.kind === "symbol" && check.role === "supporting"))) return [];
    return [{ id: String(i), review: proposal.source.type === "review" && !proposal.checks?.some(c => c.kind === "symbol" || c.kind === "quote")
      ? proposal.source.ref : undefined, text: proposal.oneLine || proposal.text, quote: proposal.source.quote, scope: proposal.anchors?.scope ?? [] }];
  }));
  return {
    paths: batch.paths,
    apply: (checked: Proposal[], staged: ReadonlySet<string>, options: OpenOptions): Proposal[] => {
      const additions = record(batch, staged, options);
      return checked.map((proposal, i) => {
        const checks = proposal.checks ?? [];
        const extra = additions.get(String(i))?.filter(item => item.kind === "pattern"
          ? !checks.some(check => check.kind === "symbol")
          : !checks.some(check => check.kind === item.kind && isDeepStrictEqual(check.target, item.target)));
        if (!extra?.length || checks.length + extra.length > 32 || checks.some(check => check.kind === "command")) return proposal;
        return { ...proposal, checks: [...checks, ...extra.map(check => toProposedCheck(check))] };
      });
    },
  };
}

/** Recover missing dependencies only from a rule's original learning pin.
 * Callers must establish that provenance and check against today's checkout.
 * A subject with neither checks nor a `defer` call is unsupported. */
export async function maintenanceChecks(tree: PinnedTree, subjects: readonly Subject[],
  options: { home: string; jobId: string; env?: NodeJS.ProcessEnv; defer?: Defer }): Promise<Map<string, EntryCheck[]>> {
  const batch = plan(tree, subjects, options.defer);
  if (!batch.paths.length) return new Map();
  return tree.withPatternCheckTree(options.home, options.jobId, batch.paths, 2000, async (checkout, staged) => {
    const recordDirectory = join(checkout, ".mex");
    const projectId = "f-" + shortHash(checkout);
    mkdirSync(indexDirectory(recordDirectory, projectId), { recursive: true });
    await buildIndex({ root: checkout, projectId, recordDirectory, workers: 0 });
    return record(batch, staged, { checkout, recordDirectory, projectId }, options.env, options.defer);
  });
}
