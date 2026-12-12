/**
 * The setup header, drawn before the rest of the program loads.
 *
 * The command bundle takes most of a second to parse. A person running `mex`
 * in a repo should see the repository name before that, not a blank terminal.
 * The screen later skips its own header when this already wrote one.
 */
import { basename } from "node:path";
import { detectCaller } from "./caller.js";
import { classifyPlace, displayPath, type PlaceGit } from "./place.js";
import { Rich, RICH_MIN_COLUMNS } from "./rich.js";
import { renderHeader, screenMode } from "./screen.js";

/** Set only in this process, so the screen does not print the header a second time. */
const MARK = "MEX_EARLY_HEADER";

const SETUP_FLAGS = new Set(["--folder", "--no-wait", "--wait", "--terminal"]);

export function headerAlreadyDrawn(): boolean {
  return process.env[MARK] === "1";
}

export function clearEarlyHeader(): void {
  delete process.env[MARK];
}

/** True when the arguments are a plain `mex` (optional setup flags only). */
export function isBareSetup(argv: readonly string[]): boolean {
  return argv.every(arg => SETUP_FLAGS.has(arg));
}

export interface EarlyHeaderOptions {
  argv?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  write?: (line: string) => void;
  stdoutTTY?: boolean;
  stdinTTY?: boolean;
  /** Tests pass a fake so a slow git is not a real wait. */
  git?: PlaceGit;
}

/** Write the header when setup is going ahead. A refusal or a folder question writes nothing. */
export function drawEarlyHeader(options: EarlyHeaderOptions = {}): boolean {
  const argv = options.argv ?? process.argv.slice(2);
  if (!isBareSetup(argv)) return false;
  const env = options.env ?? process.env;
  // One short look. A slow git skips the header; setup retries and says so if git never answers.
  const place = classifyPlace(options.cwd ?? process.cwd(), {
    ...(options.env?.HOME ? { home: options.env.HOME } : {}),
    ...(options.git ? { git: options.git } : {}),
    attempts: 1,
  });
  const going = place.kind === "git" || (place.kind === "folder" && argv.includes("--folder"));
  if (!going) return false;
  const stdoutTTY = options.stdoutTTY ?? process.stdout.isTTY === true;
  const mode = screenMode({ env, stdoutTTY });
  const caller = detectCaller({
    env, stdoutTTY, ...(options.stdinTTY === undefined ? {} : { stdinTTY: options.stdinTTY }),
  });
  const name = basename(displayPath(place.root));
  const rich = mode.color && !mode.ascii && caller === "person" && stdoutTTY && (mode.width ?? 0) >= RICH_MIN_COLUMNS;
  const lines = rich ? new Rich(env, Math.min(mode.width ?? 100, 110)).header(name) : renderHeader({ name }, mode);
  const write = options.write ?? ((line: string) => { process.stdout.write(`${line}\n`); });
  for (const line of lines) write(line);
  process.env[MARK] = "1";
  return true;
}
