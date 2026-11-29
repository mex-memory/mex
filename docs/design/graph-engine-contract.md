# Graph engine contract (version 4)

How Node runs `mex-graph`, the Rust graph engine (OSS-73). Node keeps discovery, the maintenance envelope (lease, candidate, validate, publish by pointer), jobs and the CLI. The engine parses, extracts and resolves graph rows. `build` writes a complete schema v5 candidate. `refresh` and `serve` write v5 overlays. `stage` streams rows for Node's schema v4 writer.

`CONTRACT_VERSION` in `native/engine/core/src/lib.rs` and Node's `GRAPH_ENGINE_CONTRACT` in `src/graph/native-engine.ts` must both be 4. Incompatible changes bump both. Node refuses an engine whose version differs.

## Modes

| Command | Does | Lifetime |
|---|---|---|
| `mex-graph version` | Prints `{"engine":"mex-graph","version":"…","contract":4}` | exits |
| `mex-graph languages` | Prints the language registry: id, level, extensions, grammar version, adapter version | exits |
| `mex-graph build --request <file>` | Builds a candidate graph from scratch | one job |
| `mex-graph stage --request <file>` | Streams extracted and resolved rows for Node's schema v4 writer | one job |
| `mex-graph refresh --request <file>` | Writes an overlay against a published base | one job |
| `mex-graph serve --request <file>` | Keeps one checkout warm and takes edits on stdin | until stdin closes or the parent exits |
| `mex-graph facts <file>` | Prints one file's facts as JSON, for people and tests | exits |

## Language adapters

`native/engine/langs/registry.toml` lists `[[language]]` entries with
`id`, `folder` and `level` (`basic` or `full`). Each entry uses
`<folder>/<id>.toml` under `langs/`. The config declares `grammar`,
`adapter_version`, `extensions` and the `[functions]`, `[classes]`,
`[imports]` and `[calls]` tables. Table keys are named syntax node kinds.
Values select the name using dot-separated field names or zero-based named
child indexes. See [Adding a language adapter](graph-engine-adding-a-language.md).

Cargo embeds the registry and configs in the binary. The grammar names select
prelinked grammars. Basic entries use the configured rules for extraction.
Full entries route to their language's native extractor and resolver.
The engine loads full entries before basic entries and uses registry order
within each level. Each extension has one owner, compared without ASCII case.
The first valid entry owns it. A bad or conflicting entry is skipped as a unit
and produces a warning on stderr. Node owns repository discovery for the
shipped extensions.

`mex-graph languages` prints a JSON array in load order. Each object has
`id`, `level`, `extensions` (with leading dots), `grammarVersion` and
`adapterVersion`. One entry looks like this.

```json
{"id":"python","level":"full","extensions":[".py"],"grammarVersion":"0.21.0","adapterVersion":1}
```

## Starting a job

1. Node writes the request to a private job file and spawns the engine with an allowlisted environment. For a database job the request sits beside the candidate.
2. The native engine validates the request and starts its memory, deadline and parent guard. The WASI host owns these checks for the module. Source reads begin after the start barrier.
3. Node writes `start\n`. The engine works and writes events on stdout, one JSON object per line. Logs go to stderr.

The parent validates a complete candidate before updating the checkout
pointer. A killed engine aborts that job. A surviving parent removes its
request, source spool and candidate. After a killed parent, a subsequent
writer reclaims the dead lease and its owned job files and directories.
The lease is published with complete owner data in one filesystem operation.

## Request

```json
{
  "contract": 4,
  "mode": "build",
  "root": "/abs/path/to/checkout",
  "files": [{ "path": "src/app.py", "size": 1234 }],
  "configs": ["tsconfig.json", "pyproject.toml"],
  "languages": ["python"],
  "output": "/abs/index/graph-tmp-<pid>-<token>.db",
  "base": null,
  "changed": [],
  "factsCache": "/abs/mex-home/facts",
  "limits": { "memoryMb": 1024, "deadlineMs": 1800000, "threads": 8 }
}
```

