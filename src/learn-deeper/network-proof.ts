import { z } from "zod";
import type { KnowledgeEntry } from "../knowledge/entry.js";
import type { RecordWriter } from "../record/index.js";
import type { Candidate } from "./harvest/types.js";
import { sourceDigest } from "./source.js";

const NODE_LIMIT = 64;
const NodeId = z.string().regex(/^[A-Za-z0-9_+/=-]{1,200}$/u);
const CapturedHash = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const Group = z.object({
  url: z.string().max(2048), hash: CapturedHash, nodes: z.array(NodeId).max(NODE_LIMIT), complete: z.boolean(),
  commentHashes: z.record(NodeId, CapturedHash).optional(),
}).strict();
export type NetworkGroup = z.infer<typeof Group>;

export const networkProofPrefix = "learning.deep.nodes.";
export const NETWORK_KIND = "learn-network";
export const networkProofKey = (id: string) => `${networkProofPrefix}${id}`;
export const networkRowKey = (url: string, hash: string) => `learning.deep.url.${sourceDigest(`${url}\n${hash}`).slice(7)}`;

/** Keep checking a renewed baseline through the harvest's existing node group. */
export function rememberRenewedUrls(writer: RecordWriter, project: string, before: KnowledgeEntry, after: KnowledgeEntry): boolean {
  const keys: Array<{ key: string; basis: string }> = [];
  for (const [i, old] of before.mex.checks.entries()) {
    const next = after.mex.checks[i];
    if (old.kind !== "source" || !("url" in old.target) || next?.kind !== "source" || old.saw.hash === next.saw.hash) continue;
    const url = old.target.url;
    const read = (hash: string) => {
      const raw = writer.setting(project, networkRowKey(url, hash));
      try { return raw && Buffer.byteLength(raw) <= 512 ? JSON.parse(raw) : undefined; }
      catch { return undefined; }
    };
    const prior = read(old.saw.hash);
    const alias = CapturedHash.safeParse(prior?.basis);
    const captured = alias.success ? alias.data : old.saw.hash;
    const row = alias.success ? read(captured) : prior;
    // Resolve one prior renewal, and verify the source still says what the judge saw.
    const at = Date.parse(row?.at);
    const current = row?.state === "same" ? captured : row?.state === "edited" ? row.hash : undefined;
    if (current !== next.saw.hash || !(Date.now() - at <= 14 * 86_400_000)) return false;
    if (captured !== next.saw.hash) keys.push({ key: networkRowKey(url, next.saw.hash), basis: captured });
  }
  const insert = writer.db.prepare("INSERT OR IGNORE INTO settings(scope,key,value) VALUES(?,?,?)");
  for (const { key, basis } of keys) insert.run(project, key, JSON.stringify({ basis }));
  return true;
}

export function networkGroups(entry: KnowledgeEntry, candidates: Candidate[]): NetworkGroup[] {
  return entry.mex.checks.flatMap(check => {
    if (check.kind !== "source" || !("url" in check.target) || !check.target.url) return [];
    const url = check.target.url, hash = check.saw.hash;
    const candidate = candidates.find(item => item.link === url && item.hash === hash);
    const nodes = candidate?.nodeIds ?? [];
    const valid = nodes.slice(0, NODE_LIMIT).filter(id => NodeId.safeParse(id).success);
    const hashes = candidate?.commentHashes;
    const commentHashes = hashes && valid.every(id => CapturedHash.safeParse(hashes[id]).success)
      ? Object.fromEntries(valid.map(id => [id, hashes[id]!])) : undefined;
    return [{ url, hash, nodes: valid, complete: valid.length > 0 && valid.length === nodes.length, ...(commentHashes ? { commentHashes } : {}) }];
  });
}

export function readNetworkGroups(raw: string): NetworkGroup[] {
  try {
    // Flat receipts from older builds cannot reconstruct the check's digest.
    const groups = z.array(Group).max(32).safeParse(JSON.parse(raw));
    return groups.success ? groups.data.filter(group => group.complete && group.nodes.length) : [];
  } catch { return []; }
}
