# Learn deeper

Learn deeper is setup's second step. It turns a team's written judgment into rules a coding agent gets at the
moment it matters: the review comments that led to a change, pull requests the team closed with a reason, reverts,
commits that name what caused a bug, decision records and contributor docs. It reads human judgment, not the code:
the code comes in only to anchor a lesson and to prove it.

Every learned rule carries the proof that made it. A code rule's pattern must match the code a reviewer objected
to and not the fix the author made, and it stays quiet on today's code. The rule then fires when an agent's edit
repeats the mistake, with the team's fix, and is withheld when the code no longer supports it.

## What it reads

| Source | Where it comes from | What it can teach |
| --- | --- | --- |
| Review threads from people with write access, with the code as reviewed, the merged fix and today's code | the forge (GitHub in 0.9.0) | team rules, where code belongs, how to use the repo's own APIs |
| Pull request descriptions by people with write access that say what was chosen or ruled out | the forge | the decision behind a change. Any description is context for the review threads of its change |
| Closed, unmerged pull requests with a maintainer's reason | the forge | what the team tried and ruled out |
| Reverts, joined to the reverted change and any re-land | local git history | what broke, and the fixed approach |
| Commits that say "regression from", "caused by" or "broken by", whose diff changes production code | local git history | pitfalls with a known cause |
| Decision records ("considered options", "rejected", "consequences") | the repository | decisions and the alternatives they beat |
| Contributor docs (CONTRIBUTING, development and architecture guides) | the repository | written team policy |
| Closed issues with a maintainer's explanation (off by default, `learning.deep.issues`) | the forge | ruled-out requests |

Agent rule files (`AGENTS.md`, `CLAUDE.md` and the other formats MEX imports) are never read as docs: setup's
first step already imports them. Bot comments, minimised comments, authors without write access and anything that looks like a secret are
dropped. Reviewers are counted by a hashed key, never by name. A change's own author is not one of its reviewers: their
replies are context, and a note on their own lines counts only when it says what was chosen.

Of a description only what its author wrote is read: not hidden comments, ticked boxes, the repository's own template
or a block a program put there. A checklist's link to CONTRIBUTING is nobody's argument, and a template repeated in a
hundred descriptions is one statement. Nobody reviewed a description, so on its own it is strong only under a Decisions
heading. A closed change counts only with a reason in the
maintainer's own words ("superseded by" is a status), next to the first 512 bytes of what was proposed.

Each source is weighted, in code: whether the commented lines changed before merge (acted on), whether the
reviewer knows that path (listed in CODEOWNERS, or reviewed it before), a link to a guideline, generalising
wording ("always", "we don't", "instead use"), and a small pull request.

## The pipeline

| Stage | Model | What happens |
| --- | --- | --- |
| Harvest | none | Read eligible sources across the approved review window in batches. Save progress so interrupted work can continue and weekly learning can start from the last read |
| Triage | cheap | Read related comments together and record attributed observations with their exact words. Distinguish a standing rule for a particular API or circumstance from a one-off request. Track whether the author changed the code or disputed the request |
| First rules | best | Write the first batch as soon as it is available. The full window can add support or find repeated decisions later |
| Write | best | Group observations by topic and ask for repeated policies and specific actions in the same request. Check cited observation IDs, distinct pull requests, speaker, wording and scope. Handle contributor documents separately |
| Prove and repair | best for pattern proposals, code for checks | Compare a proposed pattern with each supported pair of reviewed and fixed code and the current tree. It must match the mistake, miss the fix and its own good example, and still be rare. Incomplete scope coverage cannot establish rarity. One repair is possible |
| Review | best | Compare actions with their supporting quotes, earlier instructions, other drafts and pinned project evidence. Check for overreach, stale advice, duplication and whether an agent could act. Retry missing answers once |
| Route and save | none | Check the final instruction and evidence and send each accepted lesson through the producer gate |

On a new deep analysis run the writer sees a short surrounding passage when it can be matched to the
same speaker, comment and revision. The passage can narrow a quote. It contributes no additional vote.
The first sentence must include the entire action, including when to act, exceptions and any replacement.
A separate explanation can be removed if it lacks support. An earlier job resumes with its own prompt and
reply format. Weekly updates retain the previous writer format.