- `files` gives the git-aware paths Node discovered, with sizes. `configs` accepts repository-relative paths or objects with a repository-relative `path` and captured `source` text. The engine reads named files and configs only under `root`. For ECMAScript staging, Node supplies the tsconfig, jsconfig and package.json texts from discovery so resolution uses that snapshot.
- `languages` names the registry ids this engine run handles.
- For `build`, `output` is the absolute path to a new candidate in an existing folder. Temporary files sit beside it. For `stage`, set `mode` to `"stage"`. The engine ignores a supplied `output` path or `null` and opens no database.
- `base` and `changed` are set for `refresh`. `base` is the absolute path of the published v5 base and is opened read-only. An optional `overlay` names the current published overlay for that base. `changed` lists repository-relative paths, including deletions. `files` still lists the complete current corpus. The engine compares its complete input to the current publication, so omitted hints cannot hide a change.
- `factsCache` optionally names an absolute directory for disposable file-local facts. In `facts-v2.db`, workers encode complete facts as binary records and group them into Zstandard-compressed blocks. The SQLite index keys records by path, language adapter version, facts and framework-capture versions, and source SHA-256. Reads verify the block checksum, decode bounds, record format, path, language and source hash. A single writer commits the blocks in one transaction and evicts the oldest blocks as needed. The payload budget is 12 KiB per observed source file, bounded to 64–256 MiB, and a smaller checkout never reduces a shared cache's budget. Missing, incompatible, corrupt, contended and oversized entries are ordinary misses.
- `stage` uses the same guard and start barrier as `build` and resolves across the full extracted set. The request language ids are `python` for `.py`, `typescript` for `.ts`, `.mts` and `.cts`, `tsx` for `.tsx`, `javascript` for `.js`, `.mjs` and `.cjs`, `jsx` for `.jsx`, `rust` for `.rs`, and `csharp` for `.cs`.
- `build` includes framework rows. Stage requests opt in by sending `"frameworks": true`. A binary that handled the pass sets `frameworksResolved` on its staged events so Node can skip framework extraction for those files. If a file falls back because the native read differed from discovery, Node recomputes framework rows from the captured corpus.

### Routing and fallback

Node selects `MEX_GRAPH_ENGINE`, the installed platform executable, or a
checkout build under `native/engine/target/{release,debug}`, in that order.
An explicit override selects that path for native execution. A `.wasm`
override selects a specific WASI module. Node checks the engine contract
before starting maintenance. A missing or blocked native executable uses
the WASI module shipped with `mex-agent`.

The default engine languages are TypeScript, JavaScript, Python, Rust and
C#. Set `MEX_GRAPH_ENGINE_LANGUAGES` to the exact comma-separated set to
enable. TypeScript includes TSX and JavaScript includes JSX. An empty value
uses Node for all languages. Schema v5 is the default for a fully covered
corpus. Set `MEX_GRAPH_STORAGE=v4` to use the Node writer with engine staging.
Node also uses it if a language in the corpus is outside the selection.
If neither engine can run, Node's tree-sitter extractors publish schema v4
and Health shows `GRAPH_ENGINE_FALLBACK`. Status reports `engineRuntime`
as `native`, `wasi` or `node`. Health also explains a switch to WASI.

