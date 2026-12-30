/**
 * The Wiki's reading of a scaffold document for grounding baseline capture.
 *
 * Capture lives in `src/graph/runtime.ts`, and the graph never imports the
 * Wiki; setup, sync and the CLI pass this reader in instead.
 */
import YAML from "yaml";
import type { BlockEntityGrounding, GroundingDocumentReader } from "../../graph/grounding-failures.js";
import { bindComments, resolveBodyExtents, type Binding } from "../markdown/bind.js";
import { parseDocument } from "../markdown/parse.js";
import { createPositionMap } from "../markdown/positions.js";

/** A YAML mapping. Scalars, sequences and null are not entity metadata. */
type YamlMap = Record<string, unknown>;

/** Block `<!-- mex:entity -->` YAML as this reader consumes it. */
interface BlockEntityYaml {
  id?: unknown;
  title?: unknown;
  grounds_to?: unknown;
  groundsTo?: unknown;
}

/** File-level frontmatter YAML as this reader consumes it. */
interface FrontmatterYaml {
  mex?: unknown;
  grounds_to?: unknown;
}

/** The file-level `mex` map. */
interface FileMexYaml {
  id?: unknown;
  title?: unknown;
  grounds_to?: unknown;
}

/** One `grounds_to` / `groundsTo` list entry. */
interface GroundingEntryYaml {
  node?: unknown;
  fingerprint?: unknown;
  bodyHash?: unknown;
  codeHash?: unknown;
}

