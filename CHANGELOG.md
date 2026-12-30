# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Trust

- Pull request templates and history-only generated-file advice are withheld from agents. Setup can point a person at template paths and checkbox counts for review.
- Personal `AGENTS.md` git exclude entries are healed after a move or edit.
- Deep analysis asks more clearly before using your agent plan.
- Uninstall keeps unfamiliar install data it does not recognize.
- Uninstall handles moved personal rules before undoing git exclude entries. If MEX recorded the move and cannot remove an unchanged rule, it leaves that rule's exclude entry in place.
- When a dashboard uninstall delays deleting MEX data until the background process exits, MEX checks again before deleting that the request is still valid and the install data is recognized.

### Removed

- Retired the hidden 0.8 wiki, member, activity, relay and capabilities commands, the `graph scope --wiki` option and the old setup workers. Run `mex upgrade` to preview importing an old scaffold. Existing files stay in place.
- Retired the Claude Code source marketplace listing for Inbox and Relay. Those skills are absent in 0.9, and a Git checkout does not include the generated statechart runtime. Install `mex-statechart` from the published `mex-agent` package.

### Changed

- Raised the direct `cross-spawn` dependency floor to `^7.1.2`.
- Raised the direct `@hono/node-server` dependency to `^2.1.3` and `glob` to `^14.0.6`.
- Migrated to Zod `^4.6.7` (4.6.7 or a newer v4 release). Stored timestamps without seconds, or with compact offsets such as `+0530` where offsets are allowed, are still accepted, as are partial counts that list only some kinds.
- Migrated the contributor test toolchain to Vitest `^4.1.12` and jsdom `^27.4.0`. `npm run test:joined` still runs joined fixtures with the standalone `vite-node` `3.2.4` command.

### Fixed

- `mex handoff` is safer to preview, replace and close:
  - `mex handoff done --dry-run` is now a read-only preview of what would be removed, even with `--yes`. JSON output for a new handoff says whether it replaces an existing one.
  - MEX prevents destructive collisions when two branch names map to the same handoff file. Misplaced `--branch` or `--to` options and extra arguments after `done` are rejected, and the example commit command no longer includes the branch name.
  - Stale replacements are refused when the handoff changed after the preview.
  - Handoff conflicts now come with actionable guidance. When `mex check --diff` finds a leftover handoff, it asks you to inspect its owner and close it with `mex handoff done --branch <name>`.
