import { cloneGraph, discardGraphTemporary, finalizeGraph, graphLocation, graphTemporary, publishGraph, readGraphPointer } from "./storage.js";
import { currentGraphPath } from "./storage.js";
import { committedReferenceLookup, type GroundingDocumentReader, type GroundingFailureKind } from "./grounding-failures.js";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { globSync } from "glob";
import type { MexConfig, Grounding } from "../types.js";
import { extractFrontmatter, extractGroundings, fillMissingFingerprints, findMexAnchors, rewriteMexAnchor, writeGroundings } from "../markdown.js";
import { createGroundingChecker, type GroundingChecker, type GroundedSource } from "./grounding.js";
import {
  committedBaselines,
  committedElsewhere,
  resolveAnchorBaseline,
  type GroundingCodeHashing,
  type SourceDriftGrounding,
  type SourceDriftResolution,
} from "../drift/checkers/grounding.js";
import { codeHash, codeHashOfBody, formatCommittedCodeHash, prepareCodeHashing } from "./code-hash.js";
import type { GraphEngine } from "./engine.js";
import { detectLanguage, loadGrammars } from "./extraction/grammars.js";
import { isEcmaScriptLanguage } from "./engine-languages.js";
import type { GraphNode, Language } from "./types.js";
import {
  GRAPH_CORPUS_GLOB_OPTIONS,
  GRAPH_CORPUS_LIMITS,
  graphCorpusIgnoreGlobs,
  GRAPH_SUPPORTED_SOURCE_GLOB,
} from "./corpus-policy.js";
import { openGraphDatabase } from "./db/database.js";
import type { SqliteDatabase } from "./db/sqlite.js";
import { FingerprintStore } from "./fingerprint-store.js";
import { deserializeFingerprint, sameFingerprint, serializeFingerprint } from "./fingerprint.js";
import { MinHashReconciler } from "./reconcile-engine.js";
import type { Fingerprint, Reconciler } from "./reconcile.js";
import {
  inspectGraphSidecars,
  inspectGraphStatus,
  inspectGraphStatusWithFreshObservation,
  readContainedRepositorySource,
  type InternalGraphStatusInspection,
} from "./status.js";
import {
  loadFreshGraphReadSession,
  openImmutableGraphReadSessionSync,
  type InternalGraphReadSession,
} from "./read-session.js";
import type { GraphStatus } from "../team/contracts/graph.js";

export interface GroundingRuntime {
  graph: GraphEngine;
  reconciler: MinHashReconciler;
  checker: GroundingChecker;
  fingerprints: FingerprintStore;
  /** Pre-sync fingerprints for inline ids that may disappear during a rename. */
  anchorFingerprints: ReadonlyMap<string, Fingerprint>;
  close(): void;
}

export interface GroundingBaselineFailure {
  file: string;
  node: string;
  reason: string;
  entity: string | null;
  /** `new` may be repaired or dropped by setup; `drift` is recorded knowledge whose code changed and is never touched by it. */
  kind: GroundingFailureKind;
  contentHash?: string;
}

export interface GroundingBaselineCaptureResult {
  /** Bounded exact failures; omitted when there are none. Additional failures are returned by the next capture after dropping a batch. */
  failures?: GroundingBaselineFailure[];
  /** Exact number of unverifiable references that are drift (a subset of `skipped`), however many `failures` the bound kept. */
  driftCount?: number;
  captured: number;
  skipped: number;
}

export interface GroundingBaselineCaptureOptions {
  /** Renew only these explicitly reviewed entries, after revalidating their exact facts. */
  acceptedGroundings?: readonly GroundingBaselineAcceptance[];
  warn?: (message: string) => void;
  /** Wiki structure (block-entity groundings, entity ownership); supplied by the Wiki. */
  documentReader?: GroundingDocumentReader;
}

/** An in-process review bound to one document revision and one exact graph fact. */
export interface GroundingBaselineAcceptance {
  scaffoldFile: string;
  nodeId: string;
  contentHash: string;
  fingerprint: string;
  bodyHash: string;
}

export interface GroundingBaselineReview {
  acceptance: GroundingBaselineAcceptance;
  content: string;
  oldBody: string | null;
  newBody: string;
}

const GROUNDING_REVIEW_MAX_BYTES = 64 * 1024;
const GROUNDING_REVIEW_MAX_ENTRIES = 64;
/** Most failures of each kind one capture reports. */
const GROUNDING_FAILURE_BOUND = 1024;

export interface ReadOnlyGroundingRuntimeResult {
  graphStatus: GraphStatus;
  runtime: GroundingRuntime | null;
  /**
   * True when `runtime` is bound to a snapshot whose only faults are changed
   * source (#228) or incompletely parsed files. Its checker never reconciles
   * and reports what it cannot settle as GROUNDING_UNVERIFIED. Only set under
   * `allowSourceDrift`.
   */
  sourceDrift?: boolean;
  /** Set with `sourceDrift` when incompletely parsed files are among those faults. */
  parseDegraded?: boolean;
}

export interface LoadReadOnlyGroundingRuntimeOptions {
  /** Internal seam for status/error-path tests. */
  inspectStatus?: typeof inspectGraphStatus;
  /** Internal seam for deterministic reader-handshake tests. */
  inspectSidecars?: typeof inspectGraphSidecars;
  /** Inspect status without opening graph readers when grounding is irrelevant. */
  loadRuntime?: boolean;
  /**
   * Also bind a snapshot whose only shortfalls are changed source (#228) or
   * incompletely parsed files, and check groundings against it. Every other
   * non-fresh store still returns no runtime. Opt-in, because the caller owns
   * labelling the result.
   */
  allowSourceDrift?: boolean;
}

interface ReadOnlyGroundingRuntimeInternalHooks {
  inspectObservation?: typeof inspectGraphStatusWithFreshObservation;
  afterStatusInspection?: (
    inspection: InternalGraphStatusInspection,
  ) => void | Promise<void>;
  afterDatabaseIdentityRead?: () => void | Promise<void>;
  afterDatabaseOpen?: (database: SqliteDatabase) => void | Promise<void>;
  afterDatabaseDescriptorClose?: () => void;
}

type LoadReadOnlyGroundingRuntimeInternalOptions = LoadReadOnlyGroundingRuntimeOptions & {
  /** Module-private deterministic race seams; deliberately absent from declarations. */
  __internal?: ReadOnlyGroundingRuntimeInternalHooks;
};

/**
 * Load grounding readers without synchronizing or otherwise repairing the
 * graph. A non-fresh snapshot is reported to the caller and never used for
 * grounding, because doing so could incorrectly present stale facts as clean.
 *
 * **One exception, opt-in (#228).** Under `allowSourceDrift`, a snapshot that
 * is stale *only* because source files changed — engine identity, config,
 * branch, grammar and parse health all intact, and the complete drifted-path
 * list known — is bound as well. Before this, any source edit switched
 * grounding off until a full refresh, so the score could not move for exactly
 * the edit it exists to catch. Such a snapshot still vouches for every node in
 * an unchanged file; a node in an edited file is re-derived from that file by
 * the same extractor and body hash a refresh would use, or reported
 * unverified. Nothing about staleness is hidden: the status stays `stale`.
 *
 * A snapshot with incompletely parsed files is bound the same way. Every node
 * in a fully parsed file is as exact as a fresh graph's; a node in a partial
 * or failed file, or one the snapshot lacks, is unverified, because a parse
 * gap can hide a definition. Nothing is reconciled across that gap.
 */
