/** The generated-file manifest and the path checks every reader of it shares. */
import { lstatSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { containedDirectory, readBoundedTextFile } from "./files.js";
import { KnowledgeError } from "./contract.js";
import { absolutePath, realPath } from "../record/project.js";
import { isSafeRel } from "./personal-exclude-fast.js";

/** What MEX generated, with the hash it wrote, so a person's edit is never overwritten or deleted. */
export interface NativeManifest { version: 1; files: Record<string, string>; checkouts?: Record<string, Record<string, string>>; }
export const SHARED_MANIFEST = ".mex/native.json";
export const LOCAL_MANIFEST = "native-local.json";

export function readNativeManifest(path: string): NativeManifest {
  return parseManifest(readBoundedTextFile(path, 1024 * 1024));
}

export function parseManifest(text: string | undefined): NativeManifest {
  if (text === undefined) return { version: 1, files: {} };
  try {
    const parsed = JSON.parse(text) as NativeManifest;
    if (parsed.version !== 1 || !parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) throw new Error();
    if (parsed.checkouts !== undefined && (!parsed.checkouts || typeof parsed.checkouts !== "object" || Array.isArray(parsed.checkouts)
      || Object.keys(parsed.checkouts).length > 256)) throw new Error();
    for (const files of [parsed.files, ...Object.values(parsed.checkouts ?? {})]) {
      if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error();
      for (const [name, wrote] of Object.entries(files)) {
        assertNativePath(name);
        if (typeof wrote !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(wrote)) throw new Error();
      }
    }
    return parsed;
  } catch { throw new KnowledgeError("UNSAFE_NATIVE", "The generated-file manifest is invalid; its files were kept for review."); }
}

export function assertNativePath(path: string): void {
  const agents = posix.basename(path) === "AGENTS.md";
  const generated = agents || /^\.claude\/rules\/mex[\w-]*\.md$/u.test(path) || /^\.github\/instructions\/mex[\w-]*\.instructions\.md$/u.test(path);
  // Moved personal AGENTS.md files keep the folder name the person chose, including spaces and Unicode.
  const safe = agents ? isSafeRel(path) : path.split("/").every(part => /^[A-Za-z0-9._-]+$/u.test(part) && part !== "." && part !== "..");
  if (!generated || !safe) throw new KnowledgeError("UNSAFE_NATIVE", "A generated file has an unsafe path.");
}

/** The receipts recorded for exactly this checkout, under any spelling of its path. */
export function checkoutReceipts(manifest: NativeManifest, checkout: string): Record<string, string> | undefined {
  return manifest.checkouts?.[checkout] ?? Object.entries(manifest.checkouts ?? {}).find(([key]) => {
    try { return realPath(key) === realPath(checkout); } catch { return false; }
  })?.[1];
}

const perCheckout = (manifest: NativeManifest) => Object.keys(manifest.checkouts ?? {}).length > 0;

/** The receipts that speak for this checkout. Flat receipts are legacy evidence. When `other`,
 * another snapshot of this manifest, assigns receipts per checkout, only the flat paths
 * that snapshot assigns to this exact checkout count. */
export function localReceipts(manifest: NativeManifest, checkout: string, other?: NativeManifest | null): Record<string, string> {
  const own = checkoutReceipts(manifest, checkout);
  if (own) return own;
  if (perCheckout(manifest)) return {};
  if (!other || !perCheckout(other)) return manifest.files;
  const owned = checkoutReceipts(other, checkout) ?? {};
  return Object.fromEntries(Object.entries(manifest.files).filter(([path]) => Object.hasOwn(owned, path)));
}

/** Walk a generated-rule parent, allowing the folder names a person can move to. */
function containedNativeDirectory(root: string, parts: string[]): string | undefined {
  if (parts.some(part => !part || part === "." || part === ".." || part.includes("/") || part.includes("\\") || part.includes("\0"))) {
    throw new KnowledgeError("UNSAFE_NATIVE", "A generated file has an unsafe path.");
  }
  let current = root;
  const base = realPath(root);
  for (const part of parts) {
    current = join(current, part);
    let stat;
    try { stat = lstatSync(current); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const actual = realPath(current), within = relative(base, actual);
    if (!stat.isDirectory() || stat.isSymbolicLink() || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)
      || actual !== absolutePath(current)) throw new KnowledgeError("UNSAFE_NATIVE", "A generated file has an unsafe path.");
  }
  return current;
}

export function existingParent(root: string, path: string): string | undefined {
  const parts = path.split("/").slice(0, -1);
  if (!parts.length) return root;
  return posix.basename(path) === "AGENTS.md" || posix.basename(path) === ".gitignore"
    ? containedNativeDirectory(root, parts) : containedDirectory(root, parts);
}
