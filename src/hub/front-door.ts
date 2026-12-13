import { OPEN_MEX_COMMAND, type MachineRepoSetup } from "@mex/hub-contracts/machine";
import { homedir, hostname, platform as osPlatform } from "node:os";
import { openHooksReadOnly, openRecordReadOnly } from "../record/index.js";
import { recordLocation, type LocationOptions } from "../record/location.js";
import { absolutePath, realPath } from "../record/project.js";
import { detectCaller, type Caller, type CallerInput } from "../repo-start/caller.js";
import { refusedReason } from "../repo-start/place.js";
import { REPO_SETUP } from "../repo-start/setup-job-state.js";
import type { BrowserLaunch } from "./browser.js";
import type { MachineHubLaunch } from "./machine/command.js";
import { readStore } from "./machine/read.js";
import { readRepoSetup } from "./machine/setup-snapshot.js";

export interface FrontDoor {
  caller: Caller;
  connection: "local" | "headless" | "ssh" | "forwarded";
  wsl: boolean;
  sshTarget: string;
}

export function frontDoor(input: CallerInput & { platform?: NodeJS.Platform } = {}): FrontDoor {
  const env = input.env ?? process.env;
  // The browser launcher reads the same os.platform(), so a decision here matches the launch.
  const platform = input.platform ?? osPlatform();
  const caller = detectCaller(input);
  const ssh = Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT);
  const forwarded = env.CODESPACES === "true" || !!env.VSCODE_REMOTE_NAME || !!env.VSCODE_REMOTE_CONTAINERS_SESSION
    || (ssh && env.TERM_PROGRAM === "vscode");
  const wsl = platform === "linux" && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);
  const display = platform !== "linux" || wsl || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  const host = env.HOSTNAME || env.COMPUTERNAME || (ssh && input.env === undefined ? hostname() : undefined);
  const user = env.USER || env.LOGNAME || env.USERNAME;
  const validHost = host && /^[a-z\d][a-z\d.-]*$/iu.test(host);
  const validUser = user && /^[a-z\d_][\w.-]*$/iu.test(user);
  return {
    caller, wsl, sshTarget: validHost ? (validUser ? `${user}@${host}` : host) : "<server>",
    connection: forwarded ? "forwarded" : ssh ? "ssh" : display ? "local" : "headless",
  };
}

export function remoteConnection(door: FrontDoor): boolean {
  return door.connection === "ssh" || door.connection === "forwarded";
}

type SetupStatus = Pick<MachineRepoSetup, "missingCheckout" | "offerRevision" | "learnDeeper" | "questions" | "steps">;

export function landingPath(input: {
  cwd: string;
  canSetUpHere: boolean;
  hasRepos: boolean;
  repo?: { id: string; setup: SetupStatus | null };
}): string {
  if (!input.canSetUpHere || !input.hasRepos) return "/";
  if (!input.repo) return "/#" + new URLSearchParams({ folder: input.cwd });
  const { id, setup } = input.repo;
  // Same conditions as setupUnfinished in the dashboard's HubShell.
  const unfinished = setup === null || !setup.missingCheckout && (
    !!setup.offerRevision || setup.learnDeeper?.state === "offered"
    || setup.questions.some(({ outcome }) => !outcome)
    || setup.steps.some(({ state }) => state !== "done" && state !== "done with gaps")
  );
  return `/repos/${encodeURIComponent(id)}${unfinished ? "/setup" : ""}`;
}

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

export function outsideSandboxLine(): string {
  return `Run \`${OPEN_MEX_COMMAND}\` in a terminal outside the sandbox.`;
}

/** Printed when nothing is serving the dashboard and no terminal is here to serve it. */
export function dashboardNotRunningLine(): string {
  return `The MEX dashboard isn’t running. Run \`${OPEN_MEX_COMMAND}\` in a terminal to open it.`;
}

export function launchPermissionMessage(error: unknown): string | undefined {
  const failure = (error instanceof Error && error.cause instanceof Error ? error.cause : error) ?? {};
  const { code, errcode, syscall, permission } = failure as NodeJS.ErrnoException & { errcode?: number; permission?: string };
  if (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "ERR_ACCESS_DENIED"
    || (errcode !== undefined && (errcode & 0xff) === 8)) {
    return syscall === "listen" || syscall === "spawn" || permission === "ChildProcess"
      ? "MEX couldn’t start the dashboard here."
      : "MEX couldn’t write to its home folder here.";
  }
}

const TERMINAL_PREFERENCE = "Prefer the terminal? mex setup --terminal";

export function frontDoorLines(
  launch: MachineHubLaunch, door: FrontDoor, link: string,
  options: { browser?: BrowserLaunch; terminalSetup?: boolean; backgroundFailed?: boolean } = {},
): string[] {
  const { origin, port, portMove, replacement, mode, home, terminal } = launch;
  const address = `${origin}/`;
  const tunnel = `ssh -L ${port}:127.0.0.1:${port} ${door.sshTarget}`;
  if (door.caller === "agent" && remoteConnection(door)) return [tunnel, link];

  const lines: string[] = [];
  if (portMove) {
    const reason = {
      "other-program": "is in use by another program",
      "other-home": "belongs to another MEX home",
      "previous-version": "is still serving an older version of MEX",
      "unavailable": "cannot be opened on this machine",
    }[portMove.reason];
    lines.push(`MEX moved to :${port} because :${portMove.from} ${reason}.`);
  }
  if (replacement === "stopped" && mode === "background") lines.push("Restarted the MEX background process (the old one stopped responding)");
  if (options.backgroundFailed) lines.push("MEX couldn’t start its background process here.", outsideSandboxLine());

  if (options.terminalSetup) {
    lines.push(`See everything in your dashboard  ${address}`, link, "or just type mex");
    // An agent that asked for terminal setup left the person without the page: say how to open it.
    if (door.caller === "agent") lines.push("MEX was set up in the terminal, so nothing was opened for the person.", "To open MEX in their browser, run: mex");
  } else if (door.caller === "script") {
    lines.push(`MEX: ${address}`, "Sign in on this browser with this link (it works once, for 5 minutes):", link);
  } else if (options.browser === "opened" && door.caller === "agent") {
    lines.push(
      `● Opened MEX setup in the person's browser: ${address}`,
      "  They choose repos and confirm anything paid there themselves.",
      "  Tell them the page is open. Nothing else to do; don't click for them.",
    );
  } else if (options.browser === "opened") {
    lines.push("● MEX opened in your browser", `  ${address}`, `  Didn't open? ${link}`, `  ${TERMINAL_PREFERENCE}`);
  } else if (door.connection === "ssh") {
    lines.push(
      "● MEX is ready, but this is a remote machine, so it can't open your browser.",
      "  On your own computer, run:",
      `    ${tunnel}`,
      "  Then open this link there:",
      `    ${link}`,
      "  Using VS Code Remote? It forwards the link for you; just click it.",
    );
  } else {
    if (options.browser === "failed") lines.push("MEX couldn’t open a browser here.", outsideSandboxLine());
    lines.push(`MEX is ready at ${address}`, link, TERMINAL_PREFERENCE);
  }
  if (!home.isDefault) lines.push(`MEX home: ${home.path}`);
  if (terminal) lines.push("Running from this terminal. Closing it stops MEX’s page. Press Ctrl+C to stop.");
  return lines;
}
