import { randomUUID } from "node:crypto";

/**
 * Job and lease owners. A small module on its own, so the dashboard's start can read
 * the background lease without loading the job runner.
 */

/** Process ids in owner strings let recovery tell a dead runner from a live one. */
export function ownerId(role: "background" | "foreground", pid = process.pid): string {
  return `${role}:${pid}:${randomUUID().slice(0, 8)}`;
}
export function ownerPid(owner: string): number | undefined {
  const pid = Number(owner.split(":")[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}
export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}