The trusted WASI module uses the `node:wasi` Preview 1 host already
available in supported Node releases. It uses one extraction thread and
supports `build`, `refresh` and `stage`. It uses private filesystem mounts
for the checkout, staged sources and job files. The optional `moduleRoot`
carries the original checkout path for absolute module resolution.
WASI skips the shared facts cache and the Rust phase timing sink. The Node
host measures and guards the whole WASI subprocess. Resident `serve` needs
native threads. WASI checkouts use one-shot refresh after edits settle.
Node's Preview 1 API is experimental. The WASI child disables V8 fast API
calls after a Node 22 GC crash in WASI filesystem calls.
[Node WASI documentation](https://nodejs.org/api/wasi.html)

The build manifest includes the extractor, resolver, grammar, corpus policy
and config identities. The compiler-era manifest differs, so old snapshots
are stale and explicit maintenance rebuilds their facts before they can
serve reads. TypeScript and JavaScript keep their ordinal node ids on
the engine. ECMAScript extractor version 3 captures the initializer's
parameter list, type parameters, async modifier and written return type
in the signature of a function bound to a variable. Body hashes and
sketches still come from the declaration's source.

### Memory limits

One-shot jobs get one eighth of installed RAM, rounded to MiB, with a
256 MiB floor and a 4096 MiB native ceiling. The WASI ceiling is 3072 MiB,
below wasm32's 4 GiB address space. Its guard measures the whole WASI host
process. Installed RAM keeps the cap stable as the operating system fills
and reclaims file caches. These fractions leave room for the parent and
other processes, while the floor gives small hosts a usable budget.

The warm registry gets one sixteenth of installed RAM, with a 128 MiB
floor and a 2048 MiB ceiling. Each resident engine gets the same cap as
the registry. The registry also accounts for the engines' combined RSS
and the extra Node memory held for warm checkouts.

When a parallel job reaches the cap, Node discards its output and retries
once at the same cap with one extraction thread. WASI and other
single-threaded jobs are already at the minimum. If the retry fails or
the job was already serial, maintenance stops and keeps the current
publication. `mex graph status` and Health show
`GRAPH_ENGINE_MEMORY_LIMIT` with the cap reached.

### Published schema v5 candidates

When all indexed languages are engine-owned and schema v5 is selected,
Node uses `build` for rebuild and `refresh` over a compatible v5 base. It
writes the captured source text into one private pack file and supplies its
`sourceDirectory`, the pack's basename as `sourcePack`, and for each captured
file `staged: [offset, length]`, the byte range of its UTF-8 text in the pack,
with `contentHash`, `modifiedAt` and `extractorVersion` from contained
discovery. The pack name is letters, digits, `-` and `_` followed by `.pack`,
and must resolve inside `sourceDirectory`. A range is at most 4 MiB. One pack
replaced one file per source in contract 4: on Windows each staged file cost a
create, an on-access scan, two path resolutions and an open. A refresh can omit
the range for files whose hashes it already proved; the engine then reads the
checkout. The child verifies the expected hash whenever it reads source for
extraction or full-text indexing, so a range never yields bytes Node did not
hash. A standalone request without
captured hashes reads and hashes its sources before consulting the cache.
The optional `observationRoot`, `sourceIdentity` and `utf8Size` carry Node's
checkout-local stat observations. A later maintenance job can reuse a hash
from the audited snapshot if the root and full-width file identity match.
It can also reuse `walkObservation` after checking the recorded directory
identities and applying the current ignore rules.
Node rechecks the complete captured corpus, exact config and Git refs before
publishing. The working-tree status scan starts after synchronous capture.
Node retries an incomplete Git read once. Only comparable ref observations
can establish a branch or HEAD change. An unavailable working-tree status is
diagnosed separately from source or config drift.
The optional `buildMetadata` carries exact Git, manifest, corpus and coverage
provenance for publication. The field `buildMetadata.compilerVersion`
and schema v5 column `snapshot.compiler_version` carry the engine identity
`mex-graph-contract-3`. It names the rows the engine writes, which contract 4
did not change, so contract 3 graphs remain refresh bases. The engine stores the metadata relationally and adds the
health counts from the files it wrote. It writes all declarations, including
framework routes, before writing edges and unresolved references in a base.
A standalone engine benchmark may omit the publication fields. Node retains
the lease and validates the finished candidate and its base before advancing
the pointer. An incompatible base requires a one-time build. If more than
`max(200, ceil(0.1 * files))` paths would be shadowed, Node tries the sibling
bases and writes a new base if none admits a bounded overlay.

#### Overlay rows

The overlay owns the complete rows of every path in `shadow_files`, including
the tombstones of deleted paths. Edges and unresolved references belong to
their source file. Fingerprint neighbours belong to the fingerprint's file,
so a changed call can also shadow a file on the other end. `file_resolution`
records an outgoing projection digest in public-ID space. Both edit
modes compare with the current publication. They reuse position-independent
resolution, resolve changed references, and follow recorded dependencies
when a declaration or module surface changes. See
[Incremental resolution](graph-engine-incremental.md) for the private
records, dependency rules and complete-resolution cases.

The private `refresh_format` in `meta` versions the resolver inputs separately
from schema v5 and JSONL. Prefix `9` applies the importing file's Node module
format to ECMAScript module resolution and tracks type-only imports with an
explicit `resolution-mode` separately. It keeps the path and lookup dictionaries and
page-packed base projection frames.
A registry containing basic adapters appends a digest of their config and
extraction identities to the private format value. The same identities key
their file facts. An edit to a basic source rechecks the basic name index so
new, removed or duplicate names can change matches in other files.
A format mismatch returns `graph_refresh_base_incompatible` and sends
maintenance through the one-time base build path.

Files reuse the base key for the same repository path. Nodes reuse the base
key for the same 16-byte public id. New keys start above `2^40`. Interned
names use the same rule with the name as their identity. An edge, call
candidate or fingerprint neighbour can therefore refer to a node on either
side by integer key. An unshadowed base edge that targets a surviving shadowed
node finds its replacement at the same key. Readers attach `overlay_info`'s
base read-only and remove all base rows owned by a shadowed path before adding
the overlay rows. The overlay carries complete checkout-level snapshot,
coverage, alias and grounding metadata. Search matches both physical indexes
and ranks against the live corpus's BM25 statistics.

## Readers

The TypeScript and Go graph readers both read published schema v4 and v5
graphs. They inspect `PRAGMA main.user_version` on the database selected by
the checkout pointer. The next eligible refresh or rebuild writes a v5
base from a v4 graph. For v5, the Go hook attaches at most one read-only
base and applies the overlay's file ownership rules. Its queries use the
integer keys and export symbol IDs as `kind:hex`. A row in
`unresolved_calls` with one call candidate contributes a through-call to
that symbol. Callback-synthesis rows describe inferred invocation of a
parameter and carry the argument's location. The Go reader excludes them
from callers, callees, impact, tests and inter-file call counts. The
separate value-reference row reports where the function was passed.

Basic call and import hints use the existing `resolutionMethod: "basic"`
and `confidence: 0` edge fields. Schema v4 stores the method text and
schema v5 interns it in `resolution_methods`. These rows are available to
typed edge readers with their label. Node and Go omit them from resolved
callers, callees, impact and cards. A parsed basic file records
`coverage.reason = 'basic'` while its declarations and lexical containment
remain readable. That coverage is incomplete for call resolution, so an
empty Go callers answer is unknown. Failed parses keep their parse-failure
coverage.

## Events

```json
{"type":"progress","phase":"parse","done":1024,"total":1454}
{"type":"result","files":1454,"nodes":15516,"edges":34653,"coverageGaps":2,"usage":{"wallMs":1500,"cpuMs":2130,"peakRssMb":310}}
{"type":"error","code":"graph_contract_mismatch","message":"the request is contract 1, this engine is 4"}
```

- `build` and `refresh` report `progress` while writing the candidate and record per-file coverage gaps there. `stage` reports each file as described below.
- `result` is the last line of a successful native job. The WASI host follows it with a `usage` frame for the host and its worker. `files`, `nodes` and `edges` count the resulting graph, including the base and overlay union for a refresh. `filesReextracted` counts files parsed on a cache miss. `shadowedFiles` is the overlay path count for refresh. `coverageGaps` counts skipped files, failed parses and files with basic resolution. Node owns validation, publication and usage logging.
- Usage includes elapsed and CPU milliseconds and peak RSS in MiB. The log sums CPU over all attempts and records engine RSS separately in `server_rss_mb`. Resident replies carry cumulative CPU and peak RSS. Node records CPU deltas in the per-minute warm usage rows. A killed child contributes its last reported sample if one reached the parent.

`MEX_GRAPH_PHASE_TIMINGS` also enables the engine's JSONL timing records
(`engine.build`, `engine.refresh`, `engine.stage`, and `engine.serve`). The engine appends to
the same sink as Node without adding events to stdout. `worker.*` phases sum
elapsed time across extraction threads and overlap the `extract` wall
time. Fingerprint generation is included in `worker.parseExtract`.
`resolve` builds the cross-file resolution. `project` includes delivery of
the resulting per-file rows, including the v5 relationship-writing callback.
The `v5.*` totals include their nested phases, such as source indexing
within declarations and FTS optimization within finalization.

### Stage events

`stage` emits one `staged` or `file` line per requested file in request order, followed by `result`. Each edge appears in the file event that owns its source node. Its target may appear in a later event. File lines and result counts are deterministic across extraction thread counts. Node discards the stream if the job fails. If a file is skipped or its content hash differs from discovery, Node extracts that file from the captured source and demotes engine edges whose targets are missing.

```json
{"type":"staged","path":"src/bad.py","contentHash":"3ec855ca91c31025b83d98cffb246849cb3f384768ec3d65ee834cce02789931","size":6,"language":"python","parseStatus":"failed","health":{"status":"failed","diagnosticCount":1,"missingCount":0,"errorCoverage":0.8333333,"diagnostics":[{"type":"ERROR","startLine":1,"endLine":1}]},"nodes":[],"edges":[],"unresolved":[]}
{"type":"file","path":"README.md","status":"skipped","reason":"no adapter yet"}
```

- A skipped `file` has the requested `path`, `status` of `"skipped"` and a `reason` from build coverage (`"no adapter yet"`, `"missing"`, `"outside the repository"` or `"read failed"`).
- A `staged` event has the repository-relative `path`, exact-byte SHA-256 `contentHash` (64 lowercase hex characters), byte `size` and `language` id. `parseStatus` and `health.status` are both `"ok"`, `"partial"` or `"failed"`. `health.diagnosticCount` counts error nodes and `health.missingCount` counts missing nodes. `health.errorCoverage` is the extractor's single-precision coverage fraction. `health.diagnostics` carries up to 100 locations from the facts, each with `type`, `startLine` and `endLine`. Failed parses carry health and empty `nodes`, `edges` and `unresolved` arrays.

#### Python rows

- `nodes` follow definition order with excluded definitions filtered out. Each node has `id`, `kind`, `name`, `qualifiedName`, `filePath`, `language`, `startLine`, `endLine`, `startColumn`, `endColumn`, `identityKey` and `isExported`. The text `id` and NUL-separated `identityKey` use the tree-sitter signature profile. `containerId` is present when the immediate lexical parent is also written. `signature` is present when nonempty. `docstring` and `returnType` are present when captured, and `isAsync` is present on functions and methods. `bodyHash` is the adapter's normalized-body SHA-256 in lowercase hex, present on body kinds. A sketch adds `minhash` (64 unsigned 32-bit integers) and `tokenCount`.
- `edges` contain `source` and `target` text node ids, `kind`, `line`, `provenance` of `"tree-sitter"`, `confidence` of `1` and `resolutionMethod`. Both endpoints must be written nodes, and the source belongs to the current file. `contains` edges come first in child definition order. They use the child's `startLine`, omit `column` as in `stageTreeFile` and carry `resolutionMethod` of `"lexical-containment"`. Resolver edges (`calls`, `instantiates`, `extends`, `imports`) follow in resolver order, carry a `column` and use `"engine-python"`.
- Each `unresolved` entry has `fromNodeId`, `referenceName`, `referenceKind` of `"calls"`, `filePath`, `language` of `"python"`, `line`, `column`, `status` of `"unresolved"`, `resolver` of `"engine-python"` and `metadata` with a string `reason` such as `"untyped_receiver"`. The source is the nearest enclosing written node, with the file node as the module-level source. The name, line and column describe the called name. Entries follow call order. Node's store derives `refKey`.

#### TypeScript and JavaScript rows

- Nodes use the ordinal profile established by the former compiler route for `id` and `identityKey`. They carry `containerId`, names, file and language, spans, and `isExported`. `docstring`, `signature`, `visibility`, `isAsync`, `isStatic`, `isAbstract`, `decorators`, `typeParameters` and `returnType` are included when present. Body kinds carry `bodyHash`, `minhash` and `tokenCount`. The engine derives display text from syntax.
- `contains` uses the child's start line and column and `lexical-containment`. Resolved `calls`, `instantiates`, `imports`, `extends`, `implements` and `references` use `engine-ecmascript`. Resolved edges carry the written `metadata.targetName` and the target's `metadata.targetQualifiedName`. Structural and direct reference edges use `typescript-compiler` provenance and confidence 1, following the v4 compiler-route row convention. Callback edges use `callback-synthesis` and confidence 0.85. Their line and column describe the argument site, with `evidence[].wiringSite` giving its file and coordinates.
- Unresolved entries use the corresponding reference kind, the written name and site, `status: "unresolved"`, `confidence: 0`, `candidates: []` and `resolver: "engine-ecmascript"`. The metadata includes the reason. The Node fallback resolver leaves these references as emitted.
- When present, `imports` contains the named import bindings for the file. Bindings carry the local name, imported name, module specifier, type-only flag, binding key, site metadata and any resolved file path and target id.

Lines across all stage rows and diagnostics are 1-based. Columns are 0-based UTF-16 code units. Node fills `updatedAt` on nodes and supplies the derived or operational `FileRecord` fields (`nodeCount`, `errors` from `health.diagnostics`, the diagnostic counters and coverage from `health`, `modifiedAt`, `indexedAt`, `extractorVersion`).

#### Rust and C# rows

Rust and C# use the tree-sitter signature profile, including declaration ordinals for repeated signatures. Both persist visibility, and C# persists static and abstract flags. The body hash uses the declaration's original lines and the sketch uses the pinned grammar's leaf kinds on those lines. Resolution uses lexical scope, Rust module paths and `use` bindings, or C# namespaces and `using` directives. Each unresolved reference keeps its written name and site, with an `engine-rust` or `engine-csharp` resolver and a snake-case reason. The Rust resolver can follow named re-exports and abstains on untyped member receivers. C# selects a qualified static member only when the visible type and method are unambiguous.

#### Basic rows

Parsed basic files carry `"coverage":"basic"` on the staged event. Basic
definitions use the tree-sitter signature profile and lexical containment.
A call can match one declaration with exactly the captured name. An import
can match a declaration or file stem. Both searches stay within the adapter
id. Zero or multiple matches emit unresolved references with
`resolver: "basic"` and no candidate. Node preserves that result during
staging and writes the per-file coverage reason in v4.

#### Framework rows

Express, NestJS, Next.js, Flask and FastAPI preserve their existing route roles and use the signature profile. Framework edges have `framework` provenance and confidence 0.8. Both formats preserve the framework resolution method and wiring site. Handlers bind through a named import or a proven same-file declaration. Unresolved handlers use `engine-framework` and a stable reason.

## Exit codes

| Code | Meaning | Node does |
|---|---|---|
| 0 | `result` written, job complete | validate output and continue publication |
| 2 | Usage or request error (`graph_request_invalid`, `graph_contract_mismatch`) or a base without current refresh metadata (`graph_refresh_base_incompatible`) | keep the current publication on failure, or build a new base for an incompatible refresh base |
| 3 | `graph_memory_limit` | Discard the output and retry a parallel job once with one thread. Report the cap if maintenance fails. |
| 4 | `graph_deadline`: past the deadline | delete the candidate; report |
| 5 | `graph_parent_gone`: the parent exited | nothing; the engine cleaned up |
| 6 | `graph_write_failed`: SQLite, disk or stage stdout error | discard job output and report |
| 70 | Internal error | rerun once with `--isolate` to find a bad file |
| killed by a signal | Native crash | rerun once with `--isolate` |

A failed database job discards its candidate and temporary files. Node
cleans up if the engine was killed. If Node was killed too, the next writer
collects the interrupted job's files and lease before it starts. A fallback
to Node builds a separate v4 candidate through the usual publication checks.
Node discards rows from a failed `stage` job.

## Serve mode (M5 stage 2)

Schema v5 edits use the native resident engine when available. Schema v4 and
WASI checkouts queue a one-shot refresh.

The startup request uses `mode: "serve"`, an absolute published `base`,
and an optional absolute `overlay` beside it. Its `files` list describes the
complete published base and overlay union, with hashes, sizes, and extractor
versions. `configs`, `languages`, `factsCache`, `observationRoot`, and `limits`
have the same meanings as for refresh. The startup request has no candidate
path. After the `start\n` barrier, stdout sends a `ready` frame with usage.

Node uses the graph storage directory's spelling for the base, overlay,
edit output and accepted overlay. The engine checks that these artifacts
are siblings. Node checks the exact pointer names and the pinned file
identities before publishing. Audit records use native realpaths, which
may return a different spelling on Windows.

An edit is one JSONL frame with a caller-chosen integer `id` and a new
absolute `output` path beside the base. `files` contains upserts with exact
content hashes and the same optional stat and staging fields as refresh.
`sourceDirectory` and `sourcePack` name a private source pack when upserts use `staged` ranges.
`deleted` contains tombstoned paths. A rename is a deletion and an upsert.
Paths are unique and repository-relative. An omitted `configs` field keeps
the previous exact configuration. `buildMetadata` and `walkObservation`
describe the candidate checkout.

```json
{"type":"edit","id":1,"output":"/abs/index/graph-tmp-42-1.db","files":[],"deleted":["src/old.py"]}
{"type":"result","id":1,"files":82,"nodes":2140,"edges":1800,"coverageGaps":0,"filesReextracted":0,"shadowedFiles":3,"usage":{"wallMs":12.5,"cpuMs":52,"peakRssMb":32}}
```

The result identifies a finished candidate. Node holds the writer lease,
checks the candidate, and proves the source observation before moving the
pointer. On a known-file edit Node can send `{"type":"verify","id":1,"stamps":[...]}`.
Each stamp has a repository-relative `path`, a boolean `directory`, and an
`identity` of `device:inode:size:mtimeNs:ctimeNs`. A null identity proves
absence. The reply is `{"type":"verified","id":1,"matches":true,"wallMs":1.2}`.
This checks the file stamps from the pending edit and the supplied directory,
configuration and ignore-rule stamps. If it cannot prove them, Node can
discard the candidate and capture the complete source observation for a
second edit.

After publishing, Node sends
`{"type":"accept","id":1,"overlay":"/abs/index/graph-o-checkout-token.db"}`.
The engine acknowledges with `{"type":"accepted","id":1}` and adopts the
published facts and resolution. To abandon a candidate, Node sends
`{"type":"discard","id":1}` and waits for `{"type":"discarded","id":1}`.
There is at most one pending edit. The engine never writes the pointer.

The engine retains checked compressed fact blocks, a bounded decompression
cache, and the published resolution. It handles bounded deltas in the
session and runs large edits in a short-lived worker using the same
refresh planner.
The session guard applies for the lifetime of the process. `{"type":"close"}`
or stdin EOF ends the session and discards any unpublished candidate. An
`error` event, crash, stale publication, or overlay that exceeds the limit
sends Node through normal refresh recovery. Phase timings also include
`engine.serve.open` and `engine.serve.verify`.

Serve implements the reserved mode and adds its own frames. Contract 4 changed
only how staged sources are named, in requests and edit frames alike.
