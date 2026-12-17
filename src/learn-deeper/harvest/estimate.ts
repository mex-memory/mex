import { modelAgent } from "../../model-runner/agents.js";
import { tokenCount } from "../../model-runner/consent.js";
import { ruleFormat } from "../../knowledge/rule-files.js";
import type { PinnedTree } from "../git.js";
import { promptEstimate, quoteCeiling } from "../plan.js";
import { maintainerLine, packMore, packUnits, prUnits, renderUnits, unitKey, type OpenPack, type PRUnit } from "../pr-units.js";
import { triageParts } from "../triage.js";
import type { Candidate, CandidateCounts, HarvestEvidenceSize, HarvestOptions } from "./types.js";

// The request budget bounds forge work independently. This is a total projected
// token bound, with no share reserved for or charged against a source kind.
export const DEFAULT_HARVEST_BUDGET = 960_000;
export const BYTES_PER_TOKEN = 3.6;
export const WRITER_CHAR_LIMIT = 90_000;
export const DOC_CHAR_LIMIT = 90_000;
export const PATTERNS_PER_BATCH = 8;
export const ESTIMATED_GATE_BATCH = 48;

export interface Census {
  candidates: CandidateCounts;
  documentBytes: number;
  ruleWords: number;
  ruleWordsPerKiB: number;
  decisions: number;
  agentFiles: number;
  prUnits: number;
  units: number;
  triageBatches: number;
  triageCharacters: number;
  /** Present on a fresh read. The legacy size still anchors the original spending ceiling. */
  triagePromptBytesSaved?: number;
  /** Additional savings in the displayed quote from the grouped PR headers. */
  triageFileBytesSaved?: number;
  docBatches: number;
}

const DECISION_LINE = /\b(?:next major|next minor|next release|next branch|out of scope|not in core|belong in (?:the )?core|bundle size|breaking change)\b|\x60next\x60/iu;
const AGENT_FILE = /(?:^|\/)(?:AGENTS(?:\.override)?|CLAUDE(?:\.local)?|GEMINI)\.md$|^\.(?:cursor|claude)\/rules\//iu;