A kept lesson with a usable quote normally becomes a personal trial. A missing verdict, a previous
refusal or a missing quote can leave it for review. So can turning a preference into a requirement,
relying on a draft proposal or overlooking a later qualification by the same reviewer. These checks
recognize explicit wording and can miss qualifications expressed in other ways.

For example, a merged change can remove one conversion while keeping two ways to read the result.
If a single description is the only support for a blanket prohibition, MEX checks whether the
surrounding text describes conditional alternatives for that same subject. A narrow match leaves
the proposed rule for review. This check applies to new, unproven review advice on a changed file.
It does not change a proven edit trigger or automatically revise an older stored note.

Some lessons require a proven pattern. For example, a reviewer may state a convention in plain language
without naming a symbol or narrowing the scope. To act on that single review MEX needs the maintainer's
own instruction, the code they reviewed, a change on that path that addresses it, a proven pattern and
an explicit keep. Failed proof or missing approval leaves no fallback reminder for this case.

When the original file is missing and a review diff ends too early to locate the fix, MEX can
use more lines from another visible review on the same pull request, path, side and commit.
The lines must agree where the diffs overlap. They add context only. An insertion between
unchanged reviewed lines is insufficient evidence that the author addressed the review,
unless the resulting text matches an explicit suggestion.

When a reviewer marks a draft as bundled, MEX can split independent actions that name different paths,
symbols or literals. Each part keeps the original evidence and gets its own review. A split part needs
an explicit keep. Lessons that depend on a specific local choice or a required code proof cannot use
a split to escape that requirement.

A single review without a standing convention can still support a file-scoped trial when a maintainer
names a specific literal, symbol or path, the review is undisputed and MEX can pin the affected files.
A file-scoped process trial applies at hand-in only if one of those files was touched.

On a new, non-weekly run the writer looks for repeated choices and individual decisions in the same pass.
An explanation in a merged pull request can support a narrow personal trial when the author has verified
write access. The writer must cite the author's own words and identify the relevant files. Each must be a
changed production file in the observed area where at least two of the cited identifiers still appear
together in a short code expression. The names help locate the choice. They cannot establish the decision
on their own. This path needs an explicit keep from the reviewer. It cannot create a blocking pattern,
revive a rejected entry or turn a local implementation into a hand-in requirement.

When a later draft claims to support a rule saved early in the same run, its scope and restrictions are
checked before adding that evidence. A new job also keeps the selected source examples for each review
request in its temporary data. A retry can reuse them when the pinned revision, drafts and earlier rules
still match. Older jobs keep their original prompt format.

An instruction that applies to every case can stay proposed even after the reviewer accepts it.
If all the quotes cited as general rules explicitly exclude cases and the instruction drops the
exclusion, the agent leaves the wording and evidence for a person to review. This check looks for
explicit language such as “every other” and “unless”. It cannot recover an exception that was
already missing from the cited passages.

## What a learned rule carries

- `when` patterns: the anti-pattern (the code reviewers objected to) and, where the fix has one, the required form.
- `fix`: a verbatim slice of the merged fix, at most 10 lines, shown when the rule stops an edit.
- A kept quote: at most 25 words of the source, secret-scanned, in the person's own copy only. `mex recall` shows
  it. It is never pushed to an agent, and `mex share` and every team write strip it.
- Checks (see [knowledge-checks](knowledge-checks.md)):
  - `fixture` (complete): the before and after code the rule was proven on, re-run against its current patterns.
  - the fix target, a `pattern` check with `expect: present` (complete). The reviewed file must still contain the
    fixed code. Removing it or leaving it only in a comment withholds the rule.
  - the anti-pattern's count today, a `pattern` check with `expect: at-most` (supporting): a rise sends the rule to
    the judge; a fall (the team cleaning up) changes nothing.
  - `scope` (complete): the rule governs at least one file.
  - the cited review comments, `source` with a URL (supporting): re-fetched weekly; an edited or deleted comment
    sends the rule to the judge.
  - `quote` for a doc-backed rule: its passage is relocated, not the whole file hashed; an unrelated doc edit costs
    nothing, a reworded passage goes to the judge, a removed one withholds the rule.
  - `until` for a time-bound decision ("removed in v5"): the rule is withheld once the version is reached.

