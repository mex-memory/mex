# MEX compatibility

MEX 0.9.0-beta.2 is on npm's `latest` tag. Use **Node.js 22.13 or newer**.

```sh
npm i -g mex-agent
cd your-repo
mex
```

## Agents

| Agent | User settings MEX updates |
| --- | --- |
| Claude Code | `~/.claude/settings.json` or `settings.json` under `CLAUDE_CONFIG_DIR` |
| Codex | `~/.codex/hooks.json` or `hooks.json` under `CODEX_HOME` |

In Codex, trust the hooks once using **Review hooks** in the app or `/hooks` in the CLI. Codex skips the hooks until you approve them.

Full support for other agents comes in MEX 0.9.0.

## Operating systems

| OS | Architecture | Code map engine |
| --- | --- | --- |
| Windows | x64 | Native |
| Windows | arm64 | Slower built-in engine |
| macOS | x64 and arm64 | Native |
| Linux | x64 and arm64 | Native |

If a platform's native hook is unavailable, MEX can use its Node.js hook. Run `mex doctor` to see what MEX is using and how to fix any problems.

See the [README](README.md) for upgrade and uninstall steps.
