import { existsSync } from "node:fs";
import { join } from "node:path";

/** A checkout owns its own files, even if an enclosing repo still tracks some of them. */
export function nestedRepoMatcher(root: string): (relative: string) => boolean {
  const checked = new Map<string, boolean>();
  return path => {
    for (let slash = path.indexOf("/"); slash > 0; slash = path.indexOf("/", slash + 1)) {
      const folder = path.slice(0, slash);
      let nested = checked.get(folder);
      if (nested === undefined) {
        nested = existsSync(join(root, folder, ".git"));
        checked.set(folder, nested);
      }
      if (nested) return true;
    }
    return false;
  };
}
