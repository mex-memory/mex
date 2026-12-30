import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve, dirname, basename } from "node:path";
import { globSync } from "glob";
import { getGitDiff } from "../git.js";
import type { SyncTarget } from "../types.js";
import type { MexConfig } from "../types.js";
import type { GroundingRuntime } from "../graph/runtime.js";
import { groundingPromptContext } from "../graph/runtime.js";

/** Build a single combined prompt covering all targets */
export async function buildCombinedBrief(
  targets: SyncTarget[],
  projectRoot: string,
  grounding?: { config: MexConfig; runtime: GroundingRuntime },
): Promise<string> {
  const sections: string[] = [];

  for (const target of targets) {
    sections.push(await buildFileSection(target, projectRoot, grounding));
  }

  const groundingInstructions = buildGroundingRepairInstructions(targets);
  const wikiInstructions = buildWikiReviewInstructions(targets);
  return `${briefOpener(targets, true)}

${sections.map((s, i) => `━━━ File ${i + 1}/${sections.length} ━━━\n\n${s}`).join("\n\n")}

${groundingInstructions}
${wikiInstructions}

${briefClose(targets, true)}`;
}

/** Build a targeted prompt for AI to fix a single file */
export async function buildSyncBrief(
  target: SyncTarget,
  projectRoot: string
): Promise<string> {
  const section = await buildFileSection(target, projectRoot);
  const groundingInstructions = buildGroundingRepairInstructions([target]);
  const wikiInstructions = buildWikiReviewInstructions([target]);

  return `${briefOpener([target], false)}

${section}

${groundingInstructions}
${wikiInstructions}

${briefClose([target], false)}`;
}

function isEntityGroundingIssue(issue: SyncTarget["issues"][number]): boolean {
  return issue.entity !== undefined && issue.code.startsWith("GROUNDING_");
}

/** Protected mixed-shape findings are a person review, never an automated consolidation. */
function isProtectedMixedShape(issue: SyncTarget["issues"][number]): boolean {
  return issue.code === "GROUNDING_MIXED_SHAPE" && issue.entity !== undefined;
}

function mixedShapeReviewNote(issue: SyncTarget["issues"][number]): string {
  const owner = issue.entity === undefined
    ? issue.file
    : `${issue.file} ${issue.entity.id} "${issue.entity.title}"`;
  const conflict = issue.severity === "warning"
    ? "The two stores ground a node differently."
    : "Both stores belong to the file-level entity.";
  return `Split grounding stores on ${owner}. ${conflict} Manual review required. Leave Wiki entity metadata, ids, hashes, flags and links untouched.`;
}

function issueBriefLine(issue: SyncTarget["issues"][number]): string {
  if (isProtectedMixedShape(issue)) {
    return `- [${issue.severity}] ${issue.code}: ${mixedShapeReviewNote(issue)}`;
  }
  return `- [${issue.severity}] ${issue.code}: ${issue.message}`;
}

function hasNonEntityRepair(targets: readonly SyncTarget[]): boolean {
  return targets.some((target) => target.issues.some((issue) =>
    !isEntityGroundingIssue(issue) && !isProtectedMixedShape(issue)));
}

function hasEntityReview(targets: readonly SyncTarget[]): boolean {
  return flaggedWikiEntities(targets).length > 0;
}

function briefIntent(targets: readonly SyncTarget[]): "review" | "repair" | "mixed" {
  const review = hasEntityReview(targets);
  const repair = hasNonEntityRepair(targets);
  if (review && repair) return "mixed";
  if (review) return "review";
  return "repair";
}

function briefOpener(targets: readonly SyncTarget[], combined: boolean): string {
  const intent = briefIntent(targets);
  if (intent === "review") {
    return combined
      ? "The following scaffold files have Wiki entity grounding issues that need review."
      : "The following scaffold file has Wiki entity grounding issues that need review:";
  }
  if (intent === "mixed") {
    return combined
      ? "The following scaffold files have ordinary drift issues to repair and Wiki entity grounding issues that need review."
      : "The following scaffold file has ordinary drift issues to repair and Wiki entity grounding issues that need review:";
  }
  return combined
    ? "The following scaffold files have drift issues that need fixing. Fix all of them in one pass."
    : "The following scaffold file has drift issues that need fixing:";
}

