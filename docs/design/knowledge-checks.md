# Knowledge checks and verdicts

Each entry carries small checks (`docs/design/knowledge-entry.md`, "Check
syntax"). The evaluator in `native/check` runs them and gives the entry a
verdict. It reads repository files only: no commands, no network, no model.

## Verdicts

| Verdict | When |
| --- | --- |
| broken | The entry is retired, or a complete check fails or its target is gone |
| changed | A supporting check fails or is gone, or a check that can't be evaluated has a recorded file that changed or is missing |
| unknown | A check can't be evaluated and recorded no files, or the entry has no checks |
| held | Every check passes. Files around a passing check may have changed |

The worst outcome wins: broken, then changed, then unknown, then held.

## What each kind reads

| Kind | Reads | Passes when |
| --- | --- | --- |
| key | The value at a JSON Pointer in a JSON (comments and trailing commas allowed) or YAML file | The value equals `saw.value` |
| command | The script at the pointer in a JSON or YAML file, or the target in a Makefile (`/name`) | The target exists. Script checks also compare the exact scalar digest. |
| section | The text under the first Markdown heading named exactly `heading`, up to the next heading of the same or a higher level; fenced code is skipped | Its hash equals `saw.hash` |
| source | A repository file. URL sources need the network and fall back to the file hashes | Its hash equals `saw.hash` |
| value | A literal at a dotted path (`defaults.allowMethods`): the first name is a top-level `const`/`let`/`var` (or `NAME =` in Python), the rest are object keys. JSON and YAML files use the path as a pointer | The literal, compared as data, equals `saw.value` |
| symbol | The definition's lines, from the file index's outline (`Router.match` follows the parent chain), as tokens | Its fingerprint equals `saw.fingerprint` |
| pattern | The file index's count of a literal pattern in `scope` | `expect` decides: `exact` (default) when the count equals `saw.count`; `at-most` while it is no higher; `present` while it is at least 1 |
| fixture | The before and after code a learned rule was proven on, stored in the check; reads no files | Each `when` item it proves still holds on every stored pair: an anti or rejected pattern matches before and not after, a required one matches after |
| scope | The file index's count of files matching `glob` | At least one file matches; none is gone |
| quote | A doc passage (`exact`, with `prefix` and `suffix` to tell repeats apart) in `file` | The passage is still there, whitespace aside. A reworded passage fails and makes the entry changed whatever the role; a removed one is gone |
| until | The version at a JSON Pointer in a JSON or YAML file | It is below `version` (numeric by dot parts, a leading `v` ignored, pre-releases below the release) |
| source (URL) | The weekly network pass's record for the URL and captured hash | The evidence is unchanged; edited fails, deleted is gone, no record falls back to the floor |

The network pass stores a project setting at `learning.deep.url.<sha256(url + "\n" + capturedHash)>`.
The key uses lowercase hex and the captured hash includes its `sha256:` prefix. Each value holds `{state, at}`.
The state is `same`, `edited` or `deleted`, and `at` is an ISO timestamp.

Section and source hashes are `sha256:` of the text with every whitespace run
collapsed to one space and trimmed, so re-wrapping isn't a change. The
`files` map holds `sha256:` of each file's raw bytes.

A value that is no longer a plain literal (a call, a variable, a template
string) can't be compared and falls back to the file hashes.

A symbol fingerprint is `t1:<kind>:<32 hex>`: SHA-256 over the definition's
tokens with comments, layout, quote style, JavaScript semicolons and trailing
commas dropped, and the symbol's own name left out. For Deep analysis, a dependency must still resolve by its qualified name in the original file with a current index. Other entries can use relinking. The evaluator fingerprints the
definitions with the same name in other files (moved), then the other
definitions of the same kind in the same file (renamed), at most 64, and
passes if one matches. Nothing is stored per node. For an older index, ordinary non-delivery checks can use the span only if its first line still carries the name.

Pattern counts come from the file index, which counts the literal patterns
listed in its `patterns.json` and re-counts on refresh. A pattern the index
doesn't count yet, or a structural pattern, falls back to the file hashes.
A pattern check records no files: its count covers the whole scope.

A check that can't run (an unreadable or unsupported file, a URL, no file
index, a relation check, which the graph will evaluate) uses the file-hash
floor: a changed or missing file says changed,
so nothing is skipped silently.