export async function loadReadOnlyGroundingRuntime(
  config: MexConfig,
  options: LoadReadOnlyGroundingRuntimeOptions = {},
): Promise<ReadOnlyGroundingRuntimeResult> {
  const dbPath = currentGraphPath(config.projectRoot);
  const internal = (options as LoadReadOnlyGroundingRuntimeInternalOptions).__internal;
  const statusOptions = { projectRoot: config.projectRoot, dbPath };
  const inspectBase = options.inspectStatus
    ? async (): Promise<InternalGraphStatusInspection> => ({
        graphStatus: await options.inspectStatus!(statusOptions),
        freshObservation: null,
      })
    : internal?.inspectObservation ?? inspectGraphStatusWithFreshObservation;
  // The read-session loader would also adopt config drift. Grounding does not
  // accept it, so hide every degraded observation except those whose only
  // shortfalls are changed source or incomplete parses.
  const inspectObservation: typeof inspectGraphStatusWithFreshObservation = options.allowSourceDrift
    ? async (inspectOptions) => onlyGroundableDegradation(await inspectBase(inspectOptions))
    : inspectBase;
  const loaded = await loadFreshGraphReadSession(config.projectRoot, {
    dbPath,
    loadSession: options.loadRuntime,
    allowDegradedReads: options.allowSourceDrift === true,
    inspectObservation,
    inspectSidecars: options.inspectSidecars,
    afterStatusInspection: internal?.afterStatusInspection,
    hooks: {
      afterDatabaseIdentityRead: internal?.afterDatabaseIdentityRead,
      afterDatabaseOpen: internal?.afterDatabaseOpen,
      afterDatabaseDescriptorClose: internal?.afterDatabaseDescriptorClose,
    },
  });
  if (!loaded.session) return { graphStatus: loaded.graphStatus, runtime: null };

  const session = loaded.session;
  try {
    const fingerprints = new FingerprintStore(session.db);
    const anchorFingerprints = snapshotAnchorFingerprints(config, fingerprints);
    const guard: GroundingRuntimeGuard = {
      validate: () => session.validate().valid,
      invalidate: () => {
        if (loaded.graphStatus.diagnostics.some((entry) => entry.code === "GRAPH_INDEX_READER_DATABASE_CHANGED")) {
          return;
        }
        loaded.graphStatus.status = "degraded";
        loaded.graphStatus.diagnostics = [
          ...loaded.graphStatus.diagnostics,
          {
            code: "GRAPH_INDEX_READER_DATABASE_CHANGED",
            severity: "warning",
            message: "The graph changed while grounding checks were running; graph-derived results were discarded.",
            remediation: [{ label: "Retry after graph maintenance finishes" }],
          },
        ];
      },
    };
    const parseDegraded = session.degradations.includes("parse-degraded");
    const sourceDrift = session.degradations.length > 0
      ? await prepareSourceDriftGrounding(
          config.projectRoot,
          session.graph,
          session.driftedSources,
          loaded.graphStatus.changes.modified,
          parseDegraded
            ? (session.graph.getIndexedFiles?.() ?? []).filter((file) => file.parseStatus !== "ok").map((file) => file.path)
            : [],
        )
      : undefined;
    await prepareGroundingCodeHashing();
    const runtime = assembleGroundingRuntime(
      config.projectRoot,
      session.graph,
      null,
      fingerprints,
      anchorFingerprints,
      guard,
      sourceDrift,
    );
    return {
      graphStatus: loaded.graphStatus,
      // Close through the session, not just its graph: the session also owns
      // the descriptor that binds `graph.db`'s identity. Closing only the graph
      // left that descriptor open, and on Windows an open handle makes the next
      // in-process refresh fail to replace the file ("The live graph changed
      // before candidate publication").
      runtime: { ...runtime, close: () => session.close() },
      ...(sourceDrift ? { sourceDrift: true } : {}),
      ...(sourceDrift && parseDegraded ? { parseDegraded: true } : {}),
    };
  } catch {
    session.close();
    return {
      graphStatus: {
        ...loaded.graphStatus,
        status: "degraded",
        diagnostics: [
          ...loaded.graphStatus.diagnostics,
          {
            code: "GRAPH_INDEX_READER_OPEN_FAILED",
            severity: "warning",
            message: "The graph changed or became unavailable while immutable grounding readers were opening; grounding was skipped.",
            remediation: [{ label: "Retry after graph maintenance finishes" }],
          },
        ],
      },
      runtime: null,
    };
  }
}

/**
 * Load and synchronize grounding state for explicitly mutating setup/sync
 * workflows. Ordinary reads must use {@link loadReadOnlyGroundingRuntime}.
 */
export async function loadGroundingRuntime(config: MexConfig): Promise<GroundingRuntime | null> {
  const [{ acquireGraphMaintenanceLease }, { createGraphEngine }] = await Promise.all([
    import("./maintenance.js"),
    import("./engine-impl.js"),
  ]);
  const lease = acquireGraphMaintenanceLease(config.projectRoot, "refresh");
  let priorSession: InternalGraphReadSession | null = null;
  let graph: GraphEngine | null = null;
  let db: SqliteDatabase | null = null;
  const storage = graphLocation(config.projectRoot);
  const draft = graphTemporary(storage);
  try {
    // Preserve fingerprints for inline ids before refresh can replace them.
    // The maintenance lease prevents a cooperating publisher from changing the
    // old snapshot between this read and the isolated refresh publication.
    priorSession = openImmutableGraphReadSessionSync(config.projectRoot, lease.databasePath);
    const anchorFingerprints = snapshotAnchorFingerprints(config, new FingerprintStore(priorSession.db));
    priorSession.close();
    priorSession = null;

    // The writable grounding runtime clones one full database, so it needs a base, not an overlay.
    await lease.refresh({ __internal: { publishAsBase: true } } as Parameters<typeof lease.refresh>[0]);
    const pointer = readGraphPointer(storage)!;
    cloneGraph(lease.databasePath, draft);
    graph = createGraphEngine({ rootDir: config.projectRoot, dbPath: draft, readOnly: true });
    db = openGraphDatabase(draft, { allowV5ContinuityWrites: true });
    const fingerprints = new FingerprintStore(db);
    await prepareGroundingCodeHashing();
    const assembled = assembleGroundingRuntime(config.projectRoot, graph, db, fingerprints, anchorFingerprints);
    graph = null;
    db = null;
    let closed = false;
    return {
      ...assembled,
      close: () => {
        if (closed) return;
        closed = true;
        try {
          assembled.close();
          finalizeGraph(draft);
          publishGraph(storage, draft, pointer);
        } finally {
          discardGraphTemporary(draft);
          lease.release();
        }
      },
    };
  } catch (error) {
    try { priorSession?.close(); } catch { /* preserve the maintenance failure */ }
    try { graph?.close(); } catch { /* preserve the maintenance failure */ }
    try { db?.close(); } catch { /* preserve the maintenance failure */ }
    discardGraphTemporary(draft);
    lease.release();
    throw error;
  }
}

