# Using mex with Vim / Neovim

MEX 0.9 supports Claude Code and Codex. Hooks deliver project notes into those agents. This guide covers common Neovim setups.

## 1. Claude Code in Neovim's terminal

Run Claude Code directly inside Neovim. Claude Code reads `CLAUDE.md` from the repository.

```bash
# Inside Neovim:
:term claude
```

In the repository, run `mex` (or `mex --terminal`) to turn MEX on. `mex install` manages agent hooks. A plain `npm install` delivers the package and leaves the repository unchanged. After a package upgrade, run `mex install` if the hooks need updating, then start a new Claude Code session.

The published `mex-agent` package includes the `mex-statechart` skill. Invoke it as `/mex-statechart` or with a clear natural-language request.

If this checkout still has a 0.8 scaffold, preview the import with `mex upgrade`. Check that old scaffold with `mex check --legacy`. To keep agents loading it until you upgrade, add a line naming `.mex/ROUTER.md` to `CLAUDE.md`.

## 2. Avante.nvim

[Avante.nvim](https://github.com/yetone/avante.nvim) supports a custom system prompt. Point it at the project's instruction file. For Claude Code that is `CLAUDE.md`; for Codex that is `AGENTS.md`:

```lua
require("avante").setup({
  system_prompt = function()
    local f = io.open(vim.fn.getcwd() .. "/AGENTS.md", "r")
    if not f then return "" end
    local content = f:read("*a")
    f:close()
    return content
  end,
})
```

Run `mex` in the repository to turn MEX on. MEX 0.9 writes hooks for Claude Code and Codex. Keep using the instruction file your plugin already reads.

If the checkout still has a 0.8 scaffold, you can point the plugin at `.mex/ROUTER.md` until you run `mex upgrade`.

## 3. Copilot.vim / copilot.lua

GitHub Copilot for Neovim reads `.github/copilot-instructions.md` automatically. Keep project instructions in that file. Run `mex` in the repository to turn MEX on.

For a remaining 0.8 scaffold, add a line naming `.mex/ROUTER.md` to `.github/copilot-instructions.md` so Copilot still loads it, then preview the import with `mex upgrade`.

## 4. Generic LSP / any other plugin

Any plugin that accepts a system prompt can be pointed at `AGENTS.md` or `CLAUDE.md`. The pattern:

```lua
-- Read the project instructions once and pass them in as the system prompt
local mex_prompt = table.concat(vim.fn.readfile("AGENTS.md"), "\n")
```

Then feed `mex_prompt` into whatever field your plugin exposes (system prompt, instructions, custom context, etc).

If the plugin doesn't take a file, paste this line into its system prompt instead:

```text
Read AGENTS.md in the current working directory and follow its project instructions.
```

For a remaining 0.8 scaffold, read `.mex/ROUTER.md` the same way until `mex upgrade` imports it.

## Verifying your setup

After any of the above, run:

```bash
mex check
mex doctor
```

`mex check` reports knowledge that no longer matches the code. `mex doctor` shows installation state and a fix for each recorded problem. For a remaining 0.8 scaffold, run `mex check --legacy`.