Files are read through the checkout root: a path that leaves the checkout,
including through a link, is unreadable. Files over 4 MiB are unreadable.

## The verdict cache and the free stage

Verdicts are cached per checkout in `hooks.db`'s `verdicts` table (Go writes
it and Node reads it). Each row stores a digest of the entry, current
file inputs and index dependencies. An exact supporting symbol uses the
original file's complete outline when the index matches its current bytes.
A supporting literal count reads the file directly. An exact scope backed
by another check on that file can use indexed membership. Rebuilding an
identical index preserves these results. Relinks, broad scopes and other
index-dependent checks still use the snapshot. Reading one
verdict is a primary-key lookup (about 80 µs through Go's SQL layer on a
Windows laptop, measured over 1,000 reads).

The free stage (`check.RunStage`) loads the checkout's team entries and the
project's notes and hints, re-runs only entries whose `inputs_hash` changed,
and stores their verdicts. A formatting-only change is evaluated once, stays
held, and is reused after that. A full run also drops verdicts of entries
that no longer exist. Invalid entry files get no verdict.

The hook runs it:

| When | Which entries | Budget |
| --- | --- | --- |
| Session start | All | 400 ms |
| After an edit, write or patch | Entries that read an edited file, or whose own file was edited; any symbol check; pattern checks whose scope covers the file | 100 ms |
| After `git pull`, `checkout`, `switch`, `merge`, `rebase`, `reset`, `cherry-pick`, `revert`, `am`, `stash` or `restore` | All | 250 ms |

When the budget runs out between entries, the rest keep their old verdicts
and the hook starts `mex-hook --check-stage <project> <checkout>` detached,
which finishes the run within 30 s. A lock file next to the entry cache
keeps it to one detached run per checkout; a lock older than a detached run
can last is taken over. Every error is ignored: the agent keeps working.

Each run would otherwise read and parse every entry file, about 0.3 ms per
entry on Windows (47 ms per edit for 132 entries). The entry cache,
`check-entries/<checkout key>.json` in the record directory, keeps each
parsed entry file by size and modification time, so a run re-reads only
the entry files that changed: about 9 ms per edit for 132 entries. A file
modified within 2 s of the cache's own write is always read again, since it
could change without its size or time changing. The cache is local, never
in git, and rebuilt when it is missing or unreadable.

Older command checks can establish script existence. Newly generated
script checks also compare the parsed command digest. Delivery does
not promote a failed digest check just because the script still exists.

## Writing a check

`Evaluator.Record(kind, role, target)` reads today's code, fills in `saw` and
`files`, and refuses a check that wouldn't pass. Writers use it, so every
stored check passed when it was written.

## Dependencies

`go.yaml.in/yaml/v3` v3.0.4 (MIT and Apache-2.0) reads entry frontmatter and
YAML config. Aliases, anchors and custom tags in entries are refused, as in
the Node codec.

## `mex check`

A check someone asks for waits up to two seconds for the record, where a live hook waits 100 ms. If it still can't read
the rule-change evidence, the linked-source observations or the judge's confirmations, the check fails: a verdict on
evidence it couldn't read would look like a result.

`mex check` evaluates every team entry, personal note and hint through the
native evaluator (`mex-hook --check-run`) and stores the verdicts when MEX is
set up on the machine. It prints per-entry verdicts ("120 held, 9 being
checked, 3 withheld, 2 unknown") with the reason for each entry that isn't
held, then store gates and conformance. There is no score.

| Finding | Problem (exit 1) |
| --- | --- |
| A team entry is broken: a complete check fails | Yes |
| An entry file that isn't a valid entry (team) | Yes |
| A possible secret in an entry | Yes |
| Hidden characters in a team entry | Yes |
| A command or link the repo doesn't have | No, noted |
| Two entries saying the same thing | No, noted |
| A rule's anti-pattern occurs in its scope (file index count, less the team entry files' own mentions) | No, noted |

Changed and unknown entries never fail the run.

