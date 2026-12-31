/** Detect retired MEX CLI invocations in authored 0.8 text. Never rewrite a command. */
import { stripHidden } from "../knowledge/gates.js";
import {
  GLOBAL_CLI_BOOLEAN_OPTIONS,
  GLOBAL_CLI_VALUE_OPTIONS,
  GRAPH_CLI_BOOLEAN_OPTIONS,
  GRAPH_CLI_VALUE_OPTIONS,
  GRAPH_SCOPE_VALUE_OPTIONS,
  REMOVED_COMMANDS,
  REMOVED_SUBCOMMANDS,
  REVIEW_CLI_BOOLEAN_OPTIONS,
  SETUP_CLI_BOOLEAN_OPTIONS,
} from "../removed-commands.js";

const COMMANDS = new Set(Object.keys(REMOVED_COMMANDS));
const SUBCOMMANDS = new Set(Object.keys(REMOVED_SUBCOMMANDS));
const GRAPH_SCOPE_WIKI = "graph scope --wiki";
const EXECUTABLE_SUFFIXES = ["cmd", "exe", "bat", "ps1"] as const;

function letter(c: string): boolean {
  const n = c.charCodeAt(0);
  return (n >= 65 && n <= 90) || (n >= 97 && n <= 122);
}
function digit(c: string): boolean {
  const n = c.charCodeAt(0);
  return n >= 48 && n <= 57;
}
function wordChar(c: string): boolean {
  return letter(c) || digit(c) || c === "-";
}
function space(c: string): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v" || c === "\u00a0" || /\s/u.test(c);
}
function leftBound(text: string, index: number): boolean {
  if (index === 0) return true;
  const c = text[index - 1]!;
  if (c === "/" || c === "\\") return true;
  return !(wordChar(c) || c === "_" || c === ".");
}
/** End of `mex`, `mex.cmd` or a path-prefixed launcher; undefined when this is not a CLI token. */
function mexEnd(text: string, index: number): number | undefined {
  if (index + 3 > text.length) return;
  const a = text[index]!, b = text[index + 1]!, c = text[index + 2]!;
  if ((a !== "m" && a !== "M") || (b !== "e" && b !== "E") || (c !== "x" && c !== "X")) return;
  if (!leftBound(text, index)) return;
  let end = index + 3;
  if (text[end] === ".") {
    const suffixStart = end + 1;
    const suffix = EXECUTABLE_SUFFIXES.find((item) => {
      if (suffixStart + item.length > text.length) return false;
      return text.slice(suffixStart, suffixStart + item.length).toLowerCase() === item;
    });
    if (!suffix) return;
    end = suffixStart + suffix.length;
  }
  const next = text[end];
  if (next !== undefined && (wordChar(next) || next === "_" || next === ".")) return;
  return end;
}
function skipSpace(text: string, index: number): number {
  while (index < text.length && space(text[index]!)) index++;
  return index;
}
function isQuote(c: string | undefined): c is "\"" | "'" {
  return c === "\"" || c === "'";
}
function readWord(text: string, index: number): { word: string; end: number } | undefined {
  if (index >= text.length || !letter(text[index]!)) return;
  let end = index + 1;
  while (end < text.length && wordChar(text[end]!)) end++;
  return { word: text.slice(index, end).toLowerCase(), end };
}
/** Quoted launcher closer, not the start of a glued token such as `mex"wiki"`. */
function skipClosingQuote(text: string, index: number): number {
  if (!isQuote(text[index])) return index;
  const next = text[index + 1];
  if (next === undefined) return index + 1;
  if (space(next) || invocationStop(next)) return index + 1;
  return index;
}
/** Command or subcommand word, including a safely quoted single word such as `'wiki'`. */
function readCliWord(text: string, index: number): { word: string; end: number } | undefined {
  if (!isQuote(text[index])) return readWord(text, index);
  const inner = readWord(text, index + 1);
  if (!inner || text[inner.end] !== text[index]) return;
  return { word: inner.word, end: inner.end + 1 };
}
/** `status.md` and `heartbeat_check` are names, not CLI invocations. A sentence-ending period still counts. */
function glued(text: string, end: number): boolean {
  if (end >= text.length) return false;
  const c = text[end]!;
  if (c === "_" || letter(c) || digit(c)) return true;
  return c === "." && end + 1 < text.length && (letter(text[end + 1]!) || digit(text[end + 1]!));
}
function optionName(text: string, index: number): { name: string; end: number; valued: boolean } | undefined {
  if (text[index] !== "-" || text[index + 1] !== "-") return;
  let end = index + 2;
  if (end >= text.length || !letter(text[end]!)) return;
  while (end < text.length && wordChar(text[end]!)) end++;
  const name = text.slice(index, end).toLowerCase();
  let valued = false;
  if (text[end] === "=") {
    valued = true;
    end++;
    if (isQuote(text[end])) end = skipQuoted(text, end);
    else while (end < text.length && !space(text[end]!) && text[end] !== "`" && !isQuote(text[end])) end++;
  }
  return { name, end, valued };
}
function skipValueToken(text: string, index: number): number {
  index = skipSpace(text, index);
  if (index >= text.length || text[index] === "-" || text[index] === "`") return index;
  if (text[index] === "\"" || text[index] === "'") return skipQuoted(text, index);
  while (index < text.length && !space(text[index]!) && text[index] !== "`") index++;
  return index;
}
function skipQuoted(text: string, index: number): number {
  const quote = text[index]!;
  index++;
  while (index < text.length && text[index] !== quote) {
    if (text[index] === "\\" && index + 1 < text.length) index += 2;
    else index++;
  }
  return index < text.length ? index + 1 : index;
}
/** Skip root options such as `--terminal` or `--port 3000` that can precede a command. */
function skipGlobalOptions(text: string, index: number): number {
  return skipKnownOptions(text, index, GLOBAL_CLI_BOOLEAN_OPTIONS, GLOBAL_CLI_VALUE_OPTIONS);
}
function skipKnownOptions(
  text: string,
  index: number,
  booleans: ReadonlySet<string>,
  values: ReadonlySet<string>,
): number {
  for (;;) {
    index = skipSpace(text, index);
    if (text[index] === "-" && text[index + 1] === "-" && (text[index + 2] === undefined || space(text[index + 2]!))) {
      return skipSpace(text, index + 2);
    }
    const option = optionName(text, index);
    if (!option) return index;
    if (values.has(option.name) || GLOBAL_CLI_VALUE_OPTIONS.has(option.name)) {
      index = option.valued ? option.end : skipValueToken(text, option.end);
      continue;
    }
    if (booleans.has(option.name) || GLOBAL_CLI_BOOLEAN_OPTIONS.has(option.name)) {
      index = option.end;
      continue;
    }
    return index;
  }
}
function parentOptions(command: string): { booleans: ReadonlySet<string>; values: ReadonlySet<string> } {
  if (command === "setup") return { booleans: SETUP_CLI_BOOLEAN_OPTIONS, values: GLOBAL_CLI_VALUE_OPTIONS };
  if (command === "graph") return { booleans: GRAPH_CLI_BOOLEAN_OPTIONS, values: GRAPH_CLI_VALUE_OPTIONS };
  if (command === "review") return { booleans: REVIEW_CLI_BOOLEAN_OPTIONS, values: GLOBAL_CLI_VALUE_OPTIONS };
  return { booleans: GLOBAL_CLI_BOOLEAN_OPTIONS, values: GLOBAL_CLI_VALUE_OPTIONS };
}
function invocationStop(c: string): boolean {
  return c === "`" || c === "|" || c === "&" || c === ";" || c === ")" || c === "]" || c === "}" || c === "," ;
}
/** Quoted `--wiki` after shell quote removal, not a longer quoted task string. */
function quotedWikiFlag(text: string, index: number): number | undefined {
  if (!isQuote(text[index])) return;
  const option = optionName(text, index + 1);
  if (!option || option.name !== "--wiki" || text[option.end] !== text[index]) return;
  return option.end + 1;
}
/** True when this `graph scope` invocation passes `--wiki` as an option, not as quoted task text. */
function graphScopeWiki(text: string, index: number): boolean {
  index = skipSpace(text, index);
  while (index < text.length) {
    const c = text[index]!;
    if (space(c)) { index++; continue; }
    if (isQuote(c)) {
      const flagEnd = quotedWikiFlag(text, index);
      if (flagEnd !== undefined) {
        if (!glued(text, flagEnd)) return true;
        index = flagEnd;
        continue;
      }
      index = skipQuoted(text, index);
      continue;
    }
    if (invocationStop(c) || (c === "." && (index + 1 >= text.length || space(text[index + 1]!)))) return false;
    if (c === "-" && text[index + 1] === "-" && (text[index + 2] === undefined || space(text[index + 2]!))) return false;
    const option = optionName(text, index);
    if (option) {
      if (option.name === "--wiki" && !glued(text, option.end)) return true;
      if (!option.valued && (GRAPH_SCOPE_VALUE_OPTIONS.has(option.name) || GRAPH_CLI_VALUE_OPTIONS.has(option.name)
        || GLOBAL_CLI_VALUE_OPTIONS.has(option.name))) {
        index = skipValueToken(text, option.end);
        continue;
      }
      index = option.end;
      continue;
    }
    if (c === "-") return false;
    while (index < text.length && !space(text[index]!) && text[index] !== "\"" && text[index] !== "'" && !invocationStop(text[index]!)) index++;
  }
  return false;
}

