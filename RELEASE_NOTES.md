# MEX 0.9.0

Install from npm with `npm i -g mex-agent` and run `mex` in your repo. The published packages need Node.js 22.17 or newer.

This release supports Claude Code and Codex.

## What's in 0.9.0

- Deep analysis is optional. `mex learn --dry-run` shows source counts for what it would read and makes no model calls. A run uses your Claude Code or Codex agent plan only after you approve it. The offer shows those source counts and which agent it uses. `mex cancel` asks before stopping live jobs in this repo. `mex jobs cancel <n>` stops one job. `mex learn --review` lists the rules it learned so you can keep or drop them.
- Run `mex` to open the dashboard on this computer. It covers Home, Knowledge, Activity, Setup, and Settings, including the Deep analysis offer.
- Setup still reads the repo for free. It finds repo commands, rule files, code facts, and a code map. It asks a few questions when it needs your help.
- Stop checks can send your agent back once for a missed CI step, an untested change, or a missing required file such as a changeset.
- MEX adds a small set of agent defaults about keeping changes focused and following the repo's conventions. Run `mex config set agent.defaults off` to remove them.

## Deep analysis consent

Deep analysis stays off until you start it. The first screen shows the source counts and the agent. Enter on the confirm screen starts the run on that agent's plan. Skip leaves it for later. `mex learn` starts it any time.

## Dashboard

Bare `mex` opens the local dashboard by default. Use `mex --terminal` when you want setup in the terminal. The dashboard is served on this computer.

## Privacy, sharing and telemetry

Personal notes are stored on this machine in the MEX home folder. MEX has no hosted service and needs no MEX account or API key.

`mex share` is unavailable in 0.9. Team sharing uses files already tracked in the repository. Existing shared files and branches stay as they are. Use `mex note` for personal notes. MEX still reads repository notes already tracked in `.mex/learned/` and committed rule files.

When MEX delivers notes or rules, the agent sees the relevant context for that work.

Setup is free and local. Deep analysis uses your Claude Code or Codex agent plan after you approve a run.

Some automatic background work uses that installed agent plan by default. After a session starts, or after edits sit idle, MEX can check whether a note is still current. It can also prepare checks for a saved note that has none yet. These calls run when MEX is on in this repo, background work is on, the agent command is available, and the usage cap still has room. Preparing checks for a saved note also needs capture on. Learning from what you type stays off until you run `mex config set learning.statements on`.

Run `mex config set background.enabled off` to hold automatic background work on this computer. Work you start yourself can run. The dashboard can stay open.

Telemetry is on by default and sends usage counts. After an upgrade from 0.8, MEX shows the telemetry notice once. A pre-existing opt-out stays in force. Reports use a random installation ID, which is pseudonymous. Reports leave out code, file paths, prompts, and repo names. Turn it off with `mex telemetry off` or `DO_NOT_TRACK=1`. `mex telemetry inspect` shows what is sent. Details are in [TELEMETRY.md](https://github.com/mex-memory/mex/blob/v0.9.0/TELEMETRY.md).

## Maintenance

`mex check` and **Check now** re-check notes against the code locally, without a model. `mex sync` runs the knowledge judge. `mex doctor` lists recorded problems and a fix for each. After a deep analysis run, weekly refresh can look for new reviews and docs when idle, within the usage cap. Run `mex learn --no-weekly` for a one-time run. Pause those refreshes with `mex config set learning.weekly off --project`. `mex jobs` lists background work.

## Upgrading from MEX 0.8

The 0.9 workflow uses checked notes. Wiki commands and the Inbox and Relay skills are removed. Retired `mex timeline` and `mex logging` can report skipped to old agents. Automation should check that skipped result. History is still in the existing event logs.

After updating the CLI, follow these steps in the existing repository.

1. Save unrelated edits.
2. Run `mex` in the old repo, then `mex upgrade` to preview the import and cleanup. Use `mex upgrade --diff` to see the tracked changes. Review any skipped items and the personal notes the preview lists.
3. Use `mex upgrade --apply --expect <revision>` to apply the exact revision printed by the preview.
4. Review tracked changes on the local branch, and review the imported personal notes on this machine.

When the preview has tracked changes, applying commits them to a local review branch and pushes nothing. Only `--pr` requests a push and a pull request. Local-only file changes commit nothing. `mex upgrade --discard` drops pending tracked output. It does not reverse already applied local changes.

Eligible decision rows from the 0.8.5 timeline import as personal notes on this machine, including rows from a tracked log. Other event kinds remain in the original files. Agents cannot assume shared access to those personal notes. Everyone working in the repo needs MEX 0.9 before a tracked upgrade branch merges.

Upgrade leaves some 0.8 history files in the repo, including older inbox, relay, and router files, for you to keep or remove. The preview lists files left unchanged. Full steps are in the [README](https://github.com/mex-memory/mex/blob/v0.9.0/README.md#upgrading-from-mex-08) and [COMPATIBILITY.md](https://github.com/mex-memory/mex/blob/v0.9.0/COMPATIBILITY.md).

## Unsigned binaries and fallback

The native hook and graph binaries in this release are unsigned.

If the native hook binary is missing or fails its self-test, install uses a Node fallback that fails open and delivers nothing. To switch to the native hook, reinstall with the platform package and run `mex install`.

If the native graph binary is unavailable, the code map uses the WASI fallback shipped with the package.

## Notices

The `mex-agent` package includes `LICENSE` and `THIRD_PARTY_NOTICES.md`. Each native hook and graph package includes `THIRD-PARTY-NOTICES.txt` beside the binary.

## Enable hooks in Codex

In Codex, review and trust MEX's hooks once with `/hooks` in the Codex CLI, or **Review hooks** beside the message box in the Codex app. Until then Codex skips them.

## Known limits

- Learned rules mostly reach the agent as text. In some cases a rule can pause an edit.
- Reviewed guidance can be wrong when repo docs conflict with the code.
- Deep analysis needs a GitHub or GitLab remote and the Claude Code or Codex command-line tool. GitHub reviews also need `gh` signed in. This version leaves GitLab merge requests unread. Other projects can still use local docs and history.
- A second deep analysis run can return a different set of rules. Extra verification can increase token use on your Claude Code or Codex plan. Token use also varies with the repo, the sources, and the agent.

## Going back to 0.8.5

Run `mex uninstall` before replacing the CLI, so the current version can remove the hooks that point to it. Then run `npm i -g mex-agent@0.8.5`. Uninstall restores the settings MEX recorded and keeps your notes. An applied 0.8 upgrade stays in place after that CLI replacement.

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
