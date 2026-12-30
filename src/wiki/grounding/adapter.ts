/**
 * The one seam between the wiki and the code graph.
 *
 * Everything the wiki needs to know about code goes through this file.
 * {@link GroundingGraph} is the resolution surface: is this node still there,
 * what does it look like now, and if it is gone, did it move.
 *
 * One file, one import of `src/graph/`, one lint rule pinning it.
 *
 * **Why a single seam rather than importing the engine where it is needed.**
 * P2b learned this the expensive way with AST offsets: `createPositionMap` is
 * the only place a remark position becomes a file offset, because the second
 * place someone writes that conversion is the place the BOM correction is
 * forgotten. The same shape of hazard is here. Resolution has a rule — the
 * canonical reference is in Markdown, the graph's cached baseline is never the
 * oracle — and that rule is enforceable only while there is one door. A second
 * module reaching for `FingerprintStore.getGroundedSource` and comparing its
 * `bodyHash` would be the exact bug, written by someone who had read neither
 * this comment nor the spec.
 *
 * The interface is also what makes {@link resolveGrounding} testable without a
 * real graph, which matters because every row of the resolution table needs a
 * test and three of those rows are reconciliation outcomes that are awkward to
 * provoke in a real repository.
 */

import { serializeFingerprint, deserializeFingerprint, sameFingerprint, sameFingerprintCode } from "../../graph/fingerprint.js";
import { FingerprintStore } from "../../graph/fingerprint-store.js";
import { GraphStore } from "../../graph/db/store.js";
import type { GraphEngine } from "../../graph/engine.js";
import type { Fingerprint, Reconciler, Resolution } from "../../graph/reconcile.js";
import type { SqliteDatabase } from "../../graph/db/sqlite.js";
import type { GroundingBaseline, GroundingSubject } from "../../graph/grounding.js";
import { createGroundingEvidence, type GroundingChangeEvidence } from "../../graph/grounding-evidence.js";
import { asGraphDerived, type GraphDerivedGrounding, type WikiGrounding } from "../model/grounding.js";

/**
 * Whether two serialized fingerprints are the same fingerprint, in either
 * encoding (#233). Offered here so the rest of the wiki compares them through
 * the one door rather than importing the graph's codec itself.
 */
export { sameFingerprint };

/**
 * Whether two serialized fingerprints describe the same code, neighbours set
 * aside — the structural change signal for a grounding with no body hash.
 */
export { sameFingerprintCode };

/** What resolution knows about one code node, as the wiki sees it. */
export interface GroundedNode {
  id: string;
  /** sha256 of the node's body in *this* checkout, right now. */
  bodyHash: string | null;
  /** Repository-relative path, for display when a reviewer asks where. */
  filePath: string;
  startLine: number;
  endLine: number;
}

/**
 * The graph, reduced to what grounding resolution actually asks of it.
 *
 * Deliberately small and deliberately read-only. Nothing here can write to the
 * graph, so no resolution can turn into a re-grounding by accident — which is
 * what would make drift disappear behind a helpful-looking cache update.
 */
export interface GroundingGraph {
  readonly revision?: string;
  /** Apply's exact-byte proof for explicitly named source paths. */
  verifySource?(path: string): void;
  /** A stable parse gap permits direct verified targets, but proves no absence. */
  readonly incompleteReason?: string;
  /** The node under this id, or null when the graph has no such node. */
  getNode(nodeId: string): GroundedNode | null;
  /** The node's serialized fingerprint in this checkout, or null. */
  getFingerprint(nodeId: string): string | null;
  /**
   * Tier-1 miss: try to find where the symbol went, using the fingerprint the
   * entity committed to Markdown.
   *
   * Returns null when the committed fingerprint cannot be decoded, which is a
   * different situation from "we looked and found nothing" and resolves
   * differently.
   */
  reconcile(nodeId: string, committedFingerprint: string, bodyHash?: string): Resolution | null;
  /**
   * The cached baseline for one (subject, node), **for rendering an old-vs-new
   * diff only**.
   *
   * Never treat this disposable row as the accepted change baseline. Current
   * code cannot recreate lost historical source after an index is discarded;
   * only content matching the committed body hash can explain its old side.
   */
  getBaselineSource(subject: GroundingSubject, nodeId: string): GroundingBaseline | null;
  /**
   * What can be said about a body that no longer matches the committed hash.
   * Optional: a graph that cannot read source returns nothing and every
   * changed body stays `changed`.
   */
  explainChange?(grounding: WikiGrounding, nodeId: string): ChangeEvidence | null;
  /**
   * Explicit maintenance may cache a body whose hash matches. Never invoke
   * this from resolution or ordinary reads: it writes checkout-local state.
   */
  rememberBody?(nodeId: string, bodyHash: string): void;
  /**
   * The declarations in one indexed source file, for resolving code a caller
   * names by `file` and `symbol` or `line` (see `code-reference.ts`).
   *
   * Scoped to the one file the caller names, so it answers "what is declared
   * here", never "what code is there at all". Null when the graph does not hold
   * the file, or holds it only through an incomplete parse. Optional: a graph
   * without it refuses such references and still accepts node ids.
   */
  declarationsInFile?(filePath: string): readonly CodeDeclaration[] | null;
}

