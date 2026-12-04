# MEX

Tell your agent how your repo works once. MEX saves it as a note and checks it as the code changes.
It gives Claude Code or Codex the relevant note when it can help, and holds back facts the code has made outdated.
Setup learns your repo's commands, reads its rule files and Git history, and builds a map of the code for free.

This release supports **Claude Code and Codex**. Full support for other agents comes in MEX 0.9.0.

## Get started

Use **Node.js 22.17 or newer**. Install MEX and run it from a repo.

```sh
npm i -g mex-agent
cd your-repo
mex
```

1. MEX installs hooks for the agents it finds. These let it pass notes to your agent. In Codex, approve them with **Review hooks** in the app or `/hooks` in the CLI.
2. The free read finds test and build commands, checks existing agent instructions, and looks for code facts such as generated files. It builds a file index and a code map that links definitions and their callers. Larger reads can finish in the background. Run `mex jobs` to see their progress. Setup keeps its files local and adds a local Git exclude entry. It makes no commits and pushes nothing.
3. If there is enough history, MEX offers **deep analysis** of past fixes, reviews, and contributor docs. Choose **Skip** to keep the free setup. Choosing **Start** uses your Claude Code or Codex plan and can send relevant excerpts to that agent.
4. MEX may ask up to five quick questions about unclear rules or what it found. You can skip them.

Save a rule your agent keeps missing.

```sh
mex note "Change the schema before regenerating client types."
```

Start a fresh Claude Code or Codex session in the repo and ask where client type changes should start.

## What your agent gets

| When | What MEX can send |
| --- | --- |
| A session starts | A short brief with relevant notes and repo commands. Your agent also reads MEX's local rule files. |
| You send a prompt | A note that matches what you asked or a pointer to the relevant code. |
| Your agent first reads a file | A fact or pitfall about that file or folder. |
| Your agent edits a file | A reminder about a rule that applies there. A clear rule can trigger a speed bump that pauses the edit once and explains why. |
| Your agent runs a command | A relevant repo command or a correction when it recognizes the wrong one. |
| Your agent ends a turn | A **Stop check** can catch a missed CI step, code changed without a test run, a hand-edited generated file, or the wrong lockfile. When a check finds a problem, it sends the agent back once with the reason. It never loops. |

When a check shows a fact is out of date, MEX holds it back. If the supporting code has changed, MEX may point the agent to the current code instead. Run `mex what` to see what reached your session and what MEX held back.

## Everyday commands

| Command | What it does |
| --- | --- |
| `mex note "<text>"` | Save a private note. Include why it matters so it helps later. |
| `mex recall <word-or-id>` | Find a note without using your agent plan. |
| `mex check` | Check your notes against the current code. |
| `mex doctor` | See what is working and how to fix problems. |
| `mex off` / `mex on` | Pause or resume MEX in this repo. |
| `mex share` | Preview which notes and rule files to share. Apply the printed command to create a local branch. Add `--pr` only to push it and open a pull request. |
| `mex upgrade` | Preview the upgrade from MEX 0.8. |
| `mex uninstall` | Remove MEX's hooks and restore its changes on this computer. Keep your notes. |

## Upgrading from MEX 0.8

Checked notes replace the 0.8 wiki for everyday use. The 0.9 workflow drops the Hub, wiki commands, and the Inbox and Relay skills. Existing 0.8 checkouts can still open their old pages with `mex hub` while `.mex/ROUTER.md` is present.

1. Update with `npm i -g mex-agent`, then run `mex` in your 0.8 repo to see the upgrade notice.
2. Run `mex upgrade` to see what it can import and which files it would change. Use `mex upgrade --diff` to read every change.
3. Run the exact `mex upgrade --apply --expect …` command from the preview. It imports personal notes locally and puts tracked changes on a separate local branch. It pushes nothing.
4. Review the branch and merge it when your team is ready.

The upgrade removes old local wiki caches and the old Git watch hook when MEX can verify it owns the hook. It removes unmodified managed copies of the old skills and leaves edited copies for review. Your original wiki pages and human-written instructions stay available.

Teammates on 0.8 see no tracked changes until they pick up the merged branch. Then they can still read the retained pages and any new rule files their agent loads. They need 0.9 for the new note checks and delivery.

## What runs in the background

| What | What you can do |
| --- | --- |
| **Anonymous usage counts.** On by default, with a notice before sending. Reports include counts such as setup and hook activity, your MEX version, OS, and a random install ID. They never include code, notes, prompts, paths, account details, or repo names. | Run `mex telemetry inspect` to see reports or `mex telemetry off` to turn them off. |
| **Update check.** The first interactive `mex` of the day checks npm for the latest version. It only prints a notice when there is an update. | Set `MEX_OFFLINE=1` to skip the check and turn off telemetry for that run. |
| **GitHub review read.** Interactive setup may read pull request reviews using your existing GitHub sign-in. It makes no changes on GitHub and uses none of your agent plan. | For setup without this read, use `mex </dev/null` in a POSIX shell or `'' \| mex` in PowerShell. |
| **Small background checks.** MEX can ask your agent's cheaper model to recheck notes when the code changes. This uses your plan within a cap. Learning from what you type is off by default. | `mex off` pauses work in this checkout. `mex off --all` pauses it everywhere. If you enabled learning from what you type, turn it off with `mex config set learning.statements off`. |
| **Deep analysis.** It starts only when you say yes. After approval, it can also check for new reviews and docs within the automatic cap. | Choose **Skip**, or use `mex learn --no-weekly` for a one-time run. Use `mex cancel` to stop a run or `mex off` to pause future refreshes here. |

## Turn it off or go back

- **This repo.** `mex off` stops MEX and removes its local rule files. Your agent can still read shared rule files in Git.
- **This computer.** `mex uninstall` removes MEX's hooks and restores the local changes it recorded. It keeps notes and flags edited files it could not restore. To remove the npm command too, run `npm uninstall -g mex-agent` afterward.
- **Local MEX data.** `mex uninstall --purge` also deletes your local notes and data.

To return to MEX 0.8.5, uninstall first.

```sh
mex uninstall
npm i -g mex-agent@0.8.5
```

The hooks point at the installed MEX. Let the current version restore your agent settings before you replace it. If uninstall reports a conflict, resolve it before reinstalling.

## Platforms

Windows, macOS, and Linux on x64 and arm64. On Windows on Arm, the code map uses a slower built-in engine.

[Compatibility](COMPATIBILITY.md) · [Release notes](RELEASE_NOTES.md) · [Changelog](CHANGELOG.md) · [Telemetry](TELEMETRY.md)
