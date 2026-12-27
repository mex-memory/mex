import { readFileSync } from "node:fs";
import { visit } from "unist-util-visit";
import {
  parseMarkdown,
  getHeadingAtLine,
  getTextContent,
  isNegatedSection,
  isNegatedText,
} from "../markdown.js";
import type { Claim } from "../types.js";
import { dependencyEcosystem, headingDependencyEcosystem } from "./dependency-ecosystem.js";
import type { Root, Code, Content, InlineCode, ListItem, Strong, Text } from "mdast";

const KNOWN_EXTENSIONS = /\.(ts|js|tsx|jsx|py|go|rs|rb|java|json|yaml|yml|toml|md|css|scss|html|vue|svelte|sh)$/;
const COMMAND_PREFIXES = /^(?:cd\s+[^&\n]+&&\s*)?(npm|yarn|pnpm|bun|make|cargo|python|pip|go|node|npx|tsx|nx)\s/;
const DEPENDENCY_SECTION_PATTERNS = /key\s*libraries|core\s*technologies|dependencies|stack|tech/i;
/** Paths with angle brackets or square brackets are template placeholders, not real paths */
const TEMPLATE_PLACEHOLDER = /[<>\[\]{}]/;

/** HTTP methods that indicate an API route, not a file path */
const HTTP_METHOD_PREFIX = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\//;

