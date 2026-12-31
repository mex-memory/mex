# Release resource measurements

Run `node scripts/release-benchmark/run.mjs` after the production build. Use
`--assets-only` for deterministic bytes without starting Chromium or the Hub.
The runner enforces asset budgets on every invocation. Runtime enforcement
still requires `MEX_ENFORCE_RELEASE_BUDGETS=1` on Ubuntu 24.04 x64 with Node
22.22.0.

## Machine Hub

The Vite manifest accounts for the initial JS and CSS closure and every built
font. Route measurements count the bytes added by each lazy Home, Jobs,
Knowledge, Review, Agents, and Settings page, including shared chunks. The initial and largest-chunk limits
retain the previous calibration. Route limits use `ceil(built bytes * 1.05)`.

The `7f045fcc` production build still fits the first-load JS ceiling of 479,699
bytes and the first-load CSS ceiling of 64,679 bytes, so those limits and the
largest-chunk limit stay at the `e02318cc` calibration. Initial fonts rose from
30,328 to 78,696 bytes after `c595a032` added the local 48,368-byte Inter face
beside the existing IBM Plex Mono files. Home and Repo CSS grew with the
repository table and compact Home layout. Settings, Storage, Health and
Uninstall CSS grew with the shared settings styles, storage breakdown and
uninstall change list. Usage JS and CSS grew with refresh, limit and job-mode
controls. Jobs CSS grew by the same 657 bytes as Deep analysis CSS because Jobs
still loads the Deep analysis stop dialog. Intro CSS grew with the first-run
illustration layout. Those twelve limits now use the new measured bytes plus
five percent. Knowledge JS, Review JS, Setup CSS, Intro JS, setup-step JS and
CSS, and Deep analysis offer JS and CSS were tightened to the same formula
where the new build came in smaller. Other route limits stay at the previous
calibration because the measured sizes still fit.

Cold readiness runs `mex hub --foreground --no-open` against a new temporary
MEX home for every sample and times through the first completed, validated
`GET /api/v1/hello`. The warm API reads use the session cookie and time complete
responses from `/api/v1/session`, `/api/v1/projects`, `/api/v1/home`, `/api/v1/jobs`,
`/api/v1/knowledge`, `/api/v1/knowledge/landing`, `/api/v1/review`,
`/api/v1/review/cards/:key`, `/api/v1/agents`, `/api/v1/agents/claude-code`,
`/api/v1/settings`, `/api/v1/settings/uninstall`, `/api/v1/setup`, and
`/api/v1/setup?repo=:repo`. Each frozen fixture profile registers one Git
checkout in its own temporary MEX home. Knowledge and Review read 4, 16, or
48 seeded items after their snapshots are ready. The Setup reads include a
finished code map job. Browser heap
uses a fresh Chromium context for each sample after real fixture content appears
on the route, and fails if the page requests any other origin. The benchmark
checks that Hub reads preserve repository state.

There are ten timing samples and five idle and browser samples per profile.
Idle RSS and CPU use the process-tree sampler over two seconds after warming
the authenticated API. HTTP measurements bound response bodies and apply
deadlines to headers and bodies. Linux samples through `/proc` every 10 ms.
macOS uses `ps` and Windows uses one local PowerShell/CIM sampler, both at
100 ms. Sampling may miss short-lived processes. Summed RSS can count shared
pages more than once. Sampling errors fail the run.

Each checkout has 4, 16, or 48 TypeScript source files. The benchmark rebuilds
the graph once and prepares a current graph for each copy. The working sample
pairs each source file with one personal note and one review row in the
temporary MEX home. Startup diagnostics use the same source fixture.

Graph database ratios retain their input definition and limits. The machine
Hub has no maintenance endpoint, and a fresh 0.9 checkout has no Wiki database.
New reports use `maintenance: null` and `database.wiki: null`. The old fixture
shape, database measurements and maintenance limits remain valid for archived
reports. Compare timings across fixture versions with care.

Cold readiness, idle, Home heap, session, and projects retain their previous
limits. Home, Jobs, Knowledge, Review, Agents, Settings, and Setup API latency
have provisional caps per fixture size. The Agents, Settings, and Setup reads
use the Review queue caps and are timed after the snapshots are ready. The Review queue uses the Knowledge page caps. Review detail
has twice that allowance for the selected checkout scan. Repo heap uses the smallest previous route heap limit. Those limits enforce
on the pinned runner, where calibration uses `ceil(measured p95 * 1.15)`.
Local macOS or Windows timing and heap samples are for characterization.

## Startup diagnostics

When small-fixture Hub startup crosses its budget, CI can run ten separate
startup diagnostics after every release measurement has finished. These record
wall time through hello and process CPU, import time, and aggregate
synchronous filesystem/child process time through the printed sign-in link.
Diagnostic reports contain fixed numeric fields and checkout identity. Diagnostic runs do not contribute samples
to a release report or change its verdict, budgets or confirmation policy.

## Separate graph characterization

Run `node scripts/release-benchmark/graph-characterization.mjs --smoke` to verify
the harness on 10 files. Omit `--smoke` for the 180-file characterization corpus;
use `--output <path>` to retain the JSON report. These measurements create no
release budgets and do not replace the pinned release gate.

The corpus contains four TypeScript projects, an overlapping root configuration,
inferred JavaScript, a synthetic installed declaration dependency, and a large
function. It is generated locally without network/package installation. Five
operations run in one disposable engine process: fresh build, unchanged sync,
changed sync, unchanged sync, changed sync. Changed syncs toggle an executable
numeric addition in the large function. The tool validates expected source
coverage and no-op behavior, and records input digest, runtime versions, CPU,
sampled RSS, and post-close memory after three diagnostic GCs. This distinguishes
working set from retained memory without introducing forced GC in production.
The aggregate CPU sample includes cleanup/diagnostic GC; the operation's own
`cpuMs` excludes that work. This engine-only test complements the Hub process
tree measurements; it does not claim to test browser responsiveness.

The worker has a 2 GiB V8 old-space hang guard, a 2.5 GiB sampled RSS stop,
30-second smoke/180-second normal per-operation deadlines, and bounded output.
These are experiment guardrails, not product budgets or exact OS memory caps.
Temporary corpora and source bundles are parent-owned and removed after success
or failure. Run representative characterization serially with other resource
measurements, and never calibrate release limits from laptop results.
