import { MachineAgentSessionPauseRequestSchema, type MachineAgentSession } from "@mex/hub-contracts/machine";
import { setSessionPause } from "../../knowledge/what.js";
import { recordLocation, type LocationOptions } from "../../record/location.js";
import { activityUnavailable, agentSession, invalidActivity } from "./sessions.js";
import { HubRequestError } from "./security.js";

export async function pauseAgentSession(
  location: LocationOptions, id: string, body: unknown, now: () => number, env = process.env,
): Promise<MachineAgentSession> {
  const request = MachineAgentSessionPauseRequestSchema.safeParse(body);
  if (!request.success) throw invalidActivity();
  const get = () => agentSession(location, id, now(), undefined, env, false);
  const { checkout, detail: { session, pauseBlocked }, agent } = get();
  const blocked = (reason: string) => new HubRequestError(409, "INVALID_REQUEST", "MEX can’t change this session", reason);
  if (pauseBlocked) throw blocked(pauseBlocked);
  if (session.paused === request.data.paused) return session;

  let changed;
  try {
    changed = await setSessionPause(request.data.paused, { projectPath: checkout }, id, {
      home: recordLocation({ ...location, create: false }).home, project: session.repoId, agent,
      env: { ...process.env, ...env },
    });
  } catch { throw activityUnavailable(); }
  const { detail } = get();
  if (!changed.ok) throw detail.pauseBlocked ? blocked(detail.pauseBlocked) : activityUnavailable();
  return detail.session;
}
