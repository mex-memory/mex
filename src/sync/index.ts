import chalk from "chalk";
import crossSpawn from "cross-spawn";
import { recordInteractiveLaunch } from "../record/usage.js";
import { createInterface } from "node:readline";
import type { MexConfig, SyncTarget, DriftIssue, AiTool } from "../types.js";
import { AI_TOOLS } from "../types.js";
import { runDriftCheck } from "../drift/index.js";
import { isCliAvailable } from "../cli-tools.js";
import { buildSyncBrief, buildCombinedBrief, flaggedWikiEntities, type FlaggedEntity } from "./brief-builder.js";
import { findScaffoldFiles } from "../drift/index.js";
import { captureGroundingBaselines, groundingReviewNodeIds, loadGroundingRuntime, persistMovedGroundings, previewGroundingBaseline, type MovedByNeighborsNotice } from "../graph/runtime.js";
import { wikiGroundingDocumentReader } from "../wiki/grounding/document-reader.js";
import { movedByNeighborsMessage } from "../drift/checkers/grounding.js";
import { writeGroundings } from "../markdown.js";
import { buildAgentCommand } from "../agent-command.js";
import { createAgentPromptSession } from "../agent-prompt.js";

const INTERACTIVE_AI_TIMEOUT_MS = 15 * 60_000;