- `--dry-run` now skips MEX's routine upkeep, including telemetry, hook checks, launcher updates and background jobs. `mex graph ground --dry-run` and `mex graph compact-fingerprints --dry-run` read `.mex/config.json` without creating or changing it. MEX refuses to run when `--dry-run` would be taken as another option's value, and `mex learn --dry-run` refuses options that save changes.
- `mex edit`, `forget`, `wrong`, `alias` and `ask` refuse the team approval flags `--apply` and `--expect` when the target is a personal note, suggestion or hint. A stale team approval can no longer change a personal entry that has the same id.
- MEX keeps a local hint file that was changed after MEX wrote it. Refreshing, expiring, forgetting or confirming hints leaves that file in place.
- `mex share --finish` and `mex share --discard` check an interrupted share's worktree and Git index first. If they find unrelated, untracked or ignored files, or staged edits MEX didn't make, they stop and keep the worktree for review. `--finish` also accepts and pushes only the commit the share approved.
- The packaged `mex-statechart` skill now uses `mex recall` and `mex expand` for project knowledge instead of retired wiki and timeline discovery commands.
- `mex graph refresh` no longer fails with "Value is too large to be represented as a JavaScript number" on newer Node versions such as Node 26 (#320).
- `mex pause`, `mex resume` and `mex what` wait up to two seconds for a busy session record, so they no longer fail on a loaded machine.
- The 0.8 checker, `mex check --legacy`, has fewer false alarms:
  - Python packages are no longer reported as missing when a project has a `requirements.txt` or `setup.py`. Packages listed under an npm or JavaScript heading are still checked (#207).
  - Files inside git submodules are found when a doc mentions them by name or partial path (#330).
  - Version-shaped references such as `release/2.1.0` or `python/3.11` are no longer reported as `MISSING_PATH` (#201). The same goes for alternation shorthand such as `tests/a|b|c.test.ts`, symbol references such as `src/auth/login.validateToken`, and folders that Git ignores (#202).

### Added

- `mex handoff --dry-run` and `mex handoff done --dry-run` print a revision. Pass it to a later run with the optional `--expect <revision>` flag, and MEX changes nothing if the handoff, its checkout or the new content differs from that preview.
- `mex check --legacy` compares Rust and Go dependency claims with `Cargo.toml` and `go.mod` (#326).
- The exported `Claim` type has an optional `ecosystem` field, `"npm"` or `"python"`, on dependency and version claims.

## [0.9.0]

- Bare `mex` opens the local dashboard. It covers Home, Knowledge, Activity, Setup, and Settings, including the Deep analysis offer. `mex --terminal` keeps setup in the terminal.
- Deep analysis (`mex learn`) stays optional. `mex learn --dry-run` shows source counts for what it would read and makes no model calls. A run uses the Claude Code or Codex plan only after approval. `mex cancel` asks before stopping live jobs in this repo. `mex jobs cancel <n>` stops one job. `mex learn --review` lists the rules it learned so you can keep or drop them. `mex learn --no-weekly` runs once. `mex config set learning.weekly off --project` pauses later refreshes.
- Setup still reads the repo without a model call. It finds commands, rule files, code facts, and a code map. It asks a few questions when it needs help.
- Stop checks can send the agent back once for a missed CI step, an untested change, or a missing required file such as a changeset.
- Agent defaults cover keeping changes focused and following the repo's conventions. Turn them off with `mex config set agent.defaults off`.
- Personal notes stay in the MEX home folder on this machine. Team files already tracked in the repository stay in git. When MEX delivers notes or rules, the agent sees the relevant context. Deep analysis and some background work can use the Claude Code or Codex plan.
- Telemetry stays on by default, shows a notice after an upgrade from 0.8, keeps a pre-existing opt-out, and tags reports with a pseudonymous installation ID.
- Upgrade from 0.8 with `mex upgrade` for a preview. `mex upgrade --diff` shows the tracked changes. Apply the exact revision with `mex upgrade --apply --expect <revision>`. Tracked changes commit to a local branch. Only `--pr` requests a push. Local-only imports commit nothing. Eligible 0.8.5 timeline decision rows import as personal notes. Other event kinds remain in the original files.
- This release supports Claude Code and Codex.

## [0.9.0-beta.2.1]

A fix release for 0.9.0-beta.2.

### Fixed

- A slow, killed or missing git is no longer read as "not tracked", "not a repo", "not merged" or an empty list. A quick read gets a second, longer look, and if git still doesn't answer MEX changes nothing and says so. When git refuses, MEX quotes git's `fatal:` line.
- On Windows, a checkout whose path is 260 characters or longer gets its git id and git reads with Git for Windows 2.45. A git that refuses such a folder gets a message asking to move the checkout to a shorter path, not "not a git repo".
- `mex uninstall` run soon after `mex setup` stopped with "Cannot verify the background process" and left `.git/info/exclude` changed. Uninstall now stops MEX's own background work for this home first. Setup starts one background helper, not two.
- File reads and edits an agent makes through shell commands count like its own Read and Edit tools.
- A repo's own check command in CI or in `AGENTS.md` is recorded, so Stop no longer asks for a test that command already ran. A check run after the edit in the same shell command counts. Azure Pipelines, GitLab CI and CircleCI steps are read too.
- The next session was told the last session's request word for word, so an agent could repeat a command that had already failed. A finished session now hands on nothing. An unfinished one hands on its request, its uncommitted files, and a failed test, check or build until one of the same kind passes.
- After an agent knowingly made an edit it had been stopped for once, later sessions were told the rule no longer matched the code. The rule keeps being given until that edit is committed, and the person gets one line naming the rule and the file.
- A background helper whose only remaining work couldn't start never stopped. It now stops after its idle time, and `mex jobs` says what is waiting and why. The local record moves to schema 9; beta.2 refuses a record beta.2.1 has used.
- A team edit, forget, wrong, share or upgrade previewed before UTC midnight and applied after it was rejected as stale. The apply now writes what the preview showed.
- On a checkout with `core.autocrlf=true`, every team note from the default branch was labelled "not on default branch".
- "N lines in your rule files are out of date" was wrong about two times in three. Mentions the line tells agents not to use, placeholders, ignored paths, other repositories and version-like names are no longer flagged.
- Uninstall removes empty folders MEX created, including ones from a beta.2 install, and keeps any folder that existed before or holds anything else.
- A personal scoped rule in a folder with its own `.gitignore` was refused. It is now hidden by its exact path in `.git/info/exclude`, and stays hidden after the folder is renamed or moved.
- The hooks database could be opened while another process replaced a damaged copy.
- Go, Java, Ruby and PHP repos got "Code map built: 0 files" and doctor said the map was "built and fresh". The line now says the map doesn't cover that language yet.
- An idle background helper was shown as "running".
- The prompt nudge to save a note fired on one-off requests. It now fires on lasting rules.
- Agent defaults were left out when a repo rule shared a word with them. Now only a rule that says the same thing or the opposite removes one.

### Changed

- Upgrading from 0.8 says on the preview, the apply result, the commit and the pull request that everyone in the repo needs MEX 0.9 before the branch merges.
- Share and upgrade branch names use the local day.
- A native graph package for Windows on Arm (`mex-agent-graph-win32-arm64`). The release has 13 packages.
- A release checks that every package name exists on npm before the gates. Promotion between npm tags uses trusted publishing.

## [0.9.0-beta.2]

- Setup reads repo commands, instructions and code facts for free, then asks a few questions where it needs your help.
- Optional deep analysis learns rules from past reviews, fixes and contributor docs after you approve its use of your agent plan.
- Stop checks can send an agent back once for a missed CI step, untested code, a hand-edited generated file or the wrong lockfile.
- Agent defaults help keep edits focused. Turn them off with `mex config set agent.defaults off`.
- The code map has a new native engine and a built-in fallback. Windows on Arm uses the slower built-in engine.
- This release supports Claude Code and Codex. Full support for other agents comes in MEX 0.9.0.

## [0.9.0-beta.1.1] - 2026-11-18

A fix release on the `next` tag; 0.8.5 stays on `latest`.

### Fixed

- `mex note` kept only `[unverified command removed]` when a real repository command was followed by more words, as in "Run the tests with npm run test from the repo root". The command is kept now; shell syntax or another program after it is still removed.
- `mex upgrade` dropped whole entries whose 0.8 grounding fingerprints were longer than an entry line. They are re-encoded in the compact format with nothing lost.
- A new session often got none of your notes. The session-start brief had 100 ms to put them together; on a machine busy starting the agent it ran out before the first note and sent an almost empty brief. Your own notes are now always considered (at most 8 are checked after the time runs out); team entries and commands still wait for the moments.
- A note you saved while a session was open reached the rule files only after every session in that repo had been closed for 10 minutes. Your hidden local rule files are now rewritten within seconds of `mex note`, `mex edit`, `mex forget` or `mex wrong`; the shared files still wait for sessions to end.
- A request to drop a note the code had made false was folded into a rule-file rebuild already waiting for a session, so it waited too. Rebuilds are now kept apart by checkout and by whether they must run at once; a second worktree of the same repo no longer loses its rebuild.
- In a repository whose `AGENTS.md` is the team's own, Codex got one of your notes at session start: MEX never writes into that file, and the start brief let one note through. Your notes that no rule file carries now have their own room (up to 1,000 bytes) and are not held back by the start lane's budget.
- A note whose words named a file, such as "never cache it in .env files", was given that file as its scope by the memory filter. It then left the always-loaded rule file and the start brief sent it only while that file was being worked on, so new sessions answered "not told". Your own notes now reach every new session whatever their scope; a scope only ranks them and still brings a note back when its files are touched.
- `mex recall` found nothing for a word most of your notes share ("staging" in two of three notes), because the ranker leaves such words out. When it finds nothing, recall now falls back to notes that contain every word you typed.
- `mex forget <id>`, the command MEX prints after an agent saves a note, failed with "missing required argument 'reason'". The reason is optional now.
- A note change rewrote the local rule files of the current checkout only; every worktree of the project that is on is rewritten now.
- Running `mex install` again (setup does it too) rewrote `~/.claude/settings.json` with the `hooks` block moved to the end, though nothing had changed. A reinstall now leaves the file alone, and a real change keeps your key order and your own hooks.
- `mex install` and the first run found Claude Code and Codex only through their command on PATH, so people using only the desktop app or an editor extension got "No supported agent found". An agent's user settings folder (`~/.claude`, `~/.codex`, or `CLAUDE_CONFIG_DIR` / `CODEX_HOME`) now counts too.

### Changed

- The first screen's "Try it" suggests a note only you can write, instead of repeating the test command setup already gave your agents.
- The install screen no longer prints the Codex-on-Windows hook timing line.
- The Codex trust step now names the Codex app's **Review hooks** button as well as `/hooks`, and says that Codex skips MEX's hooks until they are trusted (install screen, `mex status`, README, COMPATIBILITY.md).
- The `mex upgrade` preview lists kept files as a short list, explains files with parts that could not become notes, and says that applying pushes nothing unless `--pr` is given.
- The README is rewritten for the 0.9 beta: install, what you get, a recorded first run and a stale-note session, everyday commands, team sharing, privacy and known limits. The Chinese, Spanish and Portuguese READMEs are translations of it, each linking to its 0.8.5 version.
- Release scripts accept a fix release on a beta (`0.9.0-beta.1.1`), which passes that beta's gates.

## [0.9.0-beta.1] - 2026-11-18

Pre-release on npm's `next` tag; 0.8.5 stays on `latest`.

### Added

- Machine-wide Claude Code and Codex hooks, native binaries, a Node fallback and recorded uninstall restoration (#336-#339, #357, #366).
- Personal notes, source-backed checks, local recall and edits, tombstones and branch checks (#349-#352, #355).
- A free first screen with recipes, rule-file review, agent-memory hints, a file index and git-history findings (#346, #370).
- Native rule files, the session-start brief and reviewed git sharing (#363-#365, #369).
- Local records, resumable jobs, usage accounting and automatic model budgets (#340, #360, #362).
- Previewed upgrades from 0.8 and interrupted-upgrade recovery (#372, #390).
- Session capture, the knowledge judge, review, aliases, commit-linked decisions and hook delivery (#368, #371, #374, #375, #383, #391, #392, #395, #396).
- Anonymous usage counts with inspection and an off switch (#342).
- Beta.1 CLI polish: inline findings, next steps, undo instructions, status, doctor and the 0.9 help view (#397).
- Setup's test and build commands become checked personal recipe entries, delivered through each agent's rule files (#397).
- `mex note` checks a note when it is saved, without a model, when the note names a file and symbol with its value or a package script (#397).

### Changed

- Bare `mex` and `mex setup` turn MEX on here and show free local findings, without opening the old wizard or Hub.
- `mex doctor` shows local status and fixes. `--legacy` keeps the 0.8 doctor.
- The Hub in a 0.9 checkout prints a rebuild notice; the rebuilt Hub arrives in 0.9.0. Existing 0.8 pages remain readable before upgrading.
- Legacy graph and team surfaces are hidden from top-level help. Old setup flags remain runnable but hidden.
- Learning from typed statements is opt-in (`mex config set learning.statements on`); explicit notes still get their checks (#397).
- `mex off` also removes MEX's own rule files in that repo; `mex on` writes them back (#397).
- `mex upgrade` previews a summary and the changed files; `--diff` shows every line (#397).

### Removed

- The old Inbox, Workstream, Spec, terminal dashboard, watch, heartbeat, logging, timeline, pattern, init, export and skill-sync command entry points (#335). Removed commands print a replacement or state that none exists in 0.9.

### Fixed

- Hooks and the background launcher install through npm's `bin/mex` symlink on Linux and macOS.
- A note the code has made false no longer reaches the agent through MEX's rule files; a changed personal fact is pointed at the current code.
- Rule-file "out of date" findings no longer count workspace scripts, `pnpm --filter` commands, scoped paths, installed dependencies, outputs or ignored folders.
- The command gate keeps a person's sentence around a real command.
- The memory filter keeps a written note's words; the judge sends a proposed rewrite of a person's note to `mex review`.
- A prompt that names a file no longer hides that file's pitfall at first read.
- In a fresh repo, MEX's rule files are written before the first session.
- Root-only groundings and an unreadable document no longer block `mex upgrade`.
- `mex check` retries once when the record is busy; `mex what` no longer lists internal markers.
- `mex install` finds Claude Code and Codex on PATH directly; a slow `where.exe` on Windows could skip an agent's hooks.
- Setup keeps every package's test and build commands (up to 120), not the first 20.
- When the repo has its own root `AGENTS.md` or `CLAUDE.md`, setup's root commands reach that agent in the start brief.
- Imported rule lines keep identifiers such as `NODE_ENV`, and a code block's language tag is never taken for the rule.
- In a repo with a `CLAUDE.md`, Claude Code gets folder-scoped notes and commands. MEX had assumed Claude reads a folder's `AGENTS.md`, which Claude Code skips while any `CLAUDE.md` is at the root or on the way.
- A `mex handoff` can be committed: MEX's ignore block no longer hides `.mex/handoffs/`.
- Run through `npx`, MEX no longer installs hooks into npm's temporary cache; it asks for `npm i -g mex-agent@next` instead.
- New commands, rule-file sections and agent memory reach the agents without running `mex` again: a session start asks for a background re-read (at most every 30 minutes per repo, no model).
- Agents save what you ask them to keep: each session starts with one line telling the agent to save a lasting fact, rule or decision you state, or anything you ask it to remember, with `mex note` in your words. Such notes read `[Claude Code noted, …]` or `[Codex noted, …]`, never `[you said]`, until you `mex edit` them. Typing `mex note:` yourself still saves your own words.
- A rule stated in passing ("we always use pnpm here") is quoted back to the agent for that turn, so it can keep it with `mex note`. Agents also keep non-obvious things they verify, such as how to run something.
- The command check no longer removes a tool named in a sentence ("use pnpm in this repo", "node 22 for builds"); it still removes commands the repo doesn't define.

## [0.8.5] - 2026-10-29

### Added

- The managed `mex-statechart` skill explains flows, bugs and recovery paths with TLA+/TLC-checked state diagrams. Relevant MEX knowledge, code links and history help identify behavior and evidence; Mermaid and readable terminal output keep explanations in the agent conversation. Optional Hub previews offer an interactive state graph, path inspection and evidence; explicit reviewed Save creates an immutable Markdown-owned snapshot without staging, committing or pushing (#317).
- Hub offers an opt-in hosted-beta interest form from setup, Relays and Overview; this is a signup flow, not hosted knowledge sync (#279).
- Windows CI drives terminal setup through ConPTY, covering the tool picker, native agent handoff, recovery, and completion (#311).
- Setup can launch background Cursor, GitHub Copilot and OpenCode CLI sessions alongside Claude Code and Codex. The selected agent needs to be installed and signed in.
- `mex setup next` gives agents MEX cannot launch a one-paste setup flow: ask the agent to run `mex setup next --start` first, then follow its instructions until setup is complete. A new chat recovers complete batches without redoing them. Each call hands out several task files when work can run in parallel, applies ready batches, and continues the saved plan. Task prompts name source folders the code graph skips so agents can read them without trying to ground facts to unindexed code.
- `mex wiki apply` accepts a JSON array of up to 200 operations as one atomic batch, reports problems by operation, and skips already applied operations on a rerun. Code links can name a file and symbol or line; MEX resolves the declaration and records its fingerprint and body hash. New entries link to their enclosing section or file automatically, and new knowledge files receive their own metadata.

### Changed

- Setup splits larger repositories into per-subsystem tasks, with the shared context task running alongside them. Up to `MEX_SETUP_PARALLEL_RUNS` background agents or one-paste tasks run at once (default 3, configurable from 1 to 8). Finished tasks are kept on rerun; MEX writes the final routing and pattern links without another agent session.
- Background subsystem population can start while the code graph builds; MEX waits for the graph before applying facts. The terminal and Hub show subsystem progress and skipped areas.
- `mex wiki apply` checks freshness for linked sources and refreshes grounding verdicts for affected entities, avoiding a full source scan and grounding refresh for each batch.
- Code graph builds and refreshes take less time and memory on large TypeScript monorepos (#281). On a 9,400-file monorepo, a build that previously ran out of memory at the default heap now completes; a one-file refresh reuses unchanged tsconfig projects, and `graph.db` is about 27% smaller. CLI `mex graph rebuild` and `refresh` now run in the same memory-sized worker as Hub. Declarations whose types name an alias they do not import get a new signature, and so a new node id, and the first refresh after upgrading rebuilds the graph.

### Fixed

- Setup end-to-end coverage uses deterministic fake agents for both supported launchers, phase interruption, fresh clones, concurrency and the browser flow; the optional smoke workflow needs no paid sessions or API secrets (#292).

- Setup audits population for project patterns, code-linked facts, structural links, warning by name when knowledge is thin. Code-fact checks apply only when the graph indexed supported sources. Authorship requires project content, including for older templates and formatting-only edits. Finalization fills leftover date and project-title markers (in metadata and ordinary sentences) and names each changed file, preserving code, comments and text that discusses the placeholders. Older authored scaffolds and never-dispatched legacy queues finish without an agent or a new population plan; interrupted work keeps its recorded progress (#283, #164).

- When `mex setup` pauses for population without a terminal, as when an agent runs it, the output now addresses that agent: run `mex setup next --start` for the one-paste handoff, or follow a full population prompt in this session and rerun `mex setup` to finalize. Do not commit until setup reports complete. A person running `mex setup --yes` in a terminal still sees the previous wording (#285).
- Setup and `mex skills sync` no longer refuse a managed skill whose files differ from what MEX installed only in line endings. Git checks text files out with CRLF under `core.autocrlf=true`, the Windows default, so a Windows clone of a set-up repository failed setup with "Official MEX agent assets have conflicts". A CRLF checkout of an unmodified skill is now left as it is, updated normally when the package changes, and a real edit is still preserved and reported (#308).
  Ownership hashes recorded from a CRLF package are also recognized in an LF checkout. Only UTF-8 text is compared across line endings; binary files, BOMs, trailing-newline changes, and edits after preview still require exact preservation.
- Setup pauses when an agent reaches its usage limit, reports the reset time when available, and keeps finished work. Rerun `mex setup` after the limit resets to continue.
- A scoped Wiki apply reports code links excluded from the graph as missing, so they can be corrected instead of repeatedly failing as a stale graph.
- `mex graph refresh` falls back to full extraction when the affected compiler closure exceeds its incremental budget, releasing the previous extraction cache first.
- `mex check` resolves paths, dependencies and scripts across repository workspaces, including aliases, extensionless modules, script templates and workspace command prefixes.
- `mex check` no longer treats compound suffixes such as `.d.ts` and `.test.ts`, contextual member names, or exact quoted paths in tracked production source as missing files. Compact script alternatives are checked individually. An outside-repository path no longer breaks the batched ignore check and causes ignored local state to be reported as missing.
- `mex graph scope` no longer returns less of the answer with more budget. In source detail, an earlier file's large second declaration that missed the source share was spilled into the hard budget at once, taking the room a later file's compact answer needed; at some budgets that answer was dropped while hundreds of tokens went unused, with `status: "ok"`. The spill now holds back room for later compact answers that still fit the share and waits until they are admitted. The summary reserve left at its old size by #289 is released (#305).
- Only one `mex setup` runs in a checkout at a time. A second run (terminal, Hub or `setup next`) refuses at the entry of the flow, before a tool picker or browser listener and before changing anything, naming the running setup. The lock lives in gitignored `.mex/local/setup.lock`; one left by a crashed or killed run on the same machine, including one whose process id was reused, is reclaimed automatically under a gate so two runs cannot both reclaim it (#310).
- An interrupted `mex graph refresh`, `repair` or `rebuild` (Ctrl+C, a CI timeout, a crash) no longer leaves a full-size `graph.db.candidate-*` copy of the store in `.mex/` for good. Each maintenance run, once it holds the exclusive maintenance lease, removes candidate files (and their SQLite sidecars) that a previous run left behind; no concurrent run can own them at that point, and a run refused because another holds the lease removes nothing. Candidate-named symlinks are not followed. `graph.db.recovery-*` and `graph.db.rollback-*` files are not removed, since maintenance deliberately retains recovery copies of a replaced corrupt or incompatible store and after a failed rollback. `mex graph status` stays read-only and now reports `GRAPH_INDEX_ORPHAN_CANDIDATE` (warning) while a leftover candidate is present and no live maintenance run holds the lock, and `GRAPH_INDEX_RECOVERY_DATA_PRESENT` (info) while retained recovery files are present; the store's own status is unchanged (#205).
- Locked orphan candidates no longer abort graph maintenance: files held open on Windows are left for the next run while other candidates are removed (#205).
- Bare `mex graph` reuses a fresh index without writing, refreshes a compatible changed index, and rebuilds a missing, incompatible or unusable index. Use `--force` or `mex graph rebuild` for an unconditional full build. Setup uses the same routing on resume and finalize reruns, including background graph construction (#208).
- `mex graph refresh` no longer fails validation on a dangling edge when a cached compiler capture points at a declaration outside the indexed files; the edge is dropped, or kept as an unresolved reference, and the file records a diagnostic. Full builds keep their strict validation.
- A graph build no longer fails with "Lexical environment is suspended" on a getter nested inside another getter's type literal.
- Graph builds of large monorepos use bounded memory: each compiler project is released when it finishes, parsed-source reuse is capped, and a type that would print without limit is truncated (and counted) instead of exhausting the heap. Output that fits the budget is unchanged. Building also stops creating compiler projects once every source file has an owner.
- `mex graph query who-calls` and `mex impact` no longer let test callers crowd out real ones. Production results come first in both, and while any non-test result exists, results from test files are left out; the summary reports how many as `omittedTestNodes` and suggests the same command with the new `--include-tests` flag. A target in a test file keeps its test results, and a target only tests call still shows them. On Hono, `mex impact compose` returned one production caller and six test callbacks; it now returns all three direct production callers and their callers, and counts the 31 test results (#289).
- Call results carry `callLine`, the first line of the call in the caller's file, so a long caller is located by its call rather than by a span such as lines 1486–54200. A fact record for a declaration longer than 200 lines reports `lineStart` and `lineCount` instead of `lineEnd` (#289).
- Source from a checkout with CRLF line endings no longer carries a carriage return on every line; one Hono scope call had 292, each escaped in the JSON (#289).
- In source detail, `mex graph scope` counts nodes returned only as source in `returnedNodes`, which reported 0 while returning 12 declarations (#289).
- Headless Claude setup can run `mex wiki apply` and `mex wiki link-sections`, which the population prompt asks for. Before, both were denied, so the agent wrote operation files that nothing applied and the Wiki finished with no code-linked facts.
- Background population during setup is stopped only after 15 minutes without any output, instead of on a fixed time limit.
- Terminal `mex setup` (and bare `mex`) for a code repository without Git stops with the `git init` guidance before showing the AI tool picker, instead of after the user has chosen tools. Nothing is written. Agent-memory setup still needs no Git (#287).
- Setup finalization names each grounding reference it could not verify (file, entity, node id and reason) instead of only a count.
- Setup recognizes a codebase whose sources all sit more than four folders deep, such as a Maven `src/main/java/com/acme/App.java`, instead of treating it as a fresh project and starting the interview prompt. The search stops filesystem traversal at the first source file, includes module extensions such as `.mjs` and `.cts`, and respects graph ignore rules and dependency/build folders, including installed Python packages (`site-packages`, `dist-packages`) (#288).
- A reference that setup's agent wrote and the code graph cannot verify (an unknown node id, a placeholder anchor) gets one agent repair turn; if it is still unverifiable it is removed with a warning that names it, and the link text stays. Setup no longer fails on it.
- Rerunning `mex setup` on a checkout that is already set up reports its status instead of redoing the whole flow: "MEX is already set up here (N entities, M facts, graph current)", no files written, with pointers to `mex check`, `mex sync` and `mex hub`. Code changed since setup is reported as drift with a pointer to `mex sync`, not as a failure. A prepared but uncommitted checkout goes straight to the commit step (plain output points to `mex setup --browser`), and anything else is named before setup finishes only that part. `mex setup --browser` on a set-up checkout opens the same status instead of the setup flow. Known date/name placeholders in authored scaffold files keep setup on the finalization path instead of the healthy-status shortcut. `mex setup --force` runs the full flow; choosing a different mode or AI tools also runs it (#284).
- A status-only `mex setup` rerun leaves setup prompt files in place; only a setup run cleans them up (#284).
- Setup creates the Wiki from the start instead of migrating its own fresh templates at the end. Each knowledge template it places gets its Wiki id right away, so a fact the population agent creates can `refine` its file and `mex wiki link-sections` has a parent to link to during population. The finish step gives an id to any file still without one (a file that only holds facts the agent created; an untyped `context/` or `patterns/` file, from its folder), runs migration only for what an older scaffold still needs, then links every section to its enclosing knowledge. A fresh setup no longer finishes with orphaned facts, a fact-holding file without its own id, or `AMBIGUOUS_MIGRATION` notices about setup's own templates. The decision log stays a container: its entries still become decision entities from the prose, and the file itself now gets a file-level `architecture` entity after them, so other files' edges to it resolve. `mex wiki migrate` no longer reports `ROUTER.md`'s navigation edges as ambiguous, or a decision log's grouping headings as left for review (#286).
- Rerunning `mex setup` after the code changed no longer fails or removes knowledge. A grounded fact that was already recorded (a body hash, a cached baseline, or present in the committed file) whose code changed, moved or was removed is left exactly as written, never sent to the repair agent, and setup completes. The final message, in the terminal and in the Hub, says how many grounded entities changed since they were recorded, names a few files, and points to `mex sync`. When setup cannot edit a file to remove a bad reference, it names the file and the entry to delete by hand, changes no other file, and a rerun continues.
- `mex graph scope --fingerprint` returns fingerprints in every `--detail` mode. In the default `source` detail, returned source keeps room for its nodes' fingerprinted facts, including flow endpoints that are not ranked candidates; in `minimal` and `standard`, facts are admitted ahead of flows, which keep their bounded share. When fingerprints still do not fit the output budget, the summary warns `Fingerprints omitted` and reports `partial` instead of `ok` or `no-match`. The summary's `returnedNodes` now counts nodes returned only as source (#290, #289).
- `MEX_GRAPH_PHASE_TIMINGS=1` no longer appends graph phase timings to a file named `1` in the working directory. `1`, `true`, `yes` or `on` (any case) writes to `.mex/local/graph-phase-timings.jsonl` under the project root, which is checkout-local and git-ignored, also when mex runs from a subdirectory with `--root`; `0`, `false`, `no` or `off` leaves timings off; any other value is still the path to append to, and a relative path now means the same file for the Hub's graph worker as for the command that started it (#291).

### Compatibility

- Upgrading to 0.8.5: after installing the new CLI, run `mex skills sync --dry-run`, then `mex skills sync` in each existing MEX project to install `mex-statechart` and refresh managed agent instructions. Start a fresh agent session afterward; a completed setup does not need to run again just for the new skill. See the [0.8.5 upgrade instructions](COMPATIBILITY.md#upgrading-to-085).
- Graph JSONL output (protocol v3, unchanged version): summaries no longer include `sourceBackedNodes`, which repeated node ids already in the source records; summaries of `graph query` and `impact` may include `omittedTestNodes`; call results may include `callLine`; and fact records for declarations over 200 lines carry `lineCount` in place of `lineEnd`. Pass `--include-tests` to restore test-file results (#289).
- `GRAPH_INDEX_ORPHAN_CANDIDATE` (warning) and `GRAPH_INDEX_RECOVERY_DATA_PRESENT` (info) are new diagnostic codes in `mex graph status` output; the status value and exit code are unchanged. Graph schemas are unchanged (#205).
- `mex setup` gains a terminal-only `--force` flag (it cannot be combined with `--browser`). Hub setup status gains an optional, additive `setupHealth` summary for a set-up checkout (#284).
- The bare graph summary adds `operation` (`unchanged`, `refresh` or `rebuild`) and refresh work counts when applicable. A fresh graph reports zero files indexed (#208).

## [0.8.4] - 2026-10-14

### Added

- `mex impact --direction callers|callees|both` walks proven call edges in either direction, emitting `callee` and `dependency` records with direction metadata. The default stays `callers`. `mex impact` and `mex graph query` accept an indexed `file:line` target, resolving to the narrowest node at that line.
- `mex wiki query` hits show the cached health of each code link, not only the entity's worst one. Managed agent instructions now tell agents to run `mex wiki query "<question>" --limit 5 --json` for project-knowledge questions.
- `mex wiki link-sections` previews missing `refines` relationships between existing section entities and their enclosing knowledge; `--apply` writes the structural links without changing facts or grounding baselines. The bounded Hub graph keeps a limited number of linked parents visible.
- `mex wiki upgrade` previews a bounded review of broad code-linked knowledge for one fact per entity. `--apply` uses the sync agent chooser, with an optional `--tool` override and a manual prompt when no CLI is available. It requires a fresh graph, refuses flagged candidate groundings, preserves existing ids as overviews, and does not rerun setup. `mex wiki reground <id>` previews re-recording a reviewed entity's code links and requires `--apply` to write them.
- `mex graph compact-fingerprints` re-encodes every committed `mh:` fingerprint as `mh2:` in one explicit pass, for a team that wants the smaller scaffold now rather than file by file. `--dry-run` reports the files and byte savings without writing, and `--json` returns the result. It needs no code graph, rewrites only the fingerprint values in root, `mex:` and section-entity `grounds_to` lists with their quoting kept, checks that every grounding decodes to the same fingerprint before publishing a file, skips Team records, and leaves a file edited during the pass untouched. On five populated scaffolds it re-encoded all 121 fingerprints, changing one line per fingerprint and nothing else, and a second run found nothing to do (#233).

- A knowledge file can declare its Wiki entity type with a root `type` key in its frontmatter, and `mex wiki migrate` adopts it as one file-level entity of that type, moving the value to `mex.type`. This is the explicit type an unknown `context/*.md` file needs; its location alone still types nothing. A value that is not a Wiki type, names a Spec-family type (created through `mex inbox`), or disagrees with the rule that already types the file is reported and the file left unchanged. Setup's population prompts now ask for `type` on every domain-specific context file they create, so population output is indexed with its groundings (#227).
- `mex check` and `mex wiki validate` report knowledge files that are not in the Wiki: `KNOWLEDGE_NOT_ADOPTED` for a file `mex wiki migrate` would adopt, such as a pattern added after setup, and `KNOWLEDGE_UNTYPED` for a `context/` file that declares no usable type. Both are warnings naming the remediation. Both commands read the answer off migration's own classifier, so they report exactly what migration would do, and a scaffold with no Wiki entity at all is not reported. On a populated Hono scaffold they found `routing.md`, `rpc-client.md` and `stack.md`; on mex's own scaffold, the three patterns added after setup. Neither command writes anything (#227).
- `mex pattern add` adds the new pattern to the Wiki when the scaffold already uses it, through the same locked, audited migration `mex wiki migrate` runs, so its template edge also becomes a relation. A scaffold with no Wiki entity, or a path `wiki.exclude` hides, keeps the plain template, and a failure leaves the file in place and names `mex wiki migrate` (#227).

### Changed

- File impact lists the callers of a file's symbols before the file's own definitions, so the default output limits no longer cut it off before the first caller. On 200 real co-change commits across 8 repositories, impact F1 at default limits rose from 0.010 to 0.250 (precision 0.275, recall 0.229).
- C# types and static calls (`Type.Method()`) resolve through enclosing namespaces and `using` directives, binding only when exactly one visible type answers. Rust `crate::` paths resolve from the nearest crate root, and a leading segment naming a workspace member's library resolves into that member. Against the SCIP oracle, C# call F1 rose from 0.295 to 0.549 and C# file-dependency F1 from 0 to 0.293. Rust call F1 rose from 0.345 to 0.372 and Rust file-dependency F1 from 0.006 to 0.411. Both dependency planes have precision 1.000.
- JS/TS assignments such as `app.init = function` or `module.exports.f = () => {}` become named function nodes that can be targeted. Links to code in such files may report a moved node until they are regrounded.
- Wiki index v5 indexes a knowledge file's frontmatter `description` and `triggers` as search hints. Run `mex wiki rebuild-index` after upgrading. On Hono's evaluation questions, natural-language hit@1 rose from 0.50 to 0.58 and keyword hit@1 from 0.75 to 0.92; off-topic questions return no more hits than before.
- A grounding with no committed body hash that still matches by structure reads `unverified` with `GROUNDING_NO_BASELINE`, because structure cannot see an edited literal. `mex wiki reground` records a reviewed baseline. A moved symbol is judged by its old body when the checkout has seen it, so a rename that also changes a literal is reported as changed.
- The extractor and resolver versions changed, so the first `mex graph refresh` after upgrading rebuilds the graph.
- `mex setup` now defaults to a keyboard-driven terminal HUD with an ASCII banner, tool selection before writes, real graph phase/file counts, and elapsed/quiet timers. Enter selects the highlighted tool and starts; Space selects additional integrations. Bare `mex` opens terminal setup for an incomplete project and keeps established code projects on Hub. Use `mex setup --browser` for browser setup, `mex hub` for Hub, and `mex tui` for the terminal dashboard; `--cli` remains a supported alias for the default setup route.
- Interactive terminal population hands the real terminal to an available selected Claude Code or Codex CLI, then resumes MEX after that session exits. Incomplete work offers retry, a copyable manual prompt, file checks, or Finish later. Setup reports complete, paused, failed, and cancelled outcomes. `--yes`, piped input/output, and CI remain plain and never launch an agent or a long-lived Hub; repeatable `--tool` flags or `--tool none` select integrations without interaction. `--dry-run` stays read-only.
- `mex check`, Wiki queries, and Hub views share one fact-aware code-link verdict. Comment-only and formatting-only edits remain fresh; changes proved away from the named fact report `changed-nearby`; missing or ambiguous links remain flagged. Setup/GROW guidance asks for one code-linked claim per entity, grounded to every dependency. `mex sync` reviews flagged Wiki facts in the same agent session, re-records only reviewed links, rebuilds the Wiki index, and checks again. `mex wiki validate` checks structure; use `mex check` for code-link health.
- `context/stack.md`, which setup writes for every project, is adopted by `mex wiki migrate` as one file-level `architecture` entity, its lists left as prose. It was the one template file no migration rule covered, so it and every edge pointing at it stayed outside the Wiki. On a populated Hono scaffold, declaring the two domain files' types and migrating created three entities, converted 16 edges to relations and moved 12 groundings under entities; `wiki query` and `wiki for-code` then returned the routing knowledge (#227).
- `mex graph refresh` is faster on large repositories, with the same graph. An edit that leaves a file's declaration signature unchanged (its emitted `.d.ts`, comments excluded and union members in one order) no longer re-extracts the files that import it: each capture records the signature of every file it imports as its own compiler project saw it, importers are captured again only in a project that now sees a different signature, and their stored locations in the edited file are moved to where the same nodes are now declared. Compiler projects share module and library resolution, file-existence answers and reads of installed dependencies, so a repository with many `tsconfig` files resolves each import once. Within one refresh or rebuild each unchanged source file is read once, each corpus walk runs once while every directory it listed keeps its identity, the database is hashed once per identity, and staged sources stay in memory up to 64 MB instead of being copied to disk; any file, directory or database whose device, inode, size, modification or change time moved is read again. A refresh with nothing to publish now also returns early on a graph whose only fault is partially parsed files, and records the audit its inspection ran. The fingerprint and LSH audit of a delta publication checks the rewritten files' fingerprints bucket by bucket and the store's bucket total, since the rest of the copy is the audited store's bytes; every other invariant is still checked across the whole store. On a Windows benchmark of 11 repositories a one-file edit refreshed 2–3× faster (Hono 35 → 12 s, Django 65 → 32 s, NestJS 81 → 33 s) and a no-change refresh up to 5× faster (Django 47 → 9 s), while every incremental replay (16 single commits, 80 commits, one 80-commit jump) still matched a clean build exactly and clean builds were byte-identical to before. The extraction cache format changes, so the first refresh after upgrading re-extracts the corpus once. The accepted costs: a full build emits a declaration file for each file's dependencies, and a refresh holds up to 64 MB of source text in memory (#209).
- Grounding fingerprints committed to Markdown are about 3.5× shorter. They were written as `mh:64:<hex>`, the hex of their JSON, and took a quarter to two fifths of a populated scaffold's bytes, which every agent reading a grounded file paid for in tokens. They are now written as `mh2:64:<base64url>`: the token count, the 64 MinHash values and each neighbour id as bytes. The encoding is lossless, so reconciliation compares exactly what it did before. Across 121 fingerprints in five populated scaffolds the average fell from 1,751 to 497 characters; re-encoding a populated Hono scaffold shrank it from 137 KB to 102 KB, with fingerprints going from 35% to 13% of it, while `mex check`, `wiki validate` and rename reconciliation on a clean rebuild reported exactly what they did before. Committed `mh:` fingerprints keep working and are compared by value, so upgrading does not make any grounding read as changed, require a review, or rewrite a file; an entry is re-encoded only when its file's groundings are being rewritten anyway (#233).
- `mex graph scope` is up to 21× faster on codebases with large type signatures, with byte-identical output. Matching a query against a node re-split its name, qualified name, signature and docstring into identifiers once per query term and once per concept, and a TypeScript signature is the checker's full type text, which on a generic-heavy codebase runs to hundreds of kilobytes. Each node's identifiers are now computed once and reused while its text is unchanged, and identifiers repeated across signatures are split once. On Hono the six evaluation Scope queries went from a 79 s median (35–87 s) to 3.7 s (3.4–4.5 s); on mex the eleven went from 4.7 s to 4.0 s. Every response matched the previous one byte for byte (#234).
- Groundings can carry an optional `codeHash` bound to their committed `bodyHash`, so comment-only changes can be distinguished from code changes without silently accepting a new baseline. The shared Wiki verdict treats proven comment-only and formatting-only changes as fresh; `mex check` can still report an unscored informational notice when the recorded body differs. Uncertain comparisons remain flagged, and accepting a new baseline still requires explicit review. String contents and Python docstrings remain code (#236).
- `STALE_FILE` no longer counts every repository commit. Its commit signal now counts only commits made since the file last changed that touched a path the file references: its path claims, and the files of the code it grounds (committed `file`, else the node's file in the graph, plus inline `mex://` anchors). A scaffold file that references no paths is judged by its age and `last_updated` alone. Paths that are scaffold knowledge, URLs, and anything that would match the whole repository are not counted. `SETUP.md`, `SYNC.md`, `patterns/README.md` and `patterns/INDEX.md` are text mex ships, kept current by `mex pattern add` and the index-sync check, so they are no longer reported. On mex's own scaffold, `STALE_FILE` findings fell from 16 to 1. The previous counts ran from 50 to 289 commits, and the same files now count 0 to 6 commits to their referenced paths. The day and commit thresholds are unchanged (#237).

### Fixed
- Graph commands exit nonzero when they emit an error record.
- CRLF line endings no longer change the graph: sources are normalized to LF before tree-sitter parsing.
- Wiki synthesis (`wiki build/prepare/propose`) reads the graph through a fresh, immutable snapshot.
- On Windows, `mex sync` passes long briefs through a private prompt file instead of the command line.
- A recursive call outside C# links to itself only for a bare name inside a function or a `self`/`this`/`cls` receiver inside a method, so `super().save()` and same-named imported calls no longer create false self-calls.
- Returning from terminal setup's manual prompt or Hub link view no longer hangs on Windows. A short-lived child process now waits for Enter on the inherited terminal, as the native agent handoff does, so MEX never reads the console between HUD mounts. Before, Enter left the HUD without input, and neither Ctrl+C nor another Enter released the process.
- `mex check` now checks groundings when the graph's only fault is an incompletely parsed file. Before, one unparseable fixture skipped every grounding and still scored 100. Links in fully parsed files now get the same verdicts as on a fresh graph. A link into a partially parsed file, or to a node the graph lacks, is `GROUNDING_UNVERIFIED` and names the files to fix or exclude. Nothing is reconciled across the parse gap, and configuration drift still skips grounding.
- `mex check` discovers `package.json` and `pyproject.toml` manifests at any depth, ignoring `node_modules` and `.git`, and the root manifest keeps precedence (#250). Yarn and pnpm built-in commands are no longer reported as `DEAD_COMMAND`, and `patterns/INDEX.md` frontmatter edges count toward index synchronization (#203, #251).
- Terminal setup releases stdin when the HUD closes, including after showing a copyable Hub link. Finish later reports a paused outcome after an agent failure; the final message reflects a commit completed in the browser. Earlier migration warnings remain in bounded scrollable details, narrow footers retain their controls, and graph diagnostics distinguish worker failures from MEX's cleanup signal.
- Wiki grounding can verify exact nodes in fully parsed files when an unrelated file has an incomplete parse. Facts from partial files remain unverified with named remediation, missing targets are not reconciled against incomplete evidence, and source/configuration drift still blocks grounding. A stable incomplete graph no longer produces a false concurrent-change error.
- Expected setup failures retain authored recovery instructions for configuration, ignore protection, integrations, Graph, grounding, and Wiki. Graph worker failures distinguish startup/build deadlines, exit status, signals, and proven Node heap exhaustion, retaining bounded terminal diagnostics while the browser receives safe messages. Unexpected exceptions keep the generic browser fallback.
- Native terminal handoff restores input ownership and terminal modes on return, separates incomplete/failed/cancelled agent exits, and cleans up owned child processes and private prompts. Setup cancellation and non-interactive runs have explicit exit outcomes instead of silently appearing successful.
- Checking or completing setup without retained population output no longer creates a phantom background session or empty transcript panel. Terminal-finalized projects can proceed through browser commit review and completion without starting an agent.
- CLI discovery verifies MEX's identity instead of trusting an unrelated executable named `mex` on PATH (#223, #262).
- Hub groups repeated Wiki diagnostics with expandable details, reports unchecked query health honestly, and uses the same relevance ordering and live fact-aware grounding verdicts as CLI queries.
- Graph class properties and fields now receive body hashes and fingerprints for grounding. Fact anchors are stricter so a nearby-change verdict does not hide a change to the fact's own dependencies; graph grammars are loaded before grounding publication as well as ordinary construction.
- Wiki maintenance commands that need code evidence (`rebuild-index`, `migrate`, `apply`, `reground`, and `regenerate-views`) use a fresh read-only graph snapshot and revalidate it before reporting or publishing derived results. Stale, incompatible, corrupt, or changing graphs are not used; commands that can proceed without them report `CODE_GRAPH_UNAVAILABLE`. Migration backfills the recorded grounding baseline rather than accepting drifted current code; byte-identical rebound bodies stay fresh, and links without `bodyHash` are judged by code tokens rather than caller/callee ids. `wiki validate` is now explicitly structure-only; grounding checks belong to `mex check` (#232).
- `mex wiki query` now answers natural-language questions. It ANDed every word of the query, stop words included, so "Why does Hono avoid runtime dependencies?" required `why`, `does` and `avoid` and found nothing, although an entity titled *Zero runtime dependencies, Web Standards only* exists. Stop words and question words are now dropped before the every-term search, which otherwise works as before. The rest of the page is filled with entities matching some of the terms, ranked by how much of the query they cover (each term's inverse document frequency, weighted by title, summary or body) and found through a conservative stem, so `dependencies` meets `dependency`. Such an entity needs at least two distinctive terms, and a term found in most of the wiki, usually the project's own name, does not count as one. Within a field, hits are now ordered by relevance (FTS5 `bm25`) after lifecycle and health rather than by title, so the entity most about the words comes first; title still breaks ties. Each hit carries `match` (`all_terms` or `some_terms`) and, for a broader hit, `matchedTerms`; the result carries `terms`, `ignoredTerms` and `unmatchedTerms`. A broader answer adds the info notice `WIKI_QUERY_PARTIAL_MATCH`, and an empty one adds `WIKI_QUERY_NO_MATCH`, which names the terms nothing mentions and suggests keywords, `ROUTER.md` or `mex graph scope` instead of leaving a bare empty list; neither changes the exit code. Hub search uses the same plan and order, with every all-terms hit ahead of the broader ones. On the two evaluation scaffolds, with their unindexed knowledge adopted (#227), natural-language hit@5 went from 0.00 to 0.92 (Hono) and 0.77 (mex), keyword hit@5 to 1.00 on both, keyword hit@1 from 0.50 to 0.75 and from 0.69 to 0.85, exact titles stayed at 1.00, and all six off-topic evaluation queries still return nothing. Of 24 further off-topic questions, 6 return broader hits, each labelled with the terms it matched and the terms nothing does (#235).
- A refresh that must extract every TypeScript and JavaScript file in full no longer mis-indexes files outside every `tsconfig`. When such a change reached the program built for them (for example a new plain script, whose declarations the other files can see), the signal to extract in full was taken for a crashed program, and every one of those files was indexed by the fallback parser with different node ids and edges until the next rebuild. On FastAPI, a jump over 80 commits that added one documentation script left 48 nodes and 78 edges different from a clean build; it now matches exactly (#209).
- `mex check` no longer reports two false positives seen on clean scaffolds. A brace-expanded script name such as `bun run test:{node,workerd}` is expanded and each script it names is checked against `package.json`; a name that still holds braces after expansion is a placeholder and is skipped, as is one naming more than 64 scripts. A command written in code inside a dependency entry, such as `` **`bun test` / `deno test`** ``, is no longer claimed as a dependency, since a package name never contains whitespace (#231).

### Compatibility

- `CODE_GRAPH_UNAVAILABLE` is an informational Wiki diagnostic for commands that require graph evidence; `wiki validate` no longer serves as a code-link health gate. Use `mex check` for that purpose, and run `mex wiki rebuild-index` after refreshing the graph to update existing indexed health. Graph schema remains v4; the disposable Wiki index advances to v5 and needs an explicit rebuild. Canonical Markdown and Relay artifact versions remain unchanged.
- Earlier MEX versions cannot read `mh2:` fingerprints. On a Hono scaffold re-encoded to `mh2:`, 0.8.3 reported 10 groundings it could not reconcile as `GROUNDING_GONE`, and its Wiki rejected 11 groundings as malformed and 5 entities as unparseable, breaking 3 relations; capture also treats such a grounding as changed and asks for a review. Upgrade everyone who shares a scaffold before anyone commits new groundings. The fingerprint conversion itself changes neither index schema (#233).
- A root `type` key is optional and additive. Earlier versions ignore it and leave the file outside the Wiki as before; once migrated it is an ordinary `mex.type`. Adoption may now remove a root `type` key, alongside `grounds_to` and `topics`. `KNOWLEDGE_NOT_ADOPTED` and `KNOWLEDGE_UNTYPED` are new `IssueCode` values and new Wiki diagnostic codes. Knowledge adoption itself changes neither index schema (#227).
- `codeHash` is an optional, additive `grounds_to` field; adding it changes neither index schema. Earlier versions read scaffolds that carry it, ignore it, and report every changed body as `GROUNDING_DRIFT` as before. `GROUNDING_COMMENT_DRIFT` is a new `IssueCode` value (#236).

- Public `DriftIssue` adds optional `entity` and `verdict` fields. `IssueCode` adds `GROUNDING_COMMENT_DRIFT`, `GROUNDING_NEARBY_DRIFT`, `GROUNDING_NO_BASELINE`, `GROUNDING_MOVED`, `KNOWLEDGE_NOT_ADOPTED`, and `KNOWLEDGE_UNTYPED`. No package-root export or required argument is removed. The maintainer-selected 0.8.4 release is a scoped exception to the usual minor-version rule for additive public fields; see [Compatibility](COMPATIBILITY.md#upgrading-to-084).

### Known limitations

- Dependency-rich TypeScript/JavaScript graph builds can still exhaust Node's heap. A disposable MEX copy reproduced this with installed dependencies, and compiler-only extraction reproduced it before database writes. Better progress, diagnostics, and process isolation do not fix the underlying memory pressure.
- Browser completion readiness still relies on limited placeholder/index-presence checks after restart; a failed final validation can be followed by a commit-ready screen. Oversized population prompts can also exceed the Hub run-response contract. These remain follow-up work; this release does not establish that every setup path completes reliably.

## [0.8.3] - 2026-09-28

### Added

- A bounded FastAPI route resolver connecting `@app.get()`, `@router.post()` and the other HTTP shortcut decorators — plus `@app.api_route()` with an explicit `methods=` list — to their handler functions. One route node is emitted per declared method, with an ordinal in the role so a path declared twice in one module cannot collide ids and fail the build. FastAPI path parameters (`/items/{item_id}`, `/files/{file_path:path}`) are preserved verbatim, an `APIRouter` constructed in the same file composes its static `prefix`, decorators split across lines are read as one, comments and docstrings are blanked before scanning, receivers include routers imported from another module, non-static paths (f-strings, `%`-format) are skipped rather than guessed, same-file handlers resolve only when unambiguous, and edges are labeled `fastapi-route-handler`. Detection keys on a staged Python module importing fastapi — the reliable observable, since dependency manifests are not staged corpus files (#111).
- Dependency claims are now checked against `pyproject.toml`. A bounded line scan reads `[project] dependencies`, the per-extra arrays in `[project.optional-dependencies]`, PEP 735 `[dependency-groups]`, and `[tool.poetry.dependencies]` together with its named groups — arrays written one item per line included, since that is what Python packaging tools emit. PEP 508 specifiers give the package name with the constraint kept as version evidence, environment markers no longer truncate the rest of the array, a poetry inline table contributes its `version` constraint rather than the whole table, and a project listed in its own `all` extra is not read as a dependency of itself. A Python claim also matches its PEP 503 equivalent, so prose writing the import spelling (`sentence_transformers`) no longer contradicts a manifest carrying the distribution name (`sentence-transformers`); npm names stay exact, where `lodash.debounce` and `lodash-debounce` are different packages. Python projects previously had every documented package reported `DEPENDENCY_MISSING`, or — with no `package.json` anywhere — no dependency checking at all (#3).
- Coverage reporting for source files no extractor indexes. `mex graph` now prints the recognized-but-unindexed file count grouped by extension after the build summary, with the full histogram behind `--json` as `unindexedSources`; `mex graph query` and `mex impact` add `filesIndexed` and `unindexedSources` coverage context to `TARGET_NOT_FOUND` records (only when it changes the record's meaning, so misses in fully covered repositories are unchanged); `mex graph scope` names them in a warning when its evidence is weak or empty, without changing `status`; and `mex doctor` shows a Coverage line. Counts are captured once per build: reads verify them with directory stamps, and counts that can no longer be verified are still reported, marked as observed at the last build. A mixed repository used to build a complete-looking graph while every `.svelte`, `.vue` or `.go` file was silently absent, indistinguishable from an empty one (#163).
- A bounded Flask framework resolver connecting `@app.route()` and shortcut decorators (`@app.get()`, `@app.post()`, and their Blueprint equivalents) to their handler functions. One stable route node is emitted per explicitly declared HTTP method — with an ordinal in the role so a route declared twice in one file cannot collide ids and fail the build — Flask path converters such as `<int:user_id>` are preserved verbatim, `methods=` is read from list or tuple literals (unreadable values skip the route rather than guessing `GET`), receiver names include Blueprint instances carrying a static `url_prefix` and Flask/Blueprint objects imported from other modules, docstrings and comments are blanked before scanning, same-file handlers resolve only when unambiguous, and detection keys on a staged Python module actually importing flask — the reliable observable, since dependency manifests are not staged corpus files (#112).
- A bounded NestJS controller route resolver: `@Controller()` prefixes combine with `@Get`/`@Post`/`@Put`/`@Patch`/`@Delete`/`@Options`/`@Head`/`@All` method paths into `METHOD /path` route nodes, with the handler in the signature and an ordinal in the role so versioned duplicates (`@Version('1')`/`@Version('2')`) keep distinct ids. Controller arguments are read from string literals and `{ path: '…' }` objects; unreadable forms (constants, arrays) skip rather than guess. Comments are blanked before scanning, routes resolve to same-file handlers — disambiguating between controllers in one file via the owning class — and edge resolution is labeled `nestjs-route-handler` (#98).
- `mex export` bundles scaffold Markdown into one document, writing to stdout or an explicit `--out <path>`. Reads and output are bounded; scaffold inputs and configuration are protected, and other existing files are replaced only when recognized as prior export bundles (#183).
- `mex timeline --format md` renders project notes as a bounded Markdown table for reports, escaping table syntax and preserving truncation notices (#182).
- Standalone discovery and installation of the official Inbox and Relay skills through `npx skills add mex-memory/mex`, plus Claude Code marketplace metadata. Use this as an alternative to MEX-managed skills; the CLI and an initialized project are still required (#245).

### Changed

- `mex graph refresh` now does work in proportion to what changed. A tree-sitter file is re-extracted only when its bytes changed; a TypeScript or JavaScript file when it changed or imports a changed file, directly or through re-exports; every other file reuses its cached extraction, and resolution still runs over the whole corpus, so the graph is the one a full refresh would publish. Only the files whose stored rows changed are rewritten, and a refresh with nothing to publish, not even coverage or HEAD, now leaves `graph.db` untouched instead of copying, validating and republishing it. After publication the live file is checked to be the validated candidate by identity and SHA-256 instead of being inspected a second time. A maintenance copy of `graph.db` is hashed from the same read that writes it, and a rollback copy is fsynced only when it is restored or retained as recovery. A change that can reach files without an import (a script, a `.d.ts`, a global or module augmentation), any change to a `package.json` or `tsconfig`, a changed non-corpus compiler input, or a change affecting more than 70% of the compiler files re-extracts everything, and the JSON result now reports `refresh.mode`, the fallback reason and the files changed, re-extracted and rewritten. A refresh after commits that touched no indexed file now records the new HEAD; `indexedHead` used to stay behind while status read fresh. The accepted cost: the per-file cache adds to `graph.db`. **One-time full extraction:** rendered TypeScript types no longer depend on the order the compiler happened to check files in, which a partial re-extraction cannot reproduce: union and intersection members and the members of object types are listed in one canonical order, and a call through a union-typed callee records every member's signature rather than the one the compiler built from its first member. A callee whose value is one of several alternatives (`a ?? b`, `a || b`, `c ? a : b`, or an element of an array literal reached through `for...of`, an element access or an array-method callback, directly or through an unannotated `const`) is treated the same way, since the compiler collapses identical alternatives to whichever it saw first and the call's target used to depend on that. The TypeScript extractor version is now `typescript-5.9-v5`, so the first refresh after upgrading re-extracts the whole corpus, and a signature that contained such a type changes, together with its node id; refresh aliases each old id to the new one as for #240 (#209).
- `mex check` no longer switches grounding off after a source edit. When the only reason the graph is stale is that source files changed, and the complete list of changed files is known, groundings in unchanged files are checked against the last snapshot. A node in an edited tree-sitter file (Python, Rust, and C#) is re-extracted from that file with the same extractor and body hash a refresh uses, so a changed body is a real `GROUNDING_DRIFT` without a refresh. What cannot be settled that way — a deleted file, an edited TypeScript or JavaScript file (its spans come from a whole compiler program), or a node no longer found in its file under the same identity — is the new `GROUNDING_UNVERIFIED` warning, counted in the score, with a message to run `mex graph refresh`. Nothing is reported `GROUNDING_GONE` or moved from a stale snapshot, and the freshness warning stays. Config, semantic-input, branch, grammar, schema or parse-health staleness still skips grounding exactly as before. Previously the score did not move after the very edit grounding exists to catch until a full refresh. The accepted cost: every grounding in an edited TypeScript or JavaScript file reads unverified rather than clean or drifted until the next refresh (#228).
- Targeted Graph reads reuse a validated publication audit instead of auditing the entire store on every read; CLI code splitting keeps dynamically used compiler and terminal UI modules out of startup for lightweight commands (#196).

### Fixed

- Renaming a small function no longer reads as a deletion. A node under 30 normalized tokens, such as a one- to three-line wrapper, was reported `GROUNDING_GONE` after any rename, because its body is too small to tell apart from other wrappers and the reconciler gave up before looking. Small nodes are now matched by their callers and callees, which a rename leaves in place: one same-kind node sharing at least two of them with neighbor Jaccard of at least 0.8 and a body of the same shape is `MOVED`; several such nodes, or a node that shares the callers but not the shape, or one whose committed neighbors have gone stale since it was grounded, read `GROUNDING_AMBIGUOUS` naming the candidate; no match stays `GONE`. A function deleted in favour of an existing one that its callers switched to is not moved to it. Reconciliation also uses the committed `bodyHash` to settle a tie between equally good matches when exactly one has the grounded text, which is what a node whose id changed without its source changing looks like. Normal-sized nodes return the verdicts they did before. Reconciling the 495 old ids from #240 on a fresh Hono clone, 240 now move to the right node (was 158), none to a wrong one, 164 read `AMBIGUOUS` and 55 `GONE` (were 128 and 173). The accepted costs: a small function that was deleted while another function of the same shape still has its callers now reads `AMBIGUOUS` rather than `GONE`, and a replacement that had no callers of its own before it took over, with the same shape and callees, is indistinguishable from a rename and is moved. That move is not accepted silently: every `MOVED` decided by callers and callees rather than body similarity is reported as the new info-level `GROUNDING_MOVED_BY_NEIGHBORS`, naming old → new, in both `mex check` and `mex sync` output, and it is not counted in the drift score (#229).
- An inline `mex://` anchor whose node is gone now reconciles from the committed fingerprint, as the `grounds_to` entry for the same node does. It looked only at the current graph and the local cache, so on a fresh build or after `graph rebuild` it read `GROUNDING_GONE` ("unavailable node") while the entry for the same node in the same run reconciled `MOVED` or `AMBIGUOUS`. The anchor's baseline is now the current graph, then the same file's `grounds_to` entry, then an entry for the node in any other scaffold file (read through the contained, bounded reader `impact` uses), then the cache; `mex check` and `mex sync` read it the same way. Entries in other files that disagree about the fingerprint read `GROUNDING_AMBIGUOUS` rather than one being chosen. The accepted cost: an anchor with no entry in its own file may read the scaffold once more during `check` (#229).
- TypeScript node ids no longer depend on the directory a repository is checked out in. The compiler printed a type from another module as `import("<absolute path>").Name`, and the signature is part of a node's identity. So two clean builds of `honojs/hono` in different directories disagreed on 493 of 13,628 node ids and 3,247 edges, and `graph get`, `graph query` and `impact` showed the checkout path, user name included. Module references in signatures now render repo-relative (`import("./src/jsx/base")`), package-relative under `node_modules`, and as `<external>/<file name>` anywhere else. Signatures are also no longer truncated, because the compiler chose its truncation point from the text with the path still in it. The same two builds now agree on every id and edge, and no stored text contains the checkout path. The path-independence fix introduced `typescript-5.9-v3` (superseded by `typescript-5.9-v5` in this release), so an existing graph reads stale until `mex graph refresh` rebuilds it. **One-time id change for TypeScript groundings:** a `grounds_to` entry or `mex://` anchor on an affected symbol holds its old id. Where the graph was built before the upgrade, refresh aliases each old id to the new one, and `mex sync` rewrites the scaffold; on Hono that covered every affected symbol outside test files. **After upgrading, run `mex graph refresh` and then `mex sync` once on a checkout that still has its old graph, and commit the scaffold,** so teammates and CI never see the old ids. A fresh clone has no old graph to alias from, so the grounding reconciles by fingerprint instead. A confident match is `MOVED`, and `mex sync` rewrites it. A short function, a node without a fingerprint, or a node whose neighbours were also affected reads `GROUNDING_AMBIGUOUS` or `GROUNDING_GONE` until it is re-grounded. The accepted cost: the rewrite shows up once as an id change in scaffold diffs. Untruncated signatures made the Hono graph 6% larger, and its largest signature grew from 36 KB to 197 KB; agent output still caps signatures (#240).
- Grounding reconciliation no longer rebinds a missing node to one of two equally good matches. When a grounded body has an exact or near copy elsewhere, both candidates scored alike and the tie went to whichever id sorted first, so `mex sync` could silently move a grounding to the copy. A `MOVED` match must now lead the runner-up by 0.08, the same margin refresh's fingerprint aliases use; otherwise it reads `GROUNDING_AMBIGUOUS` with the best candidate. Reconciling the 495 old ids from #240 on a fresh Hono clone, 14 used to move to the wrong node and now none do. The accepted cost: 113 correct moves, all of them test-file callbacks with near-identical siblings, also become `AMBIGUOUS` and wait for review instead of being rewritten (#240).
- `mex impact` now returns knowledge links on a fresh clone. It read groundings only from a cache inside `.mex/graph.db` that setup, `mex sync` and `mex graph ground` fill and `mex graph`, `rebuild` and `refresh` never do, so a teammate who cloned and built got none: on the MEX repository it returned 0 of 12 committed groundings at any budget, where `wiki for-code` returned 12. It now reads `grounds_to` from the committed scaffold at query time, both the root key and `mex.grounds_to`, through the same contained, bounded walk the Wiki index uses, honouring `wiki.exclude`; a grounding recorded under a renamed node's old id still attaches to the current node. The same checkout now returns 11 of 12; the twelfth names a node that no longer exists, which `mex check` reports. With no copy there is nothing to go stale, so a cached link the Markdown no longer declares is not returned. A scaffold file that cannot be read within bounds, or a walk stopped by a scaffold-wide ceiling, is named in a new `grounding-omitted` record; if the scaffold changes during the call, every grounding record is withheld and that record names the changed files. The cache table stays for `mex check`'s baselines. The accepted costs: each `impact` call reads the scaffold, about 0.65 s on the MEX repository, most of it loading the YAML and Markdown parser; and a link that exists only as an inline `mex://` anchor is no longer returned, because the Wiki does not index anchors as groundings and `impact` now agrees with `wiki for-code` (#224).
- Groundings kept in a root `grounds_to` are no longer invisible in a file that also has a `mex:` map, the shape setup itself produced on every multi-entity context file it populated. `mex check` now reads both keys, deduplicated by node, so drift in code grounded only at the root is reported; on a setup-populated Hono scaffold it had skipped 4 of 24 groundings. The Wiki attaches a root `grounds_to` to the file's file-level entity, never to a section entity, so `wiki for-code` returns it; a file with only section entities still keeps its root groundings unattributed and reported. `wiki migrate` now moves root groundings into the file-level entity whatever the number of sections, including files an earlier run already adopted, and any `mex ground`, sync or setup write that touches such a file moves them under `mex.grounds_to` and removes the root key, leaving the rest of the file byte-identical. `mex check` and `wiki validate` report the split as the new info-level `GROUNDING_MIXED_SHAPE`, raised to a warning when the two keys ground one node differently. In that case the `mex.grounds_to` entry is the one checked and the root one is kept at the root until someone resolves it. Setup's population and `mex graph ground` prompts now tell agents to write under `mex.grounds_to` once a file has a `mex:` map. The accepted cost: the first write to a split file moves its root groundings, and on an adopted file bumps its entity revision, so that file shows a frontmatter diff; a file-level entity whose section children each had their own claim now also carries the file's root groundings (#226).
- Closing a read-only grounding runtime now releases the descriptor that binds `graph.db`, not only its SQLite reader. On Windows the open handle made the next refresh in the same process, after any check that opened grounding readers, fail with "The live graph changed before candidate publication" (#228).

- A stack section's architectural vocabulary no longer produces dependency warnings. `mex check` skips a claim that names a part of a system rather than a package — labels such as **Frontend**, **Middleware** or **Observability**, and concept acronyms such as **SPA**, **CRUD**, **MVC** or **SSR** — alongside the runtimes and platforms it already skipped. The rule is applied in the dependency checker, where the manifest is known, so a project that genuinely declares a package by one of those names keeps it checked, and a capitalized package spelling carrying separators (`PINO-HTTP`, `GRAPHQL-WS`, `@SCOPE/PKG`) is unaffected. The accepted cost: a package whose name is short enough to be written in capitals (`cors`, `ajv`) is no longer reported once it disappears from the manifest, because nothing in the name separates that from an acronym; version claims on such a name are still compared (#4).
- `mex impact` no longer drops grounding records first when the output budget runs out. They are admitted right after the target's definitions, ahead of transitive callers and source ranges, so a target with many callers still returns its knowledge links at the default budget; the response is still marked `truncated` when callers are cut. The accepted cost: on a target with many groundings, a few caller or source records that used to fit now give way to them (#225).
- `mex graph status` no longer prints placeholder zeros as measurements when immutable inspection is skipped. While a stranded `graph.db-wal`, an unreadable sidecar, a containment failure or a failed invariant audit blocks the read, the text output now says `Last successful index: not inspected`, `Sources: not inspected` and `Parse health: not inspected` instead of `never` and `0 ok`, and `--json` carries an additive `inspected: false` so a consumer can tell an uninspected store from one that genuinely parsed nothing. The same applies when a `GRAPH_SNAPSHOT_CONTENT_MISMATCH` stops the source comparison before the index timestamps are read, and to the `mex check` fallback status when the loader itself throws. `parseHealth` and `changes` keep their shape (#204).
- `mex graph get` retains matched-node metadata when its source text exceeds the output budget (#239).
- Path checking avoids false missing-file warnings for deleted-file prose, bare directories, globs, and non-path slash expressions, and finds referenced files in dot-directories. Version-shaped branch names remain a known limitation (#200).
- Heartbeat reports when no scanned file has a parseable `last_updated`, accepts zero-day thresholds, and deduplicates symlinked files (#181).
- Built CLI smoke coverage exercises real command parsing and packaged entry points against a fixture scaffold (#178).

### Compatibility

- Keep the existing graph when upgrading: run `mex graph refresh`, then `mex sync`, review the grounding changes, and commit the scaffold through Git. The first refresh uses `typescript-5.9-v5` and performs a full extraction; affected TypeScript signatures and node IDs can change. A fresh clone without the old graph relies on fingerprint reconciliation and may require manual re-grounding.
- Graph schema remains v4, with an internal per-file extraction cache; canonical Wiki and Relay formats retain their existing versions. No package-root export is removed. Public additions are the optional `HeartbeatResult.filesWithoutLastUpdated` field and the `GROUNDING_UNVERIFIED`, `GROUNDING_MIXED_SHAPE`, and `GROUNDING_MOVED_BY_NEIGHBORS` issue codes. This release uses 0.8.3 as a scoped exception to the usual minor-version rule for additive public fields.

## [0.8.2] - 2026-09-13

### Added
- Setup completion guide with fresh-session verification, optional version-pinned global installation, and optional embedded email/name contact submission through Web3Forms. Only submitted/skipped contact markers are saved per computer; contact details stay out of project files and telemetry.
- A bounded Next.js App Router resolver turning `app/**/route.ts|js` modules (including `src/app` roots) into route nodes: one per exported HTTP handler (`GET` through `HEAD`), with the URL path derived from the route file's directory, dynamic segments such as `[id]` and catch-alls preserved verbatim, and route groups `(marketing)` excluded the way Next resolves them. Same-file handlers resolve only when unambiguous; Pages Router, layouts, and pages stay out of scope (#95).
- A first-run Project Hub tour that spotlights the live sidebar (Search, Project, Teamwork, System, Settings, and Context) once per checkout. Completion is recorded in `.mex/local/hub-onboarding.json`, so it survives Hub relaunches; Settings can replay it, and the setup wizard never shows it.

### Changed
- `mex setup` now opens browser setup by default; `mex setup --cli` retains terminal setup and `--dry-run` stays a read-only terminal preview. Bare `mex` opens the Hub or setup, while `mex tui` retains the terminal dashboard.
- The Hub stays on completion after a setup commit and opens the full dashboard only on **Open Hub**. Global installation in both flows pins the running release and verifies the installed version.

- Project Hub Overview now opens with a compact Context card above the atlas instead of a header button. It links to Context when the Wiki index is fresh and to Health otherwise, so a stale or unavailable index no longer leads to a page that cannot load.

### Fixed
- Agent population failures retain the real copyable manual prompt for retry or manual continuation. Integration pointer notes are visible as non-blocking guidance.
- Setup and Overview share the computer's contact preference so completing or skipping the invitation does not immediately trigger another request.

- `mex sync` now migrates an inline `mex://` anchor together with a `grounds_to` entry for the same moved node. The anchor used to reconcile on its own against the stored baseline instead of the refreshed frontmatter fingerprint. When that baseline was missing, or still listed a neighbour that had since been re-identified, the anchor was skipped or scored `AMBIGUOUS`, sync moved the shared baseline row anyway, and the next `mex check` reported `GROUNDING_GONE` until the link was edited by hand (#128).

## [0.8.1] - 2026-09-10

### Added

- A Context graph in the Project Hub showing existing Wiki entities,
  relationships, and direct code groundings, with type filters, selection
  details, pan/zoom, and a list alternative.
- Inbox contributions for one addition or correction to existing architecture,
  component, convention, decision, pattern, or guide knowledge. Local drafts
  publish as Git-shareable Markdown proposals; explicit approval writes the
  existing Wiki knowledge and retains contribution evidence.
- Open-to-team Relays that eligible active Members can take, including teammates
  who join later; local drafts may leave recipients undecided.
  `mex relay draft save --from <draft.json>` shortens local saving through the existing signed workflow.
  Hub and CLI show audience, current eligibility, and the sharing boundary.
- Member reactivation with the original identity, plus checkout-local agent
  logging preferences in Hub Settings and `mex logging`: `significant` (the
  quiet default), `checkpoints`, and `manual`. Managed agent instructions now
  retrieve relevant bounded Timeline notes without automatically promoting
  those notes to accepted project knowledge.
- Additive Graph ignore globs under `.mex/config.json`'s `graph.ignore`, with
  repository-relative validation that behaves consistently across platforms.
- `mex telemetry disable` and `mex telemetry enable`, writing the same `~/.mex/config.json` key as `mex config set telemetry on|off`. `mex telemetry --help` and `mex telemetry status` now name the `DO_NOT_TRACK=1` and `MEX_TELEMETRY=0` env opt-outs and say which one is in effect; previously the only switch lived under `config` and the env vars appeared solely in the first-run notice (#110).

### Changed

- Agent instructions and skills mention MEX naturally alongside useful findings
  instead of requiring a fixed acknowledgement footer or routine context-loading
  narration.
- Hub navigation centers Context, Code, Inbox, Relays, Team, and Activity.
  Specs and Workstreams leave primary navigation; existing artifacts and direct
  routes remain readable.
- Hub Graph refresh/rebuild constructs candidates in a disposable Node process,
  keeping compiler work off the Hub event loop. The parent retains validation,
  cancellation, and atomic publication. Reused SQLite statements, smaller
  temporary collections, and outer-owned fingerprint transactions reduce
  avoidable work. CLI construction remains in process; changed-source builds
  still rebuild the eligible corpus, and aggregate peak memory is not capped.
- Targeted CLI Graph reads can report useful results with explicit qualifications
  for config drift, partial parses, and excluded changed source files. Incompatible
  engine identity still refuses reads; Hub reads retain strict freshness.
  Graph config identity now uses extraction-relevant fields, so formatting and
  dependency-version-only edits no longer invalidate the index. Unparseable
  configuration still falls back to exact bytes.
- Telemetry now records namespaced CLI commands and outcomes, fixed Hub
  page/action categories, and terminal job results through a bounded local queue
  and cancellable delivery. CLI/Hub share a random installation UUID; optional
  metadata contains only an existing scaffold UUID and known configured AI-tool
  names. This supports repeat/shared-project estimates, not verified team size
  or detection of the invoking agent. Names, remotes, content, paths, search
  text, and contact details remain excluded; existing opt-outs apply.
- `mex feedback` opens the same voluntary form as the Hub's Help shape MEX card,
  without adding an analytics identity to the form URL. See [TELEMETRY.md](TELEMETRY.md)
  for the event catalog, pseudonymous identifiers, exclusions, and opt-outs.

### Fixed

- Successful agent exit no longer authorizes grounding baseline renewal.
  Interactive sync requires explicit acceptance of individual groundings and
  revalidates document/code identity; moved-symbol repair preserves prior change
  evidence instead of accepting changed behavior.
- Unknown untyped `context/*.md` files are no longer automatically classified
  as architecture. Wiki creation/synthesis preserves supplied provenance or
  records the operation's provenance; Inbox corrections retain original
  attribution and grounding alongside proposal evidence.
- Setup links selected tools to the scaffold even when their instruction files
  already exist or setup resumes without showing the selection menu. Existing
  instructions are preserved, and repository self-setup reuses saved tool
  choices while preserving authored knowledge.
- Windows artifact handling now uses exact bytes by default, with explicit
  checkout-neutral handling for canonical Team records. Wiki revisions and
  recovery stay exact, legacy Timeline IDs remain stable across LF/CRLF, and
  affected Team/Wiki ownership checks preserve full-width device/inode identity
  and replacement files during failure cleanup.
- Graph maintenance can publish otherwise valid candidates with documented
  per-file skips or incomplete parses, instead of discarding the entire build.
  Failed maintenance reports the diagnostics that blocked publication.
- `mex graph` now fails with an actionable message naming the running Node version when the built-in `node:sqlite` module lacks FTS5 support, instead of surfacing SQLite's raw `no such module: fts5` on the first schema statement that needs it. FTS5 availability is not guaranteed by every Node build/version inside the documented `engines` range (#110).
- The FTS5 preflight now covers every consumer, not only `mex graph`'s writable open: read-only and immutable graph opens (`mex check`, `graph scope`/`query`/`get`, `impact`) and the wiki index, whose `wiki_fts` table has the same dependency. `mex wiki rebuild-index` reports the new `WIKI_INDEX_FTS5_UNAVAILABLE` diagnostic rather than `WIKI_INDEX_REBUILD_REQUIRED`, which would have sent users round a loop rebuilding an index no rebuild can fix (#110).
- The wiki index's two direct read paths — contract status inspection and the read session — also preflight FTS5 now, instead of letting SQLite's raw error escape. Reachable by building the index on one Node and reading it on another (#110).
- COMPATIBILITY.md documents the FTS5 requirement, a one-line command to check the Node you actually run, and that the v0.6.3 fallback predates the code graph. The preflight's error message pointed at a document that said nothing about FTS5 (#110).
- `mex graph rebuild`/`refresh`/`repair` and `mex wiki rebuild-index` now ensure `.mex/.gitignore` exists before creating a store. Only `mex setup` did this, so building a store in a checkout that had never run setup left `graph.db`, `-wal` and `-shm` untracked, ready for the next `git add -A` to commit (#110).

### Compatibility

- New open-to-team Relays use schema v4. Teammates need MEX 0.8.1 before
  consuming those artifacts; existing named v1–v3 Relays and legacy Spec
  proposals remain supported. New named Relays continue using v3.
- The Graph store remains schema v4. Ordinary reads never migrate or repair
  indexes. Upgrading the npm package does not update project agent instructions;
  review `mex skills sync --dry-run`, then run `mex skills sync` in existing
  projects to refresh managed skills and anchors and start a new agent session.
  A completed 0.8.0 setup does not need to run again solely for this upgrade;
  follow any explicit maintenance action reported by `mex graph status`.

## [0.8.0] - 2026-09-02

### Added
- A bounded release-performance gate for local Hub startup, idle CPU/RAM,
  browser heap, API latency, maintenance working sets, asset closure, and
  Graph/Wiki database ratios, plus `mex capabilities --json` for agent-safe
  discovery of installed and currently available commands.
- An internal repository TeamWorkflowPort with strict canonical repositories,
  checkout-local state, leases, operation recovery, and conformance coverage
  for members, Activity, Workstreams, Inbox, Relays, Playbooks, and manual runs.
- Bounded Member and canonical Activity CLI/private Hub workflows with signed
  preview/apply, local actor selection, exact revisions, and immutable Activity
  emission for accepted canonical mutations.
- Bounded canonical Workstream CLI and private Hub surfaces with signed
  preview/apply for create, update, and one-way archive; each successful
  canonical mutation emits exactly one immutable Activity event.
- Fresh-index, read-only Spec CLI and Hub views over explicit Wiki hierarchy,
  provenance, sources, and grounding without implicit index maintenance.
- A governed Team Inbox and Spec-authoring workflow for local drafts, portable
  canonical proposals, explicit approval/rejection/withdrawal/repair, and exact
  single-Spec create or update through the real Wiki preview/apply boundary.
- Official `mex-inbox` and `mex-relay` project skills for Claude Code and Codex,
  installed by `mex setup` and safely refreshed with `mex skills sync` without
  overwriting user instructions, modified managed copies, or unrelated skills.

### Changed
- `mex setup` now preserves existing scaffold files, launches the first selected
  available Claude Code or Codex CLI from the project root, completes Wiki
  migration/indexing after population, and stops at an explicit Git commit
  checkpoint before Hub.
- The integration graph uses schema v4: v0.7.3's compact BLOB fingerprints and
  integer-reference LSH storage combined with subject-generalized Wiki
  grounding. The v0.7.3 sequential compiler, crash isolation, fallback, and
  WASM-tree cleanup run inside the existing immutable freshness and atomic
  publication boundaries.
- `mex graph repair` now uses the graph maintenance lease and a validated
  same-directory candidate instead of mutating the published database in place.
- Inbox and Relay contracts now support bounded action-scoped discovery while
  preserving the existing complete contract catalogs for compatibility.

### Fixed
- Fresh setup now installs and verifies ignore protection for Graph/Wiki
  databases and `.mex/local/`, refuses broad rules that hide canonical config,
  and no longer overwrites authored files merely because they contain template
  examples or date placeholders.
- Setup now refuses malformed or redirected canonical config, publishes config
  updates atomically, honors Wiki exclude/read-only scope, and blocks readiness
  when authored grounding cannot be verified.
- Claude Code and Codex population now uses an ignored prompt file with a short
  launcher argument, avoiding Windows command-line length limits.
- New Claude Code and Codex root instructions bootstrap `.mex/AGENTS.md` and
  `.mex/ROUTER.md` on later sessions instead of installing only skill policy.

### Compatibility
- Explicit graph maintenance recognizes v1, v2, released-main v3,
  integration-grounding v3, and complete hybrid v3 stores structurally. v2 and
  complete v3 lineages upgrade losslessly to schema v4; v1, partial, or
  ambiguous stores require a safe rebuild. Ordinary reads never migrate.
- Installing or upgrading the npm package only delivers the skill payload; it
  does not mutate a repository. Activation remains an explicit `mex setup` or
  `mex skills sync` action, and no plugin package is required.

## [0.7.3] - 2026-08-27

### Added
- `mex graph repair` checkpoints a stranded write-ahead log and verifies store integrity in place, so a graph left behind by an interrupted build or check no longer requires a full rebuild to recover.

### Changed
- `mex check` now reads the last published graph read-only. It never synchronizes the graph as a side effect, and reports how many source files the graph is behind instead of silently re-staging the corpus.
- TypeScript projects are extracted one at a time, with each compiler program released before the next is created, instead of holding every project's program and type checker in memory simultaneously.
- Graph stores use schema v3, a compact encoding of the fingerprint and locality-sensitive-hashing tables: binary MinHash sketches, integer band hashes, integer fingerprint references, and the composite primary key as the only index.
- The per-file semantic type-check pass is now opt-in. Parser health has always been derived from syntactic diagnostics, and reference resolution uses the type checker directly, so the full semantic pass only added diagnostic detail at a cost that scaled with the installed dependency surface.
- Discovered TypeScript projects are configured with `skipLibCheck` and `noEmit`, because extraction needs symbol and type queries rather than a full compile.

### Fixed
- A malformed source file that triggers an internal TypeScript compiler assertion no longer aborts the entire graph build. The affected project is isolated and its files fall back to Tree-sitter extraction.
- Two same-identity declarations in one TypeScript or JavaScript file no longer abort corpus staging with a duplicate node id; they are ordinal-disambiguated, matching the existing Python and Rust extractors.
- Tree-sitter parse trees are released after extraction. They are allocated in the WebAssembly heap and were never reclaimed, so every parsed file leaked for the lifetime of the process.
- Grammars are now loaded for compiler-language files that compiler extraction could not stage, so the Tree-sitter fallback can actually extract them.

### Performance
- On a 3,254-file multi-project repository, peak resident memory during a graph build fell from 5.17 GB to 2.11 GB and wall-clock time fell from 448 s to 309 s, with byte-identical graph output.
- Graph stores are roughly 36-40% smaller: 700.1 MB to 451.1 MB on that repository, and 269.8 MB to 162.9 MB on a 494-file repository. The fingerprint and LSH tables themselves shrank by about 86% and are no longer the largest consumer in a store.
- A drift check on a repository with edited sources no longer pays graph-staging cost at all, because `mex check` no longer stages.

### Compatibility
- Node.js 22.5 or newer remains required.
- Schema-v2 `.mex/graph.db` files migrate to v3 losslessly the next time a writing command runs (`mex graph`, `mex sync`, `mex graph ground`). No rebuild is required and existing groundings continue to resolve. Read-only commands report the usual rebuild guidance until that migration has run.
- Schema-v1 stores still require a one-time `mex graph` rebuild, unchanged from 0.7.2.
- Serialized `mh:64:` grounding anchors in scaffold Markdown are unchanged; no scaffold edits are needed.
- Graph output is unchanged by this release except for the TypeScript project isolation and duplicate-identity fixes, which add nodes and edges that previously aborted or were absent. The compiler extractor version advances, so the first `mex graph` after upgrading performs a full rebuild.

## [0.7.2] - 2026-08-20

### Added
- Compiler-backed TypeScript extraction now resolves calls, imports, inheritance, containment, and callback flow with stable declaration identities, while retaining bounded Tree-sitter support for TypeScript, JavaScript, Python, and Rust.
- Source-chunk search, parser-health metadata, graph-integrity reporting, and deterministic native holdouts for Hono, TypeScript's compiler subtree, MEX, and mixed-language fixtures.
- Evidence-aware JSONL protocol v3 records for source ranges, directed execution flows, summaries, omissions, and trustworthy fallback guidance.

### Changed
- `mex graph scope` now defaults to bounded source-backed retrieval instead of a minimal manifest, prioritizing the most relevant declarations and real high-confidence execution paths in the first response.
- Scope budgets adapt to repository size, enforce file/node/flow/source ceilings, and distinguish mandatory evidence from optional truncation.
- TypeScript 5.9.3 is now an exact runtime dependency because graph construction uses the compiler API.
- CI verifies Node.js 22 and 24, runs the evaluator tests on Node 22, and uses Node 24-based GitHub Actions.
- Tool-config sync ignores unmarked user-authored files and reports the actual managed config that moved.

### Fixed
- Stale or unreadable source files can no longer silently erase trusted graph state; changed-file failures abort publication and preserve the last good graph.
- Callback synthesis no longer maps extra arguments onto a non-rest final parameter, and rest callbacks are linked only when the corresponding indexed element is invoked.
- Retrieval now preserves compiler-proven cross-file flows, source-aligned declarations, whole primary answers, and fair source allocation without manufacturing relationships or exceeding the output ledger.
- Deterministic identity, duplicate/dangling-edge, FTS, confidence, parser-loss, and production-to-test integrity checks fail closed in the evaluation harness.
- Headless comparison runs now enforce exact command permissions, subject/bundle identity, rate-limit-safe resume semantics, and blind answer grading.

### Performance
- In a descriptive 24-session, 12-task Claude Sonnet pilot against a files-only baseline, the candidate answered 7/12 tasks correctly versus 6/12 while reducing new tokens by 54.5%, processed tokens by 72.5%, estimated cost by 56.6%, and mean latency by 22.9%.
- First responses returned 22/23 required source spans, all required Hono flows, and graph evidence for all 12 tasks. The pilot used one repetition per task and did not include the released `main` implementation as an arm.

### Compatibility
- Node.js 22.5 or newer remains required.
- Existing schema-v1 `.mex/graph.db` files require a one-time `mex graph` rebuild; the Markdown scaffold itself does not need to be reset.
- The richer graph currently uses more disk than 0.7.1. Incremental/no-op rebuild and storage optimization are deferred to a follow-up release.

## [0.7.1] - 2026-08-05

### Changed
- Agent guidance in the shipped tool configs now describes when to use each graph command, rather than preferring graph commands over text search in all cases. `mex graph query` and `mex graph get` lead when a symbol name is known — they are exact and typically 200-500 output tokens. `mex graph scope` is positioned as a starting point for unfamiliar tasks, with an explicit note that it matches on words rather than meaning, so a task phrased in vocabulary the code does not use will return weak results.
- Agents are now told to fall back to Grep/Glob when a scope manifest does not contain what they need, and to rephrase a scope task at most once. The previous wording discouraged text search, which could lead an agent to spend additional calls expanding a manifest that was not going to answer the question.
- Applied to `AGENTS.md`, `CLAUDE.md`, `.cursorrules`, `.windsurfrules`, and `.github/copilot-instructions.md`.

### Note for existing scaffolds
Upgrading does not modify an existing `.mex/` scaffold. To pick up the new guidance, replace the `## Code Graph` section of your tool config files with the version in `templates/AGENTS.md`.

## [0.7.0] - 2026-07-25

### Added
- Deterministic local SQLite code graph for TypeScript, TSX, JavaScript, JSX, Python, and Rust, including cross-file resolution, body hashes, MinHash fingerprints, and LSH reconciliation.
- Twelfth drift checker for `grounds_to` code-node grounding, with drift, gone, ambiguous, and durable moved-node repair behavior.
- Inline `mex://<node-id>` anchors for navigable symbol mentions, including warning-only drift detection and durable sync repair.
- `mex graph`, `mex graph scope`, `mex graph query`, `mex graph get`, and `mex impact` commands for graph building, compact task-neighborhood retrieval, structural lookup, targeted source expansion, and blast-radius analysis.
- `mex graph ground` for idempotently retro-grounding populated pre-0.7 scaffolds while preserving their prose.
- Express reference resolver that links route registrations to handler nodes.
- Fresh setup now builds and consumes the graph, authors tight `grounds_to` entries and load-bearing inline anchors, and captures grounding baselines immediately.
- A deterministic JSONL agent protocol with explicit detail levels, scored selection reasons, stable ordering, node quotas, and a hard estimated-output-token ceiling.
- Reproducible retrieval and agent evaluation harnesses under `evaluate/`.

### Changed
- Minimum Node.js version is now 22.5 because the graph uses the built-in `node:sqlite` module.
- The mex repository's own scaffold moved from the legacy root layout into `.mex/`; published user scaffolds continue to come from `templates/`.
- Agent tool-config templates now explain graph queries, impact analysis, and ambiguous-grounding adjudication.
- Setup, migration, and sync follow “read broad, ground tight”: broad context stays sparse while behavioral patterns ground to the specific implementing symbols.
- Sync repairs prose and refreshes both frontmatter grounding and inline anchors after body drift, moves, deletions, or ambiguous reconciliation.
- Telemetry delivery failures are silent so offline analytics cannot pollute JSON or JSONL command output.
- Agent retrieval defaults to compact `minimal` facts; source is opt-in through `--detail source` or fetched for exact node ids with `mex graph get`.
- The direct `glob` dependency is updated to v13, with patched minimatch and brace-expansion transitive releases.

### Fixed
- External-content FTS5 indexing remains consistent across duplicate node ids and clean installed-package builds, preventing graph-build corruption seen during real setup testing.
- Grounding baselines are captured after setup and migration as well as sync, so the first post-authoring body edit emits `GROUNDING_DRIFT` without a hand-seeded snapshot.
- Retrieval output now enforces its configured budget while emitting, avoids over-expanding broad symbols, and remains byte-deterministic across equivalent graph rebuilds.
- Full graph builds and incremental change discovery now include registered Rust `.rs` files; the packed-install smoke test covers TypeScript, Python, and Rust.

### Performance
- On the mex benchmark corpus, the median grep-top-3-to-scope estimated-output ratio was **10.74×** while `mex graph scope` retained **1.0 expected-symbol recall** across six symbol tasks.
- A five-task real-agent comparison answered all tasks correctly with both retrieval detail modes. The default `minimal` mode used targeted `graph get` expansion and required no Read/Grep fallback; `source` fell back on four of five tasks.
- These are small-N, single-repository measurements. They do not establish an end-to-end graph-vs-no-graph token-savings claim.

### Compatibility
- Existing scaffolds without grounding or `.mex/graph.db` continue to run the original filesystem and lexical checks unchanged; upgrade with `mex graph` followed by `mex graph ground`.
- Graph interfaces are source-level contribution seams, not public npm API exports.

## [0.6.3] - 2026-07-06

### Added
- **MCP server** — new `packages/mex-mcp` package exposes mex to AI agents over the Model Context Protocol as native tool calls: `mex_check`, `mex_log`, `mex_timeline`, `mex_heartbeat`, and `mex_read_file`. It imports the `mex-agent` public API directly (no subprocess) and returns structured JSON, so agents in Claude Code, Cursor, and other MCP clients call mex as first-class tools instead of shelling out. Every tool takes an optional `projectRoot` (defaults to cwd) and `mex_read_file` is sandboxed to the `.mex/` scaffold. `mex_sync` is deferred until its structured return shape is settled. [#84](https://github.com/mex-memory/mex/pull/84) [#81](https://github.com/mex-memory/mex/issues/81)

### Changed
- README documents the MCP server, its five tools, and client (`.mcp.json`) configuration.

### Compatibility
- No changes to the published `mex-agent` package surface or the `.mex/` scaffold. `packages/mex-mcp` is not yet published to npm; build it from the repo with `npm run build --workspace mex-mcp` and point your MCP client at `packages/mex-mcp/dist/index.js`.

## [0.6.2] - 2026-06-22

### Fixed
- **Windows AI-CLI detection and launch** — `mex sync` and `mex setup` now detect an installed AI CLI on Windows and launch it correctly. Detection used `which` (absent on Windows), so every tool reported as not installed and interactive mode silently fell back to copy-paste even when Claude Code/Codex were present; it now probes with `where` on Windows. Launch used `spawn`/`spawnSync`, which threw `ENOENT` on the `claude.cmd` wrapper; it now uses `cross-spawn`. `runToolInteractive` also no longer treats a spawn failure or timeout as a successful session. [#85](https://github.com/mex-memory/mex/issues/85)
- **Cross-platform path output and global config** — drift issue paths, heartbeat stale files, scanner entries, and event-log paths are normalized to forward slashes on Windows (new `toPosix()` boundary), fixing a `patterns/` severity check that silently misfired; global config and telemetry id now respect Windows `USERPROFILE`, with a new `MEX_HOME` override. [#78](https://github.com/mex-memory/mex/pull/78)
- **checkPaths false positives** — `checkPaths` now only validates inline code paths from `ROUTER.md`, not all scaffold files. Eliminates false `MISSING_PATH` errors from context docs, pattern files, and tool config files where backtick-wrapped strings are config values, IPs, annotation keys, or other non-path content. [#79](https://github.com/mex-memory/mex/issues/79)
- **Package version metadata guard** — the CLI validates that `package.json` contains a non-empty string `version` before reading it at runtime. [#58](https://github.com/mex-memory/mex/issues/58)

## [0.6.1] - 2026-06-14

### Added
- **Event log provenance/lifecycle fields** — `EventEntry` now accepts two optional, free-form string fields: `source` (where an event came from, e.g. `meeting`, `manual`, `agent`) and `status` (decision lifecycle, e.g. `decided`, `implemented`). Both are written only when provided and are preserved by `mex timeline` (including `--json`). `kind` stays a closed enum; `status` is deliberately ungated so unrecognized values are never dropped. Exposed via `appendEvent` (the in-process API) and optional `mex log --source`/`--status` flags. Entries without these fields are unchanged.

## [0.6.0] - 2026-06-09

### Added
- **Feedback command** — `mex feedback` opens a hosted form for users to opt in to maintainer user-research calls. A quiet, dismissible one-line invite appears after a successful `check`/`sync` and in the `mex` TUI (TTY-only, shown a few times then stops). The CLI never reads or transmits an email — it only opens the URL. Hide it with `mex config set feedback off`. Kept fully separate from telemetry.
- **Anonymous telemetry** — opt-out usage counting via PostHog. Each command sends one event with only `machine_id`, `scaffold_id`, `command` name, `mex_version`, `os`, and `node_version` — no args, paths, file contents, repo names, IP, or location. Opt out with `DO_NOT_TRACK=1`, `MEX_TELEMETRY=0`, or `mex config set telemetry off`. Audit the exact payload with `mex telemetry inspect`; check state with `mex telemetry status`. Telemetry is disabled automatically when running from a clone of the mex repo. See [TELEMETRY.md](TELEMETRY.md).
- **Scaffold identity** — the scaffold's `config.json` now carries a stable `scaffold_id` (UUID v4), `scaffold_name`, and nullable `origin`/`upstream`. Generated at `mex setup` and silently backfilled for existing scaffolds on the next CLI invocation. New `getScaffoldIdentity()` export on the public API.
- **broken-link drift checker** — flags Markdown links in scaffold files whose local target file does not exist.

### Changed
- README and CONTRIBUTING now list all 11 drift checkers (including `tool-config-sync`, `todo-fixme`, and `broken-link`).

## [0.5.1] - 2026-06-02

### Fixed
- **`--version` derived from package.json** — `mex --version` was hard-coded to `"0.3.5"` in `src/cli.ts` while `package.json` had advanced to 0.5.0, so the CLI reported a version two releases behind itself. The version is now read from `package.json` at runtime (new `src/version.ts`) so it can never drift again, with a regression test asserting the program's configured version matches `package.json`. [#48](https://github.com/mex-memory/mex/issues/48)

### Changed
- CLI-level test coverage for `log` and `timeline` option parsing, so flag regressions surface before release. [#47](https://github.com/mex-memory/mex/pull/47)
- Documentation: a drift-checker contribution guide, and the bug-report template corrected for the CLI.

## [0.5.0] - 2026-05-18

### Added
- **Compatibility contract** — [COMPATIBILITY.md](COMPATIBILITY.md) now defines the package's public contract for embedders: the stable surface is exactly what `src/index.ts` re-exports (functions, runtime constants, types), CLI flags are best-effort, and what counts as a breaking change is spelled out. [#45](https://github.com/mex-memory/mex/pull/45)
- **Event trace field** — `EventEntry` and `LogOpts` accept an optional free-form `trace` string, typically a path under `.mex/traces/`, for embedders that capture richer context than the short `message` field holds. Written only when provided and preserved by `readEvents` and `mex timeline --json`.

### Compatibility
- The `trace` field is additive and optional — existing event logs and JSONL consumers are unaffected, and no scaffold migration is required.

## [0.4.0] - 2026-05-16

### Added
- **Stable public API surface** — the package now exposes a documented, contract-tested programmatic API from its entry point (`findConfig`, `createConfig`, `appendEvent`, `readEvents`, `eventLogPath`, `runDriftCheck`, `parseFrontmatter`, `checkHeartbeat`, `runHeartbeat`, the `DEFAULT_*` runtime constants, and their types), wired through the package `exports` field so embedders get one stable import path. [#44](https://github.com/mex-memory/mex/pull/44)

### Compatibility
- The npm package name changed to `mex-agent` in this window (the installed binary command remains `mex`); see the 0.3.5 notes for the user-facing rename summary.
- **Package subpath imports restricted** — the new `exports` map exposes only `mex-agent` and `mex-agent/package.json`. Previously resolvable internal paths such as `mex-agent/dist/cli.js` now fail with `ERR_PACKAGE_PATH_NOT_EXPORTED`. Import library helpers from `mex-agent`; invoke the CLI through the installed `mex` command.

## [0.3.5] - 2026-05-14

### Added
- **Package rename** — the npm package is now `mex-agent`; the installed binary command remains `mex`.
- **Agent memory mode** — `mex setup --mode agent-memory` creates templates for persistent-agent, homelab, OpenClaw-style, and operational-memory workspaces.
- **Heartbeat checks** — `mex heartbeat` runs lightweight scheduled health checks over optional `last_updated` frontmatter, stale context, memory cleanup metadata, and old daily memory files.
- **Scheduled heartbeat loop** — `mex watch --interval` runs heartbeat repeatedly in the foreground while preserving the existing post-commit hook behavior for plain `mex watch`.
- **Event log** — `mex log` appends notes, decisions, risks, and todos to `.mex/events/decisions.jsonl`.
- **Timeline** — `mex timeline` reads recent event entries, with `--json` for scripting.
- **Doctor command** — `mex doctor` summarizes scaffold health across drift, heartbeat, config, and events.
- **Interactive TUI** — bare `mex` and `mex tui` open an Ink terminal dashboard with drift score, heartbeat status, event activity, timeline/log actions, and a bordered action panel.
- **Shell completions** — `mex completion bash|zsh|fish` prints completion scripts.
- **Config tuning** — optional `.mex/config.json` supports staleness thresholds, heartbeat thresholds, and watch interval defaults.

### Changed
- `mex check` output is grouped by severity with clearer remediation hints.
- `mex check --json` provides a script-friendly report shape.
- Scaffold templates now include `last_updated` frontmatter guidance and a GROW loop that encourages logging rationale with `mex log`.
- Agent-memory templates frame mex as three-layer memory: state memory in scaffold files, procedural memory in patterns, and event memory in JSONL logs.
- README documents the TUI, agent-memory mode, heartbeat, config, and the OpenClaw/persistent-agent use case.

### Compatibility
- No scaffold migration is required.
- `last_updated` is optional; files without it are ignored by heartbeat staleness checks.
- `.mex/config.json` is optional; missing values use defaults.
- `.mex/events/` is created only when events are logged.
- The TUI is additive; all existing CLI commands remain available and script-friendly.

### Deferred
- Context routing command.
- Full schema migration with ids/requires fields.
- Federation / hierarchical scaffolds.
- Bidirectional state-event references.
- Dynamic domain nodes via Tree-sitter.

## [0.3.4] - 2026-04-07

### Changed
- **Simplified install flow** — `npx promexeus setup` now offers to install globally at the end, so `mex check` and `mex sync` just work
- Users who skip global install get clear `npx promexeus` commands as the fallback
- Removed dev-dependency + package.json scripts instructions — one canonical flow, not three
- README install section rewritten: setup → global install prompt → done
- Fixed wrong package name (`mex-cli`) in post-setup instructions
- `mex commands` output cleaned up: removed shell scripts section, shows `npx promexeus` fallback

## [0.2.0] - 2026-04-05

### Added
- **`mex setup` command** — npx-first install replaces git clone + bash script. One command: `npx promexeus setup`
- Bundled scaffold templates in npm package (`templates/` directory)
- Interactive tool config selection (Claude Code, Cursor, Windsurf, GitHub Copilot)
- Project state detection: fresh, existing, or partial scaffold
- Codebase pre-scanner integration during setup
- `--dry-run` flag for setup command
- Published to npm as `promexeus`

### Fixed
- False positive `DEPENDENCY_MISSING` warnings for versioned dependencies with semver prefixes (`^`, `~`, `>=`)

### Changed
- Package renamed from `mex` to `promexeus` for npm availability
- Sync now sends all drift issues to Claude in a single session instead of one session per file — reduces token usage and eliminates repeated session restarts
- README updated: npx is now the primary install method, git clone is the alternative

## [0.1.0] - 2026-03-21

### Added
- Initial release
- 8 drift checkers: path, edges, index-sync, staleness, command, dependency, cross-file, script-coverage
- `mex check` with `--quiet`, `--json`, `--fix` flags
- `mex sync` with interactive and prompt modes, dry-run support
- `mex init` codebase pre-scanner
- `mex watch` post-commit hook
- `setup.sh` for first-time scaffold population
- `sync.sh` interactive menu
- Multi-tool support (Claude Code, Cursor, Windsurf, GitHub Copilot)
