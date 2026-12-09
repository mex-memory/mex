<div align="center">

<h1 id="mex">
  <img src="docs/diagrams/readme/banner.svg" alt="MEX" width="1200">
</h1>

**Your reviewers' corrections, learned by your coding agent. Kept true as the code moves.**

Your reviewers have already told your coding agent what to do, in pull-request comments it has never read. MEX Deep Learn reads that history and turns the corrections your reviewers keep making into rules, checked against today's code. MEX also delivers your notes and your team's rules to every new Claude Code and Codex session, and holds back the ones the code has made false.

**English** | [简体中文](README.zh-CN.md) | [Español](README.es.md) | [Português (Brasil)](README.pt-BR.md)

[![npm](https://img.shields.io/npm/v/mex-agent.svg)](https://www.npmjs.com/package/mex-agent)
[![GitHub stars](https://img.shields.io/github/stars/mex-memory/mex?style=flat)](https://github.com/mex-memory/mex/stargazers)
[![Website](https://img.shields.io/badge/website-mexmemory.com-4f7cff)](https://mexmemory.com)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/FEdNsQ4Qt4)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >=22.17](https://img.shields.io/badge/Node.js-%3E%3D22.17-339933?logo=node.js&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](package.json)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-hooks-d97757)](#install)
[![Codex](https://img.shields.io/badge/Codex-hooks-10a37f)](#install)

[Install](#install) · [Deep Learn](#deep-learn) · [What you get](#what-you-get) · [See it work](#see-it-work) · [How it works](#how-it-works) · [Commands](#everyday-commands) · [Teams](#working-with-a-team) · [FAQ](#faq) · [Upgrading from MEX 0.8](#upgrading-from-mex-08)

</div>

> [!NOTE]
> **MEX 0.9.0-beta.2.1** has two halves. **Deep Learn** (`mex learn`) turns the corrections in your team's past pull-request reviews into rules for your coding agent. The rest keeps them true: it reads your repo on the first run, checks every note and rule against the code before an agent sees it, and sends the agent back once when it skips a step the repo requires. It works with Claude Code and Codex.
> On 0.8? See [Upgrading from MEX 0.8](#upgrading-from-mex-08).

<!-- VISUAL:DL -->
<p align="center"><picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/diagrams/readme/deep-learn-flow-light.png">
  <img src="docs/diagrams/readme/deep-learn-flow.png" alt="How MEX Deep Learn works, in four steps. 1 Read: mex learn shows 61 pull requests and 1 contributor doc from the last 18 months, with an estimate, and you start it on your Claude Code or Codex plan. 2 Find: it keeps corrections reviewers repeat with the comment they came from, for example sholladay on ky pull request 858: 'Testing against 3rd party services should only be done when necessary, because it causes sporadic test failures when a site is down.' 3 Check: every clause quotes its evidence word for word, files and symbols it names exist in today's code, and its pattern matches the code the reviewer flagged, not the fix; a rule the evidence does not back is dropped. 4 You decide: mex learn --review lists the rules as trials; tick to keep. For the team: kept rules, mex share, a reviewed git branch, teammates' sessions. Real run: sindresorhus/ky, 61 pull requests read, 12 rules learned." width="860">
</picture></p>

## Install

Needs Node.js 22.17 or later on Windows, macOS or Linux, plus Claude Code or Codex.

```sh
npm i -g mex-agent
cd your-repo
mex
```

Undo: `mex off` (this repo) · `mex uninstall` (everything, keeps notes)

`mex` installs MEX's hooks in your Claude Code and Codex user settings and reads the repo: test and build commands, your rule files, code facts from git history, and a code map. When it finds a gap only you can settle, like two rule files that disagree, it asks up to five short questions. This first run makes no model calls and adds nothing to git.

**Codex:** review and trust MEX's hooks once: `/hooks` in the Codex CLI, or **Review hooks** beside the message box in the Codex app. Until then Codex skips them, and MEX does nothing there.

Then tell your agents something they keep getting wrong:

```sh
mex note "<something your agents keep getting wrong here, and why>"
# for example:
mex note "Dates are stored in UTC because the reports job compares them across regions"
```

Start a new Claude Code or Codex session and ask about it.

Install globally. MEX won't install hooks from a one-off `npx` run, because npm clears that cache.

## Deep Learn

`mex learn` reads your repo's pull-request history on GitHub: review threads, PR descriptions, reverted fixes and contributor docs. It finds the corrections your reviewers keep making and writes each one as a rule for your coding agent, in your reviewers' words, with the comment it came from attached.

<!-- VISUAL:V2 -->
<p align="center"><img src="docs/diagrams/readme/first-run-ky-b2.gif" alt="First run of mex 0.9.0-beta.2.1 on a clone of sindresorhus/ky. Setup finds the test and build commands, reads 1 rule file (AGENTS.md), indexes 114 of 115 files, reads 592 commits and builds a code map of 98 files and 4,475 definitions. MEX reads 61 pull requests with comments from people and offers Deep Learn; started with Claude Code, the live view reads sources, sorts them and writes rules while Claude Code works through individual pull requests. It finishes in 3 minutes 53 seconds: read ky and learned 12 team rules. mex learn --review then lists them, for example: keep plain .json() a strict parse that follows JSON.parse semantics, gate runtime-bug workarounds so they run only in Node.js, and do not use top-level await in library modules. The setup part is sped up 2 times and the analysis 10 times." width="860"></p>

Reviewers repeat themselves. On sindresorhus/ky, the maintainer asked for the same fix, keeping the readme and the TypeScript doc comments in sync, in eight pull requests from 2019 to 2024 ([#110](https://github.com/sindresorhus/ky/pull/110), [#159](https://github.com/sindresorhus/ky/pull/159), [#198](https://github.com/sindresorhus/ky/pull/198), [#257](https://github.com/sindresorhus/ky/pull/257), [#309](https://github.com/sindresorhus/ky/pull/309), [#417](https://github.com/sindresorhus/ky/pull/417), [#454](https://github.com/sindresorhus/ky/pull/454), [#632](https://github.com/sindresorhus/ky/pull/632)). ky's `AGENTS.md` is three lines.

<p align="center"><picture><img src="docs/diagrams/readme/ky-same-fix-8-prs-light.png" alt="Timeline of the same review fix, keeping the readme and TypeScript doc comments in sync, asked for in eight ky pull requests between 2019 and 2024: 110, 159, 198, 257, 309, 417, 454 and 632." width="760">
</picture></p>

**What a run looks like**

```sh
mex learn --dry-run   # what it would read, and an estimate in tokens; spends nothing
mex learn             # shows the estimate, then starts on your Claude Code or Codex plan once you approve
mex learn --review    # every rule it learned, as trials: tick to keep, `d` drops the unticked ones
mex share             # kept rules on a git branch your team reviews like any other change
```

- **You approve first.** The offer shows what it will read, which agent it uses and an estimate. It runs in the background on your own plan. `mex cancel` stops it.
- **Every rule is checked.** Each clause must quote its evidence word for word, the files and symbols it names must exist in today's code, and its pattern must match the code the reviewer flagged, not the fix. A rule the evidence doesn't back is dropped.
- **Rules start as trials.** They go live in your sessions on trial; you tick the ones to keep. Nothing is shared until `mex share`.
- **Requirements.** The repo on GitHub, `gh` signed in, and the Claude Code or Codex command-line tool. GitHub only for now.

One rule traced back to its review, from [ky PR #858](https://github.com/sindresorhus/ky/pull/858#discussion_r3071861480):

> **Review comment:** "Testing against 3rd party services should only be done when necessary, because it causes sporadic test failures when a site is down."
>
> **Rule `mex learn` wrote:** In tests, do not make requests to third-party services unless it is truly necessary; use a local server such as an echo server instead.

That was one run on one repo: 61 pull requests read, 12 rules learned. A second run can return a different set, and how much the rules change agent behavior has not been measured yet. Tell us which ones were wrong.

## What you get

- **Deep Learn: your reviewers' corrections, as rules.** See [Deep Learn](#deep-learn). You start it, it runs on your own Claude Code or Codex plan, and `mex learn --dry-run` shows the estimate first and spends nothing.
- **Setup that reads the repo.** Your agents get the repo's test and build commands from the first run, without you writing them down. When your rule files contradict each other, MEX asks which one is right instead of guessing.
- **Tell it once.** `mex note` saves a fact, rule or decision in your words. It reaches every new Claude Code and Codex session.
- **Never fed stale.** Each note carries checks against the code. When the code makes a note false, MEX holds it back and tells the next session what changed.
- **A second look before the agent stops.** If a turn skipped a CI step the repo asks for, changed code without running its tests, hand-edited a generated file, or left the wrong package manager's lockfile, MEX sends the agent back once to fix it.
- **Sensible defaults.** A short set of rules against common agent mistakes, like unrelated refactors or weakened tests. MEX leaves out any your repo's rules already cover. `mex config set agent.defaults off` removes them.
- **Yours to control.** `mex status` shows what MEX is doing. `mex off` stops it in a repo. `mex uninstall` restores your settings and removes MEX's generated files, keeping your notes.

## See it work

<!-- VISUAL:V3 -->
<p align="center"><img src="docs/diagrams/readme/stale-note-live-b2.gif" alt="Terminal in a small demo repo. mex note saves that the dev server runs on port 3000, set by PORT in src/config.ts. A commit changes PORT to 4000, and the diff shows the change. mex check reports the note as withheld because PORT in src/config.ts changed. A new Claude Code session is asked what port the dev server runs on and for the curl to list products; it answers port 4000, from src/config.ts, says the note that says 3000 is out of date, and gives curl http://localhost:4000/products." width="860"></p>

A note said the dev server runs on port 3000. Then a commit changed it to 4000. `mex check` holds the note back, and the next Claude Code session answers with 4000 and knows the old note is out of date. 

## How it works

<!-- VISUAL:V4 -->
<p align="center"><picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/diagrams/readme/how-it-works-b2-light.png">
  <img src="docs/diagrams/readme/how-it-works-b2.png" alt="How MEX works. Sources on the left: your repo, you, your team's pull-request history and teammates' shared notes. MEX reads them in the first run (test and build commands, rule files, code facts from git, a code map; no model calls) and, when you start it, in Deep Learn, which turns past reviews into team rules on your Claude or Codex plan. Both feed a store of notes, commands and rules, each tied to the code. Every session runs a loop around that store: 1, the session starts with a brief of only what holds; 2, the agent works and false lines are fixed live; 3, before it stops, Stop checks send it back once if it skipped a CI step, tests, edited a generated file or left the wrong lockfile; 4, the code moves and the checks run again. Example: a commit changes PORT in src/config.ts from 3000 to 4000, the port note no longer holds, 3000 reaches no session, and the next session is told 4000. For the team: your notes and rules go through mex share to a reviewed git branch and on to teammates' sessions." width="1000">
</picture></p>

- **Your notes stay on your machine.** Each one is checked against the code, and a note the code has made false is held back.
- **Each new session gets the notes and rules that still hold,** through Claude Code's and Codex's own hooks and rule files. If MEX fails, your session carries on untouched.
- **MEX never edits your `CLAUDE.md` or `AGENTS.md`.** Its own rule files are git-ignored until you share (see the [FAQ](#faq)).

## Everyday commands

| Command | What it does |
| --- | --- |
| `mex` | Set up this repo. Run it again to see what needs you. |
| `mex note "<text>"` | Save a note in your words. Checked against the code when saved. |
| `mex recall <words>` | Find a note, with no model call. Notes the code has made false are left out. |
| `mex check` | Check which notes still hold. Read-only, no AI. |
| `mex check --diff <base>` | The same for a branch, for pre-push or CI. Stores nothing. |
| `mex brief` | Preview what a new session will receive. |
| `mex learn --dry-run` | Estimate learning from past reviews, fixes and docs. Spends nothing. |
| `mex learn` · `mex learn --review` | Start that learning on your agent's plan · list every rule it learned, to keep or drop. |
| `mex edit` · `mex wrong` · `mex forget` | Correct a note, retire a wrong one (keeping the reason), or drop it. |
| `mex share` | Preview sharing your notes and rule files on a new git branch. |
| `mex handoff "<line>"` | Leave a handoff for the next person on this branch. |
| `mex status` · `mex jobs` | What MEX is doing here · its background jobs. |
| `mex doctor` | A fix for each problem MEX recorded. |
| `mex off` · `mex on` | Turn MEX off or on in this repo (`--all` for every repo, `--for 2h` to pause). |
| `mex uninstall --dry-run` | List every change MEX made. Without `--dry-run` it restores them and keeps your notes (`--purge` also deletes them). |

Run `mex --help` for the full list.

### When your agent offers to save a note

Each session asks the agent to keep lasting facts, rules or decisions you state, with `mex note`. Your agent will ask you to approve that command like any other. MEX doesn't pre-approve it. Notes the agent saves are labelled `[Claude Code noted, …]` or `[Codex noted, …]` until you `mex edit` them. To save your own words directly, type `mex note: …` in the session.

### Learning from your team's history

See [Deep Learn](#deep-learn) for what it reads, how rules are checked and how to review them. Rules MEX is sure of go live for your agents. The next `mex` asks you about at most five it isn't sure of, and the rest stay off.


## Working with a team

Notes are personal until you share them. Sharing is a git branch you review like code:

```sh
mex share                               # preview: a new branch with your notes and rule files
mex share --apply --expect <rev>        # make the branch you previewed
mex share --apply --expect <rev> --pr   # also push it and open a pull request
```

Your current branch is untouched, and nothing is pushed without `--pr`. Rules learned with `mex learn` are reviewed with `mex review` before they're shared. Each shared note is one Markdown file in the PR:

```markdown
<!-- .mex/learned/mx_f5a7ede674674894feeb10b3.md -->
---
mex:
  id: mx_f5a7ede674674894feeb10b3
  kind: rule
  scope:
    - "**"
  source:
    type: person
    ref: mex note 2026-11-18
    quote: apps/api tests use mocha, not jest, despite the root jest.config.js
  evidence: person
  one_line: apps/api tests use mocha, not jest, despite the root jest.config.js
  checks: []
  status: active
  created: 2026-11-18
---
apps/api tests use mocha, not jest, despite the root jest.config.js
```

A note with checks also lists what it was checked against, with file hashes. The test and build commands MEX found at setup are shared the same way, one file each. The same PR carries MEX's generated rule files and `.mex/config.json`, `.mex/sources.json` and `.mex/native.json`. After it merges, a teammate's Claude Code or Codex session gets the team notes. Each machine keeps its own databases.

`mex handoff` leaves the next person on a branch:
- the branch;
- uncommitted file names;
- your last ask;
- the last failing command;
- one line from you.

It passes a secret scan and is written to `.mex/handoffs/`. You commit it, and MEX never pushes. The next session on that branch gets it once.

## Privacy, telemetry and cost

- **Your notes stay on your machine** until you share them through a reviewed git branch. MEX has no hosted service and needs no MEX account or API key.
- **Telemetry is on by default.** MEX sends usage counts tagged with a random installation ID: never code, file paths, prompts or repo names. Turn it off with `mex telemetry off` or `DO_NOT_TRACK=1`, and see what's sent with `mex telemetry inspect`. Details: [TELEMETRY.md](TELEMETRY.md).
- **Cost:** `mex` and the first run are $0. Learning from past reviews runs only after you start it, on your own Claude Code or Codex plan, and `mex learn --dry-run` shows the estimate and ceiling first. After a run, MEX refreshes it every 7–14 days when idle, within a cap of 3% of your usage (`mex learn --no-weekly` for a one-time run). Some other background work, like re-checking notes, uses your agent's smallest model within the same cap. `mex status` shows this week's use. Learning from what you type is **off** until you run `mex config set learning.statements on`.

## FAQ

**Does this replace CLAUDE.md or AGENTS.md?**
No. MEX reads your rule files, flags lines that look out of date and asks when two of them disagree, but it never edits them, and it never creates a `CLAUDE.md` or `CLAUDE.local.md`. It writes its own files beside yours: `AGENTS.md` only in folders that have none, and `.claude/rules/mex-*.md` for Claude Code where Claude wouldn't otherwise see MEX's rules.

**What does MEX write in my repo?**
- **Its generated rule files**, as above. Git ignores them through a MEX block in `.git/info/exclude`.
- **Local files under `.mex/`**, also ignored.

Nothing is tracked until you run `mex share`, which commits `.mex/learned/*.md`, the generated rule files and `.mex/config.json`, `sources.json` and `native.json` on a new branch. `mex handoff` writes `.mex/handoffs/` for you to commit. Your notes, the code map and MEX's databases live in MEX's home folder, outside the repo. `mex uninstall` removes the generated files and the exclude block.

**How do notes reach the agent?**
Through the agent's own hooks and rule files. A small native hook runs at session start, on each prompt and around tool calls. It adds a short brief, corrects lines the code has made false, and at the end of a turn runs the Stop checks. MEX's generated rule files are rebuilt in the background when a check changes. If the hook fails, the agent's session carries on as if MEX weren't there.

**What does MEX use a model for?**
The first run, `mex note`, `mex check`, `mex recall` and the Stop checks use no model. `mex learn` uses your Claude Code or Codex plan after you start it. Some background jobs, like re-checking a note whose evidence changed, use your agent's smallest model within the 3% cap.

**Where did the Hub, the Wiki and MCP go?**
They aren't in this beta. A rebuilt Hub is planned for 0.9.0, and 0.9 has no MCP server. `mex hub` shows a notice for now, or opens your 0.8 pages in a repo you haven't upgraded. MEX 0.8.5 stays on npm with its [README](https://github.com/mex-memory/mex/blob/v0.8.5/README.md).

## What's coming in 0.9.0

- **Symbol-level freshness.** Relation checks ("still called by X") and test reach join the file checks, an impact note fires at edit time when a symbol's fan-out is high, and graph cards ride on the agent's own search results only when they replace work it would otherwise do.
- **The Hub, rebuilt.** One local Hub per machine, driven by the same job rows as the CLI: Setup and Jobs, Review, Knowledge (note, recall, check, brief, rules), Agents with repair, and Settings with an uninstall preview.
- **Seven more agents.** Copilot CLI, Cursor, Gemini CLI, OpenCode, Antigravity, Devin and Kiro, each on its strongest hook channel, with Stop proof checks wherever the agent exposes a Stop event.
- **The team side.** A team view built from git history, and a CI check.
- **Learning from session transcripts.** Claude Code and Codex transcripts are read in bounded chunks, up to 32 MiB, so a short typed reply can be understood from the agent's own text since the previous message; web, MCP and out-of-repo reads are withheld from that context. A `session-learn` job, behind `learning.sessions` (off until you turn it on), writes repeated or confirmed statements as checked notes: `session-import` at setup, `session-ongoing` while you work. Notes resolved from the agent's text stay personal; team publication goes to Review. A candidate is kept only if it appears in two or more sessions, or the person confirms it.

## Upgrading from MEX 0.8

```sh
npm i -g mex-agent
cd your-0.8-repo
mex upgrade          # preview only
```

0.9 uses checked notes in place of the wiki, and drops the Hub, the wiki commands and the Inbox and Relay skills. Your human-written docs stay where they are. The preview lists what becomes notes and what stays as it is. Apply only the exact revision it prints: applying commits to a new local branch and pushes nothing. Add `--pr` only if you want it pushed with a pull request. A section too long for one note (over 8,192 characters) stays in the repo as a file, and the preview says so; save what still matters with `mex note`. Your 0.8 pages still open with `mex hub` while `.mex/ROUTER.md` exists, and `mex doctor --legacy` runs the 0.8 diagnostic. See [COMPATIBILITY.md](COMPATIBILITY.md).

**Going back to 0.8.5:** run `mex uninstall` first, so this version can remove the hooks that point to it, then `npm i -g mex-agent@0.8.5`.

## More

- [Release notes](RELEASE_NOTES.md) · [Changelog](CHANGELOG.md) · [Compatibility](COMPATIBILITY.md) · [Telemetry](TELEMETRY.md) · [Security](SECURITY.md)
- [Discord](https://discord.gg/FEdNsQ4Qt4) · [mexmemory.com](https://mexmemory.com) · [info@mexmemory.com](mailto:info@mexmemory.com)

MIT licensed.