function isYamlMap(value: unknown): value is YamlMap {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseYaml(text: string): unknown {
  return YAML.parse(text);
}

function yamlList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asBlockEntityYaml(value: unknown): BlockEntityYaml | null {
  if (!isYamlMap(value)) return null;
  return {
    id: value.id,
    title: value.title,
    grounds_to: value.grounds_to,
    groundsTo: value.groundsTo,
  };
}

function asFrontmatterYaml(value: unknown): FrontmatterYaml | null {
  if (!isYamlMap(value)) return null;
  return {
    mex: value.mex,
    grounds_to: value.grounds_to,
  };
}

function asFileMexYaml(value: unknown): FileMexYaml | null {
  if (!isYamlMap(value)) return null;
  return {
    id: value.id,
    title: value.title,
    grounds_to: value.grounds_to,
  };
}

function asGroundingEntryYaml(value: unknown): GroundingEntryYaml | null {
  if (!isYamlMap(value)) return null;
  return {
    node: value.node,
    fingerprint: value.fingerprint,
    bodyHash: value.bodyHash,
    codeHash: value.codeHash,
  };
}

function groundingEntries(metadata: BlockEntityYaml | null): unknown[] {
  if (metadata === null) return [];
  return [...yamlList(metadata.grounds_to), ...yamlList(metadata.groundsTo)];
}

/**
 * Groundings held by block-level Wiki entities (`<!-- mex:entity ... -->`).
 *
 * Read from the comment YAML directly so a node-only entry is still visible:
 * the Wiki codec requires a fingerprint and would drop the whole entity,
 * which hid those groundings from verification. File-level entities keep
 * theirs in the frontmatter, which `extractGroundings` already covers. A
 * block the Wiki cannot parse yields nothing here: validation owns malformed
 * blocks.
 */
export function entityBlockGroundings(content: string): BlockEntityGrounding[] {
  try {
    const parsed = parseDocument(content);
    const found: BlockEntityGrounding[] = [];
    for (const block of parsed.htmlBlocks) {
      if (!block.isEntityMarker) continue;
      let raw: unknown = null;
      try { raw = parseYaml(block.yamlText); } catch { continue; }
      const metadata = asBlockEntityYaml(raw);
      if (metadata === null || typeof metadata.id !== "string" || metadata.id.length === 0) continue;
      for (const entry of groundingEntries(metadata)) {
        const record = asGroundingEntryYaml(entry);
        if (record === null) continue;
        if (typeof record.node !== "string" || record.node.length === 0) continue;
        found.push({
          entity: metadata.id,
          grounding: {
            node: record.node,
            fingerprint: typeof record.fingerprint === "string" ? record.fingerprint : "",
            ...(typeof record.bodyHash === "string" ? { bodyHash: record.bodyHash } : {}),
            ...(typeof record.codeHash === "string" ? { codeHash: record.codeHash } : {}),
          },
        });
      }
    }
    return found;
  } catch { return []; }
}

interface EntityBody {
  id: string;
  title: string;
  bodyStart: number;
  bodyEnd: number;
}

function yamlTitle(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "";
}

/** File-level and block entity bodies, without requiring a valid fingerprint. */
function entityBodies(content: string): EntityBody[] {
  const document = parseDocument(content);
  const bindings: Array<Binding & { id: string; title: string }> = [];
  if (document.frontmatter !== null) {
    let raw: unknown = null;
    try { raw = parseYaml(document.frontmatter.text); } catch { raw = null; }
    const mex = asFileMexYaml(asFrontmatterYaml(raw)?.mex);
    if (mex !== null && typeof mex.id === "string" && mex.id.length > 0) {
      const heading = document.headings.find((candidate) => candidate.start >= document.frontmatter!.end);
      const bindable = heading !== undefined
        && /^[ \t\r\n]*$/.test(content.slice(document.frontmatter.end, heading.start));
      bindings.push({
        kind: "frontmatter",
        metadataStart: document.frontmatter.start,
        metadataEnd: document.frontmatter.end,
        heading: bindable ? heading! : null,
        yamlText: "",
        bodyStart: bindable ? heading!.end : document.frontmatter.end,
        bodyEnd: content.length,
        id: mex.id,
        title: (bindable ? heading!.title : "") || yamlTitle(mex.title) || mex.id,
      });
    }
  }
  for (const block of bindComments(content, document).bindings) {
    let id: string | null = null;
    let title = "";
    try {
      const metadata = asBlockEntityYaml(parseYaml(block.yamlText));
      if (typeof metadata?.id === "string" && metadata.id.length > 0) id = metadata.id;
      title = yamlTitle(metadata?.title);
    } catch { /* validation owns malformed blocks */ }
    if (id === null) continue;
    bindings.push({ ...block, id, title: block.heading?.title || title || id });
  }
  const metadataStarts = document.htmlBlocks.filter((block) => block.isEntityMarker).map((block) => block.start);
  resolveBodyExtents(content, document, bindings, metadataStarts);
  return bindings.map((binding) => ({
    id: binding.id,
    title: binding.title,
    bodyStart: binding.bodyStart,
    bodyEnd: binding.bodyEnd,
  }));
}

/** One parsed entity body, reused for occurrence ownership and display titles. */
interface EntityIndex {
  bodies: EntityBody[];
  fileStart: (start: number) => number;
}

function readEntityIndex(content: string): EntityIndex {
  return {
    bodies: entityBodies(content),
    fileStart: createPositionMap(content).at,
  };
}

function ownerBody(index: EntityIndex, start: number): EntityBody | undefined {
  const fileStart = index.fileStart(start);
  return index.bodies.find((body) => fileStart >= body.bodyStart && fileStart < body.bodyEnd);
}

function titleOf(bodies: readonly EntityBody[], id: string): string {
  return bodies.find((body) => body.id === id)?.title ?? id;
}

/**
 * Occurrence owner and title of the Wiki entity that contains an inline
 * anchor. Parses entity bodies once per document; later lookups reuse that
 * list. `start` is the offset `findMexAnchors` reports.
 */
export function groundingAnchorOwner(content: string): (start: number) => { id: string; title: string } | null {
  try {
    const index = readEntityIndex(content);
    const titles = new Map<string, string>();
    for (const body of index.bodies) {
      if (!titles.has(body.id)) titles.set(body.id, body.title);
    }
    return (start) => {
      const body = ownerBody(index, start);
      if (body === undefined) return null;
      return { id: body.id, title: titles.get(body.id) ?? body.id };
    };
  } catch {
    return () => null;
  }
}

/**
 * Which Wiki entity owns the inline anchor that starts at `start`.
 *
 * `start` is the offset `findMexAnchors` reports: a remark index into the text
 * after a leading BOM has been stripped. Body ranges from `parseDocument` are
 * file offsets, so the BOM shift is applied here through `createPositionMap`
 * rather than at each caller. Occurrence, not node id: a root entry and a
 * block entity may share a node, and only the occurrence inside the entity
 * body is protected.
 */
export function groundingAnchorEntities(content: string): (start: number) => string | null {
  const ownerAt = groundingAnchorOwner(content);
  return (start) => ownerAt(start)?.id ?? null;
}

/** Title of a Wiki entity already located by {@link groundingAnchorEntities}. */
export function groundingEntityTitle(content: string, id: string): string {
  try {
    return titleOf(entityBodies(content), id);
  } catch {
    return id;
  }
}

/** Parse entity ownership once per document; reference failures remain exact and bounded. */
export function groundingFailureEntities(content: string): (node: string) => string | null {
  const parsed = parseDocument(content);
  let rootId: string | null = null;
  const owners = new Map<string, string | null>();
  try {
    const root = parsed.frontmatter ? asFrontmatterYaml(parseYaml(parsed.frontmatter.text)) : null;
    const mex = asFileMexYaml(root?.mex);
    if (typeof mex?.id === "string") rootId = mex.id;
    for (const entry of [...yamlList(root?.grounds_to), ...yamlList(mex?.grounds_to)]) {
      const record = asGroundingEntryYaml(entry);
      if (typeof record?.node === "string") owners.set(record.node, rootId);
    }
    const blocks = parsed.htmlBlocks.filter(block => block.isEntityMarker).map(block => {
      let id: string | null = null;
      let grounds: unknown[] = [];
      try {
        const metadata = asBlockEntityYaml(parseYaml(block.yamlText));
        if (typeof metadata?.id === "string") id = metadata.id;
        grounds = groundingEntries(metadata);
      } catch { /* validation owns malformed blocks */ }
      return { end: block.end, id, grounds };
    });
    for (const block of blocks) {
      for (const entry of block.grounds) {
        const record = asGroundingEntryYaml(entry);
        const node = record?.node;
        if (typeof node === "string" && !owners.has(node)) owners.set(node, block.id);
      }
    }
    for (const link of parsed.links) {
      if (!owners.has(link.nodeId)) owners.set(link.nodeId, blocks.filter(block => block.end <= link.start).at(-1)?.id ?? rootId);
    }
  } catch { /* validation owns malformed metadata */ }
  return node => owners.get(node) ?? rootId;
}

const wikiGroundingDocumentReaderImpl = {
  blockGroundings: entityBlockGroundings,
  failureEntities: groundingFailureEntities,
  anchorEntity: groundingAnchorEntities,
  entityTitle: groundingEntityTitle,
};

export const wikiGroundingDocumentReader: GroundingDocumentReader = wikiGroundingDocumentReaderImpl;
