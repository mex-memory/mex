export function setupDiskFull(error: unknown): boolean {
  let current = error;
  for (let depth = 0; current && typeof current === "object" && depth < 4; depth++) {
    const { code, errcode, cause } = current as { code?: string; errcode?: number; cause?: unknown };
    if (code === "ENOSPC" || code === "EDQUOT" || code === "SQLITE_FULL" || ((errcode ?? 0) & 255) === 13) return true;
    current = cause;
  }
  return false;
}