## Where learned rules reach the agent

Deep analysis also checks the newest 40 merged and 25 closed, unmerged pull
requests for recent team decisions. It reads team discussion, revert messages,
and contributor and decision documents in one bounded call. Each decision
needs an exact quote. A newer merge that reverses the decision removes it.
Submission requirements go through the process rule checks.

On a new run the writer is asked to name the trigger, preserve preferences and exceptions,
and combine reviews only when the trigger, action and reason agree. It aims for 200 characters
per instruction. To avoid losing the end of a condition, MEX accepts the complete instruction
up to 240 characters and the reason up to 320. Longer findings are withheld. A process
observation can still use 600 characters before the separate policy writer evaluates it.
Jobs already underway keep their original prompt and parsing rules.

For a new job, MEX withholds some common overstatements before creating the trial. Examples
include turning a correction to a single example into a general requirement, or reporting
an unresolved concern as a decision. It can also spot a field name used in a review when
the cited file declares only the spelling with a leading underscore. These checks are
conservative and cover specific forms of wording. A requested rollback alone cannot
establish that the rollback happened.

A file can move after a review, or land under a different name. When the only cited
review file is missing, MEX can follow a unique high-similarity Git rename or two
distinctive added lines found together at both merge and the pinned revision. This
requires a known merge ancestor and a verified change there. It keeps the source link
and quote, checks the new file in the index, and skips ambiguous matches or instructions
that still depend on the old path. A missing file cannot turn into a repository-wide rule.

A review can also become obsolete before learning starts. Within its local history budget,
MEX checks for an explicit reversal that restores the earlier file exactly. For a single inline
source it can withhold advice about a newly introduced identifier that disappeared again.
The name must come from the quote and the action. Ambiguous history, a partial reversal or
a reintroduced name is insufficient. This check cannot establish that every remaining decision
is current.

Up to eight recent decisions are kept as trials. A decision reaches the agent on the first applicable
read or edit while its checks hold. For a repository-wide personal trial that names an API, a file read
needs a matching identifier or other evidence of the subject. An unrelated read leaves the trial
available for a later match. General repository policies keep their usual timing.
Each decision goes out once per context epoch. Weekly learning rechecks the sample and retires
decisions it can no longer support. Use `mex wrong <id> "<reason>"` to report one.

For a personal review trial such as “When updating the retry queue, …”, the read hook can use the
current typed request to distinguish work in the same file. A question about another topic can leave
the trial for a later read or edit, even for an exact file. Asking about the recommended action can
keep the file match. For a shared folder the hook also checks identifiers and phrases in a bounded
part of the returned code. Partial reads and aliases can miss a match.
A shared module name or scattered words can be too little evidence to show a reminder.
A detailed request with no common subject can also defer a directory-wide trial that starts
directly with an instruction. Explicitly adding a feature to a named directory can still surface
a rule whose subject is missing from the request. The usual file checks apply. If the same rule
also names an exact file, that file keeps its normal eligibility.
A final request to leave one topic alone can exclude it without
hiding a question about that same topic. Explicit earlier questions still count.
The hook also looks for wording that ties the request to the recommended action.

A specific request to explain existing behavior can leave unrelated trial advice for
a later read or edit. For example, asking how a calendar computes a cutoff and
explicitly leaving holidays alone can defer a holiday rule. This applies to
personal review rules covering folders or the repository. A matching topic,
phrase or symbol keeps the rule eligible. Exact file scopes, triggers, process
rules and version limits retain their own checks. The check uses the one-line
instruction and can miss a connection that appears only in the full text.
Deferring advice does not spend the trial.

