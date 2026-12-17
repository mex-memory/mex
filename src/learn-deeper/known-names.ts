/**
 * A learned rule is shown to an agent with its label, one line, and body.
 * A backticked span is a name when it is one token (no spaces) of letters,
 * digits, or `_ . - / : $ @`. A trailing `()` is the call, not part of the name.
 * An all-lowercase word of fewer than four letters (`the`, `for`, `use`) is
 * ordinary prose, not an identifier, and is left unchecked.
 */
const TOKEN = /^[\p{L}\p{N}_.\-/:$@]+$/u;
const SHORT_WORD = /^[a-z]+$/u;
const SPAN = /`([^`\r\n]+)`/gu;

export interface NamedProposal {
  label?: string;
  oneLine?: string;
  text?: string;
  source?: { quote?: string; text?: string };
  checks?: readonly { kind: string; target?: unknown }[];
}

/** The tree reader the scope check already uses: tracked paths, then bounded text. */
export interface NameTree {
  paths(): Iterable<string>;
  readMany(paths: readonly string[]): Promise<ReadonlyArray<string | undefined>>;
}

export interface NameScan {
  paths?: string[];
  /** Text read so far. Undefined means binary, missing, or over the read bound. */
  files: Array<string | undefined>;
  next: number;
  done: boolean;
  /** Names confirmed in file text. A miss is not recorded until the scan finishes. */
  hit: Set<string>;
  pathHit: Map<string, boolean>;
}

/** How many files to read before checking whether every pending name has already matched. */
export const NAME_READ_BATCH = 64;

const scans = new Map<string, NameScan>();
const SCAN_LIMIT = 3;

export function createNameScan(): NameScan {
  return { files: [], next: 0, done: false, hit: new Set(), pathHit: new Map() };
}

/**
 * One pass per pinned commit in this process. Blobs do not change for a
 * commit, so a later batch of the same learn, or another learn of that
 * revision, reuses the files already read. A second process has its own cache.
 */
export function scanForTree(tree: { root: string; head: string }): NameScan {
  const key = tree.root + "\0" + tree.head;
  const existing = scans.get(key);
  if (existing) return existing;
  const scan = createNameScan();
  scans.set(key, scan);
  while (scans.size > SCAN_LIMIT) {
    const oldest = scans.keys().next().value;
    if (oldest === undefined || oldest === key) break;
    scans.delete(oldest);
  }
  return scan;
}

export function shownNames(text: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  // A fresh expression so one call cannot leave lastIndex set for the next.
  for (const match of text.matchAll(new RegExp(SPAN.source, "gu"))) {
    const span = match[1]!;
    if (/\s/u.test(span)) continue;
    const name = span.replace(/\(\)$/u, "");
    if (!name || name.length > 300 || !TOKEN.test(name) || !/[\p{L}\p{N}]/u.test(name)) continue;
    if (name.length < 4 && SHORT_WORD.test(name)) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

export function shownText(proposal: NamedProposal): string {
  return [proposal.label, proposal.oneLine, proposal.text].filter((part): part is string => !!part).join("\n");
}

/** Quotes and cited code stored on the proposal. Callers can pass PR titles and descriptions as well. */
export function evidenceText(proposal: NamedProposal): string {
  const parts: string[] = [];
  const push = (value: unknown) => { if (typeof value === "string" && value) parts.push(value); };
  push(proposal.source?.quote);
  push(proposal.source?.text);
  for (const check of proposal.checks ?? []) {
    const target = check?.target;
    if (!target || typeof target !== "object") continue;
    if (check.kind === "quote") {
      const quote = target as { exact?: unknown; prefix?: unknown; suffix?: unknown };
      push(quote.exact);
      push(quote.prefix);
      push(quote.suffix);
    } else if (check.kind === "fixture") {
      const pairs = (target as { pairs?: unknown }).pairs;
      if (!Array.isArray(pairs)) continue;
      for (const pair of pairs) {
        if (!pair || typeof pair !== "object") continue;
        const item = pair as { path?: unknown; before?: { text?: unknown }; after?: { text?: unknown } };
        push(item.path);
        push(item.before?.text);
        push(item.after?.text);
      }
    }
  }
  return parts.join("\n");
}

/**
 * A linter trial is the sentence "enable `no-console`" plus a check that
 * records the rule as absent from the config. That name is supposed to be
 * missing; the check withholds the lesson once the config names it.
 */
function namesIntroducedAsAbsent(proposal: NamedProposal): Set<string> {
  const patterns = new Set<string>();
  for (const check of proposal.checks ?? []) {
    if (check?.kind !== "pattern" || !check.target || typeof check.target !== "object") continue;
    const pattern = (check.target as { pattern?: unknown }).pattern;
    const count = (check as { saw?: { count?: unknown } }).saw?.count;
    if (count === 0 && typeof pattern === "string" && pattern) patterns.add(pattern);
  }
  return patterns;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `NNNN` is a number, `XXXX` a slug, and `YYYYMMDD` a date. The rest of the name must still occur. */
function placeholderRegExp(name: string): RegExp | undefined {
  if (!/N{3,}|X{3,}|YYYYMMDD/u.test(name)) return undefined;
  const body = escapeRegExp(name).replace(/YYYYMMDD/g, "\\d{8}").replace(/N{3,}/g, "\\d+").replace(/X{3,}/g, "[A-Za-z0-9_-]+");
  return new RegExp(body);
}

/**
 * A cited GitHub URL inserts `/blob/<rev>/` or `/tree/<rev>/` into the path.
 * `open-telemetry/community/guides/contributor/README.md` is the same path as
 * `.../community/blob/main/guides/contributor/README.md`.
 */
function githubRegExp(name: string): RegExp | undefined {
  if (!name.includes("/")) return undefined;
  const parts = name.split("/").filter(Boolean).map(escapeRegExp);
  if (parts.length < 2) return undefined;
  return new RegExp(parts.join("/(?:(?:blob|tree)/[^/\\s)]+/)?"));
}

function occursInText(name: string, text: string): boolean {
  if (text.includes(name)) return true;
  const gap = githubRegExp(name);
  return !!gap && gap.test(text);
}

function namesOutsideEvidence<T extends NamedProposal>(proposal: T, extra?: (proposal: T) => string | undefined,
  known?: ReadonlySet<string>): string[] {
  const names = shownNames(shownText(proposal));
  if (!names.length) return [];
  const evidence = evidenceText(proposal);
  const introduced = namesIntroducedAsAbsent(proposal);
  let pending = names.filter(name => !known?.has(name) && !occursInText(name, evidence) && !introduced.has(name));
  if (!pending.length || !extra) return pending;
  const more = extra(proposal);
  if (!more) return pending;
  pending = pending.filter(name => !occursInText(name, more));
  return pending;
}

/** A tracked path contains the name, so `CHANGELOG.md` matches `docs/CHANGELOG.md`. */
function pathHas(scan: NameScan, name: string): boolean {
  const known = scan.pathHit.get(name);
  if (known !== undefined) return known;
  const blank = placeholderRegExp(name);
  let found = false;
  for (const path of scan.paths!) {
    if (path.includes(name) || blank?.test(path)) { found = true; break; }
  }
  scan.pathHit.set(name, found);
  return found;
}

/**
 * `dir/YYYYMMDD-title.md` is a new file when `dir/` already has files and the
 * cited text or a file names `YYYYMMDD-title.md` itself.
 */
function directoryBasename(paths: readonly string[], name: string): string | undefined {
  const trimmed = name.endsWith("/") ? name.slice(0, -1) : name;
  const slash = trimmed.lastIndexOf("/");
  if (slash <= 0) return undefined;
  const parent = trimmed.slice(0, slash);
  const base = trimmed.slice(slash + 1);
  if (!base) return undefined;
  return paths.some(path => path.startsWith(parent + "/")) ? base : undefined;
}

async function findInFiles(tree: NameTree, scan: NameScan, names: readonly string[]): Promise<void> {
  const paths = scan.paths!;
  const gaps = new Map<string, RegExp>();
  for (const name of names) {
    const gap = githubRegExp(name);
    if (gap) gaps.set(name, gap);
  }
  const missing = () => names.filter(name => !scan.hit.has(name));
  const absorb = (from: number) => {
    for (const name of missing()) {
      const gap = gaps.get(name);
      for (let i = from; i < scan.files.length; i++) {
        const text = scan.files[i];
        if (text && (text.includes(name) || gap?.test(text))) { scan.hit.add(name); break; }
      }
    }
  };
  absorb(0);
  // The first slice is small so a name in an early file does not read the
  // whole tree. Anything still missing is read in one batch: a miss should
  // cost two reader calls, not one call per handful of files.
  while (missing().length && scan.next < paths.length) {
    const start = scan.files.length;
    const end = scan.next === 0 ? Math.min(paths.length, NAME_READ_BATCH) : paths.length;
    const bodies = await tree.readMany(paths.slice(scan.next, end));
    for (let i = 0; i < end - scan.next; i++) scan.files.push(bodies[i]);
    scan.next = end;
    absorb(start);
  }
  if (scan.next >= paths.length) scan.done = true;
}

/**
 * Names in the text shown to agents that are not in the entry's evidence and
 * not in the pinned tree. Empty means the entry may be saved.
 */
export async function unknownNames<T extends NamedProposal>(tree: NameTree, proposal: T, scan: NameScan,
  extra?: (proposal: T) => string | undefined): Promise<string[]> {
  const { dropped } = await partitionKnownNames(tree, [proposal], scan, extra);
  return dropped[0]?.names ?? [];
}

/** Split a batch. Order of the kept proposals matches the input. */
export async function partitionKnownNames<T extends NamedProposal>(tree: NameTree, proposals: readonly T[], scan: NameScan,
  extra?: (proposal: T) => string | undefined, known?: ReadonlyMap<T, ReadonlySet<string>>): Promise<{ kept: T[]; dropped: Array<{ proposal: T; names: string[] }> }> {
  const rows = proposals.map(proposal => ({ proposal, names: namesOutsideEvidence(proposal, extra, known?.get(proposal)) }));
  if (rows.every(row => !row.names.length)) return { kept: [...proposals], dropped: [] };
  const paths = scan.paths ??= [...tree.paths()];
  let needsFile = false;
  for (const row of rows) {
    if (!row.names.length) continue;
    row.names = row.names.filter(name => !pathHas(scan, name));
    if (row.names.length) needsFile = true;
  }
  if (needsFile) {
    const proofs = new Map<string, string[]>();
    const wanted: string[] = [];
    for (const row of rows) for (const name of row.names) {
      const base = directoryBasename(paths, name);
      const keys = base && base !== name ? [name, base] : [name];
      proofs.set(name, keys);
      wanted.push(...keys);
    }
    await findInFiles(tree, scan, [...new Set(wanted)]);
    for (const row of rows) row.names = row.names.filter(name => !(proofs.get(name) ?? [name]).some(key => scan.hit.has(key)));
  }
  return {
    kept: rows.filter(row => !row.names.length).map(row => row.proposal),
    dropped: rows.flatMap(row => row.names.length ? [{ proposal: row.proposal, names: row.names }] : []),
  };
}