/** Capture authored grounding against the current graph, shared by setup/migrate/sync. */
export async function captureGroundingBaselines(
  config: MexConfig,
  options: GroundingBaselineCaptureOptions = {},
): Promise<GroundingBaselineCaptureResult> {
  const runtime = await loadGroundingRuntime(config);
  if (!runtime) {
    options.warn?.("Code graph unavailable; grounding baselines were not captured.");
    return { captured: 0, skipped: 0 };
  }
  try {
    const scaffoldFiles = options.acceptedGroundings === undefined
      ? globSync("**/*.md", { cwd: config.scaffoldRoot, absolute: true, nodir: true })
      : [...new Set(options.acceptedGroundings.map((entry) =>
        resolveGroundingReviewFile(config, entry.scaffoldFile)))];
    return refreshGroundingBaselines(config, scaffoldFiles, runtime, options);
  } finally {
    runtime.close();
  }
}

/** Compare graph file metadata to disk; includes additions, edits, and deletions. */
export function findChangedSourceFiles(projectRoot: string, db: SqliteDatabase): string[] {
  const rows = db.prepare("SELECT path, size, modified_at FROM files").all() as Array<{
    path: string; size: number; modified_at: number;
  }>;
  const tracked = new Map(rows.map((row) => [row.path, row]));
  const current = globSync(GRAPH_SUPPORTED_SOURCE_GLOB, {
    ...GRAPH_CORPUS_GLOB_OPTIONS,
    cwd: projectRoot,
    ignore: graphCorpusIgnoreGlobs(projectRoot),
  })
    .map((path) => path.replaceAll("\\", "/"));
  const changed: string[] = [];
  for (const path of current) {
    const row = tracked.get(path);
    const stat = statSync(resolve(projectRoot, path));
    if (!row || row.size !== stat.size || row.modified_at !== stat.mtimeMs) changed.push(path);
    tracked.delete(path);
  }
  changed.push(...tracked.keys());
  return [...new Set(changed)].sort();
}

/** Identity repair moves the old evidence; it does not accept the new body. */
function moveGroundingBaseline(
  scaffoldFile: string,
  oldId: string,
  newId: string,
  runtime: GroundingRuntime,
  pendingMoves: Map<string, { previous: GroundedSource; newId: string }>,
  grounding?: Grounding,
): void {
  const previous = runtime.fingerprints.getGroundedSource(scaffoldFile, oldId);
  if (grounding && grounding.bodyHash === undefined && previous) {
    grounding.bodyHash = previous.bodyHash;
  }
  const destination = runtime.fingerprints.getGroundedSource(scaffoldFile, newId);
  if (previous && (destination?.nodeId !== newId || (grounding && grounding.bodyHash === previous.bodyHash))) {
    pendingMoves.set(oldId, { previous, newId });
  }
}

/** A rewritten reference whose MOVED was decided by callers and callees, not body (#229). */
export interface MovedByNeighborsNotice {
  /** The scaffold file, relative to the project root. */
  file: string;
  oldId: string;
  newId: string;
  anchor: boolean;
}

/**
 * Persist only high-confidence MOVED repairs. AMBIGUOUS/GONE remain for the agent.
 * A rewrite decided by callers and callees is appended to `notices`, so `sync`
 * can say so: once rewritten, `check` no longer sees the old id.
 */
