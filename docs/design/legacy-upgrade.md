# Reviewed upgrade from 0.8

`mex upgrade` reads the old scaffold and prints a bounded preview. It prepares
the team side in a disposable worktree from the current `HEAD`, through the
same evidence and privacy gates and shared metadata writer as team publication.
The invoking checkout, index and machine record stay unchanged during preview.
A partial legacy read cannot authorize conversion.

```sh
mex upgrade
mex upgrade --diff
mex upgrade --json
mex upgrade --apply --expect <revision>
mex upgrade --apply --expect <revision> --pr
mex upgrade --finish
mex upgrade --discard
```

The default preview lists tracked files and local cleanup. `--diff` prints every
tracked line. `--json` prints the full plan, including proposed file text and
diffs. When `.mex/events/decisions.jsonl` exists, JSON also includes a counts-only
`log` section: path, whether the log is tracked, valid parsed row total, and
counts by fixed kind (`decision`, `note`, `risk`, `todo`, plus case variants) and
an `other` bucket. Destinations are personal versus left only in the source.
Accepted personal imports distinguish notes already saved from new writes.
Skipped decision failures are counted after conversion and gates. The log
section never includes event messages, `cwd`, or unknown kind strings. Invalid,
unsafe or missing sources stay in diagnostics. An invalid log sets `complete`
false and does not look finished.

The revision covers source bytes, current `HEAD`, proposed entries, exact file
changes, local cleanup and review findings. Changed sources, destinations,
`HEAD` or local inputs require a new preview. `--apply` requires that exact
`--expect` revision. The upgrade starts from the current commit, not from a
default branch the checkout may be ahead of or behind. Unrelated dirty and
staged work stays in place. Uncommitted edits to 0.8 files travel on the review
branch. After apply, compare tracked working files with `git diff <branch> --`
and preserve every user edit you still need. `git diff HEAD <branch>` hides
uncommitted checkout changes.

Team imports never overwrite existing identities. Only eligible log rows whose
kind is exactly `decision` become personal entries, even when the log is
tracked. Notes, risks, todos and other kinds stay only in the original log.
Private or historical entries are not promoted to the team by default. Original
log files stay immutable. Personal imports and approved local cleanup apply
immediately after explicit application. Local cleanup runs before the tracked
commit. An untracked `.mex/config.json` is removed from this checkout in that
local step. The review branch receives the 0.9 config built from it. When a
review branch would be written and the preview would otherwise be ready, the
current `.mex/config.json` and, if it differs or is dirty or staged, the
committed `HEAD` bytes are checked before scratch creation. Existing detectors
run on the raw text, the parsed object, and the decoded JSON text. Duplicate
keys, including escaped aliases, block as ambiguous. A match or ambiguity
blocks upgrade, names that path, and does not print the value. Unreadable
committed config fails closed. Malformed current JSON still uses the existing
invalid-config finding. A private field those detectors do not match can still
be missed. Personal-only previews that write no review branch skip this gate.
Tracked
changes are committed to a separate `mex/upgrade-YYYY-MM-DD` branch. Only
`--pr` pushes and opens a pull request.

`--finish` resumes interrupted local writes, worktree writes, commit or explicit
PR creation from the recorded outputs. `--discard` drops only owned pending
tracked output. Already applied personal and local changes stay. `--discard`
cannot undo those local writes. Edited output, unrelated files, links or a
changed branch identity stop recovery without forcing worktree removal. A
completed checkout receipt prevents repeating the import.

Fresh temporary worktrees are checked against `HEAD` and initialized with the
reviewed source bytes, accounting for Git's LF/CRLF conversion. Original-source
validation and recovery after initialization still compare exact bytes.

## What survives

