import type { PinnedTree } from "./git.js";
import type { RecentFinding, RecentSource } from "./recent-decisions.js";

// A review can document an objection even when the proposed alternative
// never landed. Resolution and an outdated diff are not proof of acceptance.
function objectionOnly(item: RecentFinding): boolean {
  if (item.support !== 1 || !item.citations.every(({ source: s }) =>
    s.kind === "merged" && s.where === "thread" && !s.actedOn)) return false;
  const texts = new Set(item.citations.map(c => c.source.text));
  const concern = /\b(?:but (?:it |they |we )?(?:shouldn['’]t|should not|ought not)|(?:might|may|could) (?:be )?break(?:ing)?)\b/iu;
  const settled = /\b(?:we (?:decided|agreed|chose)|fixed|addressed|implemented|landed|resolved)\b/iu;
  return [...texts].every(text => concern.test(text) && !settled.test(text))
    && [...texts].some(text => /\bbut (?:it |they |we )?should(?:n['’]t| not)\b/iu.test(text));
}

function exampleOnly(item: RecentFinding): boolean {
  const first = item.citations[0]?.source;
  if (!first?.node || first.where !== "thread" || !item.citations.every(c => c.source.node === first.node)) return false;
  // Two excerpts from the same example correction are still one example.
  return /\b(?:this|the) (?:example|sample|snippet) (?:does(?: not|n['’]t) work|is (?:wrong|incorrect|broken))\b/iu.test(first.text)
    && /`{3}[\s\S]+`{3}/u.test(first.text) && !/\b(?:example|sample|snippet)\b/iu.test(item.for_agent);
}

const pastReversal = /\b(?:reverted|rolled back|undid)\b/iu;
function qualify(item: RecentFinding): RecentFinding {
  const sources = item.citations.map(c => c.source.text);
  // A request to revert supports an instruction but cannot date a reversal.
  const why = pastReversal.test(item.why) && !sources.some(text => pastReversal.test(text)) ? "" : item.why;
  const preference = sources.every(text => /\b(?:I (?:think|prefer)|I['’]d prefer|in my opinion)\b/iu.test(text)
    && /\b(?:better|prefer)\b/iu.test(text));
  return { ...item, why, headline: preference ? "Review preference" : item.headline };
}

// A review can use the public API spelling for a storage field. Reject a
// conflicting instruction rather than inventing a translation between layers.
function claimedFields(source: RecentSource, claim: string): string[] {
  if (source.where !== "thread" || source.kind !== "merged" || !source.path) return [];
  const fields = /\b([a-z][a-zA-Z0-9]{1,79})\b[`"']?\s+(?:field|property|column|key)\b/gu;
  return [...source.text.matchAll(fields)].map(m => m[1]!).filter(name =>
    /[A-Z]/u.test(name) && new RegExp("\\b" + name + "\\b", "u").test(claim));
}

export async function groundedRecent(findings: readonly RecentFinding[], tree: Pick<PinnedTree, "has" | "readMany">) {
  const kept: RecentFinding[] = [];
  for (const item of findings) {
    if (exampleOnly(item) || objectionOnly(item)) continue;
    const fields = item.citations.flatMap(({ source }) => claimedFields(source, item.for_agent)
      .map(name => ({ name, path: source.path! }))).filter(({ path }) => tree.has(path));
    if (fields.length) {
      const paths = [...new Set(fields.map(f => f.path))];
      const blobs = await tree.readMany(paths);
      if (fields.some(({ path, name }) => {
        const text = blobs[paths.indexOf(path)];
        if (text === undefined) return true;
        const member = (key: string) => new RegExp("^[ \\t]*[\"']?" + key + "[\"']?\\??[ \\t]*:", "mu").test(text);
        return member("_" + name) && !member(name);
      })) continue;
    }
    kept.push(qualify(item));
  }
  return kept;
}
