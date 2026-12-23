/**
 * A review can name a file the change must also add. That path is stored on
 * the writer entry and copied onto `when` only when MEX_LEARNED_FOLLOWUPS=1.
 *
 * Leave the switch off until a fresh paid measurement shows each path is a
 * file the review actually required, Stop would have fired only when that
 * file was missing, and a person confirms fewer than 1 in 5 of at least 20
 * such follow-ups would have been wrong. Unset means off. Free follow-ups
 * from a changeset config or a pull request template do not use this switch.
 */
export function learnedFollowUpsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEX_LEARNED_FOLLOWUPS === "1";
}

/** Paths a review named. A bare word, a command, or a path outside the checkout is dropped. */
export function followPaths(values: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of values ?? []) {
    const path = raw.trim().replace(/\\/gu, "/").replace(/^\.\//u, "");
    if (!path || path.length > 300 || path.startsWith("/") || /[\s\0]/u.test(path)) continue;
    const parts = path.split("/");
    if (parts.some(part => part === "" || part === "." || part === "..")) continue;
    if (!/^(?:[\w@.*{}?-]+\/)*[\w@.*{}?-]+$/u.test(path)) continue;
    if (!path.includes("/") && !path.includes(".") && !/[*?{]/u.test(path)) continue;
    if (/^(?:\*\*\/)?\*?\*?$/u.test(path)) continue;
    if (!out.includes(path)) out.push(path);
    if (out.length === 4) break;
  }
  return out;
}

export function learnedFileWhen(paths: readonly string[] | undefined, env: NodeJS.ProcessEnv = process.env) {
  if (!learnedFollowUpsEnabled(env)) return [];
  return followPaths(paths).map(pattern => ({ type: "file" as const, match: "literal" as const, pattern }));
}
