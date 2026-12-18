import { openHooksReadOnly } from "../record/index.js";
import type { LocationOptions } from "../record/location.js";
import { checkoutKey } from "../record/project.js";
import { repoPath } from "./git.js";
import { DEFAULT_HARVEST_BUDGET, emptyCensus } from "./harvest/estimate.js";
import type { HarvestPlan } from "./harvest/types.js";
import { quoteCeiling } from "./plan.js";
import { recentReservation } from "./recent-decisions.js";

/** Reserve the same bounded review and recent-decision work on both entry points. */
export function deferredHarvest(scan: HarvestPlan): HarvestPlan {
  const recent = recentReservation(scan.agent);
  return { ...scan, census: emptyCensus(), estimate: DEFAULT_HARVEST_BUDGET + recent.estimate,
    ceiling: quoteCeiling(DEFAULT_HARVEST_BUDGET) + recent.ceiling };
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
