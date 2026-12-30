/** Disposable scaffolds for the remaining discovery checks. */

import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface Scaffold {
  /** Absolute scaffold root. */
  root: string;
  /** Write a file, creating directories. Path is scaffold-relative POSIX. */
  write(path: string, text: string): void;
  /** Delete a file. Path is scaffold-relative POSIX. */
  remove(path: string): void;
  /** Copy a directory from the repo into the scaffold. */
  copyFrom(absoluteSource: string, targetPath?: string): void;
  dispose(): void;
}

export function createScaffold(): Scaffold {
  const root = mkdtempSync(join(tmpdir(), "mex-wiki-index-"));
  return {
    root,
    write(path, text) {
      const absolute = resolve(root, path);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, text, "utf-8");
    },
    remove(path) {
      rmSync(resolve(root, path), { force: true });
    },
    copyFrom(absoluteSource, targetPath = ".") {
      const absolute = resolve(root, targetPath);
      mkdirSync(absolute, { recursive: true });
      cpSync(absoluteSource, absolute, { recursive: true });
    },
    dispose() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
