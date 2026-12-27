<div align="center">

<h1 id="mex">
  <img src="docs/diagrams/readme/banner.svg" alt="MEX" width="560">
</h1>

**Living project memory for coding agents.**

MEX understands how your code connects, learns from your team's decisions, and checks what still holds as your codebase changes.

[![npm](https://img.shields.io/npm/v/mex-agent.svg)](https://www.npmjs.com/package/mex-agent)
[![GitHub stars](https://img.shields.io/github/stars/mex-memory/mex?style=flat)](https://github.com/mex-memory/mex/stargazers)
[![Website](https://img.shields.io/badge/website-mexmemory.com-4f7cff)](https://mexmemory.com)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/FEdNsQ4Qt4)<br>
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
[![Node.js >=22.17](https://img.shields.io/badge/Node.js-%3E%3D22.17-339933?logo=node.js&logoColor=white)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/package.json)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-hooks-d97757)](#install)
[![Codex](https://img.shields.io/badge/Codex-hooks-10a37f)](#install)

**English** · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [Español](README.es.md) · [Português&nbsp;(Brasil)](README.pt-BR.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md)

[Install](#install) · [How&nbsp;it&nbsp;works](#how-it-works) · [Deep&nbsp;Analysis](#deep-analysis) · [Dashboard](#dashboard) · [Key&nbsp;commands](#key-commands) · [FAQ](#faq)

</div>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.png">
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/diagrams/readme/final/click-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/readme/final/click-dark.gif">
    <img src="docs/diagrams/readme/final/click-light.gif" width="896" alt="In Click, Claude writes a passing test. MEX surfaces an earlier review and Claude removes #3362 from the docstring before finishing.">
  </picture>
</p>

<p align="center">
  <strong>The tests passed. MEX caught what Click’s reviewers kept flagging.</strong><br>
  <sub>Illustrated from two Claude Code sessions in Click</sub><br>
  <sub><a href="https://cdn.jsdelivr.net/gh/mex-memory/mex@v0.9.0/docs/diagrams/readme/final/watch-both-runs.mp4">Watch both runs</a> (0:24) · <a href="https://github.com/pallets/click/pull/3333#issuecomment-4229512514">Read the review</a> · <a href="docs/testing-0.9/README.md">Test notes</a></sub>
</p>

A Click maintainer asked contributors five times to keep issue numbers in the changelog. In both sessions, Claude put `#3362` in a test docstring. Without MEX, it stayed there. With MEX, Claude saw the guidance from [PR #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514), removed the reference and ran the tests again.

## Install

You need Node.js 22.17 or newer on macOS, Linux or Windows, plus Claude Code or Codex. [Upgrading from MEX 0.8](#upgrading-from-mex-08)

```sh
npm install -g mex-agent
cd your-repo
mex
```

Choose your project in the local dashboard and start setup. Prefer the terminal? Run `mex --terminal`. Install MEX globally so the hooks have a stable path. A temporary `npx` install won’t work for hooks.

**Using Codex?** Approve the hooks once with `/hooks` in the CLI or **Review hooks** in the app. Until then, Codex skips them.

Setup reads your commands, rule files and code structure without calling a model. Deep Analysis is optional. Some background checks can use your agent plan even if you skip it.

Try saving a command your agent often misses. For a project with a `test:unit` script, run the following.

```sh
mex note "Run npm run test:unit before pushing"
mex check
mex brief --agent claude-code
```

For a preview of what Codex will receive, run `mex brief --agent codex`. Both agents can use the same project notes.

## How it works

1. **Save or learn.** Write a note in your own words or let Deep Analysis extract guidance from reviews.
2. **Check the evidence.** MEX can tie a note to the file, symbol or script it describes and check whether it still exists.
3. **Bring it into a session.** Hooks can supply relevant guidance at startup, on a prompt or when the agent uses a tool.
4. **Catch a missed step.** Before the agent finishes, a Stop check can ask it to take another pass for a skipped test, a required CI step or a missing file such as a changeset.

We ran ten tasks per client, each with and without MEX. With MEX, Codex received verified project commands before its first tool call in **9 of 10** sessions and Claude Code in **8 of 10**. Without MEX, the count was **0 of 10** for each client. Both could still find the commands later. Final pass counts were unchanged. [See the session results](docs/testing-0.9/README.md#live-sessions)

### Trace a change across files

Hono has two functions named [`mergePath`](https://github.com/honojs/hono/blob/676c8f80fcafc49e6e74c847a8f0d9c44cc7faee/src/utils/url.ts#L187). If you change the URL helper, ask for callers of that specific definition to see which routes and requests might be affected.

```text
$ mex graph callers src/utils/url.ts:mergePath
Callers (25):
  src/hono-base.ts:271  in basePath
  src/hono-base.ts:401  in mount
  src/hono-base.ts:406  in #addRoute
  src/hono-base.ts:409  in #addRoute
  src/hono-base.ts:530  in request
  …
```

Run `mex graph` to refresh the code map. MEX supports TypeScript, JavaScript, Python, Rust and C#.

On **195 of 200** sampled definitions with unique names in Hono and Zod (**97.5%**), MEX returned exactly the same caller locations as the TypeScript language service. [Inspect the sample and the five misses](docs/testing-0.9/README.md#caller-lists)

## Keep advice current

Suppose a teammate renames `test:unit` to `test`. Your saved note still names the old command. MEX checks `package.json` and can withhold that note or point the agent to the current code.

```text
$ mex check
  withheld  [personal] Run npm run test:unit before pushing
      supporting key: package.json has no /scripts/test:unit
```

This abridged output shows why MEX withheld the note. `mex check` runs locally and saves the results without calling a model.

We replayed project guidance at three revisions each of Hono, Fastify, Flask, Click and Novu.

- MEX left out the outdated text in **99.2%** of checks on stale advice (122/123). It stayed silent in 89 cases and pointed to current code in 33.
- MEX returned the full text in **93.2%** of checks on valid advice (1,668/1,789).

We checked some entries more than once. Of the 33 distinct claims we saw in both states, MEX handled 19 correctly at every revision we tested. [How the replay worked](docs/testing-0.9/README.md#project-guidance)

## Deep Analysis

Some of your team’s most useful decisions live in pull request comments. Deep Analysis turns review feedback into rules, checks them against the current checkout and links each rule to its source.

<p align="center"><a href="docs/diagrams/readme/final/deep-analysis-overview.png"><img src="docs/diagrams/readme/final/deep-analysis-overview.png" alt="How Deep Analysis uses project history to derive a rule, check it against the code and bring it into an agent session." width="860"></a></p>

```sh
mex learn --dry-run
mex learn
mex learn --review
```

- **Preview first.** The dry run counts sources from the past 18 months without calling a model. `mex learn` shows the agent and asks for approval before using your plan.
- **Review the rules.** MEX checks proposed rules against their evidence and the current code. Some start as trials. Use `mex learn --review` to keep or drop rules from the latest run.
- **Sources.** You need a GitHub.com or GitLab.com remote. For GitHub reviews, sign in with `gh auth login`. On GitLab, MEX uses local history and contributor docs. It does not import merge request discussions yet.

In the Click example, the Stop check surfaced the rule after the test passed. The reviewer had explained why the convention matters.

> The docs and comments must stand on their own.
>
> — davidism, [Review on pallets/click #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514)

**The same request came up in five pull requests**<br>
[#3237](https://github.com/pallets/click/pull/3237#discussion_r2869482651) · [#3245](https://github.com/pallets/click/pull/3245#discussion_r3058311821) · [#3239](https://github.com/pallets/click/pull/3239#discussion_r3058361631) · [#3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) · [#3902](https://github.com/pallets/click/pull/3902#discussion_r4443766637)<br>
A separate cleanup followed in [#3905](https://github.com/pallets/click/pull/3905).

<p align="center"><a href="docs/diagrams/readme/click-same-fix-5-prs-light.png"><img src="docs/diagrams/readme/click-same-fix-5-prs-light.png" width="760" alt="Five Click reviews asking contributors to keep issue and PR references out of documentation and comments, followed by cleanup PR #3905."></a></p>

We chose these two sessions to illustrate the feature. Across all 12 runs, the issue number remained in 3 of 4 runs without MEX and 3 of 8 with it. A relevant rule can arrive late or never reach a session. [About the recording](docs/testing-0.9/README.md#the-click-recording)

## Dashboard

Run `mex` to open the dashboard on your computer. In **Activity**, select a session to see which context the agent received and when.

In the Click example below, look for **Gave 1 rule** beside the command Claude ran. The orange box shows what MEX sent. **Open review comment** takes you back to the maintainer’s original request on PR #3333.

<p align="center"><a href="docs/diagrams/readme/dashboard-activity-click.png"><img src="docs/diagrams/readme/dashboard-activity-click.png" alt="Activity detail for a Claude Code session in Click, showing the rule MEX supplied and its source review." width="760"></a></p>

<p align="center"><sub><a href="docs/diagrams/readme/dashboard-activity-click.png">View full size</a></sub></p>

- **Home** summarizes the past seven days and highlights items that need your attention.
- **Knowledge** lets you inspect a rule, open its source, run **Check now**, edit it or mark it wrong.
- **Settings** controls agent connections, background work, privacy and uninstall options.

## Key commands

| Command | What it does |
| --- | --- |
| `mex` | Open the dashboard or start setup. |
| `mex note "<text>"` | Save a personal note for this project. |
| `mex recall "<query>"` | Find saved guidance. |
| `mex check` | Recheck notes against the code. |
| `mex graph` | Build or refresh the code map. |
| `mex learn` | Start Deep Analysis after approval. |
| `mex jobs` | See running jobs. |
| `mex off --for 2h` | Pause MEX in this repo for two hours. |
| `mex uninstall` | Remove integrations and keep your notes. |

Run `mex --help` for all commands.

## Privacy, cost and footprint

- **Local storage.** Personal notes live on this machine. When MEX supplies context, your agent receives it. MEX needs no account, API key or MCP server.
- **Agent usage.** Deep Analysis uses your Claude Code or Codex plan after approval. It can refresh every 7–14 days when idle. Run `mex learn --no-weekly` for a one-time analysis.
- **Background checks.** Some automatic checks use your plan. By default, MEX uses 3% of recent weighted usage to estimate a weekly budget. Some checks have a minimum allowance. This budget does not cap your bill. You can pause automatic work without disabling manual commands.
- **Telemetry.** Usage counts are on by default. Reports use a random installation ID and exclude code, file paths, prompts and repo names. Inspect the report or opt out at any time.

Pause automatic work, inspect telemetry or opt out with the corresponding command.

```sh
mex config set background.enabled off
mex telemetry inspect
mex telemetry off
```

## FAQ

**Can I keep my existing `CLAUDE.md` and `AGENTS.md`?**

Yes. MEX reads them and leaves them intact. It can add its own ignored rule files. Notes can also include checks that detect when the code changes.

**How do I share knowledge with my team?**

MEX reads tracked rule files and existing notes in `.mex/learned/`. Run `mex handoff` to write a handoff under `.mex/handoffs/`. Review and commit it to share it. Personal notes stay local. MEX 0.9 has no `mex share` command.

**How do I turn it off?**

Run `mex off` for this repo. To remove the integrations, preview the changes with `mex uninstall --dry-run`, run `mex uninstall` and then `npm uninstall -g mex-agent`.

## Upgrading from MEX 0.8

Save unrelated edits, update the CLI with `npm install -g mex-agent` and run `mex` in your existing repo. Preview the migration before applying it.

```sh
mex upgrade
mex upgrade --diff
```

Review skipped items and personal notes, then run `mex upgrade --apply --expect <revision>` with the revision from the preview. Eligible timeline decisions become personal notes. Original event logs stay intact.

Tracked changes go to a local review branch. Nothing is pushed by default. Update everyone to 0.9 before merging. The 0.8 Hub, wiki commands, MCP server, Inbox and Relay are retired. [Migration guide](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/COMPATIBILITY.md)

## More

[Release notes](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/RELEASE_NOTES.md) · [Changelog](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/CHANGELOG.md) · [Telemetry](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/TELEMETRY.md) · [Security](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/SECURITY.md) · [Test notes](docs/testing-0.9/README.md) · [Discord](https://discord.gg/FEdNsQ4Qt4) · [mexmemory.com](https://mexmemory.com) · [MIT license](https://github.com/mex-memory/mex/blob/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9/LICENSE)
