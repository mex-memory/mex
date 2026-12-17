/**
 * Required files a team already states in config, with no model.
 * A changeset config and a pull request checklist become procedure entries.
 * Stop reads their `when` type `file`. Anything that does not name a path is skipped.
 */
import type { Proposal, ProposedCheck } from "../../knowledge/gate.js";
import { record, RepoFiles, strings } from "../recipes/source.js";

const CHANGESET_CONFIG = ".changeset/config.json";
const CHANGESET_GLOB = ".changeset/*.md";
const TEMPLATE_FILE = /^pull_request_template(?:\.(?:md|txt|rst))?$/iu;
const TEMPLATE_DIR = /^pull_request_template$/iu;
const TEMPLATE_ROOTS = ["", ".github", "docs"];
const MIGRATION_DIRS = ["migrations", "db/migrate", "db/migrations", "internal/migrations", "internal/db/migrations", "schema/migrations"];
const CHANGELOG_FILES = ["CHANGELOG.md", "CHANGELOG.rst", "CHANGELOG", "CHANGES.md", "CHANGES.rst", "HISTORY.md", "docs/CHANGELOG.md"];
const TOUCH = /\b(?:update|add|include|change|document|write|create|amend|touch)\b/iu;
const DOCS_ASK = /\b(?:update|add|change|touch|include|write|amend)\b[^.!\n]{0,80}\b(?:the\s+)?(?:docs|documentation)\b/iu;
const CHANGELOG_ASK = /^(?:please\s+)?(?:update|amend|edit|change|add an entry to)\s+(?:the\s+)?change\s*log[.!]?$/iu;
const CHANGELOG_EDIT = /^(?:please\s+)?change\b|\b(?:update[ds]?|add(?:ed)?|edit(?:ed)?|amend(?:ed)?|write|create[ds]?)\b/iu;
const QUALIFIED = /\b(?:if|when|unless|except|optional(?:ly)?|or|not|never|don['’]t|skip|instead)\b|\?/iu;
const DOWN_ASK = /\bdown\b/iu;
const MIGRATION_WORD = /\b(?:migrations?|\.sql)\b/iu;
const DOC_EXT = /\.(?:md|mdx|rst|adoc|txt)$/iu;
const SCRIPT_EXT = /\.(?:sh|bash|ps1|exe|cmd|bat|mjs|cjs|js|ts|py|rb|go|php)$/iu;
const CHECKBOX = /^\s*(?:[-*+]|\d{1,3}[.)])\s+\[[ xX]\]\s+(\S.*)$/u;
const FENCE = /^\s*(?:```|~~~)/u;
const TEMPLATE_CAP = 8;

export interface FollowPackage { path: string; name: string; kind: string }

const code = (text: string) => `\`${text}\``;
const procedure = (fields: Omit<Proposal, "producer" | "model">): Proposal => ({ producer: "code-facts", model: "none", ...fields });
const shortLabel = (text: string, fallback: string) => text.length <= 80 ? text : fallback;

/** Changeset and pull-request follow-ups for one checkout. Empty when neither source is present. */
export function followUpProposals(checkout: string, packages: readonly FollowPackage[]): Proposal[] {
  const files = new RepoFiles(checkout);
  const out: Proposal[] = [];
  const changeset = changesetProposal(files, packages);
  if (changeset) out.push(changeset);
  for (const proposal of templateProposals(files)) {
    if (out.length >= 1 + TEMPLATE_CAP) break;
    out.push(proposal);
  }
  return out;
}

function changesetProposal(files: RepoFiles, packages: readonly FollowPackage[]): Proposal | undefined {
  if (!files.isFile(CHANGESET_CONFIG) || !files.json(CHANGESET_CONFIG)) return;
  const config = files.json(CHANGESET_CONFIG)!;
  const ignore = new Set(strings(config.ignore));
  const skipPrivatePackages = privateUnversioned(config.privatePackages);
  const kept = packages.filter(pkg => pkg.kind === "node" && pkg.name !== "" && !ignore.has(pkg.name) && !(skipPrivatePackages && isPrivatePackage(files, pkg.path)));
  const nested = kept.filter(pkg => pkg.path !== "");
  const scopes = unique((nested.length ? nested : kept).map(packageScope).filter((scope): scope is string => !!scope)).slice(0, 32);
  if (!scopes.length) return;
  const text = `Changes under the packages need a changeset. Add one matching ${code(CHANGESET_GLOB)} in the same turn.`;
  return procedure({
    key: "follow\nchangeset", kind: "procedure",
    anchors: { scope: scopes, when: [{ type: "file", match: "literal", pattern: CHANGESET_GLOB }] },
    text, oneLine: "This repo adds a changeset for changes there",
    label: shortLabel("from .changeset/config.json", "from a changeset config"),
    source: { type: "config", ref: CHANGESET_CONFIG },
    checks: [{ kind: "source", role: "complete", target: { file: CHANGESET_CONFIG } }],
  });
}

function privateUnversioned(value: unknown): boolean {
  if (value === false) return true;
  const body = record(value);
  return !!body && body.version === false;
}

function isPrivatePackage(files: RepoFiles, path: string): boolean {
  const manifest = files.json(path ? `${path}/package.json` : "package.json");
  return manifest?.private === true;
}

function packageScope(pkg: FollowPackage): string | undefined {
  const path = pkg.path.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (path.split("/").some(part => part === "." || part === "..")) return;
  return path === "" ? "**" : `${path}/**`;
}

function templateProposals(files: RepoFiles): Proposal[] {
  const out: Proposal[] = [];
  const seen = new Set<string>();
  for (const path of templateFiles(files)) {
    const body = files.read(path);
    if (body === undefined) continue;
    for (const item of checklistItems(body)) {
      if (out.length >= TEMPLATE_CAP) return out;
      const visible = item.replace(/<!--[\s\S]*?-->/gu, " ");
      for (const mapped of mappedPaths(files, visible)) {
        const key = `${mapped.pattern}\n${mapped.scope.join("\n")}`;
        if (seen.has(key)) continue;
        const quote = quoteCheck(path, body, item);
        if (!quote) continue;
        seen.add(key);
        const text = `The pull request template says to update ${code(mapped.pattern)} in the same turn (${code(path)}).`;
        out.push(procedure({
          key: `follow\n${path}\n${mapped.pattern}`, kind: "procedure",
          anchors: { scope: mapped.scope, when: [{ type: "file", match: "literal", pattern: mapped.pattern }] },
          text, oneLine: followTitle(mapped.pattern),
          label: shortLabel(`from ${path}`, "from a pull request template"),
          source: { type: "docs", ref: path },
          checks: [quote],
        }));
        if (out.length >= TEMPLATE_CAP) return out;
      }
    }
  }
  return out;
}

function templateFiles(files: RepoFiles): string[] {
  const out: string[] = [];
  for (const dir of TEMPLATE_ROOTS) {
    for (const name of files.filesIn(dir)) {
      if (TEMPLATE_FILE.test(name)) out.push(dir ? `${dir}/${name}` : name);
    }
    for (const name of files.directoriesIn(dir)) {
      if (!TEMPLATE_DIR.test(name)) continue;
      const sub = dir ? `${dir}/${name}` : name;
      for (const file of files.filesIn(sub)) {
        if (/\.(?:md|txt|rst)$/iu.test(file)) out.push(`${sub}/${file}`);
      }
    }
  }
  return out.slice(0, 8);
}

function checklistItems(body: string): string[] {
  const items: string[] = [];
  let fence = false;
  let comment = false;
  for (const line of body.replace(/\r\n/gu, "\n").split("\n")) {
    if (FENCE.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    let rest = line;
    if (comment) {
      const end = rest.indexOf("-->");
      if (end < 0) continue;
      comment = false;
      rest = rest.slice(end + 3);
    }
    const start = rest.indexOf("<!--");
    if (start >= 0 && rest.indexOf("-->", start + 4) < 0) {
      comment = true;
      rest = rest.slice(0, start);
    }
    const match = CHECKBOX.exec(rest);
    if (!match) continue;
    const item = match[1]!.trim();
    if (item.length > 0 && item.length <= 500) items.push(item);
    if (items.length >= 40) break;
  }
  return items;
}

interface Mapped { pattern: string; scope: string[] }

function mappedPaths(files: RepoFiles, item: string): Mapped[] {
  const out: Mapped[] = [];
  const add = (pattern: string, scope = followScope(pattern)) => {
    if (!out.some(kept => kept.pattern === pattern)) out.push({ pattern, scope });
  };
  for (const token of pathTokens(item)) {
    const path = explicitPath(item, token);
    if (!path) continue;
    // A reference, negative instruction or alternative is not a mandatory
    // edit. Do not remap a declined docs/CHANGELOG.md to the entire docs tree.
    if (isChangelog(path) && (!CHANGELOG_EDIT.test(item) || QUALIFIED.test(item) || usesFragments(files))) return [];
    add(path);
  }
  // A named path already says which file. The vaguer reading of the same line would add a second rule.
  if (!out.some(item => isChangelog(item.pattern))) {
    const changelog = vagueChangelog(files, item);
    if (changelog) add(changelog);
  }
  if (!out.some(item => isDocsPath(item.pattern))) {
    const docs = vagueDocs(files, item);
    if (docs) add(docs);
  }
  if (!out.some(item => isDownMigration(item.pattern))) {
    const down = vagueDown(files, item);
    if (down) add(down.pattern, down.scope);
  }
  return out;
}

function pathTokens(item: string): string[] {
  const out: string[] = [];
  for (const match of item.matchAll(/`([^`\n]+)`/gu)) out.push(match[1]!.trim());
  const bare = item.replace(/`[^`\n]*`/gu, " ");
  for (const match of bare.matchAll(/(?:^|[\s(["'])((?:[\w.@*-]+\/)+[\w.@*{}\[\]?-]+|[\w.@*-]+\.[\w.]+)/gu)) out.push(match[1]!);
  return out;
}

function explicitPath(item: string, token: string): string | undefined {
  const path = cleanFollowPath(token.replace(/\.$/u, ""));
  if (!path) return;
  if (isChangelog(path) || isDocsPath(path) || isDownMigration(path) || DOC_EXT.test(path)) return path;
  if (TOUCH.test(item) && !SCRIPT_EXT.test(path)) return path;
  return;
}

export function cleanFollowPath(raw: string): string | undefined {
  const path = raw.trim().replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (!path || path.length > 300 || path.startsWith("/") || /[\s\0:]/u.test(path)) return;
  const parts = path.split("/");
  if (parts.some(part => part === "" || part === "." || part === ".." || part === "node_modules" || part === ".git" || part === ".mex")) return;
  if (parts[0]?.includes("*")) return;
  if (!parts.every(part => /^[\w@.*{}?-]+$/u.test(part))) return;
  if (!path.includes("/") && !path.includes(".") && !/[*?{]/u.test(path)) return;
  return path;
}

function isChangelog(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return /^(?:changelog|changes|history)(?:\.(?:md|rst|txt))?$/iu.test(name);
}

function isDocsPath(path: string): boolean {
  return /^(?:docs|documentation)(?:\/|$)/iu.test(path);
}

function isDownMigration(path: string): boolean {
  return /\.down\.sql$/iu.test(path) || /_down\.sql$/iu.test(path);
}

function followScope(pattern: string): string[] {
  if (/\.down\.sql$/iu.test(pattern)) return [pattern.replace(/\.down\.sql$/iu, ".up.sql")];
  if (/_down\.sql$/iu.test(pattern)) return [pattern.replace(/_down\.sql$/iu, "_up.sql")];
  return ["**"];
}

function followTitle(pattern: string): string {
  if (isChangelog(pattern)) return "This pull request must update the changelog";
  if (isDocsPath(pattern)) return "This pull request must update the docs";
  if (isDownMigration(pattern)) return "This pull request must add the down migration";
  const title = `This pull request must update ${pattern}`;
  return title.length <= 200 ? title : `${title.slice(0, 197)}...`;
}

// A fragment workflow can explicitly forbid editing the compiled log. Its
// per-package destination and exemptions cannot be inferred from a checkbox.
function usesFragments(files: RepoFiles): boolean {
  return files.isDirectory(".changelog") || files.isDirectory("changelog.d") || files.isFile("towncrier.toml")
    || /^[ \t]*\[tool\.towncrier(?:\.|\])/mu.test(files.read("pyproject.toml") ?? "");
}

function vagueChangelog(files: RepoFiles, item: string): string | undefined {
  if (!CHANGELOG_ASK.test(item.trim()) || usesFragments(files)) return;
  const found = CHANGELOG_FILES.filter(path => files.isFile(path));
  return found.length === 1 ? found[0] : undefined;
}

function vagueDocs(files: RepoFiles, item: string): string | undefined {
  if (!DOCS_ASK.test(item)) return;
  if (files.isDirectory("docs")) return "docs/**";
  if (files.isDirectory("documentation")) return "documentation/**";
  return;
}

function vagueDown(files: RepoFiles, item: string): Mapped | undefined {
  if (!DOWN_ASK.test(item) || !MIGRATION_WORD.test(item)) return;
  const found: Mapped[] = [];
  for (const dir of MIGRATION_DIRS) {
    if (!files.isDirectory(dir)) continue;
    const names = files.filesIn(dir);
    if (names.some(name => name.endsWith(".up.sql")) && names.some(name => name.endsWith(".down.sql"))) {
      found.push({ pattern: `${dir}/*.down.sql`, scope: [`${dir}/*.up.sql`] });
    } else if (names.some(name => name.endsWith("_up.sql")) && names.some(name => name.endsWith("_down.sql"))) {
      found.push({ pattern: `${dir}/*_down.sql`, scope: [`${dir}/*_up.sql`] });
    }
  }
  return found.length === 1 ? found[0] : undefined;
}

function quoteCheck(file: string, body: string, exact: string): ProposedCheck | undefined {
  const text = body.replace(/\r\n/gu, "\n");
  const at = text.indexOf(exact);
  if (at < 0 || exact.length > 4096) return;
  const prefix = text.slice(Math.max(0, at - 80), at).replace(/\s+/gu, " ").trim().slice(-128);
  const suffix = text.slice(at + exact.length, at + exact.length + 80).replace(/\s+/gu, " ").trim().slice(0, 128);
  return { kind: "quote", role: "complete", target: { file, exact, prefix, suffix } };
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}
