export function setupDiskFull(error: unknown): boolean {
  const { code, errcode } = error as { code?: string; errcode?: number };
  return code === "ENOSPC" || code === "EDQUOT" || code === "SQLITE_FULL" || ((errcode ?? 0) & 255) === 13;
}