function hasOrdinaryPathIssue(targets: readonly SyncTarget[]): boolean {
  return targets.some((target) => target.issues.some((issue) =>
    !isEntityGroundingIssue(issue) && (issue.code === "MISSING_PATH" || issue.claim?.kind === "path")));
}

function briefClose(targets: readonly SyncTarget[], combined: boolean): string {
  const intent = briefIntent(targets);
  if (intent === "review") {
    return "Do not edit these files to clear a Wiki entity warning. Report each reviewed entity by file plus id with explicit evidence.";
  }
  const update = combined
    ? "Update each file to fix its issues. Only change what's necessary — do not rewrite sections that are correct."
    : "Update the file to fix these issues. Only change what's necessary — do not rewrite sections that are correct.";
  const paths = intent === "repair" || hasOrdinaryPathIssue(targets)
    ? (intent === "mixed"
      ? "When a referenced path in an ordinary issue no longer exists, find the correct current path from the filesystem context above and update the reference."
      : "When a referenced path no longer exists, find the correct current path from the filesystem context above and update the reference.")
    : "";
  if (intent === "mixed") {
    return `Repair only issues that do not belong to a Wiki entity. Only change what's necessary — do not rewrite sections that are correct.
Leave Wiki entity metadata, ids, hashes, flags and links untouched. Flag missing and ambiguous entity links for manual review.${paths ? `\n${paths}` : ""}`;
  }
  return paths ? `${update}\n${paths}` : update;
}

function buildGroundingRepairInstructions(targets: SyncTarget[]): string {
  if (!targets.some((target) => target.issues.some((issue) =>
    issue.code.startsWith("GROUNDING_") && issue.entity === undefined && !isProtectedMixedShape(issue)))) return "";
  return `GROUNDING REPAIR — repair the prose and both pointer mechanisms together.
These repair steps apply only to links that name no Wiki entity. Wiki entity links follow WIKI ENTITY REVIEW below.

Use the code graph for implementation context; do not sample source files. Start
with \`mex graph scope "<behavior being repaired>"\`, then use \`mex graph query
where-defined <symbol>\`, who-calls/what-calls, or \`mex impact <symbol|file>\`
to resolve exact behavior and candidates. READ BROAD, GROUND TIGHT: read the
whole useful neighborhood, but ground only functions/methods that embody claims
the repaired prose actually makes. Keep broad files sparse.

- GROUNDING_DRIFT/body change: decide whether the claim changed from the supplied
  old/new body. Repair only affected prose. For a link that names no Wiki
  entity, preserve the existing grounds_to fingerprint and bodyHash until the
  user explicitly accepts that entry in sync's grounding review; completing the
  agent session does not accept it. A link on a Wiki entity follows WIKI ENTITY
  REVIEW below.
- MOVED: sync may have already durably rebound a high-confidence move. Verify the
  grounds_to id and every inline mex:// anchor for that symbol use the new id,
  and retain its previous bodyHash. Identity repair does not establish that the
  documented behavior still agrees with the implementation.
- AMBIGUOUS: adjudicate the surfaced candidate with scope/query/impact. If it is
  the same behavior, update grounds_to and any matching inline anchor to that id;
  otherwise choose the correct graph node or remove the stale grounding/anchor.
  Apply this only to a link that names no Wiki entity.
- GONE: update prose that still describes the deleted symbol. Remove obsolete
  grounds_to entries and inline anchors; if replacement behavior exists, ground
  and anchor the replacement using exact graph facts. Apply this only to a link
  that names no Wiki entity.

Frontmatter entries are \`{ node, fingerprint, bodyHash? }\`. Leave an existing
entry's fingerprint and bodyHash as they are. When you add an entry or change an
entry's node id, write the node id only (drop the old node's fingerprint, keep
its bodyHash): MEX records the fingerprint from the graph when the session ends
and rejects an id the graph does not hold. Never copy or invent a fingerprint.
Never erase a prior bodyHash to make drift disappear. Inline navigation is
exactly \`mex://<nodeId>\`, never with a fingerprint in the URI.
Anchor only load-bearing symbol mentions, without changing their visible text.
Before finishing, re-read each changed file and verify the ids resolve,
no grounding or anchor is duplicated, and unrelated prose remains untouched.`;
}