export function persistMovedGroundings(
  config: MexConfig,
  scaffoldFiles: readonly string[],
  runtime: GroundingRuntime,
  notices: MovedByNeighborsNotice[] = [],
  documentReader?: GroundingDocumentReader,
): number {
  let moved = 0;
  for (const filePath of scaffoldFiles) {
    const content = readBoundedText(filePath, GRAPH_CORPUS_LIMITS.maxSourceFileBytes);
    const groundings = extractGroundings(content);
    const scaffoldFile = relative(config.projectRoot, filePath).replaceAll("\\", "/");
    const entityFor = documentReader?.failureEntities(content) ?? (() => null);
    const anchorOwnerAt = groundingAnchorOwner(documentReader, content);
    let dirty = false;
    const pendingMoves = new Map<string, { previous: GroundedSource; newId: string }>();
    // Per-node migration is atomic (#128): a node grounded both in
    // grounds_to and as an inline mex:// anchor must migrate through ONE
    // resolution. The grounds_to pass records its resolution per old id so
    // the anchor pass can follow it even when the store has already lost
    // the old node's rows (no baseline, no fingerprint, no alias) — instead
    // of skipping the anchor and leaving GROUNDING_GONE behind.
    const migratedNodes = new Map<string, string>();
    const byNeighbors = new Set<string>();
    const fileNotices: MovedByNeighborsNotice[] = [];
    // Taken before the loop below rebinds entries in place: anchors read them
    // as baselines exactly as `check` does (#229).
    const committedHere = committedBaselines(groundings);
    for (const grounding of groundings) {
      // Wiki entity metadata stays put until a person accepts a review.
      if (entityFor(grounding.node) !== null) continue;
      const aliasedNode = runtime.graph.getNode(grounding.node);
      if (aliasedNode) {
        if (aliasedNode.id === grounding.node) continue;
        if (groundings.some((other) => other !== grounding && other.node === aliasedNode.id)) continue;
        const oldId = grounding.node;
        grounding.node = aliasedNode.id;
        const fingerprint = runtime.reconciler.getFingerprint(aliasedNode.id);
        if (fingerprint) grounding.fingerprint = serializeFingerprint(fingerprint);
        moveGroundingBaseline(scaffoldFile, oldId, grounding.node, runtime, pendingMoves, grounding);
        migratedNodes.set(oldId, grounding.node);
        dirty = true;
        moved += 1;
        continue;
      }
      const baselineSource = runtime.reconciler.getGroundedSource(scaffoldFile, grounding.node);
      const baseline = deserializeFingerprint(grounding.fingerprint)
        ?? (baselineSource ? deserializeFingerprint(baselineSource.fingerprint) : null);
      if (!baseline) continue;
      const { resolution, evidence } = runtime.reconciler.explain(
        grounding.node, baseline, grounding.bodyHash ?? baselineSource?.bodyHash);
      if (resolution.kind !== "MOVED") continue;
      if (groundings.some((other) => other !== grounding && other.node === resolution.nodeId)) continue;
      const oldId = grounding.node;
      if (evidence === "neighbors") {
        byNeighbors.add(oldId);
        fileNotices.push({ file: scaffoldFile, oldId, newId: resolution.nodeId, anchor: false });
      }
      grounding.node = resolution.nodeId;
      const fingerprint = runtime.reconciler.getFingerprint(resolution.nodeId);
      if (fingerprint) grounding.fingerprint = serializeFingerprint(fingerprint);
      moveGroundingBaseline(scaffoldFile, oldId, grounding.node, runtime, pendingMoves, grounding);
      migratedNodes.set(oldId, grounding.node);
      dirty = true;
      moved += 1;
    }
    const groundedContent = dirty ? writeGroundings(content, groundings) : content;
    let anchoredContent = groundedContent;
    const anchors = findMexAnchors(anchoredContent);
    // Frontmatter rewrites can shift body offsets, so occurrence is judged on
    // the same text the anchors were found in.
    const ownedAnchorAt = dirty ? groundingAnchorOwner(documentReader, groundedContent) : anchorOwnerAt;
    const elsewhere = committedElsewhere(config.projectRoot, scaffoldFile);
    for (const anchor of [...anchors].reverse()) {
      // Protect the occurrence, not the node id: a root entry and a block
      // entity may share an id, and rewriting only the entity anchor would
      // leave its metadata on the old id.
      if (ownedAnchorAt(anchor) !== null) continue;
      const migratedId = migratedNodes.get(anchor.nodeId);
      if (migratedId !== undefined) {
        if (byNeighbors.has(anchor.nodeId)) {
          fileNotices.push({ file: scaffoldFile, oldId: anchor.nodeId, newId: migratedId, anchor: true });
        }
        anchoredContent = rewriteMexAnchor(anchoredContent, anchor, migratedId);
        moved += 1;
        continue;
      }
      const aliasedNode = runtime.graph.getNode(anchor.nodeId);
      if (aliasedNode) {
        if (aliasedNode.id === anchor.nodeId) continue;
        if (!groundings.some((entry) => entry.node === aliasedNode.id)) {
          moveGroundingBaseline(scaffoldFile, anchor.nodeId, aliasedNode.id, runtime, pendingMoves);
        }
        anchoredContent = rewriteMexAnchor(anchoredContent, anchor, aliasedNode.id);
        moved += 1;
        continue;
      }
      const baseline = resolveAnchorBaseline({
        current: runtime.anchorFingerprints.get(anchor.nodeId) ?? runtime.reconciler.getFingerprint(anchor.nodeId),
        here: committedHere.get(anchor.nodeId),
        elsewhere: () => elsewhere(anchor.nodeId),
        cached: runtime.reconciler.getGroundedSource(scaffoldFile, anchor.nodeId),
      });
      if (!baseline || baseline === "conflict") continue;
      const { resolution, evidence } = runtime.reconciler.explain(
        anchor.nodeId, baseline.fingerprint, baseline.bodyHash);
      if (resolution.kind !== "MOVED") continue;
      if (evidence === "neighbors") {
        fileNotices.push({ file: scaffoldFile, oldId: anchor.nodeId, newId: resolution.nodeId, anchor: true });
      }
      if (!groundings.some((entry) => entry.node === resolution.nodeId)) {
        moveGroundingBaseline(scaffoldFile, anchor.nodeId, resolution.nodeId, runtime, pendingMoves);
      }
      anchoredContent = rewriteMexAnchor(anchoredContent, anchor, resolution.nodeId);
      moved += 1;
    }
    if (anchoredContent !== content) {
      replaceGroundingDocument(config, filePath, content, anchoredContent, GRAPH_CORPUS_LIMITS.maxSourceFileBytes);
      // Anchors were rewritten last to first; report them in document order.
      notices.push(...fileNotices.filter((notice) => !notice.anchor),
        ...fileNotices.filter((notice) => notice.anchor).reverse());
      for (const [oldId, { previous, newId }] of pendingMoves) {
        runtime.fingerprints.saveGroundedSource({ ...previous, nodeId: newId });
        runtime.fingerprints.deleteGroundedSource(scaffoldFile, oldId);
      }
    }
  }
  return moved;
}

interface GroundingReconcilerCapabilities {
  getGroundedSource(scaffoldFile: string, nodeId: string): GroundedSource | null;
  getFingerprint(nodeId: string): Fingerprint | null;
  explain: MinHashReconciler["explain"];
}

interface GroundingRuntimeGuard {
  validate(): boolean;
  invalidate(): void;
}

function assembleGroundingRuntime(
  projectRoot: string,
  graph: GraphEngine,
  database: SqliteDatabase | null,
  fingerprints: FingerprintStore,
  anchorFingerprints: ReadonlyMap<string, Fingerprint>,
  guard?: GroundingRuntimeGuard,
  sourceDrift?: SourceDriftGrounding,
): GroundingRuntime {
  const reconciler = new MinHashReconciler(fingerprints);
  const checkerReconciler: Reconciler & GroundingReconcilerCapabilities = {
    reconcile: (nodeId, baseline, bodyHash?: string) => reconciler.reconcile(nodeId, baseline, bodyHash),
    explain: (nodeId, baseline, bodyHash) => reconciler.explain(nodeId, baseline, bodyHash),
    getFingerprint: (nodeId) => anchorFingerprints.get(nodeId) ?? reconciler.getFingerprint(nodeId),
    getGroundedSource: (file, nodeId) => reconciler.getGroundedSource(file, nodeId),
  };
  const codeHashing: GroundingCodeHashing = {
    current: (nodeId) => {
      const node = graph.getNode(nodeId);
      return node ? currentNodeCodeHash(projectRoot, node) : null;
    },
    ofBody: (nodeId, body) => {
      const node = graph.getNode(nodeId);
      return node ? codeHashOfBody(node.filePath, body) : null;
    },
    recallBody: (bodyHash) => fingerprints.sourceByBodyHash(bodyHash),
  };
  const rawChecker = createGroundingChecker(graph, checkerReconciler, sourceDrift, codeHashing);
  const checker: GroundingChecker = guard
    ? (...args) => {
        if (!guard.validate()) {
          guard.invalidate();
          return [];
        }
        let issues;
        try {
          issues = rawChecker(...args);
        } catch (error) {
          if (!guard.validate()) {
            guard.invalidate();
            return [];
          }
          throw error;
        }
        if (!guard.validate()) {
          guard.invalidate();
          return [];
        }
        return issues;
      }
    : rawChecker;
  let db: SqliteDatabase | null = database;
  return {
    graph,
    reconciler,
    checker,
    fingerprints,
    anchorFingerprints,
    close: () => { graph.close(); db?.close(); db = null; },
  };
}

/** Keep a degraded observation only when changed source or incomplete parses are its sole shortfalls. */
function onlyGroundableDegradation(inspection: InternalGraphStatusInspection): InternalGraphStatusInspection {
  const degraded = inspection.degradedObservation ?? null;
  if (!degraded) return inspection;
  const groundable = (inspection.graphStatus.status === "stale" || inspection.graphStatus.status === "degraded")
    && degraded.degradations.length > 0
    && degraded.degradations.every((reason) => reason === "source-drift" || reason === "parse-degraded");
  return groundable ? inspection : { ...inspection, degradedObservation: null };
}