/** One declaration in a file, as reference resolution sees it. */
export interface CodeDeclaration {
  id: string;
  kind: string;
  name: string;
  /** The graph's qualified name, `::`-separated (`Router::add`). */
  qualifiedName: string;
  signature?: string;
  startLine: number;
  endLine: number;
  /** True when the node has a body hash, which is what a grounding is checked against. */
  hasBody: boolean;
}

/** At most this many declarations are read for one file. */
export const MAX_DECLARATIONS_PER_FILE = 5_000;

/** Evidence about a changed body; see `src/graph/grounding-evidence.ts`. */
export type ChangeEvidence = GroundingChangeEvidence;

/** Build the graph-backed implementation. The only place `src/graph/` is bound in. */
export function createGroundingGraph(
  engine: Pick<GraphEngine, "getNode">,
  /** May take the committed body hash as a tie-breaker, as the graph's reconciler does (#229). */
  reconciler: Reconciler & { reconcile(nodeId: string, baseline: Fingerprint, bodyHash?: string): Resolution },
  db: SqliteDatabase,
  /** Enables {@link GroundingGraph.explainChange}: where source is read from, and where old bodies are kept. */
  source?: { projectRoot: string; bodyCacheDir?: string },
): GroundingGraph {
  const store = new FingerprintStore(db);
  const evidence = source === undefined ? null : createGroundingEvidence({
    projectRoot: source.projectRoot,
    getNode: (nodeId) => engine.getNode(nodeId),
    recallBody: (bodyHash) => store.sourceByBodyHash(bodyHash),
    ...(source.bodyCacheDir === undefined ? {} : { bodyCacheDir: source.bodyCacheDir }),
  });
  return {
    getNode(nodeId) {
      const node = engine.getNode(nodeId);
      return node === null ? null : {
        id: node.id,
        bodyHash: node.bodyHash ?? null,
        filePath: node.filePath,
        startLine: node.startLine,
        endLine: node.endLine,
      };
    },
    getFingerprint(nodeId) {
      const fingerprint = store.get(nodeId);
      return fingerprint === null ? null : serializeFingerprint(fingerprint);
    },
    reconcile(nodeId, committedFingerprint, bodyHash) {
      const decoded = deserializeFingerprint(committedFingerprint);
      return decoded === null ? null : reconciler.reconcile(nodeId, decoded, bodyHash);
    },
    getBaselineSource(subject, nodeId) {
      return store.getBaseline(subject, nodeId);
    },
    explainChange(grounding, nodeId) {
      return evidence === null ? null : evidence.explainChange(grounding, nodeId);
    },
    rememberBody(nodeId, bodyHash) {
      evidence?.rememberBody(nodeId, bodyHash);
    },
    declarationsInFile(filePath) {
      const nodes = new GraphStore(db).getNodesByFile(filePath);
      if (nodes.length === 0) return null;
      return nodes
        .sort((left, right) => left.startLine - right.startLine || right.endLine - left.endLine)
        .slice(0, MAX_DECLARATIONS_PER_FILE)
        .map((node) => ({
          id: node.id,
          kind: node.kind,
          name: node.name,
          qualifiedName: node.qualifiedName,
          ...(node.signature === undefined ? {} : { signature: node.signature }),
          startLine: node.startLine,
          endLine: node.endLine,
          hasBody: node.bodyHash !== undefined && node.bodyHash !== null,
        }));
    },
  };
}

/**
 * Mint a grounding from live graph output — the only way one is ever created.
 *
 * §12.4: an agent may not invent a node id or a fingerprint. The brand on the
 * return type is the type-level half of that (P0/P1 made a parsed grounding
 * un-assignable to it); this function is the runtime half, and it takes the
 * node id rather than a caller-supplied pair so there is nothing to launder.
 * A node the graph does not have yields null, not a plausible-looking record.
 *
 * `bodyHash` is captured here, always. It is the value drift is later measured
 * against, and a grounding written without it can only ever be checked by the
 * coarser structural comparator.
 */
export function deriveGrounding(
  graph: GroundingGraph,
  nodeId: string,
  extra: Omit<WikiGrounding, "node" | "fingerprint" | "bodyHash"> = {},
): GraphDerivedGrounding | null {
  const node = graph.getNode(nodeId);
  if (node === null) return null;
  const fingerprint = graph.getFingerprint(nodeId);
  if (fingerprint === null) return null;

  const grounding: WikiGrounding = {
    ...extra,
    node: node.id,
    fingerprint,
    ...(node.bodyHash === null ? {} : { bodyHash: node.bodyHash }),
    ...(extra.file === undefined ? { file: node.filePath } : {}),
  };
  return asGraphDerived(grounding, { derivedFromLiveGraph: true });
}
