# How we tested MEX 0.9

These are MEX's own measurements on public projects. The caller comparison checks an answer against TypeScript. The history replay checks which text MEX returned. The live runs separately check what reached an agent.

[Caller lists](#caller-lists) · [Project guidance](#project-guidance) · [Live sessions](#live-sessions) · [The Click recording](#the-click-recording)

## Caller lists

The question was “Which sites call this definition?” We compared sets of file and line pairs. A match required every expected site and zero extras.

| Project and revision | Exact lists | With callers only | Matched sites | MEX sites | TypeScript sites |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Hono](https://github.com/honojs/hono/tree/676c8f80fcafc49e6e74c847a8f0d9c44cc7faee) | 99/100 | 83/84 | 423 | 423 | 438 |
| [Zod](https://github.com/colinhacks/zod/tree/b500a2ee95134f81d74da7911d7378dd2853d042) | 96/100 | 84/88 | 484 | 487 | 490 |
| **Combined** | **195/200** | **167/172** | **907** | **910** | **928** |

Each correct empty answer counts once. The second results column excludes all 28 empty reference lists.

[Download all 200 rows](caller-sets.csv). Sample indexes begin at 1 for each repository. Each row is a match when `shared_sites`, `mex_sites` and `typescript_sites` are equal.

### How we chose the sample

The [comparison script](https://github.com/mex-memory/mex/blob/956b301dd7dfbc5670118cf2e40b585b9b01a85d/scripts/graph-bench/callgraph.mjs) enumerated named functions, methods and functions assigned to constants. It selected names of at least three characters that occurred once among those definitions, sorted by path and line, then sampled 100 evenly spaced positions per project.

The TypeScript 5.9.3 language service supplied the reference sites for calls and constructor invocations. We queried MEX by file and symbol. The measurements used MEX [`956b301d`](https://github.com/mex-memory/mex/commit/956b301dd7dfbc5670118cf2e40b585b9b01a85d) on Linux with Node 24.11.1. These numbers describe the selected TypeScript queries. Other languages, ambiguous names, runtime behavior and different graph relationships need separate checks.

### Where MEX missed

Hono sample 78 accounted for 15 missing sites. Zod samples 32, 34 and 35 missed six in total. Zod sample 78 included three extra sites. The results show why counting exact lists and counting individual links answer different questions.

To run the same comparison, use a built MEX checkout with TypeScript 5.9.3, a native hook and clean clones of the two repositories pinned above. Run the following from the MEX root, replacing the example checkout paths.

```sh
node scripts/graph-bench/callgraph.mjs --repo /path/to/hono --sample 100 --out hono.json
node scripts/graph-bench/callgraph.mjs --repo /path/to/zod --sample 100 --out zod.json
```

In the generated JSON, compare `row.mex.hit`, `row.mex.predicted` and `row.mex.expected` for each entry in `rows`. The CSV omits machine paths and timings.

## Project guidance

We tested whether MEX would return the original advice when the evidence supported it and stop repeating it when the evidence no longer held.

| Project | Valid text returned | Stale text absent | Uncertain text absent |
| --- | ---: | ---: | ---: |
| Hono | 245/274 | 14/14 | — |
| Fastify | 157/173 | 5/5 | — |
| Flask | 47/61 | 7/8 | — |
| Click | 117/139 | 20/20 | 3/3 |
| Novu | 1,102/1,142 | 76/76 | 60/60 |
| **Combined** | **1,668/1,789** | **122/123** | **68/68** |

The Windows native hook at `956b301d` saw 660 entries from saved setup, regenerated setup and Deep Analysis. We checked the acquisition revision and two earlier points in first-parent history, 25 and 150 commits back. The 1,980 observations include repeated entries and overlapping claims. A dash means the sample had no observations in that category.

- **Valid.** The original guidance had to appear in full. Of the other 121 observations, 95 were silent and 26 supplied a pointer.
- **Stale.** In 89 cases the hook returned nothing. In 33 it pointed to the current code. One Flask response repeated a superseded license filename. Silence alone cannot show that the hook recognized the change.
- **Both states.** Across 459 distinct claims, 33 appeared with both valid and stale labels. MEX consistently returned the original while valid and withheld it while stale for **19 of 33**. Thirteen missed at least one valid opportunity and one repeated a stale original.

We gave the [delivery probe](https://github.com/mex-memory/mex/blob/956b301dd7dfbc5670118cf2e40b585b9b01a85d/native/delivery/probe.go) opportunities to return the entries in groups of four. A real agent may never trigger the relevant read. The replay looks backward through history, so it cannot predict how often the next commit will invalidate a rule. The full labeled replay fixtures are unpublished.

## Live sessions

**When does the agent see project instructions?** We looked for verified project commands before the first tool request on ten historical changes in Hono, node-server, Django and Novu per client. For each task, one run used the client alone and the other used the same client with MEX. Both configurations could discover the commands later.

| Client | Without MEX | With MEX | Final tasks passing, without / with |
| --- | ---: | ---: | ---: |
| Codex | 0/10 | 9/10 | 10/10 · 10/10 |
| Claude Code | 0/10 | 8/10 | 9/10 · 9/10 |

These 40 sessions used earlier builds, `6f8ba6e8` for Codex and `07ddfec4` for Claude Code. The clients had different matching checks. A command in the initial context does not establish that the model used it.

**When does a learned rule arrive?** A separate diagnostic used Claude Code with Sonnet 5.6 at medium effort on [`bb4f0056`](https://github.com/mex-memory/mex/commit/bb4f0056b3e83803e70cc8bfc2131a693eaf74e9). We ran two Novu tasks and one Hono task twice each, with MEX on both sides. Only one run per task had an extra relevant rule. All six patches passed. In **0 of 3** runs with that rule did the full text appear before the first relevant edit. The hook records also showed zero full deliveries of those rules. Grouped reads and compound shell commands were among the observed cases.

The two studies ask different questions. Receiving a setup command at session start does not guarantee receiving a particular rule before an edit. Neither study establishes token savings or a general reduction in mistakes.

## The Click recording

[Watch both runs (24 seconds)](https://cdn.jsdelivr.net/gh/mex-memory/mex@v0.9.0/docs/diagrams/readme/final/watch-both-runs.mp4)

We asked two Claude Code sessions in [Click](https://github.com/pallets/click) to add a passing regression test for [issue #3362](https://github.com/pallets/click/issues/3362) and run pytest. The test checks that a long option name stays on one line in the help output.

| Time in the edit | What happened |
| --- | --- |
| 00:00 | Both sessions received the prompt shown here. |
| 00:04 | Both wrote the issue number into a test docstring. |
| 00:07 | After the first successful test run, the MEX Stop hook supplied guidance learned from [PR #3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514). MEX had marked this rule as a trial with unverified behavior. |
| 00:13 | Claude reported removing the issue number and rerunning the tests. |
| 00:17 | Both versions passed. The test without MEX covered 50 widths, which accounts for the difference between 87 and 38 tests. |
| 00:20 | The final diffs show the issue number remaining only in the run without MEX. |

The README animation and diagrams illustrate the example. The video shows the two recorded terminal sessions side by side. We sped through waiting time, cut unrelated output, and used zoom, blur and highlights to make the relevant lines easier to read. The times above refer to that edit. The two sessions produced different tests, so the two docstrings are separate examples.

The maintainer brought up the convention in [#3237](https://github.com/pallets/click/pull/3237#discussion_r2869482651), [#3245](https://github.com/pallets/click/pull/3245#discussion_r3058311821), [#3239](https://github.com/pallets/click/pull/3239#discussion_r3058361631), [#3333](https://github.com/pallets/click/pull/3333#issuecomment-4229512514) and [#3902](https://github.com/pallets/click/pull/3902#discussion_r4443766637).

We selected this example to show how the feature works. Across the small set of runs for this demo, the issue number remained in 3 of 4 runs without MEX and 3 of 8 with it. The runs show local test outcomes and diffs. No reviewer verdict was measured.
