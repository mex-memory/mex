# Contributing to mex

Thanks for your interest in contributing! Here's how to get started.

**New here?** Start with an issue labeled [`good first issue`](https://github.com/mex-memory/mex/labels/good%20first%20issue) or [`help wanted`](https://github.com/mex-memory/mex/labels/help%20wanted), and leave a comment so nobody else picks up the same one. If nothing there fits, ask on [Discord](https://discord.com/invite/FEdNsQ4Qt4) and we'll find you something.

For anything bigger than a small fix, open an issue first so we can agree on the approach before you write the code.

## Setup

You need Node.js 22.17 or newer.

```bash
git clone https://github.com/mex-memory/mex.git
cd mex
npm install
npm run build
node dist/cli.js --help
```

The hook program is written in Go and the graph engine in Rust. You only need those toolchains if you change something in `native/`. The versions are in `native/go.mod` and `native/engine/rust-toolchain.toml`.

## Development

```bash
npm run dev          # watch mode, rebuilds on changes
npm run test:watch   # run tests in watch mode
npm run typecheck    # type check without emitting
```

To run only the tests near your change:

```bash
npm run test -- src/knowledge
```

For changes in `native/`:

```bash
cd native && go vet ./... && go test ./...
cd native/engine && cargo fmt --check && cargo test --locked
```

## Before submitting a PR

1. Run the checks:
   ```bash
   npm run typecheck && npm run test && npm run build
   ```
   The full test run takes a while. If you only ran part of it, say so in the PR. CI runs everything on Linux, macOS and Windows.
2. Keep changes focused: one fix or feature per PR.
3. Add a test that fails without your change.
4. Don't refactor surrounding code unless that's the point of the PR.
5. If people using mex will notice the change, add a line under `## [Unreleased]` in `CHANGELOG.md`.

Open the pull request against `main`. If it's your first one here, a maintainer has to start CI for you, so ping us if it sits there.

## Project structure

```
src/
  cli.ts              # CLI entry point (commander)
  repo-start/         # `mex setup`
  install/            # Installs and removes the agent hooks
  hooks/              # Starts the hook program from Node
  knowledge/          # Facts, rules and notes about the repo, and `mex check`
  learn-deeper/       # `mex learn` (Deep analysis)
  graph/              # Code graph
  file-index/         # Index of the files in the repo
  record/             # Local database and background work
  hub/                # Server for the local dashboard
  upgrade/            # `mex upgrade` from 0.8
packages/
  hub-web/            # Dashboard UI
  hub-contracts/      # Types shared by the server and the UI
native/
  cmd/mex-hook/       # Go program the agent hooks run
  engine/             # Rust graph engine
test/, src/**/__tests__/  # Vitest tests
```

`src/drift`, `src/wiki`, `src/team`, `src/sync` and `src/setup` are mostly code from 0.8. We're removing what 0.9 doesn't use, so please don't add features or new drift checkers there. Bug reports are still welcome.

## Code-graph contributions

Agree on a bounded, fixture-backed scope in an issue, and create your branch from `main`.

Changes to graph identity, reconciliation, schema, or drift semantics are core changes. Open an issue and agree on the approach before implementing them.

Language extractor and framework resolver contributors should read [Extending the code graph](docs/extractors.md) before starting. It documents the frozen interfaces, registration points, fixtures, tests, and required proof for a pull request.

## Reporting bugs

Open an issue using the bug report template. Include your mex version, and the output of `mex doctor` if it's relevant.

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