/**
 * Resolve grounded nodes against a snapshot that is stale only by changed
 * source (#228). `driftedSources` is the exhaustive added/modified/deleted
 * list the status inspection bound this session to.
 *
 * - A node whose file did not change: the snapshot row is exactly what a
 *   refresh would record, because nothing it was derived from moved.
 * - A node in an edited tree-sitter file: re-run the single-file extractor a
 *   refresh uses (`extractFile`) over the current, contained read of that
 *   file, find the node by its Tier-1 id (path, kind, qualified name), and
 *   hash its line span with the graph's own body normalization.
 * - Everything else — a deleted file, an edited TypeScript or JavaScript file, a
 *   node the extractor no longer emits under that id, a file that cannot be
 *   read within the corpus limits — is unverified. None of it is reported
 *   gone or moved: those need the whole refreshed corpus.
 * - A node in a file that did not parse completely, or any node the snapshot
 *   lacks while such a file exists, is unverified and names those files.
 */
async function prepareSourceDriftGrounding(
  projectRoot: string,
  graph: GraphEngine,
  driftedSources: readonly string[],
  modifiedSources: readonly string[],
  parseGaps: readonly string[] = [],
): Promise<SourceDriftGrounding> {
  const drifted = new Set(driftedSources);
  const gaps = new Set(parseGaps);
  const gapList = [...gaps].sort();
  const gapNames = `${gapList.slice(0, 8).join(", ")}${gapList.length > 8 ? ", …" : ""}`.slice(0, 1_024);
  const gapRemedy = "fix or exclude them, then run `mex graph`";
  const modified = new Set(modifiedSources.filter((path) => drifted.has(path)));
  const treeLanguages = [...new Set([...modified].map((path) => detectLanguage(path)))]
    .filter((language) => !isEcmaScriptLanguage(language));
  // Fresh checks use stored spans. Node's extractors cannot reproduce the engine's ECMAScript spans.
  const extractFile = treeLanguages.length > 0
    ? (await import("./extraction/index.js")).extractFile
    : undefined;
  // A grammar that fails to load leaves `extractFile` returning null, which
  // resolves to unverified below; it never fails the check.
  try { await loadGrammars(treeLanguages); } catch { /* unverified, not fatal */ }
  type Rederived = { kind: string; bodyHash: string; startLine: number; endLine: number; source: string };
  const rederived = new Map<string, Map<string, Rederived> | null>();
  const rederive = (filePath: string): Map<string, Rederived> | null => {
    if (rederived.has(filePath)) return rederived.get(filePath)!;
    let nodes: Map<string, Rederived> | null = null;
    try {
      const source = readContainedRepositorySource(projectRoot, filePath);
      const extraction = extractFile?.(filePath, source);
      if (extraction) {
        // Same span, same normalization as the graph's `bodyHash`.
        const lines = source.split("\n");
        nodes = new Map(extraction.nodes.map((node) => [node.id, {
          kind: node.kind,
          bodyHash: hashBody(lines.slice(node.startLine - 1, node.endLine).join("\n")),
          startLine: node.startLine,
          endLine: node.endLine,
          source,
        }]));
      }
    } catch {
      nodes = null;
    }
    rederived.set(filePath, nodes);
    return nodes;
  };
  const unverified = (reason: string): SourceDriftResolution => ({ kind: "unverified", reason });
  const gap = (reason: string): SourceDriftResolution => ({ kind: "unverified", reason, until: "while the graph has incomplete parses" });
  return {
    resolve(nodeId) {
      const node = graph.getNode(nodeId);
      if (!node) {
        return gaps.size > 0
          ? gap(`not in the graph, which could not fully parse ${gapNames}; ${gapRemedy}`)
          : unverified("not in the last graph snapshot");
      }
      if (gaps.has(node.filePath)) return gap(`${node.filePath} did not parse completely; ${gapRemedy}`);
      if (!drifted.has(node.filePath)) {
        return { kind: "current", bodyHash: node.bodyHash, codeHash: () => currentNodeCodeHash(projectRoot, node) };
      }
      if (!modified.has(node.filePath)) return unverified(`${node.filePath} was deleted`);
      if (isEcmaScriptLanguage(node.language) || isEcmaScriptLanguage(detectLanguage(node.filePath))) {
        return unverified(`${node.filePath} changed; refresh the graph to verify its span`);
      }
      const current = rederive(node.filePath)?.get(nodeId);
      if (!current || current.kind !== node.kind) {
        return unverified(`${node.filePath} changed; the node could not be located there exactly`);
      }
      // Only body-bearing kinds carry a hash, and the kind is part of the id.
      return {
        kind: "current",
        bodyHash: node.bodyHash === undefined ? undefined : current.bodyHash,
        codeHash: () => codeHash(node.filePath, current.source, current.startLine, current.endLine),
      };
    },
  };
}

function snapshotAnchorFingerprints(config: MexConfig, store: FingerprintStore): Map<string, Fingerprint> {
  const snapshots = new Map<string, Fingerprint>();
  const files = [
    ...globSync("**/*.md", { cwd: config.scaffoldRoot, absolute: true, nodir: true }),
    ...["CLAUDE.md", ".cursorrules", ".windsurfrules"]
      .map((file) => resolve(config.projectRoot, file))
      .filter(existsSync),
  ];
  for (const file of files) {
    let content: string;
    try { content = readFileSync(file, "utf-8"); } catch { continue; }
    for (const anchor of findMexAnchors(content)) {
      const fingerprint = store.get(anchor.nodeId);
      if (fingerprint) snapshots.set(anchor.nodeId, fingerprint);
    }
  }
  return snapshots;
}

