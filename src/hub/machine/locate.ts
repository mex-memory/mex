import { MachineLocateRequestSchema, MachineLocateSchema, type MachineLocate } from "@mex/hub-contracts/machine";
import { existsSync } from "node:fs";
import { projectIdentity, type RecordWriter } from "../../record/index.js";
import { setupPlace } from "../../repo-start/setup-path.js";
import { HubRequestError } from "./security.js";
import { startSetupRuns } from "./setup-runs.js";

const locateProblem = (status: number, title: string, detail: string) => new HubRequestError(status, "INVALID_REQUEST", title, detail);

/**
 * C4: a repo's folder was moved. The person pastes where it is now; MEX checks
 * it is the same repo, sets the new folder up (it has its own indexes) and
 * forgets the old path. Folders without Git have no identity to check, so
 * they are added again instead.
 */
export function locateCheckout(writer: RecordWriter, repoId: string, body: unknown, env: NodeJS.ProcessEnv): MachineLocate {
  const parsed = MachineLocateRequestSchema.safeParse(body);
  if (!parsed.success) throw locateProblem(400, "Invalid folder", "Enter the full path of the folder where the repo is now.");
  const { requestId, from, path } = parsed.data;
  const old = writer.db.prepare("SELECT path FROM checkouts WHERE project_id=? AND path=?").get(repoId, from);
  if (!old) throw locateProblem(404, "Folder already updated", "Reload the page to see this repo’s folders.");
  if (existsSync(from)) throw locateProblem(409, "The folder is back", "MEX can see this folder again. Reload the page.");
  const place = setupPlace(path, false);
  if (typeof place === "string") throw locateProblem(400, "Can’t use this folder", place);
  const project = writer.project(repoId);
  if (place.kind !== "git" || project?.kind !== "git") {
    throw locateProblem(409, "Can’t match this folder", "Without Git, MEX can’t tell that it’s the same repo. Remove the repo, then add the new folder.");
  }
  if (projectIdentity(place.root).id !== repoId) {
    throw locateProblem(409, "A different repo", "That folder holds a different repo. Use Add repo to set it up.");
  }
  const started = startSetupRuns(writer, { requestId, repos: [{ path: place.root }] }, env).repos[0]!;
  if (started.outcome === "refused") throw locateProblem(409, "Can’t use this folder", started.reason ?? "Try again.");
  writer.db.prepare("DELETE FROM checkouts WHERE project_id=? AND path=?").run(repoId, from);
  writer.writeHookCheckouts();
  return MachineLocateSchema.parse({ path: place.root, outcome: started.outcome, ...(started.runId ? { runId: started.runId } : {}) });
}