/**
 * Whole `mex <command>` invocations after hidden characters are removed.
 * Whitespace, including newlines, may sit between the words, matching native rule text.
 */
export function retiredCommands(text: string): string[] {
  const source = stripHidden(text);
  const found: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < source.length; i++) {
    const launcherEnd = mexEnd(source, i);
    if (launcherEnd === undefined) continue;
    let index = skipGlobalOptions(source, skipClosingQuote(source, launcherEnd));
    let token = readCliWord(source, index);
    if (!token || glued(source, token.end)) continue;
    if (token.word === "help") {
      index = skipGlobalOptions(source, token.end);
      token = readCliWord(source, index);
      if (!token || glued(source, token.end)) continue;
    }
    const command = token.word;
    const parent = parentOptions(command);
    const nextIndex = skipKnownOptions(source, token.end, parent.booleans, parent.values);
    const next = nextIndex > token.end ? readCliWord(source, nextIndex) : undefined;
    const pair = next && !glued(source, next.end) ? `${command} ${next.word}` : "";
    let hit = SUBCOMMANDS.has(pair) ? pair : COMMANDS.has(command) ? command : "";
    if (!hit && command === "graph") {
      const scopeIndex = skipKnownOptions(source, token.end, parent.booleans, parent.values);
      const scope = readCliWord(source, scopeIndex);
      if (scope && scope.word === "scope" && !glued(source, scope.end) && graphScopeWiki(source, scope.end)) hit = GRAPH_SCOPE_WIKI;
    }
    if (hit && !seen.has(hit)) { seen.add(hit); found.push(hit); }
  }
  return found;
}
