import type { MachineUninstallResult } from "@mex/hub-contracts/machine";
import { assertCompatibleInstallData, uninstallAgents } from "../../install/index.js";
import { assertPurgeLocation } from "../../install/purge-home.js";
import { requestJob } from "../../record/jobs.js";
import { recordLocation, type LocationOptions } from "../../record/location.js";
import { waitForRecordWriter } from "../../record/writer-wait.js";
import { retainedData } from "./machine-storage.js";
import { HubRequestError } from "./security.js";

export const PROGRAM_COMMAND = "npm uninstall -g mex-agent";
const DEEP_KINDS = ["learn-deeper", "learn-deeper-weekly"];
const DEEP_STOP_MS = 20_000;

export interface BrowserUninstallOptions {
  purge: boolean;
  typed?: string;
  sleep?: (ms: number) => Promise<void>;
  deepStopMs?: number;
  uninstall?: typeof uninstallAgents;
  /** The background process serves this page and holds the record open, so it deletes the data as it exits. */
  purgeOnExit?: boolean;
}

/**
 * Ask every deep analysis to stop through its job request, the same as Stop on its card,
 * and wait for it to let go. One that keeps running is stopped with the rest of MEX's work by uninstall.
 */
export async function stopDeepAnalysis(location: LocationOptions, sleep: (ms: number) => Promise<void>, waitMs: number): Promise<number> {
  const marks = DEEP_KINDS.map(() => "?").join(",");
  let asked = 0;
  {
    const writer = await waitForRecordWriter(location);
    try {
      const jobs = writer.db.prepare(`SELECT id,request FROM jobs WHERE kind IN (${marks}) AND state IN ('queued','waiting','running','paused') LIMIT 256`)
        .all(...DEEP_KINDS) as Array<{ id: string; request: string | null }>;
      for (const job of jobs) {
        if (job.request === "cancel") continue;
        try { requestJob(writer, job.id, "cancel"); asked++; } catch { /* It finished meanwhile. */ }
      }
    } finally { writer.close(); }
  }
  const deadline = performance.now() + waitMs;
  while (performance.now() < deadline) {
    const writer = await waitForRecordWriter(location);
    let running: number;
    try {
      running = Number((writer.db.prepare(`SELECT count(*) n FROM jobs WHERE kind IN (${marks}) AND state='running'`).get(...DEEP_KINDS) as { n: number }).n);
    } finally { writer.close(); }
    if (!running) break;
    await sleep(250);
  }
  return asked;
}

/** The browser's `mex uninstall` (and `--purge`): the same uninstall, after deep analysis stops. */
export async function runBrowserUninstall(location: LocationOptions, options: BrowserUninstallOptions): Promise<MachineUninstallResult> {
  if (options.purge && options.typed?.trim().toLowerCase() !== "delete") {
    throw new HubRequestError(400, "INVALID_VALUE", "Type delete to confirm", "Deleting all mex data can’t be undone, so type the word delete first.");
  }
  if (options.purge) assertPurgeLocation(location);
  assertCompatibleInstallData(location);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const record = recordLocation({ ...location, create: false });
  const data = await retainedData(record, new AbortController().signal);
  await stopDeepAnalysis(location, sleep, options.deepStopMs ?? DEEP_STOP_MS);
  const result = await (options.uninstall ?? uninstallAgents)({ ...location, purge: options.purge, purgeOnExit: options.purgeOnExit });
  if (result.conflicts.length) {
    const shown = result.conflicts.slice(0, 3).join(", ");
    throw new HubRequestError(409, "UNINSTALL_CONFLICT", "mex left some files as they were",
      `These were edited since mex changed them, so mex didn’t touch them: ${shown}${result.conflicts.length > 3 ? ` and ${result.conflicts.length - 3} more` : ""}. Run mex uninstall in a terminal to finish.`);
  }
  return { removed: true, purged: result.purged, dataPath: data.dataPath, dataSize: data.dataSize, programCommand: PROGRAM_COMMAND };
}