For a trial scoped to directories, a specific request can be checked against the contents of a read.
For example, a question about the test runner can match the scripts in a package manifest.
A request about a page title can match that field in the page's front matter. These checks require
a read from the beginning of the file. A partial read of a fenced example or a command that
reads the tail of a file cannot establish the metadata. A manifest needs a top-level
`scripts` object with the exact key spelling and string commands. A filtered projection
of the file cannot establish its structure. These requirements also apply in small folders
where the index alone cannot distinguish a narrow scope from a broad one. For a method family in a review,
the request and the read must name the same receiver to use that extra evidence.
These checks affect personal reminders on successful reads only.

If a follow-up question asks about another part of the same feature, it can outweigh
the introductory description. For a recent personal review decision on explicit files,
a clearly unrelated request can defer the reminder. It cannot add a file to the scope.
An edit still gets the normal checks. Static PowerShell reads using `Get-Content` and
`Select-Object` with numeric `-Skip` and `-First` counts can supply a partial file read.

A request that names an indexed file and the subject of a narrow trial can bring the instruction
forward to a successful read of its matching test, implementation or importer. The hook looks for
a test filename beside its implementation or a relative import into the named scope. Asking to add
a component can surface its documented destination when the file being read also names the component.
A submission question can surface a documented step when reading the contribution guide it came from.

These read hints apply only to the requesting session, host, checkout and project. The hook caches
a timestamp, a decision byte per note and a checksum bound to the current revisions. This cache contains
no prompt text or search terms. Hints expire after 15 minutes and are replaced on the next request.
The hook falls back to ordinary file checks if the cache is missing or invalid. The hints cannot
change permissions, extend an edit trigger or make a proposed rule active.

For a proven JavaScript or TypeScript rule, the pre-edit hook also recognizes a switch between
single and double quotes around a simple literal in a call or type argument. This requires a one-line
reversal of the reviewed fix in the unchanged file, with a unique matching site. A deliberate retry
can proceed. Other rewrites still need their own proof.

If a review names an unverified release, its instruction stays hidden. A matching source read can still
point to a current migration guide when a live personal trial names the file and one guide, and the guide
has a unique passage connecting the two major versions, a function in the read and a sentence from the review.
The pointer gives the function and location. The agent must check whether the transition applies.

| Learned thing | When the agent gets it |
| --- | --- |
| A code rule with a proven pattern | At the edit that adds the anti-pattern in scope: the speed bump stops it once, with the team's fix |
| A decision with a proven rejected pattern | At the edit that brings the rejected approach back, in scope or in a manifest |
| A rule, decision or pitfall with a path scope and no pattern | At an applicable read, including a related read for a named target, or an edit in scope |
| A process rule, such as a commit, push, pull request, changelog, or release step | Once, before that command, on Claude Code and Codex. An unchecked rule can add context when its other checks hold. Strong, confirmed rules can stop the command once when the team's recent merges follow them. A rule that names a specific release or version needs followed practice. Text that does not fit can appear at the next hand-in or at Stop. Stop does not block |
| A broad rule or recent decision with no edit trigger | At the first read or edit of any file it covers, through hooks. Nothing learned loads at session start |
| Anything learned | On `mex recall <id>`, with its reason, fix, source and current verdict |

Learned rules reach Claude Code and Codex through hooks only. MEX's rule files carry no learned lines: a rule
file is read before any check can run. Every channel (first touch, hand-in, Stop, the speed bump, recall and
status) gives a learned rule from one verdict. The background check stage decides it with every input, the
checkout, the file index and the link records, and stores it under a key over those inputs. A hook reuses the
stored verdict while the key is unchanged. A rule whose inputs changed is decided in the hook by the same
evaluator, up to 12 rules per call; a rule past that is a pointer to recall, and the stage is queued. The
limit is a count, not a clock, so a busy machine gives the agent the same rules as an idle one. Only a held
verdict is given. A rule file an older build wrote is rebuilt at the next upgrade or rebuild; until then the
session start judges each learned line in it by the stored verdict, and names only those that no longer hold.
Lines past the room for named corrections are counted, never the rest of the file. Agents without hooks no longer get learned rules from rule files.

## Staying true

Personal and shared learned rules follow the same table: a broken rule is withheld, and a changed one is replaced
by a pointer ("MEX is re-checking a learned rule: `mex recall <id>`"), never served in full. The judge can confirm
a rule and renew the baselines of the checks that failed. When a symbol a rule names moves, the entry follows it.