/** Initialize missing baselines, or renew only exact entries explicitly reviewed by the caller. */
export function refreshGroundingBaselines(
  config: MexConfig,
  scaffoldFiles: readonly string[],
  runtime: GroundingRuntime,
  options: GroundingBaselineCaptureOptions = {},
): GroundingBaselineCaptureResult {
  const accepted = options.acceptedGroundings;
  if (accepted && accepted.length > GROUNDING_REVIEW_MAX_ENTRIES) {
    throw new Error(`Grounding review is limited to ${GROUNDING_REVIEW_MAX_ENTRIES} entries.`);
  }
  let captured = 0;
  let skipped = 0;
  const failures: GroundingBaselineFailure[] = [];
  let driftCount = 0;
  const kept = { new: 0, drift: 0 };
  // Each kind has its own bound, so a mass of drifted facts cannot hide a new mistake.
  const failed = (file: string, node: string, reason: string, entity: string | null, contentHash: string, kind: GroundingFailureKind) => {
    if (kind === "drift") driftCount += 1;
    if (kept[kind] < GROUNDING_FAILURE_BOUND) {
      kept[kind] += 1;
      failures.push({ file, node, reason, entity, kind, contentHash });
    }
  };
  for (const filePath of scaffoldFiles) {
    const readLimit = accepted === undefined ? GRAPH_CORPUS_LIMITS.maxSourceFileBytes : GROUNDING_REVIEW_MAX_BYTES;
    // `original` is what is on disk and what a concurrent edit is judged against;
    // `content` is that text once any grounding written as a node id alone has
    // its fingerprint from the graph. A selected renewal fills nothing.
    const original = readBoundedText(filePath, readLimit);
    let content = original;
    const scaffoldFile = relative(config.projectRoot, filePath).replaceAll("\\", "/");
    let dirty = false;
    // Nodes written as an id alone that the graph cannot answer. They are
    // reported once, below; while any remain the file is verified but never rewritten.
    const unresolvedNodes = new Set<string>();
    const reader = options.documentReader;
    const committed = committedReferenceLookup(config.projectRoot, filePath, reader);
    const entityForOriginal = reader?.failureEntities(original) ?? (() => null);
    // Fill node-only entries so a store is readable. Ordinary files publish
    // those fingerprints; Wiki entity metadata is verified from the in-memory
    // copy and left as written.
    const ownedFrontmatter = accepted === undefined && reader !== undefined
      && frontmatterGroundingNodes(original).some((nodeId) => entityForOriginal(nodeId) !== null);
    if (accepted === undefined) {
      const fill = fillMissingFingerprints(original, (nodeId) => graphFingerprint(runtime, nodeId));
      if (fill.unresolved.length > 0) {
        const entityFor = reader?.failureEntities(original) ?? (() => null);
        const contentHash = hashText(original);
        for (const nodeId of fill.unresolved) {
          unresolvedNodes.add(nodeId);
          skipped += 1;
          // A node-only grounding carries no recorded baseline, so it is new
          // unless the committed file already named it.
          const kind: GroundingFailureKind = committed(nodeId) !== false ? "drift" : "new";
          failed(scaffoldFile, nodeId, "Node is unavailable or has no verifiable body.", entityFor(nodeId), contentHash, kind);
          options.warn?.(kind === "drift"
            ? `Preserved changed grounding ${nodeId} in ${scaffoldFile}; explicit review is required.`
            : `Skipped grounding baseline for unavailable node ${nodeId} in ${scaffoldFile}.`);
        }
        // The rest of the file is still verified: one unresolved reference
        // must not hide a broken grounding, anchor or block grounding beside it.
        // A store holding a node-only entry cannot be read as a whole, so the
        // unresolved entries get a stand-in fingerprint in this in-memory copy
        // (never published, and skipped below). If the file cannot take it,
        // only the unresolved references are reported, as before.
        const readable = fillMissingFingerprints(original, (nodeId) =>
          unresolvedNodes.has(nodeId) ? UNRESOLVED_FINGERPRINT : graphFingerprint(runtime, nodeId));
        if (readable.unresolved.length === 0) content = readable.content;
      } else {
        content = fill.content;
        dirty = fill.filled > 0 && !ownedFrontmatter;
      }
    }
    const groundings = extractGroundings(content);
    const anchors = findMexAnchors(content);
    // Block entities keep their groundings in their own metadata; they are
    // verified, never captured or rewritten here (the Wiki owns their baselines).
    const blockGroundings = accepted === undefined ? reader?.blockGroundings(content) ?? [] : [];
    if (groundings.length === 0 && anchors.length === 0 && blockGroundings.length === 0) continue;
    const entityFor = reader?.failureEntities(content) ?? (() => null);
    // A failure names the document as it is on disk, which is what a later
    // repair or drop judges a concurrent edit against.
    const contentHash = hashText(original);
    const pendingBaselines: GroundedSource[] = [];
    const groundingByNode = new Map(groundings.map((grounding) => [grounding.node, grounding]));
    const nodeIds = new Set([
      ...groundingByNode.keys(),
      ...anchors.map((anchor) => anchor.nodeId),
    ]);
    for (const nodeId of nodeIds) {
      if (unresolvedNodes.has(nodeId)) continue;
      const acceptance = accepted?.find((entry) => entry.scaffoldFile === scaffoldFile && entry.nodeId === nodeId);
      // A selected renewal must not initialize or change any unselected entry.
      if (accepted !== undefined && acceptance === undefined) continue;
      const owned = accepted === undefined && entityFor(nodeId) !== null;
      const grounding = groundingByNode.get(nodeId);
      const previous = runtime.fingerprints.getGroundedSource(scaffoldFile, nodeId);
      // Recorded knowledge is never an authoring mistake: a body or code hash
      // in the Markdown, a cached baseline, or the reference already being in
      // the committed file. A bare fingerprint does not count, since setup
      // agents copy one from the graph into every reference they write.
      let kindCache: GroundingFailureKind | undefined;
      const kindOf = (): GroundingFailureKind => kindCache ??= grounding?.bodyHash !== undefined
        || grounding?.codeHash !== undefined || previous !== null || committed(nodeId) !== false
        ? "drift" : "new";
      if (!owned && accepted === undefined && grounding && grounding.bodyHash === undefined && previous) {
        // Legacy backfill preserves the historical baseline, even if code has changed.
        grounding.bodyHash = previous.bodyHash;
        dirty = true;
      }
      const fingerprint = runtime.reconciler.getFingerprint(nodeId);
      const node = runtime.graph.getNode(nodeId);
      if (!fingerprint || node?.id !== nodeId || !node.bodyHash) {
        skipped += 1;
        failed(scaffoldFile, nodeId, "Node is unavailable or has no verifiable body.", entityFor(nodeId), contentHash, kindOf());
        options.warn?.(`Skipped grounding baseline for unavailable node ${nodeId} in ${scaffoldFile}.`);
        continue;
      }
      const serialized = serializeFingerprint(fingerprint);
      if (acceptance) {
        if (!grounding
          || resolveGroundingReviewFile(config, scaffoldFile) !== resolve(filePath)
          || acceptance.contentHash !== hashText(content)
          || !sameFingerprint(acceptance.fingerprint, serialized)
          || acceptance.bodyHash !== node.bodyHash) {
          skipped += 1;
          failed(scaffoldFile, nodeId, "Grounding review changed; explicit review is required.", entityFor(nodeId), contentHash, kindOf());
          options.warn?.(`Grounding review changed for ${nodeId} in ${scaffoldFile}; review it again.`);
          continue;
        }
      } else {
        const baselineHash = grounding?.bodyHash ?? previous?.bodyHash;
        if ((grounding && !sameFingerprint(grounding.fingerprint, serialized))
          || (baselineHash !== undefined && baselineHash !== node.bodyHash)) {
          skipped += 1;
          failed(scaffoldFile, nodeId, "Fingerprint or body baseline differs from the current graph; explicit review is required.", entityFor(nodeId), contentHash, kindOf());
          options.warn?.(`Preserved changed grounding ${nodeId} in ${scaffoldFile}; explicit review is required.`);
          continue;
        }
      }

      // The old body is evidence too. Never replace it with current code merely
      // because a structural fingerprint matches or an agent exited cleanly.
      const baseline = currentBaseline(config, scaffoldFile, nodeId, serialized, runtime);
      if (baseline === null) {
        skipped += 1;
        failed(scaffoldFile, nodeId, "Node has no verifiable source body.", entityFor(nodeId), contentHash, kindOf());
        options.warn?.(`Skipped grounding baseline for non-body node ${nodeId} in ${scaffoldFile}.`);
        continue;
      }
      // File-level Wiki entity groundings are verified here; automatic capture
      // does not rewrite their metadata. Explicit acceptance still can.
      if (owned) continue;
      pendingBaselines.push(baseline);
      if (grounding && acceptance && !sameFingerprint(grounding.fingerprint, serialized)) {
        grounding.fingerprint = serialized;
        dirty = true;
      }
      if (grounding && (grounding.bodyHash === undefined || acceptance) && grounding.bodyHash !== baseline.bodyHash) {
        grounding.bodyHash = baseline.bodyHash;
        dirty = true;
      }
      // The comment-free hash of the same moment (#236). Written only while the
      // committed body hash is this code's, so `codeHash` never describes a
      // body other than the one `bodyHash` does; a drifted entry keeps its own.
      if (grounding && grounding.bodyHash === node.bodyHash) {
        const code = currentNodeCodeHash(config.projectRoot, node);
        const committed = code === null ? null : formatCommittedCodeHash(code, node.bodyHash);
        if (committed !== null && grounding.codeHash !== committed) {
          grounding.codeHash = committed;
          dirty = true;
        }
      }
    }
    for (const { entity, grounding: block } of blockGroundings) {
      const node = runtime.graph.getNode(block.node);
      const fingerprint = runtime.reconciler.getFingerprint(block.node);
      const baseline = runtime.fingerprints.getBaseline({ kind: "entity", id: entity }, block.node);
      let reason: string | null = null;
      if (!fingerprint || node?.id !== block.node || !node.bodyHash) reason = "Node is unavailable or has no verifiable body.";
      else {
        const baselineHash = block.bodyHash ?? baseline?.bodyHash;
        // A node-only block entry is verified against the live graph in memory.
        // Its bytes stay as written; the Wiki owns the recorded fingerprint.
        const authored = block.fingerprint.length > 0 ? block.fingerprint : serializeFingerprint(fingerprint);
        if (!sameFingerprint(authored, serializeFingerprint(fingerprint))
          || (baselineHash !== undefined && baselineHash !== node.bodyHash)) {
          reason = "Fingerprint or body baseline differs from the current graph; explicit review is required.";
        }
      }
      if (reason === null) continue;
      if (failures.some((f) => f.file === scaffoldFile && f.node === block.node && f.entity === entity)) continue;
      skipped += 1;
      const kind: GroundingFailureKind = block.bodyHash !== undefined || block.codeHash !== undefined
        || baseline !== null || committed(block.node) !== false ? "drift" : "new";
      failed(scaffoldFile, block.node, reason, entity, contentHash, kind);
      options.warn?.(kind === "drift"
        ? `Preserved changed grounding ${block.node} of entity ${entity} in ${scaffoldFile}; explicit review is required.`
        : `Skipped unverifiable grounding ${block.node} of entity ${entity} in ${scaffoldFile}.`);
    }
    if (unresolvedNodes.size > 0) {
      // Nothing is captured or rewritten while a reference is unresolved.
      continue;
    }
    if (readBoundedText(filePath, readLimit) !== original) {
      skipped += pendingBaselines.length;
      options.warn?.(`Grounding document ${scaffoldFile} changed during capture; review it again.`);
      continue;
    }
    if (pendingBaselines.some((entry) => currentBaseline(config, scaffoldFile, entry.nodeId, entry.fingerprint, runtime)?.bodyHash !== entry.bodyHash)) {
      skipped += pendingBaselines.length;
      options.warn?.(`Grounding source changed during capture for ${scaffoldFile}; review it again.`);
      continue;
    }
    if (readBoundedText(filePath, readLimit) !== original) {
      skipped += pendingBaselines.length;
      options.warn?.(`Grounding document ${scaffoldFile} changed before publication; review it again.`);
      continue;
    }
    const published = dirty ? writeGroundings(content, groundings) : original;
    if (dirty) replaceGroundingDocument(config, filePath, original, published, readLimit);
    const publishedHash = hashText(published);
    for (const failure of failures) if (failure.file === scaffoldFile) failure.contentHash = publishedHash;
    // Markdown is authoritative. A failed document publication leaves its old
    // cache untouched; a cache failure after publication cannot erase history.
    for (const baseline of pendingBaselines) {
      const previous = runtime.fingerprints.getGroundedSource(scaffoldFile, baseline.nodeId);
      if (previous?.bodyHash !== baseline.bodyHash || previous.fingerprint !== baseline.fingerprint) {
        runtime.fingerprints.saveGroundedSource(baseline);
      }
    }
    captured += pendingBaselines.length;
  }
  return { captured, skipped, ...(driftCount ? { driftCount } : {}), ...(failures.length ? { failures } : {}) };
}

