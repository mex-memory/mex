import { homedir } from "node:os";
import { openHooksReadOnly, openRecordReadOnly } from "../record/index.js";
import { recordLocation, type LocationOptions } from "../record/location.js";
import { absolutePath, realPath } from "../record/project.js";
import { refusedReason } from "../repo-start/place.js";
import { REPO_SETUP } from "../repo-start/setup-job-state.js";
import { readStore } from "./machine/read.js";
import { readRepoSetup } from "./machine/setup-snapshot.js";
import { landingPath } from "./front-door.js";

export function canSetUpHere(canonical: string, env: NodeJS.ProcessEnv): boolean {
  const home = env[process.platform === "win32" ? "USERPROFILE" : "HOME"] || homedir();
  let canonicalHome: string;
  try { canonicalHome = realPath(home); } catch { canonicalHome = absolutePath(home); }
  return !refusedReason(absolutePath(canonical), canonicalHome);
}

export function readLanding(location: LocationOptions, cwd: string, env: NodeJS.ProcessEnv, firstAgentRepo?: string): { path: string; firstSetup: boolean } {
  const canonical = realPath(cwd);
  if (!canSetUpHere(canonical, env)) return { path: "/", firstSetup: true };
  return readStore(openRecordReadOnly, location, reader => {
    const checkout = reader?.checkout(canonical);
    // A browser run enters the queue before it registers a checkout.
    if (!checkout && reader?.get(`SELECT 1 FROM jobs WHERE kind=? AND json_extract(params,'$.path')=?
      AND state IN ('queued','running','waiting','paused','failed') LIMIT 1`, REPO_SETUP, canonical)) {
      return { path: "/setup/quick", firstSetup: false };
    }
    const hasRepos = !!checkout || !!reader?.get("SELECT 1 FROM projects LIMIT 1");
    const setup = checkout && checkout.project_id !== firstAgentRepo ? readStore(openHooksReadOnly, location, hooks => readRepoSetup(
      reader, hooks, recordLocation({ ...location, create: false }), checkout.project_id, Date.now(), env,
    )) : null;
    return {
      path: landingPath({ cwd: canonical, canSetUpHere: true, hasRepos, repo: checkout ? { id: checkout.project_id, setup } : undefined }),
      firstSetup: setup === null,
    };
  });
}
