import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";

export interface BrowserLauncherDependencies {
  platform?: NodeJS.Platform;
  spawn?: typeof spawn;
}

/**
 * Best-effort browser launch for the local MEX dashboard.
 *
 * The URL must already be bound to MEX's IPv4 loopback origin. Commands and
 * arguments are fixed per platform and are never passed through a shell.
 */
export function openHubBrowser(
  url: string,
  dependencies: BrowserLauncherDependencies = {},
): void {
  assertHubUrl(url);

  const currentPlatform = dependencies.platform ?? platform();
  try {
    const child = spawnBrowser(browserCommand(currentPlatform, url), dependencies.spawn ?? spawn);
    ignoreLaunchFailure(child);
    child.unref();
  } catch {
    // Browser launch is convenience only. The command prints the bootstrap URL
    // so a missing graphical environment never prevents Hub startup.
  }
}

type BrowserCommand = [command: string, args: string[]];
export type BrowserLaunch = "opened" | "unavailable" | "failed";
// Launchers exit as soon as they hand the link over, but a busy computer can make that slow.
// Only the printed message waits for this, never the browser.
const LAUNCH_GRACE_MS = 1_000;

/** Observe immediate failures without waiting for a browser process to finish. */
export async function openDashboardBrowser(url: string, options: BrowserLauncherDependencies & {
  wsl?: boolean;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<BrowserLaunch> {
  assertHubUrl(url);
  const env = options.env ?? process.env;
  const command = options.wsl ? windowsBrowserFromWsl(url, env) : browserCommand(options.platform ?? platform(), url);
  if (!command) return "unavailable";
  try {
    const child = spawnBrowser(command, options.spawn ?? spawn, env);
    return await new Promise<BrowserLaunch>(resolve => {
      const finish = (result: BrowserLaunch) => {
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => finish("opened"), LAUNCH_GRACE_MS);
      child.once("error", () => finish("failed"));
      child.once("exit", code => finish(code === 0 ? "opened" : "failed"));
      child.unref();
    });
  } catch { return "failed"; }
}

function spawnBrowser([command, args]: BrowserCommand, spawnProcess: typeof spawn, env?: NodeJS.ProcessEnv): ChildProcess {
  return spawnProcess(command, args, {
    detached: true,
    shell: false,
    stdio: "ignore",
    windowsHide: true,
    ...(env ? { env } : {}),
  });
}

function windowsBrowserFromWsl(url: string, env: NodeJS.ProcessEnv): BrowserCommand | undefined {
  for (const name of ["wslview", "rundll32.exe"]) {
    for (const directory of (env.PATH ?? "").split(":").filter(Boolean)) {
      const file = join(directory, name);
      try {
        if (!statSync(file).isFile()) continue;
        accessSync(file, constants.X_OK);
        return name === "wslview" ? [file, [url]] : [file, ["url.dll,FileProtocolHandler", url]];
      } catch { /* This directory does not provide the launcher. */ }
    }
  }
}

function browserCommand(currentPlatform: NodeJS.Platform, url: string): BrowserCommand {
  if (currentPlatform === "darwin") return ["open", [url]];
  if (currentPlatform === "win32") {
    return ["rundll32.exe", ["url.dll,FileProtocolHandler", url]];
  }
  return ["xdg-open", [url]];
}

function assertHubUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("MEX browser URL is invalid.");
  }

  if (
    parsed.protocol !== "http:"
    || parsed.hostname !== "127.0.0.1"
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.port === ""
  ) {
    throw new Error("MEX browser URL must use the bound 127.0.0.1 origin.");
  }
}

function ignoreLaunchFailure(child: ChildProcess): void {
  child.once("error", () => {
    // Intentionally ignored; the URL remains available in terminal output.
  });
}
