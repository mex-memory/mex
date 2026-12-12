import { isUtf8 } from "node:buffer";
import { applyEdits, createScanner, getNodeValue, parseTree, printParseErrorCode, SyntaxKind, type Edit, type Node, type ParseError } from "jsonc-parser";

export class SettingsSyntaxError extends Error {
  constructor(readonly line: number, detail: string) { super(detail); }
}

export function settingsDocument(bytes: Buffer): { text: string; root: Node; value: unknown } {
  if (!isUtf8(bytes)) {
    let start = 0;
    for (let line = 1; start < bytes.length; line++) {
      const index = bytes.indexOf(0x0a, start);
      const stop = index < 0 ? bytes.length : index;
      if (!isUtf8(bytes.subarray(start, stop))) throw new SettingsSyntaxError(line, "Settings must be UTF-8.");
      start = stop + 1;
    }
  }
  const text = bytes.toString("utf8");
  // Replace the BOM only for parsing so offsets still refer to the original.
  const errors: ParseError[] = [];
  const root = parseTree(text.replace(/^\uFEFF/, " "), errors, { allowTrailingComma: true });
  const invalid = (offset: number, detail: string) => {
    throw new SettingsSyntaxError(text.slice(0, offset).split(/\r\n|\n|\r/u).length, detail);
  };
  if (errors[0]) invalid(errors[0].offset, printParseErrorCode(errors[0].error));
  if (!root) throw new SettingsSyntaxError(1, "Expected a settings object.");
  const validate = (node: Node, depth: number): void => {
    if (depth > 64) invalid(node.offset, "Settings are nested too deeply.");
    if (node.type === "object") {
      const keys = new Set<string>();
      for (const property of node.children ?? []) {
        const key = property.children![0].value as string;
        if (keys.has(key)) invalid(property.offset, "Duplicate settings key.");
        keys.add(key);
      }
    }
    for (const child of node.children ?? []) validate(child, depth + 1);
  };
  validate(root, 0);
  return { text, root, value: getNodeValue(root) };
}

const end = (node: Node) => node.offset + node.length;
const key = (property: Node): string => property.children![0].value as string;

/** Apply the semantic delta to the original tokens. Unchanged entries and trivia keep their bytes. */
export function editSettingsDocument(bytes: Buffer | null, desired: Record<string, unknown>): Buffer {
  if (bytes === null) return Buffer.from(JSON.stringify(desired, null, 2) + "\n");
  const { text, root } = settingsDocument(bytes);
  const edits: Edit[] = [];
  const eol = text.match(/\r\n|\n|\r/u)?.[0] ?? "\n";
  const indent = text.match(/(?:\r\n|\n|\r)([ \t]+)"/u)?.[1] ?? "  ";
  const scanner = createScanner(text, true);
  const comma = (child: Node) => {
    scanner.setPosition(end(child));
    return scanner.scan() === SyntaxKind.CommaToken ? scanner.getTokenOffset() : undefined;
  };
  const erase = (node: Node) => {
    // A person may have annotated an owned entry. Leave its comments behind.
    const content = text.slice(node.offset, end(node));
    const tokens = createScanner(content);
    const comments: string[] = [];
    for (let token = tokens.scan(); token !== SyntaxKind.EOF; token = tokens.scan()) {
      if (token === SyntaxKind.LineCommentTrivia) comments.push(tokens.getTokenValue() + eol);
      if (token === SyntaxKind.BlockCommentTrivia) comments.push(tokens.getTokenValue());
    }
    edits.push({ offset: node.offset, length: node.length, content: comments.join(" ") });
  };

  function rewrite(node: Node, original: unknown, next: unknown, depth: number): void {
    const children = node.children ?? [];
    const multiline = /[\r\n]/u.test(text.slice(node.offset, end(node)));
    const inner = indent.repeat(depth + 1);
    const render = (value: unknown) => multiline
      ? JSON.stringify(value, null, indent).replace(/\n/gu, eol + inner)
      : JSON.stringify(value);
    const keep = new Set<number>();
    const add: string[] = [];
    if (node.type === "object" && next && typeof next === "object" && !Array.isArray(next)) {
      const before = original as Record<string, unknown>;
      const after = next as Record<string, unknown>;
      const existing = new Set<string>();
      children.forEach((property, index) => {
        const name = key(property);
        existing.add(name);
        if (!Object.hasOwn(after, name)) return;
        keep.add(index);
        rewrite(property.children![1], before[name], after[name], depth + 1);
      });
      for (const name of Object.keys(after)) {
        if (!existing.has(name)) add.push(JSON.stringify(name) + ": " + render(after[name]));
      }
    } else if (node.type === "array" && Array.isArray(next) && Array.isArray(original)) {
      // Hook edits retain the order of surviving entries and append additions.
      // Anchor on unchanged entries before pairing edits to mixed matcher groups.
      const indices = new Map<string, { positions: number[]; cursor: number }>();
      original.forEach((item, index) => {
        const identity = JSON.stringify(item);
        const queue = indices.get(identity) ?? { positions: [], cursor: 0 };
        queue.positions.push(index);
        indices.set(identity, queue);
      });
      let old = 0;
      let wanted = 0;
      const pair = (oldEnd: number, wantedEnd: number) => {
        while (old < oldEnd && wanted < wantedEnd) {
          keep.add(old);
          rewrite(children[old], original[old], next[wanted], depth + 1);
          old++;
          wanted++;
        }
        if (wanted === wantedEnd) return;
        const entries = next.slice(wanted, wantedEnd).map(render);
        wanted = wantedEnd;
        if (oldEnd === children.length) add.push(...entries);
        else {
          const separator = multiline ? eol + inner : " ";
          edits.push({ offset: children[oldEnd].offset, length: 0, content: entries.join("," + separator) + "," + separator });
        }
      };
      next.forEach((item, index) => {
        const queue = indices.get(JSON.stringify(item));
        if (!queue) return;
        while ((queue.positions[queue.cursor] ?? Infinity) < old) queue.cursor++;
        const match = queue.positions[queue.cursor];
        if (match === undefined) return;
        pair(match, index);
        keep.add(match);
        old = match + 1;
        wanted = index + 1;
      });
      pair(children.length, next.length);
    } else {
      if (original !== next) edits.push({ offset: node.offset, length: node.length, content: JSON.stringify(next) });
      return;
    }

    const last = [...keep].at(-1);
    const trailing = children.length > 0 && comma(children.at(-1)!) !== undefined;
    children.forEach((child, index) => {
      if (!keep.has(index)) erase(child);
      const offset = comma(child);
      if (offset !== undefined && (!keep.has(index) || (index === last && !trailing && add.length === 0))) {
        edits.push({ offset, length: 1, content: "" });
      }
    });
    if (add.length === 0) return;
    const prefix = multiline ? eol + inner : children.length ? " " : "";
    const insert = (offset: number, content: string) => edits.push({ offset, length: 0, content });
    const close = end(node) - 1;
    const beforeClose = close - (text.slice(node.offset, close).match(/[ \t\r\n]*$/u)?.[0].length ?? 0);
    if (last !== undefined && comma(children[last]) === undefined) insert(end(children[last]), ",");
    insert(beforeClose, prefix + add.join("," + prefix) + (trailing ? "," : ""));
  }

  rewrite(root, getNodeValue(root), desired, 0);
  const next = applyEdits(text, edits);
  const result = Buffer.from(next);
  settingsDocument(result); // A malformed edit must never reach the settings file.
  return next === text ? bytes : result;
}