/** One flagged Wiki entity: its id, title, file, and each flagged link's code and verdict. */
export interface FlaggedEntity {
  id: string;
  title: string;
  file: string;
  links: string[];
}

/** Wiki entities whose links `check` flagged, in first-seen order. Identity is file plus id. */
export function flaggedWikiEntities(targets: readonly SyncTarget[]): FlaggedEntity[] {
  const byFileAndId = new Map<string, FlaggedEntity>();
  for (const target of targets) {
    for (const issue of target.issues) {
      if (issue.entity === undefined || !issue.code.startsWith("GROUNDING_")) continue;
      const key = `${target.file}\0${issue.entity.id}`;
      const entry = byFileAndId.get(key)
        ?? { id: issue.entity.id, title: issue.entity.title, file: target.file, links: [] };
      const verdict = issue.verdict === undefined ? "" : ` (${issue.verdict})`;
      const detail = isProtectedMixedShape(issue) ? mixedShapeReviewNote(issue) : issue.message;
      entry.links.push(`${issue.code}${verdict}: ${detail}`);
      byFileAndId.set(key, entry);
    }
  }
  return [...byFileAndId.values()];
}

/** Preserve legacy evidence for the person reviewing the changed code. */
function buildWikiReviewInstructions(targets: SyncTarget[]): string {
  const flagged = flaggedWikiEntities(targets);
  if (flagged.length === 0) return "";
  const list = flagged
    .map((entity) => `- ${entity.file} ${entity.id} "${entity.title}": ${entity.links.join("; ")}`)
    .join("\n");
  return `
WIKI ENTITY REVIEW — each entity below states facts about code that changed.
Identify each entity by file plus id:

${list}

For each entity, compare its text with the grounded code as recorded ("Old body"
above) and as it is now ("New body", when that body is supplied). Check every
statement, including complete lists, exclusions, defaults, and negative claims.
Check what was added as well as what disappeared: unchanged named tokens do not
prove that a claim remains true. For example, h018 says the complete CORS default
method list is GET, HEAD, PUT, POST, DELETE, PATCH. Adding QUERY falsifies that
claim even though every previously named method is still present. Inspect every
symbol the fact depends on, including constants or helpers outside its one link;
report any missing dependencies to the person reviewing the file.

Report each entity as STILL TRUE, CHANGED or UNSURE with explicit evidence for
that verdict. If evidence is incomplete, choose UNSURE.
For CHANGED, propose the corrected text. Leave legacy entity metadata, ids,
hashes and flags untouched. Flag missing and ambiguous links for manual review.
Do not run retired wiki commands or change a link to clear a warning.
Successful agent execution and renewed hashes are not semantic approval.`;
}

