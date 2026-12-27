import type { MachinePickFolder } from "@mex/hub-contracts/machine";
import { execFile } from "node:child_process";
import { constants, accessSync } from "node:fs";
import { isAbsolute, win32 } from "node:path";
import { promisify } from "node:util";
import { isCI } from "../../repo-start/caller.js";
import { frontDoor } from "../front-door.js";
import { windowsFolderPicker } from "./windows-folder-picker.js";

const execute = promisify(execFile);
const chooseMac = `try
  return POSIX path of (choose folder with prompt "Choose a repository folder")
on error number -128
  return ""
end try`;

export type FolderPicker = (signal: AbortSignal) => Promise<MachinePickFolder>;

function executable(file: string): boolean {
  try { accessSync(file, constants.X_OK); return true; } catch { return false; }
}

/** Only ever launch a fixed system executable, with no arguments from the request. */
export function systemFolderPicker(env: NodeJS.ProcessEnv): FolderPicker | undefined {
  const door = frontDoor({ env });
  if (door.connection !== "local" || door.wsl || isCI(env) || env.SESSIONNAME?.toLowerCase() === "services") return;
  let command: string;
  let args: string[];
  if (process.platform === "win32") {
    const root = env.SystemRoot || env.SYSTEMROOT || env.WINDIR;
    if (!root || !win32.isAbsolute(root)) return;
    command = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command", windowsFolderPicker];
  } else if (process.platform === "darwin") {
    command = "/usr/bin/osascript";
    args = ["-e", chooseMac];
  } else if (process.platform === "linux") {
    if (executable("/usr/bin/zenity")) {
      command = "/usr/bin/zenity";
      args = ["--file-selection", "--directory", "--title=Choose a repository folder"];
    } else {
      command = "/usr/bin/kdialog";
      args = ["--getexistingdirectory", "--title", "Choose a repository folder"];
    }
  } else return;
  if (!executable(command)) return;

  return async signal => {
    try {
      const { stdout } = await execute(command, args, {
        signal, windowsHide: true, encoding: "utf8", maxBuffer: 256 << 10,
      });
      const path = stdout.replace(/\r?\n$/u, "");
      if (!path) return { status: "cancelled" };
      if (!isAbsolute(path) || path.includes("\0") || path.length > 32_767) return { status: "unavailable" };
      return { status: "picked", path };
    } catch (error) {
      if (process.platform === "linux" && (error as { code?: number }).code === 1
        && !(error as { stderr?: string }).stderr) return { status: "cancelled" };
      return { status: "unavailable" };
    }
  };
}
