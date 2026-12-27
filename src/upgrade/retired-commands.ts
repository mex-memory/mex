/** Detect retired MEX CLI invocations in authored 0.8 text. Never rewrite a command. */
import { stripHidden } from "../knowledge/gates.js";
import { REMOVED_COMMANDS, REMOVED_SUBCOMMANDS } from "../removed-commands.js";

const COMMANDS = new Set(Object.keys(REMOVED_COMMANDS));
const SUBCOMMANDS = new Set(Object.keys(REMOVED_SUBCOMMANDS));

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
  return !(wordChar(c) || c === "_" || c === "." || c === "/");
}
function mexAt(text: string, index: number): boolean {
  if (index + 3 > text.length) return false;
  const a = text[index]!, b = text[index + 1]!, c = text[index + 2]!;
  if ((a !== "m" && a !== "M") || (b !== "e" && b !== "E") || (c !== "x" && c !== "X")) return false;
  const next = text[index + 3];
  return leftBound(text, index) && (next === undefined || !(wordChar(next) || next === "_"));
}
function skipSpace(text: string, index: number): number {
  while (index < text.length && space(text[index]!)) index++;
  return index;
}
function readWord(text: string, index: number): { word: string; end: number } | undefined {
  if (index >= text.length || !letter(text[index]!)) return;
  let end = index + 1;
  while (end < text.length && wordChar(text[end]!)) end++;
  return { word: text.slice(index, end).toLowerCase(), end };
}
/** `status.md` and `heartbeat_check` are names, not CLI invocations. A sentence-ending period still counts. */
function glued(text: string, end: number): boolean {
  if (end >= text.length) return false;
  const c = text[end]!;
  if (c === "_" || letter(c) || digit(c)) return true;
  return c === "." && end + 1 < text.length && (letter(text[end + 1]!) || digit(text[end + 1]!));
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
    if (!mexAt(source, i)) continue;
    let index = skipSpace(source, i + 3);
    let token = readWord(source, index);
    if (!token || glued(source, token.end)) continue;
    if (token.word === "help") {
      index = skipSpace(source, token.end);
      token = readWord(source, index);
      if (!token || glued(source, token.end)) continue;
    }
    const command = token.word;
    const nextIndex = skipSpace(source, token.end);
    const next = nextIndex > token.end ? readWord(source, nextIndex) : undefined;
    const pair = next && !glued(source, next.end) ? `${command} ${next.word}` : "";
    const hit = SUBCOMMANDS.has(pair) ? pair : COMMANDS.has(command) ? command : "";
    if (hit && !seen.has(hit)) { seen.add(hit); found.push(hit); }
  }
  return found;
}