/** Stands in for the fingerprint of a reference the graph cannot answer, in a copy that is only read. */
const UNRESOLVED_FINGERPRINT = "unresolved";

/**
 * What the graph says a node looks like, serialized for `grounds_to`.
 * Null for an id the graph does not hold exactly (an alias is not the node) or
 * a node with no body to baseline, the two cases a baseline is skipped for.
 */
function graphFingerprint(runtime: GroundingRuntime, nodeId: string): string | null {
  const fingerprint = runtime.reconciler.getFingerprint(nodeId);
  const node = runtime.graph.getNode(nodeId);
  if (!fingerprint || node?.id !== nodeId || !node.bodyHash) return null;
  return serializeFingerprint(fingerprint);
}

/** Produce a bounded review from current graph facts without changing a baseline. */
export function groundingReviewNodeIds(config: MexConfig, scaffoldFile: string): string[] | null {
  const filePath = resolveGroundingReviewFile(config, scaffoldFile);
  if (statSync(filePath).size > GROUNDING_REVIEW_MAX_BYTES) return null;
  const content = readBoundedText(filePath, GROUNDING_REVIEW_MAX_BYTES);
  return [...new Set(extractGroundings(content).map((entry) => entry.node))];
}

/** Produce a bounded review from current graph facts without changing a baseline. */
export function previewGroundingBaseline(
  config: MexConfig,
  scaffoldFile: string,
  nodeId: string,
  runtime: GroundingRuntime,
): GroundingBaselineReview | null {
  const filePath = resolveGroundingReviewFile(config, scaffoldFile);
  if (statSync(filePath).size > GROUNDING_REVIEW_MAX_BYTES) return null;
  const content = readBoundedText(filePath, GROUNDING_REVIEW_MAX_BYTES);
  const matching = extractGroundings(content).filter((entry) => entry.node === nodeId);
  if (matching.length !== 1) return null;
  const grounding = matching[0]!;
  const node = runtime.graph.getNode(nodeId);
  const fingerprint = runtime.reconciler.getFingerprint(nodeId);
  if (node?.id !== nodeId || !node.bodyHash || !fingerprint) return null;
  const serialized = serializeFingerprint(fingerprint);
  const previous = runtime.fingerprints.getGroundedSource(scaffoldFile, nodeId);
  if ((grounding.bodyHash ?? previous?.bodyHash) === node.bodyHash
    && sameFingerprint(grounding.fingerprint, serialized)) return null;
  const newBody = readNodeBody(config.projectRoot, node.filePath, node.startLine, node.endLine);
  const oldBody = previous && (grounding.bodyHash === undefined || grounding.bodyHash === previous.bodyHash)
    && hashBody(previous.source) === previous.bodyHash ? previous.source : null;
  if (hashBody(newBody) !== node.bodyHash
    || Buffer.byteLength(newBody) > GROUNDING_REVIEW_MAX_BYTES
    || (oldBody !== null && Buffer.byteLength(oldBody) > GROUNDING_REVIEW_MAX_BYTES)) return null;
  return {
    acceptance: { scaffoldFile, nodeId, contentHash: hashText(content), fingerprint: serialized, bodyHash: node.bodyHash },
    content,
    oldBody,
    newBody,
  };
}