Agents can report a wrong rule with `mex wrong <id> "<reason>"`, and every rule file says so. A reason can be typed:
`contradicted <file>:<line>` (a line in this checkout), `rejected-by-ci`, `not-applicable`, or free text. From an
agent this does not retire the rule. That revision is held in that checkout until the judge confirms the same
report, or a person runs `mex review verify <id>`. Any other judge result keeps the hold. From a person's own
terminal it retires a personal rule, or previews a team one, as before.

A process rule also carries a check a merged pull request can show: the base branch, the head branch, the title,
a body heading, the commit subjects, or two paths that change together. A command, or anything a pull request
does not show, has no check. When the writer leaves the check out, MEX reads one from the rule text if the
sentence clearly names a single form, and keeps a check the writer did give. A learned rule hand-in would show
is scored the same way, even when it was not saved on the process route. At the end of a learning run, and again on the weekly run, MEX reads the newest
100 merged pull requests from before that window and scores the check. It needs at least 5 matching pull
requests, and at least 70% of the newest 10 of those (or of all of them, when fewer than 10 match). The count
is an integer test, `follows * 10 >= newest * 7`, so 7 of 10 counts and 6 of 10 does not. A pull request
merged after the window does not count. Bot pull requests stay in the sample. A truncated commit list is not
treated as a pass. The result is stored on the rule: followed, not followed, too few matching pull requests,
or unchecked.

Hand-in can show followed and unchecked rules, including older rules without a practice result, when their
source checks hold. Followed rules show the count, such as "Followed in 9 of the team's last 10 matching pull
requests." Only followed rules can stop a command. Hand-in leaves out rules with too few matching pull requests.
Rules that recent merges contradict stay out of delivery and recall. Specific release or version rules need
a followed result. The weekly run scores the same check again. If merged pull requests cannot be read, a rule
keeps its last result.

The next edit after a pattern is shown is heeded when it stays clean, and ignored when it still matches or repeats
a stopped edit. An edit the tool did not show stays unresolved. A hand-in stop is heeded when the commit is run
again and the named obligation is met, and ignored when it is run again without that. A stop with nothing the hook
can check stays unresolved. Unresolved counts in the total, not as heeded. A learned pattern is demoted when stops
are at least 20 and ignored uses, including wrong reports, are above 10% of them. It stops firing and stays as text, with
a Review item saying why. The entry, its pattern and its proof are kept, and restoring it from Review starts the
count again.

The cited review comments are re-fetched weekly, 100 per request, within the automatic allowance. An edited or
deleted comment makes the rule changed: it goes to the judge, and agents get a pointer instead of the rule until then.
When a complete group cannot be read, or the reply does not include every node, a source that was never read is
recorded `unavailable` with the time it was attempted; a source with a known state keeps it, so a pass without network
changes nothing. An `unavailable` source is not treated as edited. An old `same` observation alone does not hold a rule
back: only when no weekly pass has read the source for 60 days is the rule withheld, and status says why and how to fix
it. A pass more than a week overdue is queued at the next background start, then retried at most once a day. A stored
verdict is keyed by the link's class (current or lapsed), so a renewed read brings the rule back without a manual step.
An incomplete group is left unwritten. A shared copy can carry the node ids and optional
per-node hashes beside the manifest, without adding fields to a source a current reader already accepts. A checkout
that has no local group imports that list the next time the network pass starts.

A judge result of still true renews every failed check to what the judge saw: a file hash, a literal, a fingerprint,
a count, a quote, and the hash of a URL the judge read. A passing check is left as it was. An `until` check is not
renewed. If any failed check cannot be renewed, the answer is saved as cannot-tell and the baselines stay. A URL
that changed again after the judge read it is not renewed. A required literal is stored with its own pattern count,
so a migration can be seen as the anti-pattern rising and the required form falling.

