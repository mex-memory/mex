import { openHooksReadOnly } from "../record/index.js";
import type { LocationOptions } from "../record/location.js";
import { checkoutKey } from "../record/project.js";
import { repoPath } from "./git.js";
import { emptyCensus, estimateHarvest, forecastCounts } from "./harvest/estimate.js";
import type { HarvestPlan } from "./harvest/types.js";
import { recentReservation } from "./recent-decisions.js";

/** Reviews are still being listed. Estimate only the known local work and
 * recent-decision pass. The job fills in the review inventory when it starts. */
export function deferredHarvest(scan: HarvestPlan, agent = scan.agent): HarvestPlan {
  const { revert, cause, adr, doc } = scan.inventory.local;
  const local = estimateHarvest(forecastCounts({ merged: 0, revert: revert.length, cause: cause.length,
    adr: adr.length, doc: doc.length }), agent);
  const recent = recentReservation(agent);
  return { ...scan, agent, census: emptyCensus(), estimate: local.total + recent.estimate,
    ceiling: local.ceiling + recent.ceiling };
}

export function preferredFolders(project: string, checkout: string, location?: LocationOptions): string[] {
  const hooks = openHooksReadOnly(location);
  try {
    const touched = hooks?.all<{ path: string }>(`SELECT path FROM epoch_files WHERE project_id=? AND checkout=?
      GROUP BY path ORDER BY count(*) DESC,path LIMIT 24`, project, checkoutKey(checkout)) ?? [];
    const folders = touched.map(row => row.path.split("/").slice(0, -1).slice(0, 2).join("/")).filter(repoPath);
    return [...new Set(folders)].slice(0, 12);
  } catch { return []; }
  finally { hooks?.close(); }
}