function noteCandidate(counts: CandidateCounts, candidate: Candidate): { documentBytes: number; ruleWords: number; decisions: number } {
  counts[candidate.kind] = (counts[candidate.kind] ?? 0) + 1;
  if (candidate.kind === "doc") {
    return {
      documentBytes: Buffer.byteLength(candidate.text),
      ruleWords: [...candidate.text.matchAll(/\b(?:must|should|don['’]t|always|never|please)\b/giu)].length,
      decisions: 0,
    };
  }
  const text = candidate.lines?.filter(maintainerLine).map(line => line.text) ?? [candidate.text];
  return { documentBytes: 0, ruleWords: 0, decisions: text.filter(line => DECISION_LINE.test(line)).length };
}

function agentInstructionFiles(paths: Iterable<string>): number {
  let count = 0;
  for (const path of paths) if (ruleFormat(path) || AGENT_FILE.test(path)) count++;
  return count;
}

// Version 24 is the layout the harvest limit was calibrated against. Its header
// includes the code-sharing note. The live text-only prompt no longer carries the
// hunk bytes this saving is subtracted from, so the note has to be counted here.
const TRIAGE_HEADER_DELTA = Buffer.byteLength(triageParts([], 22, true).fixed) - Buffer.byteLength(triageParts([], 24, true).fixed);

function measureBatch(batch: readonly PRUnit[]) {
  const legacy = renderUnits(batch).text;
  const fileBytesSaved = batch.reduce((sum, unit) => unit.groupedHeader
    ? sum + Buffer.byteLength(unit.header) - Buffer.byteLength(unit.groupedHeader) : sum, 0);
  return { characters: legacy.length, fileBytesSaved,
    saved: TRIAGE_HEADER_DELTA + Buffer.byteLength(legacy) - Buffer.byteLength(renderUnits(batch, { shareHunks: true }).text) };
}

const EMPTY_BATCH_MEASURE = { characters: 0, saved: 0, fileBytesSaved: 0 };

function sameFragments(left: readonly PRUnit[], right: readonly PRUnit[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

export function censusFor(candidates: readonly Candidate[], tree: Pick<PinnedTree, "paths">): Census {
  const counts: CandidateCounts = {};
  let documentBytes = 0, ruleWords = 0, decisions = 0;
  const docs: Candidate[] = [];
  for (const candidate of candidates) {
    const noted = noteCandidate(counts, candidate);
    documentBytes += noted.documentBytes;
    ruleWords += noted.ruleWords;
    decisions += noted.decisions;
    if (candidate.kind === "doc") docs.push(candidate);
  }
  const units = prUnits(candidates, true), batches = packUnits(units);
  let triageCharacters = 0, triagePromptBytesSaved = 0, triageFileBytesSaved = 0;
  for (const batch of batches) {
    const measured = measureBatch(batch);
    triageCharacters += measured.characters;
    triagePromptBytesSaved += measured.saved;
    triageFileBytesSaved += measured.fileBytesSaved;
  }
  return { candidates: counts, documentBytes, ruleWords, ruleWordsPerKiB: documentBytes ? ruleWords * 1024 / documentBytes : 0, decisions,
    agentFiles: agentInstructionFiles(tree.paths()),
    prUnits: units.filter(unit => unit.header.startsWith("=== PR #")).length, units: units.length,
    triageBatches: batches.length, triageCharacters, triagePromptBytesSaved, triageFileBytesSaved,
    docBatches: packDocumentSources(docs).length };
}

/** The deferred offer replaces this quote with the fixed budget, so the tree is not scanned. */
export function emptyCensus(): Census {
  return { candidates: {}, documentBytes: 0, ruleWords: 0, ruleWordsPerKiB: 0, decisions: 0, agentFiles: 0,
    prUnits: 0, units: 0, triageBatches: 0, triageCharacters: 0, triagePromptBytesSaved: 0, triageFileBytesSaved: 0, docBatches: 0 };
}

export function censusLine(census: Census): string {
  const reviews = (census.candidates.conversation ?? 0) + (census.candidates["review-summary"] ?? 0) + (census.candidates["review-thread"] ?? 0);
  if (census.ruleWords && census.ruleWords >= Math.max(census.decisions * 3, reviews)) return "Most of the rule language we counted was in contributor docs.";
  if (census.decisions) return "We found team decisions in pull request discussions.";
  if (reviews) return "We found maintainer expectations in pull request discussions.";
  if (census.agentFiles) return "We found agent instruction files already in this repository.";
  return "We found little written guidance in this window.";
}

/** The offer's short "what it found" phrase. The dry run keeps {@link censusLine}. */
export function censusPhrase(census: Census): string {
  const line = censusLine(census);
  if (line.startsWith("Most of the rule language")) return "rule language in contributor docs";
  return line.replace(/^We found /u, "").replace(/\.$/u, "");
}

export function packDocumentSources(docs: readonly Candidate[]): Candidate[][] {
  const byFile = new Map<string, Candidate[]>();
  for (const doc of docs) if (doc.path) {
    const group = byFile.get(doc.path) ?? [];
    group.push(doc);
    byFile.set(doc.path, group);
  }
  const batches: Candidate[][] = [];
  let batch: Candidate[] = [], size = 0;
  const flush = () => {
    if (batch.length) batches.push(batch);
    batch = [];
    size = 0;
  };
  for (const file of byFile.values()) {
    const length = file.reduce((sum, doc) => sum + doc.text.length + (doc.path?.length ?? 0) + 16, 0);
    if (batch.length && size + length > DOC_CHAR_LIMIT) flush();
    for (const doc of file) {
      const current = doc.text.length + (doc.path?.length ?? 0) + 16;
      if (batch.length && size + current > DOC_CHAR_LIMIT) flush();
      batch.push(doc);
      size += current;
    }
  }
  flush();
  return batches;
}

function projectedRules(census: Census) {
  const counts = census.candidates;
  const inputs = Object.values(counts).reduce((total, count) => total + (count ?? 0), 0) - (counts.doc ?? 0);
  const observations = Math.ceil(inputs / 5);
  const norms = Math.ceil(observations / 3);
  const docs = census.docBatches ? Math.max(1, Math.ceil(census.ruleWords / 5)) : 0;
  return { inputs, observations, norms, docs };
}

function ceilingStages(census: Census, agent: HarvestOptions["agent"]) {
  // Keep the original allowances so a calibrated quote cannot change which calls fit.
  const overhead = agent === "codex" ? 16_000 : tokenCount(promptEstimate("", agent, 0));
  const counts = census.candidates;
  const { inputs, observations, norms, docs } = projectedRules(census);
  const withPairs = Math.min(norms, Math.ceil(((counts["review-thread"] ?? 0) + (counts.revert ?? 0)) / 12));
  const input = (chars: number) => Math.ceil(chars / BYTES_PER_TOKEN);
  const triage = census.triageBatches * (overhead + input(3_000)) + input(census.triageCharacters) + observations * 90;
  const writer = inputs ? (Math.max(1, Math.ceil(observations * 550 / WRITER_CHAR_LIMIT)) + Number(census.prUnits >= 30 || census.triageBatches > 1))
    * overhead + observations * 155 + norms * 175 : 0;
  const documents = census.docBatches * overhead + input(census.documentBytes) + docs * 200;
  const patternBatches = Math.ceil(withPairs / PATTERNS_PER_BATCH);
  const pattern = patternBatches * overhead + withPairs * 1_100;
  const patternRepair = Math.ceil(patternBatches / 2) * overhead;
  const gate = Math.ceil((norms + docs) / ESTIMATED_GATE_BATCH) * overhead + (norms + docs) * 380;
  return { triage, writer, documents, pattern, patternRepair, gate };
}

function stageTotal(stages: ReturnType<typeof ceilingStages>): number {
  return stages.triage + stages.writer + stages.documents + stages.pattern + stages.patternRepair + stages.gate;
}

type CensusPurpose = "quote" | "harvest";

// The 13 paired medium-effort replays saved 76,808 input and output tokens
// after removing 123,328 bytes of file lists. Other runners use the input proxy.
const CLAUDE_FILE_BYTES_PER_TOKEN_SAVED = 1.6;

export function estimateCensus(census: Census, agent: HarvestOptions["agent"], purpose: CensusPurpose = "quote") {
  const allowances = ceilingStages(census, agent);
  const ceiling = quoteCeiling(stageTotal(allowances));
  const claude = modelAgent(agent) === "claude";
  // Two sets of Codex runs calibrate these stages. Triage follows the packed text
  // plus about 5K per batch. Later stages use measured shares of the original allowances.
  const stages = agent === "codex" ? {
    triage: census.triageBatches * 5_000 + Math.ceil(census.triageCharacters / BYTES_PER_TOKEN),
    writer: Math.round(allowances.writer * 0.56),
    documents: Math.round(allowances.documents * 0.50),
    pattern: Math.round(allowances.pattern * 0.08),
    patternRepair: Math.round(allowances.patternRepair * 0.12),
    gate: Math.round(allowances.gate * 0.60),
  } : { ...allowances };
  if (claude && purpose === "quote" && census.triagePromptBytesSaved !== undefined) {
    // The measured Claude backfill spent about 840K on 26 triage calls (including a retry).
    // Above the packed evidence estimate, full batches took about 20K each for
    // prompt overhead, denser tokenization and thinking. Scale the variable part
    // with the text so a short read doesn't pay for a full batch in the quote.
    const variable = Math.min(census.triageBatches * 17_000, Math.ceil(census.triageCharacters / 2.7));
    stages.triage = Math.ceil(census.triageCharacters / BYTES_PER_TOKEN) + census.triageBatches * 3_000 + variable;
    // The same run used only 5.4K on patterns and repair. Reduce the forecast
    // using the same ratios as Codex and retain the hard allowance.
    stages.pattern = Math.round(allowances.pattern * 0.08);
    stages.patternRepair = Math.round(allowances.patternRepair * 0.12);
  }
  if (census.triagePromptBytesSaved !== undefined) {
    // The read can size triage directly. Draft counts and evidence are only known
    // later, so credit only the input bytes saved by shortening one ID per row.
    // Admission still sizes every actual prompt.
    const shortIdBytesSaved = 60; // At least 64 hex digits replaced by at most four characters.
    const { observations, norms, docs } = projectedRules(census);
    const tokensSaved = (bytes: number) => Math.trunc(bytes / BYTES_PER_TOKEN);
    stages.triage = Math.max(0, stages.triage - tokensSaved(census.triagePromptBytesSaved));
    stages.writer = Math.max(0, stages.writer - tokensSaved(observations * shortIdBytesSaved));
    stages.gate = Math.max(0, stages.gate - tokensSaved((norms + docs) * shortIdBytesSaved));
  }
  if (purpose === "quote" && census.triageFileBytesSaved !== undefined) {
    const bytesPerToken = claude ? CLAUDE_FILE_BYTES_PER_TOKEN_SAVED : BYTES_PER_TOKEN;
    stages.triage = Math.max(0, stages.triage - Math.trunc(census.triageFileBytesSaved / bytesPerToken));
  }
  // A later call may read a shared stage prefix from cache. That saving is unmeasured, so the quote counts every input token.
  return { ...stages, total: stageTotal(stages), ceiling };
}

export function estimateHarvest(counts: CandidateCounts, agent: HarvestOptions["agent"]) {
  const all = Object.values(counts).reduce((total, count) => total + (count ?? 0), 0);
  const docs = counts.doc ?? 0, triageCharacters = (all - docs) * 700;
  const countsForCensus: Census = { candidates: counts, documentBytes: docs * 2_000, ruleWords: docs * 5, ruleWordsPerKiB: docs ? 2.56 : 0,
    decisions: 0, agentFiles: 0, prUnits: 0, units: 0, triageBatches: Math.ceil(triageCharacters / 55_000), triageCharacters,
    docBatches: Math.ceil(docs * 2_000 / DOC_CHAR_LIMIT) };
  return estimateCensus(countsForCensus, agent);
}

export const emptyHarvestEvidence: HarvestEvidenceSize = { candidates: 0, triageTokens: 0, writerTokens: 0, largestWriterTokens: 0 };

export function addHarvestEvidence(size: HarvestEvidenceSize,
  candidate: Pick<Candidate, "text" | "prText" | "code" | "related"> & Partial<Pick<Candidate, "kind" | "context" | "lines">>): HarvestEvidenceSize {
  const chars = candidate.text.length + (candidate.prText?.length ?? 0)
    + (candidate.context?.reduce((sum, line) => sum + Math.min(line.text.length, 400), 0) ?? 0)
    + (candidate.lines?.reduce((sum, line) => sum + (line.hunk?.length ?? 0) + 80, 0) ?? 80);
  if (candidate.kind === "doc") return { ...size, candidates: size.candidates + 1,
    writerTokens: size.writerTokens + Math.ceil(candidate.text.length / BYTES_PER_TOKEN) };
  return { ...size, candidates: size.candidates + 1, triageTokens: size.triageTokens + Math.ceil(chars / BYTES_PER_TOKEN),
    largestWriterTokens: size.largestWriterTokens + Number(!!candidate.code?.before && !!candidate.code.after || !!candidate.related?.reland) };
}

/**
 * Raw evidence the walk may still hold while the calibrated quote is inside the budget.
 * `projectHarvestSpend` charges every evidence token and a writer charge per candidate.
 * The quote does not. A stopped novu walk was about 1.2× the quote; short review
 * threads about 2.4×. Three times the budget stays above both, so a normal repository
 * fills the quote first. Tiny contributor sections were about 28× the quote, because
 * this bound charges each one and the document stage does not. Past this line that stops.
 */
export function harvestRawCeiling(budget: number): number {
  return budget * 3;
}

export function projectHarvestSpend(size: HarvestEvidenceSize, agent: HarvestOptions["agent"]): number {
  const overhead = tokenCount(promptEstimate("", agent, 0));
  const triage = Math.ceil(size.triageTokens * BYTES_PER_TOKEN / 55_000);
  const documents = Math.ceil(size.writerTokens * BYTES_PER_TOKEN / DOC_CHAR_LIMIT);
  const patterns = Math.ceil(size.largestWriterTokens / (12 * PATTERNS_PER_BATCH));
  const gate = Math.ceil(size.candidates / (10 * ESTIMATED_GATE_BATCH));
  return (triage + documents + patterns + gate + Number(triage > 0) + Number(triage > 1)) * overhead
    + size.triageTokens + size.writerTokens + size.candidates * 175;
}

export function forecastCounts(inventory: { merged: number; closed?: number; revert?: number; cause?: number; adr?: number; doc: number; issue?: number }): CandidateCounts {
  return { "review-thread": Math.ceil(inventory.merged / 4), conversation: Math.ceil(inventory.merged / 2),
    "review-summary": Math.ceil(inventory.merged / 10), "pr-text": Math.ceil(inventory.merged / 12),
    "closed-pr": Math.ceil((inventory.closed ?? 0) / 2), revert: inventory.revert, "cause-commit": inventory.cause,
    adr: inventory.adr, doc: inventory.doc, issue: inventory.issue };
}

/**
 * A running quote. The walk prices `accepted + prefix` on every probe; rebuilding that census
 * each time is the slow part. Closed triage batches stay measured. A new pull's text is appended.
 * A candidate that joins a pull already counted is rebuilt, because its header can change.
 */
export interface CensusQuote {
  readonly length: number;
  total(purpose: CensusPurpose, extra?: readonly Candidate[]): number;
  add(candidates: readonly Candidate[]): void;
  ensure(included: readonly Candidate[]): void;
  /** Rank order can differ from the order the batch kept. Price the order the next batch will see. */
  align(tail: readonly Candidate[]): void;
  census(): Census;
}

const EMPTY_PATHS = { paths: () => [] as string[] };

export function censusQuote(agent: HarvestOptions["agent"], tree: Pick<PinnedTree, "paths"> = EMPTY_PATHS): CensusQuote {
  return new RunningQuote(agent, tree);
}

class RunningQuote implements CensusQuote {
  private candidates: Candidate[] = [];
  private counts: CandidateCounts = {};
  private documentBytes = 0;
  private ruleWords = 0;
  private decisions = 0;
  private docs: Candidate[] = [];
  private units: PRUnit[] = [];
  private pullUnits = 0;
  private closed: PRUnit[][] = [];
  private closedCharacters = 0;
  private closedSaved = 0;
  private closedFileBytesSaved = 0;
  private open: OpenPack = { batch: [], size: 0 };
  private openMeasure = EMPTY_BATCH_MEASURE;
  private keys = new Set<string>();
  private agentCount = -1;

  constructor(private readonly agent: HarvestOptions["agent"], private readonly tree: Pick<PinnedTree, "paths">) {}

  get length(): number { return this.candidates.length; }

  total(purpose: CensusPurpose, extra?: readonly Candidate[]): number {
    if (!extra?.length) return estimateCensus(this.census(), this.agent, purpose).total;
    const probe = this.clone();
    probe.add(extra);
    return estimateCensus(probe.census(), this.agent, purpose).total;
  }

  add(extra: readonly Candidate[]): void {
    if (!extra.length) return;
    if (this.overlaps(extra)) {
      const all = [...this.candidates, ...extra];
      this.reset();
      this.ingest(all);
      return;
    }
    this.ingest(extra);
  }

  ensure(included: readonly Candidate[]): void {
    if (included.length === this.candidates.length) {
      for (let i = 0; i < included.length; i++) if (included[i] !== this.candidates[i]) { this.rebuild(included); return; }
      return;
    }
    this.rebuild(included);
  }

  align(tail: readonly Candidate[]): void {
    if (tail.length > this.candidates.length) { this.rebuild(tail); return; }
    const head = this.candidates.length - tail.length;
    for (let i = 0; i < tail.length; i++) {
      if (this.candidates[head + i] !== tail[i]) {
        this.rebuild([...this.candidates.slice(0, head), ...tail]);
        return;
      }
    }
  }

  census(): Census {
    const open = this.open.batch.length ? 1 : 0;
    return {
      candidates: { ...this.counts },
      documentBytes: this.documentBytes,
      ruleWords: this.ruleWords,
      ruleWordsPerKiB: this.documentBytes ? this.ruleWords * 1024 / this.documentBytes : 0,
      decisions: this.decisions,
      agentFiles: this.agentFiles(),
      prUnits: this.pullUnits,
      units: this.units.length,
      triageBatches: this.closed.length + open,
      triageCharacters: this.closedCharacters + this.openMeasure.characters,
      triagePromptBytesSaved: this.closedSaved + this.openMeasure.saved,
      triageFileBytesSaved: this.closedFileBytesSaved + this.openMeasure.fileBytesSaved,
      docBatches: packDocumentSources(this.docs).length,
    };
  }

  private rebuild(candidates: readonly Candidate[]): void {
    this.reset();
    this.ingest(candidates);
  }

  private overlaps(extra: readonly Candidate[]): boolean {
    for (const candidate of extra) {
      const key = unitKey(candidate);
      if (key && this.keys.has(key)) return true;
    }
    return false;
  }

  private ingest(extra: readonly Candidate[]): void {
    for (const candidate of extra) {
      this.candidates.push(candidate);
      const noted = noteCandidate(this.counts, candidate);
      this.documentBytes += noted.documentBytes;
      this.ruleWords += noted.ruleWords;
      this.decisions += noted.decisions;
      if (candidate.kind === "doc") this.docs.push(candidate);
      const key = unitKey(candidate);
      if (key) this.keys.add(key);
    }
    const fresh = prUnits(extra, true);
    for (const unit of fresh) if (unit.header.startsWith("=== PR #")) this.pullUnits++;
    this.units.push(...fresh);
    if (fresh.length) this.pack(fresh);
  }

  private pack(fresh: PRUnit[]): void {
    const before = this.open.batch;
    const packed = packMore(this.open, fresh);
    for (const batch of packed.closed) {
      const measured = sameFragments(batch, before) ? this.openMeasure : measureBatch(batch);
      this.closedCharacters += measured.characters;
      this.closedSaved += measured.saved;
      this.closedFileBytesSaved += measured.fileBytesSaved;
      this.closed.push(batch);
    }
    this.open = packed.open;
    if (sameFragments(packed.open.batch, before)) return;
    this.openMeasure = packed.open.batch.length ? measureBatch(packed.open.batch) : EMPTY_BATCH_MEASURE;
  }

  private agentFiles(): number {
    if (this.agentCount >= 0) return this.agentCount;
    this.agentCount = agentInstructionFiles(this.tree.paths());
    return this.agentCount;
  }

  private reset(): void {
    this.candidates = [];
    this.counts = {};
    this.documentBytes = 0;
    this.ruleWords = 0;
    this.decisions = 0;
    this.docs = [];
    this.units = [];
    this.pullUnits = 0;
    this.closed = [];
    this.closedCharacters = 0;
    this.closedSaved = 0;
    this.closedFileBytesSaved = 0;
    this.open = { batch: [], size: 0 };
    this.openMeasure = EMPTY_BATCH_MEASURE;
    this.keys = new Set();
  }

  private clone(): RunningQuote {
    const copy = new RunningQuote(this.agent, this.tree);
    copy.candidates = [...this.candidates];
    copy.counts = { ...this.counts };
    copy.documentBytes = this.documentBytes;
    copy.ruleWords = this.ruleWords;
    copy.decisions = this.decisions;
    copy.docs = [...this.docs];
    copy.units = [...this.units];
    copy.pullUnits = this.pullUnits;
    copy.closed = [...this.closed];
    copy.closedCharacters = this.closedCharacters;
    copy.closedSaved = this.closedSaved;
    copy.closedFileBytesSaved = this.closedFileBytesSaved;
    copy.open = { batch: [...this.open.batch], size: this.open.size };
    copy.openMeasure = { ...this.openMeasure };
    copy.keys = new Set(this.keys);
    copy.agentCount = this.agentCount;
    return copy;
  }
}
