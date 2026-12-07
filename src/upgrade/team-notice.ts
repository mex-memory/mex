/**
 * The person who merges an upgrade from 0.8 is the one who can tell the team.
 * After the branch merges, 0.8 is told to run commands it rejects.
 */
export const UPGRADE_TEAM_NOTICE = "Everyone working in this repo needs MEX 0.9 (`npm i -g mex-agent`) before this branch merges; on 0.8 their agents are told to use commands they don't have.";

/** Shown when this upgrade will commit a branch someone else can merge. A local-only change has no branch. */
export function upgradeTeamNotice(plan: { tracked: readonly unknown[]; upgraded: boolean }): string | null {
  return plan.tracked.length > 0 && !plan.upgraded ? UPGRADE_TEAM_NOTICE : null;
}
