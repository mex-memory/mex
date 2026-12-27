export function dashboardTitle(count: number, progress?: number): string {
  if (progress !== undefined && Number.isFinite(progress)) {
    return `(${Math.round(Math.min(100, Math.max(0, progress)))}%) mex`;
  }
  return count > 0 ? `(${count}) mex` : "mex";
}