function resolveGroundingReviewFile(config: MexConfig, scaffoldFile: string): string {
  const filePath = resolve(config.projectRoot, scaffoldFile);
  const scaffoldRelative = relative(realpathSync(config.scaffoldRoot), realpathSync(filePath));
  if (isAbsolute(scaffoldFile)
    || relative(config.projectRoot, filePath).replaceAll("\\", "/") !== scaffoldFile
    || scaffoldRelative === "" || scaffoldRelative === ".." || scaffoldRelative.startsWith("../")
    || scaffoldRelative.startsWith("..\\") || isAbsolute(scaffoldRelative)
    || !filePath.endsWith(".md")) {
    throw new Error("Grounding review requires a Markdown file contained in the scaffold.");
  }
  return filePath;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Same normalized body bytes used by the graph; never bless a changed source read. */
function hashBody(source: string): string {
  return hashText(source.replace(/\s+/g, " ").trim());
}

/**
 * Load the grammars comment-free code hashes need (#236). A failure is not an
 * error: every hash then returns null, and a changed body stays a warning.
 */
async function prepareGroundingCodeHashing(): Promise<void> {
  try {
    await prepareCodeHashing();
  } catch {
    /* Nothing is downgraded without a hash. */
  }
}

/**
 * A node's comment-free code hash, from its file as the graph indexed it
 * (#236). Null for a node with no body, a file that cannot be read, or a file
 * edited since indexing — the span would no longer be the node's, and a hash
 * of the wrong lines must never be compared.
 */
function currentNodeCodeHash(projectRoot: string, node: GraphNode): string | null {
  if (!node.bodyHash) return null;
  try {
    const source = readContainedRepositorySource(projectRoot, node.filePath);
    const lines = source.split("\n");
    if (hashBody(lines.slice(node.startLine - 1, node.endLine).join("\n")) !== node.bodyHash) return null;
    return codeHash(node.filePath, source, node.startLine, node.endLine);
  } catch {
    return null;
  }
}

export function groundingPromptContext(
  config: MexConfig,
  scaffoldFile: string,
  nodeId: string,
  runtime: GroundingRuntime,
  candidateId?: string,
): { nodeId: string; oldBody: string; newBody: string; candidateId?: string } | null {
  const baseline = runtime.reconciler.getGroundedSource(scaffoldFile, nodeId);
  const current = runtime.graph.getNode(candidateId ?? nodeId);
  if (!baseline || !current) return null;
  const grounding = extractGroundings(readBoundedText(resolve(config.projectRoot, scaffoldFile), GRAPH_CORPUS_LIMITS.maxSourceFileBytes))
    .find((entry) => entry.node === nodeId);
  if (grounding?.bodyHash !== undefined && grounding.bodyHash !== baseline.bodyHash) return null;
  // Cache rows whose body no longer matches the recorded hash are not evidence.
  if (hashBody(baseline.source) !== baseline.bodyHash) return null;
  if (candidateId !== undefined && current.id !== candidateId) return null;
  return {
    nodeId,
    oldBody: baseline.source,
    newBody: readNodeBody(config.projectRoot, current.filePath, current.startLine, current.endLine),
    candidateId,
  };
}

type AnchorAwareDocumentReader = GroundingDocumentReader & {
  anchorEntity?: (content: string) => (start: number) => string | null;
};

/** Wiki entity that owns this anchor occurrence, if the reader can say. */
function groundingAnchorOwner(
  reader: GroundingDocumentReader | undefined,
  content: string,
): (anchor: { nodeId: string; start: number }) => string | null {
  const aware = reader as AnchorAwareDocumentReader | undefined;
  if (aware?.anchorEntity) {
    const at = aware.anchorEntity(content);
    return (anchor) => at(anchor.start);
  }
  const entityFor = reader?.failureEntities(content) ?? (() => null);
  return (anchor) => entityFor(anchor.nodeId);
}

/** Node ids named in either frontmatter grounding store, including node-only entries. */
function frontmatterGroundingNodes(content: string): string[] {
  const frontmatter = extractFrontmatter(content) as { grounds_to?: unknown; mex?: { grounds_to?: unknown } } | null;
  const ids: string[] = [];
  for (const value of [frontmatter?.grounds_to, frontmatter?.mex?.grounds_to]) {
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      if (entry !== null && typeof entry === "object" && typeof (entry as { node?: unknown }).node === "string") {
        ids.push((entry as { node: string }).node);
      }
    }
  }
  return ids;
}

/** Stage a graph-verified cache row. The caller publishes Markdown before saving it. */
function currentBaseline(
  config: MexConfig,
  scaffoldFile: string,
  nodeId: string,
  fingerprint: string,
  runtime: GroundingRuntime,
): GroundedSource | null {
  const node = runtime.graph.getNode(nodeId);
  if (!node?.bodyHash) return null;
  const body = readNodeBody(config.projectRoot, node.filePath, node.startLine, node.endLine);
  if (hashBody(body) !== node.bodyHash) return null;
  return {
    scaffoldFile,
    nodeId: node.id,
    source: body,
    bodyHash: node.bodyHash,
    fingerprint,
  };
}

function readNodeBody(root: string, filePath: string, startLine: number, endLine: number): string {
  return readBoundedText(resolve(root, filePath), GRAPH_CORPUS_LIMITS.maxSourceFileBytes)
    .split("\n").slice(startLine - 1, endLine).join("\n");
}

/** Read one regular file, never through a symlink, refusing one over `maxBytes`. */
export function readBoundedText(filePath: string, maxBytes: number): string {
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(maxBytes)) throw new Error("Grounding file exceeds its read limit.");
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
    }
    const after = fstatSync(fd, { bigint: true });
    if (length !== Number(before.size) || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("Grounding file changed during its read.");
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
  } finally {
    closeSync(fd);
  }
}

/**
 * Publish `next` over a scaffold document atomically, only if it still holds
 * `previous`. The path must be Markdown contained in the scaffold.
 */
export function replaceGroundingDocument(
  config: MexConfig,
  filePath: string,
  previous: string,
  next: string,
  readLimit: number,
): void {
  const scaffoldFile = relative(config.projectRoot, filePath).replaceAll("\\", "/");
  resolveGroundingReviewFile(config, scaffoldFile);
  const temporary = `${filePath}.grounding-${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, next, { flag: "wx", mode: statSync(filePath).mode & 0o777 });
    resolveGroundingReviewFile(config, scaffoldFile);
    if (readBoundedText(filePath, readLimit) !== previous) {
      throw new Error("Grounding document changed before publication; review it again.");
    }
    renameSync(temporary, filePath);
  } finally {
    try { unlinkSync(temporary); } catch { /* A successful rename consumed it. */ }
  }
}
