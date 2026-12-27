import { join } from "node:path";
import type { IndexReader } from "../file-index/read.js";
import { disposeTree, parse } from "../graph/extraction/grammars.js";
import { readBoundedTextFile } from "../knowledge/files.js";
import { safePath } from "./harvest/evidence.js";
import { isProductionPath } from "./production-path.js";

export type Structure =
  | { kind: "setting"; key: string; value: boolean | Record<string, never> | never[] }
  | { kind: "parameter"; name: string; type?: string; first?: boolean; subjects: string[] };

const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]+/gu) ?? []);

/** Only exact paths. A sample cannot establish completeness across an arbitrary glob.
 * Require agreement between the original citation and the claim. Do not turn a
 * prose value into a stored observation. The native recorder must see it too. */
export function structure(text: string, quote: string | undefined, scope: readonly string[]) {
  if (!quote || !scope.length || scope.length > 8 || scope.some(path => !safePath(path) || /[*?\[\]{}]/u.test(path))) return;
  const config = scope.filter(path => /\.(?:ya?ml|json)$/iu.test(path));
  if (config.length && /\b(?:top[- ]level|root(?:[- ]level)?|workflow[- ]level)\b/iu.test(text)) {
    const setting = /\x60([a-zA-Z][\w-]{1,62}):\s*(true|false|\{\}|\[\])\x60/gu;
    const keys = [...text.matchAll(setting)];
    if (keys.length !== 1 || ![...quote.matchAll(setting)].some(m => m[1] === keys[0]![1] && m[2] === keys[0]![2])) return;
    const key = keys[0]![1]!;
    if (/password|secret|token|credential/iu.test(key)) return;
    const hint: Structure = { kind: "setting", key, value: JSON.parse(keys[0]![2]!) };
    return { hint, files: config };
  }
  const files = scope.filter(path => path.endsWith(".py") && isProductionPath(path));
  if (!files.length || !/\b(?:parameter|argument|keyword|option|opt-in|signature|pass(?:ing)?)s?\b/iu.test(text + " " + quote)) return;
  const mentions = [...quote.matchAll(/\x60([a-zA-Z_]\w{1,63})(?::\s*([A-Z]\w{2,63}))?\x60/gu)];
  const matches = mentions.filter(([, name, type]) => type
    ? new RegExp("\\b" + type + "\\b", "u").test(text)
    : name!.includes("_") && new RegExp("\\b" + name + "\\b", "u").test(text));
  if (matches.length !== 1) return;
  const [, name, type] = matches[0]!;
  const cited = words(quote);
  const subjects = [...words(text)].filter(w => w.length > 3 && w !== type?.toLowerCase() && cited.has(w)
    && !/^(?:first|last|self|class|argument|method|parameter|type|default|value|with|from|when|that|this|pass|function|after|before|return)$/u.test(w));
  const hint: Structure = { kind: "parameter", name: name!, type, first: /\bfirst (?:argument|parameter)\b/iu.test(text + " " + quote), subjects };
  return { hint, files };
}

/** A parameter can occur in a string, forwarding call, or a different method.
 * Require an actual signature and a unique indexed declaration at that line.
 * Repeated typed signatures need a co-cited method family to narrow them. */
export function parameterTargets(index: IndexReader, files: readonly string[], hint: Extract<Structure, { kind: "parameter" }>) {
  const found: { file: string; symbol: string }[] = [];
  for (const file of files) {
    const outline = index.outline(file);
    if (!("symbols" in outline) || outline.dropped) return [];
    const source = readBoundedTextFile(join(index.root, file), 512 << 10);
    if (!source) return [];
    const tree = parse(source, "python");
    if (!tree) return [];
    try {
      if (tree.rootNode.hasError) return [];
      for (const node of tree.rootNode.descendantsOfType("function_definition")) {
        const name = node.childForFieldName("name")?.text;
        const args = node.childForFieldName("parameters")?.namedChildren;
        if (!name || !args) continue;
        const position = args.findIndex(p => {
          const field = p.childForFieldName("name") ?? (p.type === "typed_parameter" ? p.namedChildren[0] : p);
          return field?.type === "identifier" && field.text === hint.name
            && (!hint.type || p.childForFieldName("type")?.text === hint.type);
        });
        if (position < 0 || (hint.first && position !== (/^(self|cls)$/u.test(args[0]?.text ?? "") ? 1 : 0))) continue;
        if (hint.type && !name.split("_").some(part => hint.subjects.includes(part))) continue;
        const start = node.startPosition.row + 1;
        const owners = outline.symbols.filter(s => s.name === name && s.start <= start && s.end >= start);
        if (owners.length !== 1 || owners[0]!.kind === "test") return [];
        const parts = [name];
        for (let parent = owners[0]!.parent; parent !== undefined; parent = outline.symbols[parent]?.parent) {
          if (parts.length >= 12 || !outline.symbols[parent]) return [];
          parts.unshift(outline.symbols[parent]!.name);
        }
        const symbol = parts.join(".");
        if (!/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/u.test(symbol)
          || found.some(t => t.file === file && t.symbol === symbol)) return [];
        found.push({ file, symbol });
      }
    } finally { disposeTree(tree); }
  }
  return found.length <= (hint.type ? 4 : 1) ? found : [];
}
