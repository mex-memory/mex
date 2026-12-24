import { readFileSync } from "node:fs";
import { codexHookHash } from "../hook-policy.js";
import { EVENTS, parseSettings } from "../settings.js";

/** Synthetic profile state for fixtures that start with no third-party hooks. */
export function fixtureApprovals(path: string) {
  const settings = parseSettings(readFileSync(path));
  return EVENTS.codex.map(event => {
    const handler = (settings.hooks as Record<string, { hooks: Record<string, unknown>[] }[]>)[event][0].hooks[0];
    const label = event.replace(/[A-Z]/gu, (ch, index) => (index ? "_" : "") + ch.toLowerCase());
    const key = JSON.stringify(`${path}:${label}:0:0`);
    return `[hooks.state.${key}]\ntrusted_hash = "${codexHookHash(event, handler, process.platform)}"\n`;
  });
}
