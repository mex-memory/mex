import type { DriftIssue, ScaffoldFrontmatter } from "../../types.js";
import { groundingShape } from "../../markdown.js";

const FIX = "Review both sets of links and keep one entry per node under `mex.grounds_to`.";

/**
 * Report a file that keeps groundings both at the root and under `mex:` (#226).
 *
 * Both are read — the grounding checker sees their union — so this is not a
 * missed grounding, only a second store that the next write will fold into
 * the first. That is why it is info. A node the two keys ground differently is
 * a warning: the checker uses the `mex.grounds_to` entry, and the root one is
 * an authored claim nobody is checking until a person picks one.
 *
 * Needs no graph. The shape is a fact about the Markdown, so it is reported on
 * a fresh clone and in CI exactly as it is with an index.
 *
 * A file-level Wiki entity owns both stores. That finding stays visible, names
 * the entity, and asks for a manual review. It does not tell a person or an
 * agent to consolidate or delete protected metadata.
 */
export function checkGroundingShape(frontmatter: ScaffoldFrontmatter | null, source: string): DriftIssue[] {
  const shape = groundingShape(frontmatter);
  if (!shape.mixed) return [];
  const entity = fileLevelEntity(frontmatter);
  if (shape.conflicts.length > 0) {
    const nodes = [...new Set(shape.conflicts.map((entry) => entry.node))].join(", ");
    return [withEntity({
      code: "GROUNDING_MIXED_SHAPE",
      severity: "warning",
      file: source,
      line: null,
      message: entity === undefined
        ? `Root \`grounds_to\` and \`mex.grounds_to\` ground the same node differently: ${nodes}. ` +
          "The `mex.grounds_to` entry is checked; keep the right one and delete the other."
        : `Root \`grounds_to\` and \`mex.grounds_to\` ground the same node differently: ${nodes}. ` +
          "The `mex.grounds_to` entry is checked. Review the conflict by file and entity id; leave Wiki entity metadata untouched.",
    }, entity)];
  }
  return [withEntity({
    code: "GROUNDING_MIXED_SHAPE",
    severity: "info",
    file: source,
    line: null,
    message: entity === undefined
      ? `Groundings are split between a root \`grounds_to\` and \`mex.grounds_to\`; both are checked. ${FIX}`
      : "Groundings are split between a root `grounds_to` and `mex.grounds_to`; both belong to the file-level entity. " +
        "Review the split by file and entity id; leave Wiki entity metadata untouched.",
  }, entity)];
}

/** File-level Wiki identity from the frontmatter `mex` map, when the map has an id. */
function fileLevelEntity(frontmatter: ScaffoldFrontmatter | null): { id: string; title: string } | undefined {
  const mex = frontmatter?.["mex"];
  if (mex === null || typeof mex !== "object" || Array.isArray(mex)) return undefined;
  const record = mex as Record<string, unknown>;
  if (typeof record["id"] !== "string" || record["id"].length === 0) return undefined;
  const title = typeof record["title"] === "string" && record["title"].length > 0
    ? record["title"]
    : typeof frontmatter?.name === "string" && frontmatter.name.length > 0
      ? frontmatter.name
      : record["id"];
  return { id: record["id"], title };
}

function withEntity(issue: DriftIssue, entity: { id: string; title: string } | undefined): DriftIssue {
  if (entity === undefined) return issue;
  return {
    ...issue,
    message: `${issue.message}; entity: ${entity.id} "${entity.title}"`,
    entity,
  };
}
