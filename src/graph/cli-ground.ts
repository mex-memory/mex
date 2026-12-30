import { currentGraphPath } from "./storage.js";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import type { MexConfig } from "../types.js";
import { AI_TOOLS } from "../types.js";
import { isCliAvailable } from "../cli-tools.js";
import { runToolInteractive } from "../sync/index.js";
import type { GroundingDocumentReader } from "./grounding-failures.js";
import { captureGroundingBaselines } from "./runtime.js";

export interface GroundMigrationOptions {
  dryRun?: boolean;
}

export interface GroundMigrationDeps {
  runAgent?: (prompt: string, cwd: string) => boolean;
  write?: (line: string) => void;
  confirmAuthored?: () => Promise<boolean>;
  /** Wiki structure for baseline capture; the CLI passes the Wiki's reader in. */
  documentReader?: GroundingDocumentReader;
}

/** Prompt for agent-authored, prose-preserving migration of pre-0.7 scaffolds. */
export function buildGroundMigrationPrompt(): string {
  return `You are retro-grounding an existing populated mex scaffold after an upgrade.
The prose in .mex/ is already the user's accumulated project knowledge. Preserve it.
This is a pointer migration, not a scaffold rewrite or regeneration.

Read every existing scaffold markdown file under .mex/, including context/,
patterns/, AGENTS.md, ROUTER.md, SETUP.md, and SYNC.md. For each file, treat its
existing prose as the ground truth. Do not rephrase, reorder, expand, shorten, or replace that prose.
Do not create or delete scaffold files. The only permitted content edits are:

1. Add or update the YAML frontmatter grounds_to array.
2. Wrap an existing load-bearing symbol mention in a mex:// Markdown link.

Use the graph for all code lookup:
- mex graph scope "<behavior described by this file>" for broad context
- mex graph get <id> --detail source to read the body of a node you intend to ground
- mex graph query where-defined <symbol> to resolve an exact mention
- mex graph query who-calls <symbol> / what-calls <symbol> when call context matters
- mex impact <symbol|file> when blast radius helps disambiguate

READ BROAD, GROUND TIGHT. Read the whole relevant scope neighborhood, but ground
only the specific functions or methods that embody behavioral claims already in
the prose. Callers and callees are reading context, not automatic targets. Broad
architecture/stack/conventions files should remain sparse or ungrounded; pattern
and deep-domain files should ground tightly. Never add grounding just so every
file has an entry, and never ground file/import/parameter or vague component nodes.

For a justified behavioral target in a file that is not a Wiki entity, copy
the exact id from the graph JSONL into frontmatter. Write the node id only; MEX records the fingerprint and body hash
from the graph when the migration is captured, and rejects an id the graph does
not hold. Never copy, type, or invent a fingerprint:

grounds_to:
  - node: "<exact graph node id>"

Wiki entity files are protected. If a file already has a mex: map with an id,
or a <!-- mex:entity --> block, skip it: leave that entity's metadata, ids,
hashes, flags, mex.grounds_to, block grounds_to, and inline anchors untouched.
Do not add fingerprints or body hashes to those entries, and do not move root
entries under mex.grounds_to. Automatic capture verifies protected entity
groundings and leaves their bytes as written; it does not fill node-only
mex.grounds_to. If a protected entity link is missing, moved, or unverifiable,
flag it by file plus entity id for review.

Ordinary files without Wiki entity metadata still use the node-id-only
grounds_to and mex:// rules above. Capture still records fingerprints and
body hashes for those non-entity entries. Keep one grounds_to per ordinary
file.

When existing prose already names a load-bearing function, method, or class,
wrap only that existing visible mention, preserving its text:
[\`symbolName()\`](mex://<exact-node-id>)

The asymmetry is mandatory: a mex:// URI is exactly mex://<nodeId> and never
contains a fingerprint.

Make the migration idempotent. Before adding anything, inspect existing
grounds_to entries and mex:// anchors. Merge by node id and leave an existing
entry's fingerprint and bodyHash untouched; do not duplicate an entry or wrap a
mention that is already anchored. A second
run must leave the file byte-identical when the existing pointers are current.

Before finishing, re-read every changed file and verify:
- all original prose and visible symbol text is preserved;
- every grounds_to node and every mex:// id came from graph output;
- no node id is duplicated and no anchor is nested or duplicated.

If .mex/graph.db or trustworthy graph facts are unavailable, stop and report it.
Never invent node ids. Report which files gained grounding and
which broad files were intentionally left sparse or ungrounded.`;
}

/** Run or print the migration prompt. All grounding judgments remain agent-authored. */
export async function runGraphGround(
  config: MexConfig,
  options: GroundMigrationOptions = {},
  deps: GroundMigrationDeps = {},
): Promise<"ran" | "prompted"> {
  if (!existsSync(currentGraphPath(config.projectRoot))) {
    throw new Error("Code graph unavailable. Run `mex graph` before `mex graph ground`.");
  }
  const prompt = buildGroundMigrationPrompt();
  const write = deps.write ?? console.log;
  if (options.dryRun) {
    write(prompt);
    return "prompted";
  }

  const runAgent = deps.runAgent ?? configuredAgent(config);
  if (runAgent && runAgent(prompt, config.projectRoot)) {
    const result = await captureGroundingBaselines(config, {
      documentReader: deps.documentReader,
      warn: (message) => write(`Warning: ${message}`),
    });
    if (result.captured > 0) write(`Captured ${result.captured} grounding baseline(s).`);
    else write("Warning: no grounding baselines were captured; verify the migration authored grounding.");
    return "ran";
  }

  write("No configured AI CLI is available. Paste this prompt into your agent:\n");
  write(prompt);
  const confirmAuthored = deps.confirmAuthored ?? confirmManualMigration;
  if (await confirmAuthored()) {
    const result = await captureGroundingBaselines(config, {
      documentReader: deps.documentReader,
      warn: (message) => write(`Warning: ${message}`),
    });
    if (result.captured > 0) write(`Captured ${result.captured} grounding baseline(s).`);
    else write("Warning: no grounding baselines were captured; verify the migration authored grounding.");
    return "ran";
  }
  return "prompted";
}

async function confirmManualMigration(): Promise<boolean> {
  if (!stdin.isTTY) return false;
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await rl.question(
      "\nAfter the agent finishes retro-grounding, capture baselines now? [y/N] ",
    )).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

function configuredAgent(config: MexConfig): GroundMigrationDeps["runAgent"] {
  const tool = config.aiTools.find((candidate) => {
    const cli = AI_TOOLS[candidate].cli;
    return cli !== null && isCliAvailable(cli);
  });
  return tool ? (prompt, cwd) => runToolInteractive(tool, prompt, cwd) : undefined;
}