Human AGENTS/ROUTER/context/pattern documents remain. Router rows and obsolete
setup instructions do not become delivered knowledge. Rules use the existing
rule-file converter, Wiki entries inherit their IDs, known dates remain known,
and archived or deprecated entries remain retired. Only actual root instruction
files keep rule-file provenance. Retained scaffold documents use documentation
provenance, allowing their checked rules to enter generated output after ROUTER
stops loading them. Oversized or unsupported prose is retained and reported
rather than truncated. Inbox proposals and Relays stay in place and are
reported for their later conversion. Customized `.mex/SETUP.md` and
`.mex/SYNC.md` stay in `retained` and are reported for review. Only a known
stock 0.8 template is removed, and only when the committed original is also
stock. A dirty stock checkout over a committed custom original does not delete
that custom file from the branch.

Original code groundings use the import-only `legacy-grounding` check described
in [the entry format](knowledge-entry.md). The old node ID, MinHash and optional
body/code hashes stay unchanged. They remain unknown until explicitly reviewed.
Passing documentation checks do not certify them. Unknown imported code facts
become pointers or are withheld at either storage level, and unresolved entries
do not enter generated rule files. Log decisions have empty checks.

Imported notes that still name a removed 0.9 command are converted with their
original wording, then withheld as `proposed`. The preview lists each
`RETIRED_COMMAND` finding with path and command. Review whether the underlying
instruction still matters. Rewrite it without the removed command, or leave it
withheld. Neighboring notes that do not name a removed command stay active.
Previously retired entries stay retired.

## Agent compatibility skips

Removed 0.8 commands such as `mex logging`, `mex timeline`, `mex inbox`,
`mex spec` and `mex workstream` still answer an agent caller with exit code 0.
`--json` is required for the JSON compatibility response
`{ "ok": true, "skipped": true }`. Without `--json` an agent caller gets a
plain notice. That skip means the command did not run. It is never proof of
work. Callers that only check the exit code should explicitly reject
`skipped: true`. A default direct call of a removed command still fails.

## Cleanup and recovery

The preview includes exact managed instruction-block replacements, stock
SETUP/SYNC removals, unchanged MEX-owned old skill files, disposable Wiki cache
hashes and any owned watch hook removal. Outside instruction bytes, BOM and
line endings stay intact. Modified or unowned skills, links, custom hook paths
and ambiguous hooks stay in place with a review finding. No recursive deletion
runs.

The 0.8 watch installer never saved a hook backup and trimmed trailing
whitespace from a pre-existing hook. Those historical bytes cannot be
reconstructed. Only an exact, wholly generated released hook is removed
automatically. Mixed or edited hooks are preserved for manual review. Upgrade
never claims to have restored an unavailable original.

The local journal records approved output before applying it. Existing
telemetry opt-out remains untouched. Successful interactive upgrade invokes
the existing versioned, once-only notice owner. JSON previews never display
that notice.

This slice does not remove the old Wiki/setup engine, convert Inbox/Relay
records, qualify the three release repositories or publish a release.

## 0.8.5 worker checklist

Use a clean checkout of the 0.8.5 repo and an independent `MEX_HOME` for that
repo so personal notes cannot mix with another project's notes. Hooks may be
present or absent. Upgrade does not run repository hooks.

1. In the source repo, run `mex upgrade` and read the preview, including
   retained files, the original log, carried dirty paths and any
   `RETIRED_COMMAND` findings.
2. Apply only with `mex upgrade --apply --expect <revision>` after that review.
3. Clone the review branch locally, or fetch the merged branch into a second
   clean checkout. Use an independent empty `MEX_HOME` there to test a
   different worker before rollout.
4. Confirm the team entry exists under `.mex/learned/` and can be read with
   `mex recall cache` or `mex expand <id>`.
5. Find the old decision, its dated reason and any unresolved risks in the
   original tracked material. Use a fixed-string search such as
   `git grep -n -F -- "Keep the shared pool open"`, including
   `.mex/events/decisions.jsonl`, `.mex/inbox`, `.mex/relays` and Markdown.
   0.9 has no unified history search and no `mex logging` or `mex timeline`.
6. Treat untracked files as a separate read. Default `git grep` searches
   tracked files only. Aged 0.8 human approvals and promotions are not
   recertified by upgrade.
7. Personal notes written under `MEX_HOME` do not travel with the repository.
   Share a redacted copy only after a person reviews it.
