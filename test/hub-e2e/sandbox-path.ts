import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { delimiter, join } from "node:path";

const windows = process.platform === "win32";
const BLOCKED = ["claude", "codex", "gh"];
const NEEDED = ["git"];
const launchers = (name: string) => windows ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`, `${name}.ps1`] : [name];
const executable = (name: string) => windows ? `${name}.exe` : name;

/**
 * A PATH that still reaches the tools the tests and MEX need (git) but never
 * a real agent or the GitHub CLI. A folder that holds a blocked command is
 * dropped as a whole; anything needed from it is linked into `bin` instead.
 * On CI Linux `gh` sits in /usr/bin next to `git`, so dropping the folder
 * alone also dropped git.
 */
export function sandboxPath(bin: string, path = process.env.PATH ?? process.env.Path ?? ""): string {
  mkdirSync(bin, { recursive: true });
  const kept: string[] = [];
  const needed = new Set(NEEDED);
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const blocked = BLOCKED.some(name => launchers(name).some(file => existsSync(join(dir, file))));
    for (const name of [...needed]) {
      const tool = join(dir, executable(name));
      if (!existsSync(tool)) continue;
      needed.delete(name);
      if (blocked) symlinkSync(tool, join(bin, executable(name)));
    }
    if (!blocked) kept.push(dir);
  }
  if (needed.size) throw new Error(`The test PATH has no ${[...needed].join(", ")}.`);
  return [bin, ...kept].join(delimiter);
}

/** Copies an env with exactly one PATH, so Windows never sees two spellings of it. */
export function withPath(env: NodeJS.ProcessEnv, path: string): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const key of Object.keys(copy)) if (key.toLowerCase() === "path") delete copy[key];
  copy.PATH = path;
  return copy;
}