/** Build the content section for a single target (no wrapper instructions) */
async function buildFileSection(
  target: SyncTarget,
  projectRoot: string,
  grounding?: { config: MexConfig; runtime: GroundingRuntime },
): Promise<string> {
  const filePath = resolve(projectRoot, target.file);
  let fileContent: string;
  try {
    fileContent = readFileSync(filePath, "utf-8");
  } catch {
    fileContent = "(file could not be read)";
  }

  const issueList = target.issues
    .map((i) => issueBriefLine(i))
    .join("\n");

  // Get git diff for paths referenced by this file's claims
  const claimedPaths = target.issues
    .filter((i) => i.claim?.kind === "path")
    .map((i) => i.claim!.value);

  let diff = "";
  let diffNote = "";
  if (claimedPaths.length) {
    try { diff = await getGitDiff(claimedPaths, projectRoot); }
    catch (error) {
      // An empty diff would read as "nothing changed". The sentence says the read did not finish.
      diffNote = error instanceof Error && error.message
        ? error.message
        : "Git didn't finish, so MEX didn't read the recent changes. Run this again.";
    }
  } else {
    diff = target.gitDiff ?? "";
  }

  // For MISSING_PATH issues, find what actually exists nearby
  const fileContext = buildFileContext(target, projectRoot);

  let section = `**File:** ${target.file}

**Issues found:**
${issueList}

**Current file content:**
\`\`\`markdown
${fileContent}
\`\`\``;

  if (fileContext) {
    section += `

**Filesystem context (what actually exists):**
${fileContext}`;
  }

  if (diffNote) {
    section += `

**Recent git changes:** ${diffNote}`;
  } else if (diff) {
    section += `

**Recent git changes in referenced paths:**
\`\`\`diff
${diff}
\`\`\``;
  }

  const groundingContext = grounding ? buildGroundingContext(target, grounding.config, grounding.runtime) : "";
  if (groundingContext) section += `\n\n**Grounded node scope (use this exact old/new body):**\n${groundingContext}`;

  return section;
}

function buildGroundingContext(target: SyncTarget, config: MexConfig, runtime: GroundingRuntime): string {
  const rows: string[] = [];
  for (const issue of target.issues) {
    if (!issue.code.startsWith("GROUNDING_")) continue;
    const nodeId = issue.message.match(/(?:changed|exists|moved): ([^;]+)/)?.[1]?.trim();
    const candidateId = issue.message.match(/candidate: ([^;\s]+)/)?.[1];
    if (!nodeId) continue;
    const context = groundingPromptContext(config, target.file, nodeId, runtime, candidateId);
    if (!context) continue;
    rows.push([
      `Node: ${context.nodeId}${context.candidateId ? ` (candidate: ${context.candidateId})` : ""}`,
      "Old body:", "```", context.oldBody, "```",
      "New body:", "```", context.newBody, "```",
    ].join("\n"));
  }
  return rows.join("\n\n");
}

/** For missing path issues, list actual files in the relevant directories */
function buildFileContext(
  target: SyncTarget,
  projectRoot: string
): string | null {
  const missingPaths = target.issues
    .filter((i) => i.code === "MISSING_PATH" && i.claim?.kind === "path")
    .map((i) => i.claim!.value);

  if (missingPaths.length === 0) return null;

  const sections: string[] = [];
  const listedDirs = new Set<string>();

  for (const missing of missingPaths) {
    // Get the directory the missing file was expected in
    const dir = missing.includes("/") ? dirname(missing) : ".";
    const dirKey = dir === "." ? "root" : dir;

    // List the directory contents (skip if already listed)
    if (!listedDirs.has(dirKey)) {
      listedDirs.add(dirKey);

      const absDir = resolve(projectRoot, dir);
      if (existsSync(absDir)) {
        try {
          const files = readdirSync(absDir)
            .filter((f) => !f.startsWith("."))
            .sort();
          if (files.length > 0) {
            sections.push(`\`${dir}/\` contains: ${files.join(", ")}`);
          }
        } catch {
          // skip unreadable dirs
        }
      }
    }

    // Fuzzy search: find files with similar names anywhere in the project
    const name = basename(missing);
    const ext = name.includes(".") ? name.split(".").pop() : null;
    if (ext) {
      const matches = globSync(`**/*.${ext}`, {
        cwd: projectRoot,
        ignore: ["node_modules/**", ".mex/**", "dist/**", ".git/**"],
        maxDepth: 5,
      });

      if (matches.length > 0 && matches.length <= 20) {
        sections.push(
          `All \`.${ext}\` files in project: ${matches.join(", ")}`
        );
        // Only list once per extension
        break;
      }
    }
  }

  return sections.length > 0 ? sections.join("\n") : null;
}