A rule with no check that reads the repository (URL sources alone don't count) goes to Review after 90 days without
a tick, a judge confirmation or a recorded follow. A prose delivery is not a follow by itself. It counts as followed
when the session has ended and every later edit of that file stayed clean, or, for a procedure with no edit pattern,
its command passed and no edit was missed. That follow is tied to the revision, so a new revision starts again, and
it resets the 90-day review. Anchored rules have no time limit. When the team retires a rule on the default
branch, the person's copy is retired too: by id, by the source both were learned from, or by exactly the same claim.

When a practice refresh changes only the saved practice information, MEX carries
the producer and source records forward inside the same publication transaction.
Each record must independently match the original note before the refresh.
This keeps the link to the cited section intact. Missing or stale records stay
untrusted. Cancelling the job can undo the note and record updates together.

## The review list

At the end of a run, bare `mex` in a terminal lists everything that was learned, a page at a time: each rule's claim,
why, fix and source. Trial rules are already live; they are grouped by where they apply (files, or the whole
repository), one short line each. Enter keeps them as trials, a number ticks one to make it permanent, and `d` drops
every unticked trial. A waiting rule stays waiting until it is ticked. Enter goes to the next page and on the last one
saves every decision together, and `q` leaves without saving anything. If an entry changed meanwhile, nothing is saved and the list is shown again next time.

A person can leave an item waiting without refusing it. Enter on a row that is already proposed records a wait at
any support count. That wait is not a refusal: the claim is not tombstoned, and a different lesson is not forgotten.
Later weekly evidence may add support and list the item again, and the entry stays proposed until the person ticks
it. Dropping a rule retires it. Unticking a rule that was already in force is a refusal, and a later lesson that is
clearly the same is refused before the writer is paid. A lesson that is only about the same thing may be a different
one: it is written with the dropped rules in view and waits for a tick, even when the code proves it.

After a wait or a drop, the terminal says when a shared team copy is a separate copy and is unchanged, and that rule
text an agent has already loaded stays until that agent starts again. Generated rule files are rebuilt when no agent
session is running. Recall of a proposed or retired learned entry says the same. The Hub screen is deferred; it reads
the same `learning.deep.review.<jobId>` rows the terminal lists, including rows from a weekly, failed, or cancelled run.

`v` then a number offers one call to the person's own agent using evidence collected from the checkout. It shows an
estimated 32,000 tokens and a 48,000-token answer limit before consent. The run can still be billed if it exceeds
that limit and the answer is discarded. The call has a two-minute timeout. Evidence has to name a file in the checkout and a line
that file contains. Keep is staged only when the producer gate accepts the rule as active. A rewrite is staged only
when the gate accepts the new wording, and saving it leaves the rule waiting for a tick. A wording the gate rejects
stays as it was. Drop remains the person's retirement on save.

The list also replays the person's last 20 commits in the repository, by their git email, through delivery's own
matching, at no cost: up to three lines on which rules would have stopped an edit, then which would have been shown
when a file was touched. Those lines are a hypothetical replay of past commits, not an observed stop. Paths from
that replay are stored with forward slashes. On Windows, scope matching follows the checkout's spelling without
regard to case. A scope is still stored with forward slashes.

Each candidate that does not become a saved rule keeps a disposition outside the rows deleted at the end of the run:
dropped, quota, bad output, an earlier unit already written, a proof downgrade, a duplicate, or an interrupted call
whose answer was lost. The receipt stores ids and a short reason, not the source text.

A linter name in a comment, or a file that is not a rules table, is not proof the rule exists or is enabled. An
explicit off setting is not enabled. A rules table that does not list the rule can still suggest enabling it.
Follow and ignore for issues, linter suggestions, and alternatives are counted from the settled delivery of that
entry. An edit that matches more than one learned procedure is not counted as a follow for any of them. Real-agent
metrics for this beta wait until the audit's other blockers are confirmed on their own.

Without a terminal (an agent, a script, CI) nothing is asked; the next `mex` in a terminal asks.

## Cost, consent and privacy

- `mex learn --dry-run` reports source counts and gaps without calling a model or queuing analysis.
- A person approves Deep analysis in setup or with `mex learn`. Approval covers the selected agent, repository
  and review window. The estimate is for accounting. A new full run continues across model batches without a
  MEX token ceiling. Each call still respects the model's context and the provider's limits. Older approvals
  with a numeric ceiling keep that ceiling on resume. Raising it requires fresh approval.
- The writer processes up to 10,000 checked observations per page. It saves a continuation point and separate
  replies and publication records for each page. The observation age setting and forgotten rules still apply.
  Temporary overflow stays local to the open run. On completion, failure or cancellation the project cache
  returns to at most 10,000 observations once no other full run needs it.
- A restarted worker can continue a full run from its last saved batch. It reuses a saved reply only for the
  matching prompt. If a call was charged and its reply was lost, MEX records a gap and continues with the
  remaining work. A provider usage limit pauses the run. A cancelled run stays cancelled.
- Weekly learning waits for agents to be idle and uses the workspace's rolling seven-day automatic allowance.
  The default is 3% of the higher of agent use in the last seven days and the weekly average over the last
  four weeks. The percentage is configurable. Optional procedure checks also use this allowance. The work
  explicitly approved for Deep analysis is recorded separately from automatic work.
- The run uses the person's Claude Code or Codex with tools disabled in an empty private folder. Temporary
  batch inputs and replies are cleared when the job ends. Learned rules and their proofs remain personal until
  `mex share`, which needs evidence from two pull requests for a review rule.
- Past-session learning is not part of learn deeper.

## Trials

Change the project trials with `mex config set <key> on|off --project`. The learning receipt keeps trial totals
and the IDs of entries the trials saved. Delivery outcomes are counted separately from proposals.

A related read can surface advice for a named file early. The rule still governs only its original scope.
A `**` scope always counts as repository-wide. With at least 20 indexed source
files, a rule with a glob counts as repository-wide if its scopes together
match at least 30% of those files, counting each file once. Below 20 indexed
source files, filename globs with no directory restriction, such as `**/*.go`,
also count as repository-wide. One such Go rule
accounted for 74% of one grader's wrong learned deliveries in the fresh-repo
test of learn deeper on 10 repos (measured). Such a rule, like any learned rule, comes at the first read or
edit of a file it covers, while its checks hold. `learning.alwaysOn` is still accepted and no longer changes anything. The
hand-in reminder has its own practice and evidence checks.
File-touch delivery and prose Stop checks use narrower
scopes. A proven edit pattern can still fire at a matching edit. A hand-in marker is not an edit pattern.

| Trial | Setting and default | Cost | How outcomes are counted |
| --- | --- | --- | --- |
| Prose checks after Stop | `learning.stopCheck`, off | One cheap call for up to three scoped rules and up to 12 KiB of diff. Runs when agents are idle, within the 3% automatic allowance | The next prompt gets each pointer once. Recall or a change to the flagged line counts as followed. A delivered pointer with neither counts as ignored when the observation ends |
| Procedures from Git history | `learning.procedures`, off | Up to five cheap calls within the 3% automatic allowance. The estimate includes them when enabled | A procedure waits for a tick. After it fires on file creation, the delivery receipt counts a successful edit in another role as followed, and only when that edit matches this procedure alone. A settled delivery without one counts as ignored |
| Rejected alternatives | Included in learn deeper | Part of the writer call | The learning receipt counts alternatives present in the saved text. Speed bump receipts distinguish edits that heed the bump from explicit overrides by entry ID |
| PR Decisions section | `learning.prDecisions`, off | No extra model call. The instruction adds one line to local generated rule files | Among PR descriptions read, count those with and without a nonempty Decisions section. The count describes adoption in that sample |
| Linter suggestions | Included in learn deeper | Part of the writer call | The receipt counts saved suggestions to enable a linter rule. A settled delivery of that entry counts as followed or ignored. A name in a comment is not treated as enabled |
| Closed issues | `learning.deep.issues`, off | Qualifying issues join the approved source window | The receipt counts issue sources kept after sorting. A settled delivery of a saved entry with issue evidence counts as followed or ignored |

Stop records paths and rule IDs and returns before the background job runs. The job checks the diff in an empty
private directory and keeps diff text in memory for the call. Each pointer stores the rule ID, location and line
hash and reaches the agent on prompt submission.
