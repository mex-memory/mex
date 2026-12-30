/**
 * Strict reader for v1 handoff front matter, matching ParseHandoff in
 * native/capture/handoff.go. Before MEX replaces or removes a file, its
 * owner must be unambiguous.
 */

/** Same bound as native/capture/handoff.go maxHandoffFile. */
const HANDOFF_MAX_BYTES = 16 << 10;

export interface HandoffFields { branch: string; from: string; to?: string; created: string; }

const REQUIRED = ["mex", "version", "branch", "from", "created"];
const KNOWN = new Set([...REQUIRED, "to"]);
// \s plus U+0085 is the union of what JavaScript and Go trim.
const PADDED = /^[\s\x85]|[\s\x85]$/u;
const BLANK = /^[\s\x85]*$/u;
// C0, DEL, C1, U+FFFD and lone surrogates.
const FORBIDDEN = /[\p{Cc}\p{Cs}\uFFFD]/u;
/** Unquoted text that reads more than one way, so it needs a JSON string. */
const AMBIGUOUS = /['"\\\u2028\u2029\uFEFF]|^(?:[[\]{},&*!|>%@`#]|[-?:](?: |$))|: |:$| #|^(?:~|[nN][uU][lL][lL])$/u;

/** True when the text survives a UTF-8 round trip (no lone surrogates). */
export const wellFormed = (text: string): boolean => Buffer.from(text, "utf8").toString("utf8") === text;

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** A JSON string as MEX writes it, or a legacy plain or single-quoted value. Never trimmed. */
function scalar(value: string): string | undefined {
  let text = value;
  if (value.startsWith('"')) {
    if (!value.endsWith('"')) return undefined;
    try { text = JSON.parse(value) as string; } catch { return undefined; }
  } else if (value.startsWith("'")) {
    text = value.slice(1, -1);
    if (value.length < 2 || !value.endsWith("'") || /['"\\]/u.test(text)) return undefined;
  } else if (AMBIGUOUS.test(value)) return undefined;
  return text && !PADDED.test(text) && !FORBIDDEN.test(text) ? text : undefined;
}

/** mex, version and created take only the bare form MEX writes. */
function field(key: string, value: string): string | undefined {
  switch (key) {
    case "mex": return value === "handoff" ? value : undefined;
    case "version": return value === "1" ? value : undefined;
    case "created": return validDate(value) ? value : undefined;
    default: return scalar(value);
  }
}

/** Returns the fields, or the reason the text is not a v1 handoff. */
export function parseHandoff(raw: string): { fields: HandoffFields } | { problem: string } {
  const bad = (problem: string) => ({ problem });
  if (!wellFormed(raw)) return bad("it is not valid UTF-8");
  if (Buffer.byteLength(raw, "utf8") > HANDOFF_MAX_BYTES) return bad("it is larger than 16 KiB");
  if (raw.includes("\0")) return bad("it contains a NUL byte");
  const text = raw.replace(/\r\n/gu, "\n");
  if (text.includes("\r")) return bad("it contains a bare carriage return");
  // An exact opening also refuses a byte order mark, as handoff-store.ts does.
  if (!text.startsWith("---\n")) return bad("it has no front matter");
  const end = text.indexOf("\n---\n", 3);
  if (end < 0) return bad("its front matter is not closed");
  if (end === 3) return bad("its front matter is empty");
  if (BLANK.test(text.slice(end + 5))) return bad("its body is empty");
  const fields = new Map<string, string>();
  for (const line of text.slice(4, end).split("\n")) {
    const match = /^([a-z]+): ([^\n]+)$/u.exec(line);
    if (!match) return bad("a front matter line is malformed");
    const [, key, value] = match;
    if (!KNOWN.has(key)) return bad(`unknown field "${key}"`);
    if (fields.has(key)) return bad(`duplicate field "${key}"`);
    const parsed = field(key, value);
    if (parsed === undefined) return bad(`field "${key}" is invalid`);
    fields.set(key, parsed);
  }
  const absent = REQUIRED.find(key => !fields.has(key));
  if (absent) return bad(`field "${absent}" is missing`);
  const to = fields.get("to");
  return { fields: { branch: fields.get("branch")!, from: fields.get("from")!, ...(to === undefined ? {} : { to }), created: fields.get("created")! } };
}