function askUser(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

export function runToolInteractive(
  tool: AiTool,
  brief: string,
  cwd: string,
): boolean {
  if (AI_TOOLS[tool].cli === null) return false;
  // Long sync briefs exceed Windows .cmd limits even when correctly escaped.
  // Reuse setup's private file transport; keep small existing invocations intact.
  const session = Buffer.byteLength(brief, "utf8") > 1_024 ? createAgentPromptSession(brief, cwd) : null;
  const invocation = buildAgentCommand(tool, session?.instruction ?? brief)!;
  // cross-spawn resolves Windows `.cmd`/`.bat` wrappers (npm installs `claude`
  // as `claude.cmd`) and escapes args correctly — plain spawnSync throws ENOENT
  // on Windows, and `shell: true` mangles the multi-line prompt (issue #85).
  try {
    const result = crossSpawn.sync(invocation.command, invocation.args, {
      cwd,
      stdio: "inherit",
      timeout: INTERACTIVE_AI_TIMEOUT_MS,
    });
    // A spawn failure (ENOENT, etc.) must not be mistaken for success.
    if (result.error) return false;
    return result.status === 0;
  } finally {
    recordInteractiveLaunch({ agent: tool, purpose: "sync.interactive", projectPath: cwd });
    session?.cleanup();
  }
}

/** Pick which AI tool to use for interactive sync */
export async function pickSyncTool(configuredTools: AiTool[]): Promise<AiTool | null> {
  // Filter to tools that have a CLI and are installed
  let available = configuredTools.filter((t) => {
    const meta = AI_TOOLS[t];
    return meta.cli && isCliAvailable(meta.cli);
  });

  // If no configured tools matched, scan for any installed CLI and ask user
  if (available.length === 0) {
    const detected = (Object.keys(AI_TOOLS) as AiTool[]).filter((t) => {
      const meta = AI_TOOLS[t];
      return meta.cli && isCliAvailable(meta.cli);
    });

    if (detected.length === 0) return null;

    console.log(chalk.yellow("\nNo AI tool configured — but found installed CLI(s):"));
    console.log();
    detected.forEach((t, i) => {
      console.log(`  ${i + 1}) ${AI_TOOLS[t].name}`);
    });
    console.log();

    const choice = await askUser(`Which one should we use? [1-${detected.length}] (default: 1): `);
    const idx = parseInt(choice || "1", 10) - 1;
    return detected[idx] ?? detected[0];
  }

  if (available.length === 1) return available[0];

  // Multiple CLI tools available — ask user
  console.log(chalk.bold("\nWhich tool should fix these?"));
  console.log();
  available.forEach((t, i) => {
    console.log(`  ${i + 1}) ${AI_TOOLS[t].name}`);
  });
  console.log();

  const choice = await askUser(`Choice [1-${available.length}] (default: 1): `);
  const idx = parseInt(choice || "1", 10) - 1;
  return available[idx] ?? available[0];
}

type SyncMode = "interactive" | "prompts";

/** Internal seams for exercising a complete sync without launching an agent or terminal. */
interface SyncDependencies {
  ask?: (question: string) => Promise<string>;
  runAgent?: typeof runToolInteractive;
  reviewGrounding?: boolean;
}

/** Findings `sync` reports but never hands to an AI session. */
const SYNC_NOTICE_CODES: ReadonlySet<DriftIssue["code"]> = new Set([
  "GROUNDING_MOVED_BY_NEIGHBORS",
  "GROUNDING_COMMENT_DRIFT",
  "GROUNDING_MOVED",
  "GROUNDING_NEARBY_DRIFT",
]);

/** Protected mixed-shape findings stay visible and never become an agent repair. */
function isProtectedMixedShape(issue: DriftIssue): boolean {
  return issue.code === "GROUNDING_MIXED_SHAPE" && issue.entity !== undefined;
}

/** Run targeted sync: detect → brief → AI → verify → ask → loop */
export async function runSync(
  config: MexConfig,
  opts: { dryRun?: boolean; includeWarnings?: boolean },
  dependencies: SyncDependencies = {},
): Promise<void> {
  const ask = dependencies.ask ?? askUser;
  let cycle = 0;
  let mode: SyncMode | null = null;
  let activeTool: AiTool | null = null;

  while (true) {
    cycle++;

    // Step 1: Run drift check
    if (cycle === 1) {
      console.log(chalk.bold("Running drift check..."));
    } else {
      console.log(chalk.bold("\nRe-checking for remaining drift..."));
    }

    const scaffoldFiles = findScaffoldFiles(config.projectRoot, config.scaffoldRoot);
    if (!opts.dryRun) {
      const repairRuntime = await loadGroundingRuntime(config).catch(() => null);
      if (repairRuntime) {
        const notices: MovedByNeighborsNotice[] = [];
        try {
          persistMovedGroundings(config, scaffoldFiles, repairRuntime, notices, wikiGroundingDocumentReader);
        } catch {
          // Drift check owns the user-facing degradation warning; sync continues.
        } finally {
          // Always release the SQLite handle, even if persistence threw.
          repairRuntime.close();
        }
        // Rewritten already, so the drift check below cannot see these (#229).
        for (const notice of notices) {
          console.log(chalk.blue(`ℹ GROUNDING_MOVED_BY_NEIGHBORS ${notice.file}: ${
            movedByNeighborsMessage(notice.oldId, notice.newId, notice.anchor)}`));
        }
      }
    }
    const report = await runDriftCheck(config);
    // Notices, not repairs. A completed rebind (#229) has nothing left to do.
    // A body that changed only in comments (#236) needs a review of the new
    // body, not an AI session over prose that still describes the code.
    const commentOnly = report.issues.filter((i) => i.code === "GROUNDING_COMMENT_DRIFT");
    // persistMovedGroundings rewrites ordinary moves. Wiki entity metadata is
    // left as written, so a remaining GROUNDING_MOVED is still outstanding.
    const outstandingMoves = report.issues.filter((i) => i.code === "GROUNDING_MOVED");
    reportOutstandingMoves(outstandingMoves);
    const mixedShapeReviews = report.issues.filter(isProtectedMixedShape);
    reportProtectedMixedShape(mixedShapeReviews);
    // A move and a change away from the fact are notices too: the link's
    // verdict is not `changed`, so nothing in the prose is in question.
    const issues = report.issues.filter((i) => !SYNC_NOTICE_CODES.has(i.code));

    if (issues.length === 0) {
      if (outstandingMoves.length > 0) {
        console.log(chalk.yellow("Grounding moves remain. Wiki entity metadata was left unchanged."));
        if (commentOnly.length > 0) {
          await offerCommentOnlyReview(config, commentOnly, opts.dryRun === true, dependencies, ask);
        }
        return;
      }
      if (commentOnly.length === 0) {
        console.log(chalk.green("✓ No drift detected. Everything is in sync."));
      } else {
        await offerCommentOnlyReview(config, commentOnly, opts.dryRun === true, dependencies, ask);
      }
      return;
    }

    console.log(
      chalk.yellow(
        `Found ${issues.length} issues (score: ${report.score}/100)`
      )
    );

    // Step 2: Group issues by file
    const relevantIssues = opts.includeWarnings
      ? issues
      : issues.filter((i) => {
          // Every grounding outcome is a repair path, including warning-only
          // inline GONE anchors; do not require --warnings to maintain pointers.
          if (i.code.startsWith("GROUNDING_")) return true;
          const fileHasError = issues.some(
            (other) => other.file === i.file && other.severity === "error"
          );
          return fileHasError;
        });

    if (relevantIssues.length === 0) {
      console.log(
        chalk.green(
          "No errors found. Only warnings remain (use --warnings to include them)."
        )
      );
      return;
    }

    const grouped = groupIntoTargets(relevantIssues);
    // A file whose only remaining finding is a protected mixed-shape split is
    // a person review. Do not launch or retry an agent to consolidate it.
    const targets = grouped.filter((target) =>
      target.issues.some((issue) => !isProtectedMixedShape(issue)));

    if (targets.length === 0) {
      console.log(chalk.yellow("Split grounding stores remain. Review them by file and entity id. Wiki entity metadata was left unchanged."));
      return;
    }

    console.log(
      chalk.bold(`\n${targets.length} file(s) need attention:\n`)
    );

    for (const target of targets) {
      const errors = target.issues.filter(
        (i) => i.severity === "error"
      ).length;
      const warnings = target.issues.filter(
        (i) => i.severity === "warning"
      ).length;
      console.log(
        `  ${target.file} — ${errors} errors, ${warnings} warnings`
      );
    }

    // Dry run — show combined prompt and exit
    if (opts.dryRun) {
      console.log(
        chalk.dim("\n--dry-run: showing prompt without executing\n")
      );
      const brief = await buildGroundingAwareBrief(targets, config);
      console.log(brief);
      console.log();
      return;
    }

    // Ask user for mode (only on first cycle)
    if (mode === null) {
      // Determine if any configured tool has a usable CLI
      const syncTool = await pickSyncTool(config.aiTools);
      const toolName = syncTool ? AI_TOOLS[syncTool].name : null;

      console.log(chalk.bold("\nHow should we fix these?"));
      console.log();
      if (toolName) {
        console.log(`  1) Interactive — ${toolName} fixes with you watching (default)`);
      } else {
        console.log("  1) Interactive — AI fixes with you watching (default)");
      }
      console.log("  2) Show prompts — I'll paste manually");
      console.log("  3) Exit");
      console.log();

      const choice = await ask("Choice [1-3] (default: 1): ");
      const picked = choice || "1";

      switch (picked) {
        case "1":
          if (!syncTool) {
            console.log(chalk.yellow("No supported AI CLI detected. Falling back to prompts mode."));
            console.log(chalk.dim("Supported CLIs: claude, opencode, codex"));
            console.log();
            mode = "prompts";
          } else {
            activeTool = syncTool;
            mode = "interactive";
          }
          break;
        case "2":
          mode = "prompts";
          break;
        case "3":
          console.log(chalk.dim("Exiting. Run mex sync --deep again anytime."));
          return;
        default:
          console.log(chalk.dim("Exiting."));
          return;
      }
    }

    // Show prompts mode — print combined prompt and exit
    if (mode === "prompts") {
      const brief = await buildGroundingAwareBrief(targets, config);
      console.log(brief);
      console.log();
      return;
    }

    // Step 3: Fix all files in one interactive session
    console.log();
    const toolLabel = activeTool ? AI_TOOLS[activeTool].name : "AI";
    console.log(chalk.bold(`\nSending all ${targets.length} file(s) to ${toolLabel} in one session...\n`));

    const brief = await buildGroundingAwareBrief(targets, config);
    const ok = (dependencies.runAgent ?? runToolInteractive)(activeTool!, brief, config.projectRoot);

    if (!ok) {
      console.log(chalk.red(`  ✗ ${toolLabel} session failed`));
    } else {
      try {
        // Completion authorizes verification and initial capture, never renewal
        // of accepted knowledge. Literal-only edits can keep the same fingerprint.
        await captureGroundingBaselines(config, { documentReader: wikiGroundingDocumentReader });
        if (dependencies.reviewGrounding ?? (process.stdin.isTTY && process.stdout.isTTY)) {
          await reviewGroundingBaselines(config, targets, ask);
        }
      } catch {
        console.log(chalk.yellow("Grounding review could not finish. Existing baselines are preserved for entries that were not accepted."));
      }
    }

    const reviewed = flaggedWikiEntities(targets);
    // Step 4: Verify
    const postReport = await runDriftCheck(config);
    reportStillFlagged(reviewed, postReport.issues, ok);
    const scoreDelta = postReport.score - report.score;
    const deltaStr =
      scoreDelta > 0
        ? chalk.green(`+${scoreDelta}`)
        : scoreDelta === 0
          ? chalk.yellow("+0")
          : chalk.red(`${scoreDelta}`);

    console.log(
      chalk.bold(
        `\nDrift score: ${report.score} → ${postReport.score}/100 (${deltaStr})`
      )
    );

    // Step 5: Check if we should continue
    const remainingErrors = postReport.issues.filter(
      (i) => i.severity === "error"
    ).length;
    const remainingWarnings = postReport.issues.filter(
      (i) => i.severity === "warning"
    ).length;

    const remainingMoves = postReport.issues.filter((i) => i.code === "GROUNDING_MOVED");
    if (remainingMoves.length > 0) reportOutstandingMoves(remainingMoves);
    const remainingMixedShape = postReport.issues.filter(isProtectedMixedShape);
    if (remainingMixedShape.length > 0) reportProtectedMixedShape(remainingMixedShape);

    if (remainingErrors === 0 && !opts.includeWarnings) {
      if (remainingMoves.length > 0) {
        console.log(chalk.yellow("Grounding moves remain. Wiki entity metadata was left unchanged."));
      } else if (remainingMixedShape.length > 0) {
        console.log(chalk.yellow("Split grounding stores remain. Review them by file and entity id. Wiki entity metadata was left unchanged."));
      } else if (remainingWarnings > 0) {
        console.log(
          chalk.dim(
            `${remainingWarnings} warning(s) remain (use --warnings to include them).`
          )
        );
      } else if (!ok || reviewed.length > 0) {
        console.log(chalk.yellow("Drift check found no remaining issues. That is not semantic approval of the reviewed claims."));
      } else {
        console.log(chalk.green("✓ All issues resolved."));
      }
      return;
    }

    if (postReport.score === 100) {
      if (remainingMoves.length > 0) {
        console.log(chalk.yellow("Grounding moves remain. Wiki entity metadata was left unchanged."));
      } else if (remainingMixedShape.length > 0) {
        console.log(chalk.yellow("Split grounding stores remain. Review them by file and entity id. Wiki entity metadata was left unchanged."));
      } else if (!ok || reviewed.length > 0) {
        console.log(chalk.yellow("Drift check found no remaining issues. That is not semantic approval of the reviewed claims."));
      } else {
        console.log(chalk.green("✓ Perfect score. All issues resolved."));
      }
      return;
    }

    // Wiki entity GONE/warnings stay on human review. Do not start another
    // agent cycle for those leftovers, including after a failed session.
    if (actionableSyncIssues(postReport.issues, opts.includeWarnings === true).length === 0) {
      return;
    }

    // Ask user whether to continue
    const remaining = opts.includeWarnings
      ? remainingErrors + remainingWarnings
      : remainingErrors;

    const answer = await ask(
      `\n${remaining} issue(s) remain. Run another cycle? [Y/n] `
    );

    if (answer.toLowerCase() === "n") {
      console.log(chalk.dim("Stopped. Run mex sync --deep again anytime."));
      return;
    }
  }
}

/**
 * Name every reviewed Wiki entity after the agent session. A vanished flag,
 * a failed or successful agent, an unavailable graph, or missing metadata is
 * not semantic clearance.
 */
function reportStillFlagged(reviewed: readonly FlaggedEntity[], issues: readonly DriftIssue[], agentOk: boolean): void {
  if (reviewed.length === 0) return;
  if (!agentOk) {
    console.log(chalk.yellow("Wiki entity review did not complete because the agent session failed. A failed session is not semantic approval."));
  }
  const still = new Map<string, string[]>();
  for (const issue of issues) {
    if (issue.entity === undefined || SYNC_NOTICE_CODES.has(issue.code) || !issue.code.startsWith("GROUNDING_")) continue;
    const key = `${issue.file}\0${issue.entity.id}`;
    still.set(key, [...(still.get(key) ?? []), issue.verdict ?? issue.code]);
  }
  console.log(chalk.dim("Wiki entity review requires a person. Agent success, a vanished flag, an unavailable graph, or missing metadata is not semantic approval."));
  for (const entity of reviewed) {
    const verdicts = still.get(`${entity.file}\0${entity.id}`);
    if (verdicts) {
      console.log(chalk.yellow(`  still flagged, not cleared: ${entity.file} ${entity.id} "${entity.title}" — ${verdicts.join(", ")}`));
    } else {
      console.log(chalk.yellow(`  not confirmed, still needs manual review: ${entity.file} ${entity.id} "${entity.title}"`));
    }
  }
}

function isWikiEntityReviewIssue(issue: DriftIssue): boolean {
  return issue.entity !== undefined && issue.code.startsWith("GROUNDING_");
}

/** Print a move that sync did not rewrite, with file and entity id when known. */
function reportOutstandingMoves(issues: readonly DriftIssue[]): void {
  for (const issue of issues) {
    const entity = issue.entity === undefined ? "" : ` ${issue.entity.id}`;
    console.log(chalk.blue(`ℹ GROUNDING_MOVED ${issue.file}${entity}: ${issue.message}`));
  }
}

/** Print a protected mixed-shape split that sync will not consolidate. */
function reportProtectedMixedShape(issues: readonly DriftIssue[]): void {
  for (const issue of issues) {
    const entity = issue.entity === undefined ? "" : ` ${issue.entity.id}`;
    console.log(chalk.blue(`ℹ GROUNDING_MIXED_SHAPE ${issue.file}${entity}: ${issue.message}`));
  }
}

/** Ordinary repairs `sync` may still hand to an agent after a review session. */
function actionableSyncIssues(issues: readonly DriftIssue[], includeWarnings: boolean): DriftIssue[] {
  const relevant = issues.filter((issue) =>
    !SYNC_NOTICE_CODES.has(issue.code) && !isWikiEntityReviewIssue(issue) && !isProtectedMixedShape(issue));
  if (includeWarnings) return relevant;
  return relevant.filter((issue) => {
    if (issue.code.startsWith("GROUNDING_")) return true;
    return relevant.some((other) => other.file === issue.file && other.severity === "error");
  });
}

/**
 * When the only findings are bodies that changed in comments alone (#236),
 * offer the grounding review directly. Accepting stays an explicit, per-entry
 * decision against the shown old and new code; nothing is renewed silently,
 * and no AI session is started for prose that still describes the code.
 */
async function offerCommentOnlyReview(
  config: MexConfig,
  notices: readonly DriftIssue[],
  dryRun: boolean,
  dependencies: SyncDependencies,
  ask: (question: string) => Promise<string>,
): Promise<void> {
  const count = notices.length;
  console.log(chalk.blue(
    `ℹ ${count} grounded node${count === 1 ? "" : "s"} changed only in comments; the code ${count === 1 ? "it describes is" : "they describe is"} unchanged.`,
  ));
  const interactive = dependencies.reviewGrounding ?? (process.stdin.isTTY && process.stdout.isTTY);
  if (dryRun || !interactive) {
    console.log(chalk.dim("Run `mex sync --deep` in a terminal to review and accept the new bodies."));
    return;
  }
  const answer = (await ask("Review and accept them now? [y/N] ")).trim().toLowerCase();
  if (answer !== "y" && answer !== "yes") {
    console.log(chalk.dim("Left as notices. They do not affect the drift score."));
    return;
  }
  await reviewGroundingBaselines(config, groupIntoTargets([...notices]), ask);
}

/** Review one exact entry at a time; no graph lease is held while waiting for input. */
export async function reviewGroundingBaselines(
  config: MexConfig,
  targets: readonly SyncTarget[],
  ask: (question: string) => Promise<string> = askUser,
  write: (message: string) => void = console.log,
): Promise<void> {
  let inspected = 0;
  for (const target of targets) {
    if (!target.issues.some((issue) => issue.code.startsWith("GROUNDING_"))) continue;
    const nodeIds = groundingReviewNodeIds(config, target.file);
    if (nodeIds === null) {
      write(`Grounding review for ${target.file} exceeds the inline review limit; its baseline is preserved.`);
      continue;
    }
    for (const nodeId of nodeIds) {
      if (++inspected > 64) {
        write("The grounding review limit was reached; remaining baselines are preserved.");
        return;
      }
      const runtime = await loadGroundingRuntime(config);
      if (!runtime) return;
      let review;
      try {
        review = previewGroundingBaseline(config, target.file, nodeId, runtime);
      } finally {
        runtime.close();
      }
      if (!review) continue;
      write(`\nGrounding review: ${target.file}\nNode: ${nodeId}`);
      // Keep authored metadata/prose visible, but hide serialized grounding
      // fingerprints. The acceptance still binds the original complete bytes.
      write(`\nCurrent document (grounding metadata hidden):\n${writeGroundings(review.content, [])}`);
      write(`\nPreviously accepted code:\n${review.oldBody ?? "Unavailable in this checkout; inspect the prior revision before accepting."}`);
      write(`\nCurrent code:\n${review.newBody}`);
      write("Accepting records that this claim was reviewed against the current code. Commit and push to share it.");
      const answer = (await ask("Accept this grounding after reviewing the claim and current code? [y/N] ")).trim().toLowerCase();
      if (answer !== "y" && answer !== "yes") continue;
      const result = await captureGroundingBaselines(config, {
        acceptedGroundings: [review.acceptance],
        documentReader: wikiGroundingDocumentReader,
        warn: write,
      });
      write(result.captured === 1
        ? "Accepted this grounding in the working tree."
        : "Grounding was not accepted; its document or code changed. Review it again.");
    }
  }
}

async function buildGroundingAwareBrief(targets: SyncTarget[], config: MexConfig): Promise<string> {
  try {
    const runtime = await loadGroundingRuntime(config);
    if (!runtime) return buildCombinedBrief(targets, config.projectRoot);
    try {
      return await buildCombinedBrief(targets, config.projectRoot, { config, runtime });
    } finally {
      runtime.close();
    }
  } catch {
    return buildCombinedBrief(targets, config.projectRoot);
  }
}

function groupIntoTargets(issues: DriftIssue[]): SyncTarget[] {
  const byFile = new Map<string, DriftIssue[]>();
  for (const issue of issues) {
    if (!byFile.has(issue.file)) byFile.set(issue.file, []);
    byFile.get(issue.file)!.push(issue);
  }

  return Array.from(byFile.entries()).map(([file, issues]) => ({
    file,
    issues,
    gitDiff: null,
  }));
}
