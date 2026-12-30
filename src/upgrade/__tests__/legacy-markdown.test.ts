import { describe, expect, it } from "vitest";
import { parseWikiMarkdown } from "../../wiki/markdown/contract.js";
import { matchesAnyGlob } from "../../wiki/index/discover.js";

const file = { id: "mx_01ARZ3NDEKTSV4RRFFQ69G5FAV", type: "decision", status: "promoted" };
const section = { ...file, id: "mx_01ARZ3NDEKTSV4RRFFQ69G5FAW" };
const marker = "<!-- mex:entity\n" + JSON.stringify(section) + "\n-->\n";
const frontmatter = (root: object) => "---\n" + JSON.stringify(root) + "\n---\n";
const parse = (text: string) => parseWikiMarkdown({ path: "context/api.md", text });

describe("0.8 Markdown compatibility", () => {
  it("keeps nested prose and conflict markers inside the body until the next metadata block", () => {
    const body = "One.\n## Details\n<<<<<<< HEAD\nUnresolved\n=======\nOther\n>>>>>>> branch\n";
    const input = frontmatter({ mex: file }) + "# API\n" + body + marker + "Section\n-------\nTwo.\n## Outside\n";
    const result = parse(input);
    expect(result.diagnostics.map(({ code, severity }) => ({ code, severity }))).toEqual([]);
    expect(result.entities.map(item => [item.metadataKind, item.entity.title, item.entity.body]))
      .toEqual([["frontmatter", "API", body], ["comment", "Section", "Two.\n"]]);
  });

  it("does not guess which of two competing comments to import", () => {
    const parsed = parse(marker + marker + "## Section\nBody.\n" + marker);
    expect(parsed.entities).toEqual([]);
    expect(parsed.diagnostics.map(({ code, severity }) => ({ code, severity }))).toEqual([
      { code: "UNBOUND_ENTITY_METADATA", severity: "error" },
      { code: "DUPLICATE_ENTITY_METADATA", severity: "error" },
    ]);
  });

  it("normalizes read-only team IDs and preserves evidence without validating it online", () => {
    const member = "member_" + section.id.slice(3);
    const sources = [{ type: "manual", note: "Authored note" }, { type: "commit", ref: "abc1234" }];
    const relations = [{ type: "related_to", target: member.toUpperCase() }];
    const parsed = parse(frontmatter({ mex: { ...file, id: file.id.toLowerCase(), relations, sources } }) + "# API\nContent.\n");
    expect(parsed.entities[0].entity).toMatchObject({
      id: file.id, revision: 1, relations: [{ type: "related_to", target: member }], sources,
    });
  });

  it.each([
    { revision: null }, { summary: "" }, { id: "mx_8" + file.id.slice(4) }, { provenance: {} },
    { sources: [{ type: "manual" }] }, { sources: [{ type: "file", ref: "../outside" }] },
    { relations: [{ type: "related_to", target: "unknown" }] }, { grounds_to: null },
  ])("reports malformed metadata without including its contents (%j)", fields => {
    const result = parse(frontmatter({ mex: { ...file, ...fields } }) + "# API\nPrivate prose.\n");
    expect(result.entities).toEqual([]);
    expect(result.diagnostics.map(({ code, severity }) => ({ code, severity }))).toEqual([{ code: "WIKI_PARSE_ERROR", severity: "error" }]);
  });

  it("keeps conflicting root evidence visible and deduplicates additions by node", () => {
    const own = { node: "function:12345678", fingerprint: "mh:2:01234567", bodyHash: "old" };
    const other = { node: "class:abcdefab", fingerprint: "mh2:64:Original_CASE" };
    const roots = [{ ...own, bodyHash: "different" }, other, other];
    const parsed = parse(frontmatter({ mex: { ...file, grounds_to: [own] }, grounds_to: roots }) + "# API\nClaim.\n");
    expect(parsed.entities[0].entity.groundsTo).toEqual([own, other]);
    expect(parsed.legacy.groundsTo).toEqual(roots);
    expect(parsed.diagnostics.map(({ code, severity }) => ({ code, severity }))).toEqual([{ code: "GROUNDING_MIXED_SHAPE", severity: "warning" }]);
  });

  it("matches exclusions from the root or a subdirectory and treats punctuation literally", () => {
    const patterns = ["**/private/**", "context/[draft]-?.md"];
    expect(matchesAnyGlob("private/note.md", patterns)).toBe(true);
    expect(matchesAnyGlob("nested/private/note.md", patterns)).toBe(true);
    expect(matchesAnyGlob("context/[draft]-1.md", patterns)).toBe(true);
    expect(matchesAnyGlob("context/d-1.md", patterns)).toBe(false);
    expect(matchesAnyGlob("context/[draft]-11.md", patterns)).toBe(false);
  });
});
