# MEX 0.9.0

Draft notes for the 0.9.0 candidate. Install with `npm i -g mex-agent` and run `mex` in your repo. Use Node.js 22.17 or newer.

## What's in 0.9.0

- Deep analysis is optional. `mex learn --dry-run` shows source counts for what it would read and makes no model calls. A run uses your Claude Code or Codex plan only after you approve it. The offer shows those source counts and which agent it uses. `mex cancel` asks before stopping live jobs in this repo. `mex jobs cancel <n>` stops one job. `mex learn --review` lists the rules it learned so you can keep or drop them.
- Run `mex` to open the dashboard on this computer. It shows setup, notes, review, jobs, agents, settings, and deep analysis for your repos.
- Setup still reads the repo for free: repo commands, rule files, code facts, and a code map. It asks a few questions when it needs your help.
- Stop checks can send your agent back once for a missed CI step, an untested change, or a missing required file such as a changeset.
- MEX adds a small set of agent defaults about keeping changes focused and following the repo's conventions. Run `mex config set agent.defaults off` to remove them.

## Deep analysis consent

Deep analysis stays off until you start it. The first screen shows the source counts and the agent. Enter on the confirm screen starts the run on your own plan. Skip leaves it for later. `mex learn` starts it any time. Nothing is spent before that approval.

## Dashboard

Bare `mex` opens the local dashboard by default. Use `mex --terminal` when you want setup in the terminal. The dashboard is served on this computer and covers Home, Knowledge, Activity, Settings, and the deep analysis offer.

## Upgrading from MEX 0.8

The 0.9 workflow uses checked notes in place of the wiki. It drops the wiki commands and the Inbox and Relay skills. Your existing human-written docs stay available.

Update the CLI and run `mex` in the old repo. Run `mex upgrade` to preview the import and cleanup, then use the exact apply command it prints. `mex upgrade --diff` shows the tracked changes. When the preview has tracked changes, applying commits to a local branch and pushes nothing. Review and merge that branch when your team is ready. Local-only imports commit nothing. Everyone working in the repo needs MEX 0.9 before a tracked upgrade branch merges. See the [README](README.md#upgrading-from-mex-08) for the full steps.

## Maintenance

Maintenance stays explicit. `mex check` and **Check now** re-check notes against the code locally, without a model. `mex sync` runs the knowledge judge. `mex doctor` lists recorded problems and a fix for each. After a deep analysis run, weekly refresh can look for new reviews and docs every 7–14 days when idle, within the usage cap. Pause those refreshes with `mex config set learning.weekly off --project`. `mex jobs` lists background work.

## Unsigned binaries and fallback

The native hook and graph binaries in this release are unsigned.

If the native hook binary is missing or fails its self-test, install uses a Node fallback that fails open and delivers nothing. Reinstall with the platform package, then run `mex install`, to switch to the native hook.

If the native graph binary is unavailable, the code map uses the WASI fallback shipped with the package.

## Tested scope

This release supports Claude Code and Codex.

## Known limits

- Learned rules mostly reach the agent as text. In some cases a rule can pause an edit.
- Deep analysis needs a GitHub or GitLab remote and the Claude Code or Codex command-line tool. GitHub reviews also need `gh` signed in. Other projects can still use local docs and history.

## Going back to 0.8.5

Run `mex uninstall` before replacing the CLI, so the current version can remove the hooks that point to it. Then run `npm i -g mex-agent@0.8.5`.

## Earlier 0.9 betas

- [0.9.0-beta.2.1](https://github.com/mex-memory/mex/releases/tag/v0.9.0-beta.2.1)
- [0.9.0-beta.2](https://github.com/mex-memory/mex/releases/tag/v0.9.0-beta.2)
- [0.9.0-beta.1.1](https://github.com/mex-memory/mex/releases/tag/v0.9.0-beta.1.1)
- [0.9.0-beta.1](https://github.com/mex-memory/mex/releases/tag/v0.9.0-beta.1)

# MEX 0.9.0-beta.2.1

A fix release for 0.9.0-beta.2. Install with `npm i -g mex-agent` and run `mex` in your repo. Use Node.js 22.17 or newer.

## Fixed in beta.2.1

- A slow or busy git no longer turns into a wrong answer. Setup, install and uninstall wait a little longer for git, and if it still doesn't answer they change nothing and tell you. When git refuses, MEX quotes git's own message.
- On Windows, a checkout whose path is 260 characters or longer works with Git for Windows 2.45. A newer git refuses such a folder outright, so MEX says why and asks you to move the checkout to a shorter path, instead of calling it "not a git repo".
- `mex uninstall` right after `mex setup` restores everything. Before, it could stop halfway.
- Reads and edits your agent makes through shell commands count like its own file tools, so rules for a file reach the agent and the edit check sees the change.
- Your repo's own check command (`npm run check`, `make ci`, `./gradlew check` and others) is recognised. Stop checks stop asking for tests that command already ran, including when the agent edits and runs the check in one shell command.
- The next session hears only about unfinished work from the last one: its request, its uncommitted files, and a failed test or build until one like it passes. A finished session hands on nothing.
- A rule your agent knowingly crossed stays in force until that edit is committed, and MEX tells you which rule it was.
- The background helper stops when its remaining work is waiting on you (a sign-in, background agents off, automatic work off), and `mex jobs` says what is waiting and why.
- Windows on Arm gets the native code map engine.
- Team notes on Windows checkouts with `core.autocrlf=true` are no longer all labelled "not on default branch".
- The rule-file review flags far fewer lines that aren't really out of date.
- Uninstall removes the empty folders MEX created, and personal rules stay out of Git after you rename or move their folder.
- Clearer setup and status text for languages the code map doesn't cover yet, the background helper, and upgrading a team from 0.8.

## What's new in 0.9

- Setup reads your repo for free. It finds repo commands and code facts, builds a code map, and asks a few questions when it needs your help.
- Optional deep analysis learns rules from pull request reviews, past fixes, and contributor docs. It uses your Claude Code or Codex plan only after you approve it. Use `mex learn --review` to see the rules.
- Stop checks can send your agent back once for a missed CI step, an untested change, a hand-edited generated file, or the wrong lockfile.
- MEX adds a small set of agent defaults about keeping changes focused and following the repo's conventions. Run `mex config set agent.defaults off` to remove them.
- A new code map engine reads code structure and helps MEX point agents to relevant definitions and callers.

## Upgrading from MEX 0.8

The 0.9 workflow uses checked notes in place of the wiki. It drops the Hub, wiki commands, and the Inbox and Relay skills. Your existing human-written docs stay available.

Update the CLI and run `mex` in the old repo. Run `mex upgrade` to preview the import and cleanup, then use the exact apply command it prints. Review and merge the local upgrade branch when your team is ready. Applying pushes nothing. Everyone working in the repo needs MEX 0.9 before that branch merges. See the [README](README.md#upgrading-from-mex-08) for the full steps.

## Known limits

- Learned rules mostly reach the agent as text. In some cases a rule can pause an edit.
- This release supports Claude Code and Codex. Full support for other agents comes in MEX 0.9.0.

## Going back to 0.8.5

Run `mex uninstall` before replacing the CLI, so the current version can remove the hooks that point to it. Then run `npm i -g mex-agent@0.8.5`.

Going back to beta.2 doesn't work: beta.2.1 adds a column to MEX's local record, and beta.2 refuses a record that beta.2.1 has used.
