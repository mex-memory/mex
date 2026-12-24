import { KNOWLEDGE_LIMITS } from "../knowledge/contract.js";
import { object, Stopped, type ForgeClient } from "./forge.js";
import { repository, type Repository } from "./source.js";

const LOOKUP_LIMIT = 10;
type RepositoryClient = Pick<ForgeClient, "repo" | "anonymous" | "get">;
type Resolution = string | null;
type Lookup = (slug: string) => Promise<Resolution>;

/** Use the repository itself. Source access intentionally returns the upstream for forks. */
export async function githubRepositoryName(client: RepositoryClient, slug: string): Promise<Resolution> {
  if (client.anonymous || client.repo.host !== "github.com") return null;
  const page = await client.get(`/repos/${slug}`, true, true);
  const name = object(page?.value)?.full_name;
  return typeof name === "string" && repository("github.com", name)?.slug === name ? name : null;
}

export function repositoryNameLookup(lookup: Lookup, saved: ReadonlyArray<[string, Resolution]> = [],
  save?: (rows: Array<[string, Resolution]>) => void) {
  const cache = new Map(saved);
  return async (slug: string): Promise<Resolution | undefined> => {
    const key = slug.toLowerCase();
    if (cache.has(key)) return cache.get(key);
    if (cache.size >= LOOKUP_LIMIT) return undefined;
    // Reserve before the request so a crash cannot spend the same lookup again.
    // A cancel is not a result: the run continues, and this name can still be resolved.
    cache.set(key, null);
    save?.([...cache]);
    try {
      const result = await lookup(slug);
      if (result !== null) {
        cache.set(key, result);
        save?.([...cache]);
      }
      return result;
    } catch (error) {
      if (!(error instanceof Stopped)) return null;
      cache.delete(key);
      try { save?.([...cache]); } catch { /* The run is already stopping. */ }
      throw error;
    }
  };
}

// Read a whole URL first so a foreign host or a nested path cannot look like a bare slug.
const MENTION = /(?<![\p{L}\p{N}_.@+\\-])(?:[a-z][a-z0-9+.-]*:\/\/|git@)[^\s`<>"'()[\]{}]+|(?<![\p{L}\p{N}_.:/@%+\\-])[a-z0-9_][a-z0-9_.-]*\/[a-z0-9_][a-z0-9_.-]*(?![\p{L}\p{N}_./@%+\\-])/giu;
const GITHUB_URL = /^(https:\/\/github\.com\/|git@github\.com:)([a-z0-9_][a-z0-9_.-]*\/[a-z0-9_][a-z0-9_.-]*)(?=[/?#]|$)/iu;
const CODE_NAME = /`([a-z0-9_][a-z0-9_.-]*)`/giu;

interface Mention { start: number; end: number; slug: string; prefix: string; suffix: string; }

function mentions(text: string, owner: string, isPath?: (path: string) => boolean): Mention[] {
  const found: Mention[] = [];
  for (const match of text.matchAll(MENTION)) {
    const token = match[0].replace(/[.,;:!?]+$/u, "");
    const url = GITHUB_URL.exec(token);
    const bare = !url && !token.includes(":") && !token.startsWith("git@");
    if (!url && !bare) continue;
    const prefix = url?.[1] ?? "";
    const path = url?.[2] ?? token;
    if (prefix.toLowerCase().startsWith("git@") && token.length !== prefix.length + path.length) continue;
    const slug = repository("github.com", path)?.slug;
    if (!slug || slug.split("/")[0].toLowerCase() !== owner) continue;
    if (bare && isPath?.(path)) continue;
    const suffix = path.slice(slug.length) + token.slice(prefix.length + path.length);
    found.push({ start: match.index, end: match.index + token.length, slug, prefix, suffix });
  }
  return found;
}

function annotatedLabel(label: string | undefined, renamed: readonly string[]): string {
  const oldName = renamed[0]!;
  const detail = `Repository name updated from ${oldName}.`;
  // Keep the producer's label intact when the longer note would take its space.
  const note = renamed.length === 1 && detail.length + (label ? label.length + 2 : 0) <= 80
    ? detail : "Repository name updated.";
  if (!label) return note;
  const shortened = label.slice(0, 80 - note.length - 2);
  const clipped = (shortened.match(/`/gu)?.length ?? 0) % 2 ? shortened.slice(0, shortened.lastIndexOf("`")) : shortened;
  // A clip can land on "word .". Drop that space so the note is its own sentence.
  const prefix = clipped.trimEnd().replace(/[.]+$/u, "").trimEnd();
  return prefix ? prefix + ". " + note : note;
}

type ShownRule = { label?: string; oneLine?: string; text: string };

/** Rewrite only the fields delivered as rule text. Quotes, checks and links to evidence stay verbatim. */
export async function rewriteRepositoryNames<T extends ShownRule>(proposal: T, current: Repository, lookup?: ReturnType<typeof repositoryNameLookup>,
  isPath?: (path: string) => boolean) {
  const known = new Set<string>();
  const candidates = new Map<string, Resolution | undefined>();
  if (current.host !== "github.com") return { proposal, known, candidates };
  const currentKey = current.slug.toLowerCase();
  const [owner, name] = currentKey.split("/");
  const fields = ["label", "oneLine", "text"] as const;
  const rows = fields.map(field => ({ field, text: proposal[field] ?? "", spans: mentions(proposal[field] ?? "", owner, isPath) }));
  const seen = new Set<string>();
  const renamed = new Map<string, string>();
  for (const { spans } of rows) for (const { slug } of spans) {
    const key = slug.toLowerCase();
    if (key === currentKey || seen.has(key)) continue;
    seen.add(key);
    const resolved = lookup ? await lookup(slug) : null;
    candidates.set(slug, resolved);
    if (resolved?.toLowerCase() === currentKey) renamed.set(key, slug);
  }

  const changes: Partial<ShownRule> = {};
  const updatedNames = new Set<string>();
  for (const { field, text, spans } of rows) {
    const replacements: Array<{ start: number; end: number; value: string }> = [];
    for (const { start, end, slug, prefix, suffix } of spans) {
      const key = slug.toLowerCase();
      if (key === currentKey) {
        if (!suffix || suffix === ".git") known.add(text.slice(start, end));
      } else if (renamed.has(key)) {
        const value = prefix + current.slug + suffix;
        replacements.push({ start, end, value });
        updatedNames.add(value);
      }
    }
    for (const match of text.matchAll(CODE_NAME)) {
      const bare = match[1].toLowerCase();
      if (bare === name || !renamed.has(owner + "/" + bare)) continue;
      const value = current.slug.split("/")[1]!;
      replacements.push({ start: match.index + 1, end: match.index + match[0].length - 1, value });
      updatedNames.add(value);
    }
    if (!replacements.length) continue;
    let updated = "", end = 0;
    for (const replacement of replacements.sort((a, b) => a.start - b.start)) {
      updated += text.slice(end, replacement.start) + replacement.value;
      end = replacement.end;
    }
    changes[field] = updated + text.slice(end);
  }
  // A longer slug must not turn a valid entry into an oversized one or leave it with two names.
  if (!renamed.size || (changes.oneLine?.length ?? 0) > KNOWLEDGE_LIMITS.oneLineCharacters
    || (changes.text?.length ?? 0) > KNOWLEDGE_LIMITS.textCharacters) return { proposal, known, candidates };
  for (const name of updatedNames) known.add(name);
  return { proposal: { ...proposal, ...changes, label: annotatedLabel(changes.label ?? proposal.label, [...renamed.values()]) },
    known, candidates };
}