/** IP addresses and CIDR ranges are network values, not filesystem paths. */
const IP_OR_CIDR = /^(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?$/;

/** Inline file extension references like `.yaml` describe a type, not a file. */
const EXTENSION_ONLY = /^\.[A-Za-z0-9]+$/;
const COMPOUND_SUFFIX = /^\.(?:d\.ts|test\.(?:ts|tsx|js|jsx))$/;

/** Common shell commands that can contain path-like arguments. */
const SHELL_COMMAND_PREFIX = /^(?:sudo\s+)?(?:ls|cd|cat|grep|find|kubectl|helm|docker|git)\s+/;

/**
 * Dotted config keys or annotations can contain slashes but are not paths:
 * `argocd.argoproj.io/sync-wave`, `k8s.io/api`. The dotted segment must start
 * with a real character -- anchoring it any looser also matches a hidden
 * directory (`.github/CODEOWNERS`, `.mex/ROUTER.md`), which would drop the
 * scaffold's own paths out of the check entirely.
 */
const DOTTED_KEY_WITH_SLASH = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+\/[A-Za-z0-9_.-]+$/;

/**
 * An installable package name: optional scope, then name characters only.
 * Prose that happens to be bold -- a description, or connective punctuation
 * left behind when inline code is stripped out -- does not match.
 */
const PACKAGE_NAME = /^@?[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/**
 * A lowerCamelCase word (`safeOutboundRequest`) is a code identifier: registry
 * package names are lowercase, and display names (`React`, `NestJS`) start upper.
 */
const CODE_IDENTIFIER = /^[a-z][a-z0-9]*[A-Z]/;

/** A dotted member reference such as `src/auth/login.validateToken`. */
const DOTTED_CODE_SYMBOL = /(?:^|\/)(?:[A-Za-z_$][A-Za-z0-9_$]*\.)+[a-z][A-Za-z0-9_$]*[A-Z][A-Za-z0-9_$]*$/;

/** Things that look like paths but are actually code snippets, URL routes, or other non-path content */
function isNotAPath(value: string): boolean {
  // URL routes: /voice/incoming, /api/users — start with / but have no file extension
  if (value.startsWith("/") && !KNOWN_EXTENSIONS.test(value)) return true;

  // HTTP method + route: GET /api/bookmarks, POST /users/:id
  if (HTTP_METHOD_PREFIX.test(value)) return true;

  // IP addresses and CIDR ranges: 192.168.5.0/24, 10.0.0.0/8
  if (IP_OR_CIDR.test(value)) return true;

  // File extensions: .yaml, .yml
  if (EXTENSION_ONLY.test(value) || COMPOUND_SUFFIX.test(value)) return true;

  // Shell commands with path-like arguments: sudo ls /var/lib/kubelet
  if (SHELL_COMMAND_PREFIX.test(value)) return true;

  // Annotation/config keys with slash-separated namespaces: argocd.argoproj.io/sync-wave
  if (DOTTED_KEY_WITH_SLASH.test(value)) return true;

  // Dotted member references name a symbol, not a source file with an extension.
  if (DOTTED_CODE_SYMBOL.test(value)) return true;

  // Code snippets: contains =, (), ;, or other code-like characters
  if (/[=();,]/.test(value)) return true;

  // Alternation shorthand: `tests/grounding|traversal|edges|store.test.ts`
  // names several files at once, so it is not one path.
  if (value.includes("|")) return true;

  // Quoted strings or attribute assignments: gather.action="...", foo="bar"
  if (/["']/.test(value)) return true;

  // Elided paths: `/api/api/...` in a troubleshooting note names a shape, not
  // a file.
  if (value.includes("..")) return true;

  // Home-relative runtime locations: ~/.claude/projects, ~/.config/app.toml.
  // Real at runtime, absent from the repository, and never a project file.
  if (value.startsWith("~")) return true;

  // Globs anywhere, not just leading: .mex/graph.db*, *_client.py. A pattern
  // describes a set of files rather than claiming one exists.
  if (/[*?]/.test(value)) return true;

  // Anything with whitespace is a command or a sentence, not a path:
  // `nodemon src/index.ts` names a runner and its argument.
  if (/\s/.test(value)) return true;

  return false;
}

/** Extract all claims from a markdown file */
export function extractClaims(filePath: string, source: string): Claim[] {
  let content: string;
  try {
    content = readFileSync(filePath, "utf-8");
  } catch {
    return [];
  }

  const tree = parseMarkdown(content);
  const claims: Claim[] = [];

  // Retain explicit parent-heading evidence through neutral subsections.
  // A mixed heading clears inherited evidence; a sibling pops its subtree.
  const ecosystems = new WeakMap<Strong, NonNullable<Claim["ecosystem"]>>();
  const headings: Array<{ depth: number; ecosystem: Claim["ecosystem"] }> = [];
  visit(tree, (node, _index, parent) => {
    if (node.type === "heading" && parent === tree) {
      while (headings.length && headings[headings.length - 1].depth >= node.depth) headings.pop();
      const explicit = headingDependencyEcosystem(getTextContent(node));
      const ecosystem = explicit === undefined ? headings[headings.length - 1]?.ecosystem : explicit ?? undefined;
      headings.push({ depth: node.depth, ecosystem });
    } else if (node.type === "strong") {
      const ecosystem = headings[headings.length - 1]?.ecosystem;
      if (ecosystem) ecosystems.set(node, ecosystem);
    }
  });

  // Negation is not always heading-scoped: a bullet that records a deletion
  // sits under an ordinary heading. Nor is a raw line the right unit, because
  // markdown wraps prose freely and the word and the reference it governs
  // routinely land on different lines. The sentence is the unit that actually
  // governs: a paragraph describing an unrelated removal elsewhere must not
  // silence every path it happens to mention.
  const negatedByContext = collectNegatedReferences(tree);
  const examplesByContext = collectContextualExamples(tree);

  // A stack doc declares a dependency as `- **name** — description`, so only
  // bold that opens a list item is a declaration. Collected up front because
  // both the inline-code pass and the bold pass need to know which nodes are
  // package names rather than paths or emphasis.
  const declarationStrong = new Set<Strong>();
  const declaredPackage = new Set<InlineCode>();
  visit(tree, "listItem", (item: ListItem) => {
    const firstBlock = item.children[0];
    if (!firstBlock || firstBlock.type !== "paragraph") return;
    const lead = firstBlock.children[0];
    if (!lead || lead.type !== "strong") return;

    const heading = getHeadingAtLine(tree, lead.position?.start.line ?? 0);
    if (!heading || !DEPENDENCY_SECTION_PATTERNS.test(heading)) return;

    declarationStrong.add(lead);
    for (const child of lead.children) {
      if (child.type === "inlineCode") declaredPackage.add(child);
    }
  });


  // Extract from inline code
  visit(tree, "inlineCode", (node: InlineCode) => {
    const line = node.position?.start.line ?? 0;
    const heading = getHeadingAtLine(tree, line);
    const negated = isNegatedSection(heading) || negatedByContext.has(node);

    // A package named inside a dependency entry is not a file. `youtubei.js`
    // ends in a known extension, so without this it was reported as a
    // missing path on every scaffold that documents its packages.
    if (declaredPackage.has(node)) return;

    // Path claims: contains / or ends in known extension
    if (node.value.includes("/") || KNOWN_EXTENSIONS.test(node.value)) {
      // Skip commands, template placeholders, and non-path content
      if (!COMMAND_PREFIXES.test(node.value) && !TEMPLATE_PLACEHOLDER.test(node.value) && !isNotAPath(node.value) && !examplesByContext.has(node)) {
        claims.push({
          kind: "path",
          value: node.value,
          source,
          line,
          section: heading,
          negated,
        });
      }
    }

    // Command claims
    if (COMMAND_PREFIXES.test(node.value)) {
      claims.push({
        kind: "command",
        value: node.value,
        source,
        line,
        section: heading,
        negated,
      });
    }
  });

  // Extract from code blocks
  visit(tree, "code", (node: Code) => {
    const line = node.position?.start.line ?? 0;
    const heading = getHeadingAtLine(tree, line);
    const negated = isNegatedSection(heading);

    // Each line of the code block could be a command
    for (const codeLine of node.value.split("\n")) {
      const trimmed = codeLine.trim();
      if (COMMAND_PREFIXES.test(trimmed)) {
        claims.push({
          kind: "command",
          value: trimmed,
          source,
          line,
          section: heading,
          negated,
        });
      }
    }
  });

  // Extract dependencies from **BoldName** patterns in relevant sections
  visit(tree, "strong", (node: Strong) => {
    const line = node.position?.start.line ?? 0;
    const heading = getHeadingAtLine(tree, line);
    const negated = isNegatedSection(heading);

    if (!heading || !DEPENDENCY_SECTION_PATTERNS.test(heading)) return;

    // Only bold that opens a list item declares a dependency. Bold used
    // mid-sentence is emphasis on a term -- `the **service-role** key` -- and
    // reading it as a package name invented a claim the manifest can never
    // satisfy.
    if (!declarationStrong.has(node)) return;

    const evidence = (value: string) => {
      const ecosystem = dependencyEcosystem({ value, section: heading, ecosystem: ecosystems.get(node) });
      return ecosystem ? { ecosystem } : {};
    };

    // When the entry names its packages in code, those are the dependency:
    // `**Radix UI + \`class-variance-authority\`**` is one package, not a
    // package called "Radix UI + ". Reading the surrounding prose instead
    // produced claims made of connective punctuation.
    const coded = node.children.filter(
      (child): child is InlineCode => child.type === "inlineCode"
    );
    if (coded.length > 0) {
      for (const child of coded) {
        // `bun test` in a dependency entry names a tool's command. A package
        // name never contains whitespace.
        if (/\s/.test(child.value)) continue;
        if (CODE_IDENTIFIER.test(child.value)) continue;
        // A mixed-case identifier embedded in a descriptive label names a
        // class (for example a validation pipe), rather than a package. A
        // code-leading label remains an explicit package declaration.
        if (node.children[0] !== child && /^[A-Z][a-z0-9]+[A-Z]/.test(child.value)) continue;
        claims.push({
          kind: "dependency",
          value: child.value,
          source,
          line,
          section: heading,
          negated,
          ...evidence(child.value),
        });
      }
      return;
    }

    const text = getStrongText(node);
    if (!text) return;

    // Check for version pattern: "React 18" or "Node v20"
    const versionMatch = text.match(/^(.+?)\s+[v^~>=<]*(\d[\d.]*\S*)$/);
    const name = versionMatch ? versionMatch[1].trim() : text;

    // A description is not a claim. "Supabase (Postgres + Auth)" and
    // "Express 4.21 on Node" describe a choice in prose; nothing installable
    // carries that name, so checking it against a manifest only ever produces
    // a warning the author cannot act on.
    if (!PACKAGE_NAME.test(name)) return;

    claims.push({
      kind: "dependency",
      value: name,
      source,
      line,
      section: heading,
      negated,
      ...evidence(name),
    });
    if (versionMatch) {
      claims.push({
        kind: "version",
        value: text,
        source,
        line,
        section: heading,
        negated,
        ...evidence(name),
      });
    }
  });

  return claims;
}

/** A member expression beside its receiver's siblings is code, not a file; dotted filenames alone remain claims. */
function collectContextualExamples(tree: Root): Set<InlineCode> {
  const examples = new Set<InlineCode>();
  visit(tree, "paragraph", (paragraph) => {
    const codes: InlineCode[] = [];
    visit(paragraph, "inlineCode", (node: InlineCode) => { codes.push(node); });
    const prose = paragraph.children.map((node) => "value" in node ? node.value : "").join(" ");
    for (const node of codes) {
      const member = /^([a-zA-Z_$][\w$]*)\.([a-zA-Z_$][\w$]*)$/.exec(node.value);
      if (member && codes.some((other) => other !== node && (
        // A sibling member with no known file extension identifies a receiver.
        (/\b(?:methods?|response)\b/i.test(prose) && other.value.startsWith(`${member[1]}.`)
          && /^[\w$]+\.[\w$]+$/.test(other.value) && !KNOWN_EXTENSIONS.test(other.value))
        || other.value.endsWith(`#${member[2]}()`)
      ))) examples.add(node);
    }
  });
  return examples;
}

/**
 * Inline-code nodes whose own sentence describes them as deleted or absent.
 *
 * The paragraph text is rebuilt in reading order while recording where each
 * reference sits inside it, so a cue can be attributed to the sentence that
 * contains it. A sentence ends at `.`, `!` or `?` followed by whitespace,
 * which leaves version numbers such as `0.8.1` intact and keeps a colon inside
 * its sentence -- "Deleted orphaned files: `check_commands.js`" is one clause.
 */
function collectNegatedReferences(tree: Root): Set<InlineCode> {
  const negated = new Set<InlineCode>();

  visit(tree, "paragraph", (paragraph) => {
    let text = "";
    const positions: Array<{ node: InlineCode; at: number }> = [];

    const walk = (node: Content): void => {
      if (node.type === "inlineCode") {
        positions.push({ node, at: text.length });
        text += node.value;
        return;
      }
      if ("value" in node && typeof node.value === "string") {
        text += node.value;
        return;
      }
      if ("children" in node) (node.children as Content[]).forEach(walk);
    };
    (paragraph.children as Content[]).forEach(walk);
    if (positions.length === 0) return;

    const spans: Array<[number, number]> = [];
    let start = 0;
    const boundary = /[.!?](?=\s|$)/g;
    let match: RegExpExecArray | null;
    while ((match = boundary.exec(text)) !== null) {
      spans.push([start, match.index + 1]);
      start = match.index + 1;
    }
    spans.push([start, text.length]);

    for (const { node, at } of positions) {
      const span = spans.find(([from, to]) => at >= from && at < to);
      const sentence = span ? text.slice(span[0], span[1]) : text;
      if (isNegatedText(sentence)) negated.add(node);
    }
  });

  return negated;
}

function getStrongText(node: Strong): string | null {
  const text = node.children
    .filter((c): c is Text => c.type === "text")
    .map((c) => c.value)
    .join("")
    .trim();
  return text.length > 0 ? text : null;
}