`mex check --diff <base>` is for pre-push and CI. It needs no graph, no MEX
home and stores nothing. It checks team entries only and fails when the
branch breaks a team entry it touched (the entry file, or a file its checks
read), or adds a line containing an anti-pattern a team rule names, in that
rule's scope. Only entries the branch touched can fail it: a broken entry
it didn't touch is listed, not blamed. Anti-patterns count in code, not in
text that names them: files under `.mex/` (a rule always names its own
pattern) and Markdown files (rule files shared to agents repeat it) are
skipped, unless the rule's scope itself names Markdown files. Without the
native binary, `--diff` stops with an error rather than pass every entry
as unknown.

`mex check --legacy` runs the 0.8 prose checkers on an old scaffold, without
the file-age checks. `--quiet`, `--fix` and `--verbose` apply to it.

Without the native binary for the platform, `mex check` shows the verdicts
last saved on the machine and says so.

`mex check` also lists the literal patterns entries use in the file index's
`patterns.json`, so the next index refresh counts them.

Writers record checks with `{"action":"record", checkout, kind, role, target}`
on `mex-hook --check-run`'s stdin; it answers `{ok, check}` or `{ok:false,
error}`.


## Automatic maintenance

Setup and Deep analysis request a local check after publishing entries.
Index refreshes recheck changed inputs, including deleted paths. While the
dashboard is open, the background process visits one enabled checkout per
minute in rotation. It skips a project with a running job. The check stage
can reuse a verdict only when its recorded inputs still match. The dashboard
reads saved results. **Check now** forces a local evaluation and never queues
a model call. Its result is bound to the selected entry revision.

**Up to date** means a complete value, command digest or literal count
check passed. **Limited check** means the available references still match
but cannot establish the full claim. A matching review link or scope alone
does not verify behavior. **Code changed** can reflect changed supporting
evidence. A changed implementation does not by itself repeal a policy.

Deep analysis can record dependencies on named definitions, enclosing
functions and callers without generating an edit trigger. It observes them
on the original Git revision. A changed fingerprint is evidence for a
recheck. It does not prove that the guidance is wrong.

For JavaScript and TypeScript, an operation cited by the claim and the
review can identify a unique declaration through the syntax tree. A new
proposal can also use the reviewed change itself when the before and after
code identifies one declaration on the pinned tree. This requires an exact
file, an acted-on review and an unambiguous match. Comment and layout edits
alone do not qualify. Publication drops optional evidence that would
conflict with an existing held entry.

A review and claim can also identify an operation through shared callers,
a typed option or an ordered assignment after an awaited call. For Python,
a cited parameter must resolve to an actual signature in the pinned tree.
For root JSON and YAML settings, the citation and claim must name the same
safe key and value. Every targeted file must have the expected value when
the native evaluator records it. Each of these observations is supporting.

If no definition resolves, the claim and its review may both quote a
distinctive directive, flag, module specifier or constant. For one exact
file MEX can record up to three supporting literal counts, including zero.
The evaluator reads the live file and counts the case-sensitive text,
including comments. A count change requests a recheck. An unchanged count
is limited evidence and still qualifies for age review.

For older personal review entries, background maintenance can add missing
checks from the original completed job. The checkout, source, review row and
note digest must agree. Entries without sufficient evidence stay limited.
This pass preserves wording and approval, skips refused or reported rules,
and never edits shared files. A recent decision can gain supporting checks
only if the original decision is still active and its unexpired record
matches the note exactly. Maintenance updates that record and any matching
trial digest without renewing the expiry or granting approval. Rules with
only a scope and a review link still qualify for the existing age review.

Each pass considers up to 16 due runs and processes up to 64 eligible
entries on one pinned revision. It records progress so deferred work gets
a turn. Repeated failures shrink the batch. Missing revisions back off
from five minutes to a day. Failed staging can retry after a day and
entries without a supported target can retry after seven days.

Generated package commands can pin a script body and a workspace package
name. CI procedures can pin the parsed step, working directory, a separate
script definition and a directly invoked local file. Setup also recognizes
Cargo package names, tox commands and specific written instructions.
MEX stores digests of the observed command values and never runs those
commands during checks. A digest detects edits to the value, including
whitespace. It does not test the runtime, environment or every CI condition.
Older CI entries without step digests can require a recheck after any
workflow edit.
