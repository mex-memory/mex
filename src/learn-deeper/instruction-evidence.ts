import type { Proposal } from "../knowledge/gate.js";
import { commandCheckTarget, references, type References } from "../knowledge/references.js";
import { safePath } from "./harvest/evidence.js";

const READ = /^(?:read|consult|review|follow)\s+`([\w./-]+\.(?:md|mdx|rst|txt))`(?=[\s.,;!]|$)/iu;
const ROOT_LIMIT = /\buntil (?:the )?root package reaches (?:version )?(v?\d+(?:\.\d+){0,2})[.!]?$/iu;

// Never infer the root version from a dependency release or an unqualified
// "until v5". The cited evidence must name the same package and boundary.
export function withVersionEvidence(proposal: Proposal, has: (path: string) => boolean): Proposal {
  if (proposal.kind !== "decision" || !hasRoom(proposal) || proposal.checks?.some(check => check.kind === "until")) return proposal;
  const version = ROOT_LIMIT.exec((proposal.oneLine || proposal.text).trim())?.[1];
  if (!version || ROOT_LIMIT.exec(proposal.source.quote?.trim() ?? "")?.[1] !== version || !has("package.json")) return proposal;
  const target = { file: "package.json", pointer: "/version", version: version.toLowerCase() };
  return { ...proposal, checks: [...(proposal.checks ?? []), { kind: "until", role: "complete", target }] };
}

function hasRoom(proposal: Proposal): boolean {
  return (proposal.checks?.length ?? 0) + (proposal.anchors?.symbols?.length ?? 0) < 32;
}

// Keep the delivery scope unchanged. The named guide is an additional
// dependency, never another path at which to offer the instruction.
export function withGuideEvidence(proposal: Proposal, has: (path: string) => boolean): Proposal {
  const path = READ.exec((proposal.oneLine || proposal.text).trim())?.[1]?.replace(/^\.\//u, "");
  if (!path || !safePath(path) || !hasRoom(proposal) || !has(path)) return proposal;
  const checks = proposal.checks ?? [];
  if (checks.some(check => check.kind === "scope" && check.target.glob === path)) return proposal;
  return { ...proposal, checks: [...checks, { kind: "scope", role: "complete", target: { glob: path } }] };
}

// A quoted instruction can survive the script it recommends. Bind direct,
// positive instructions to a definition in the pinned tree. A warning about
// an old command or a suggestion to create one must not depend on its presence.
const REQUIRED = /^(?:run|use|execute)\s+`((?:npm|pnpm|yarn|bun|make) [^\n`]+)`(?=[\s.,;!]|$)/iu;

export function withCommandEvidence(proposals: Proposal[], tree: string): Proposal[] {
  let refs: References | undefined;
  return proposals.map(proposal => {
    const run = REQUIRED.exec((proposal.oneLine || proposal.text).trim())?.[1];
    if (!run) return proposal;
    const checks = proposal.checks ?? [];
    if (!hasRoom(proposal) || checks.some(check => check.kind === "command" && check.target.run === run)) return proposal;
    const target = commandCheckTarget(run, refs ??= references(tree));
    if (!target) return proposal;
    return { ...proposal, checks: [...checks, { kind: "command", role: "complete", target: { run, ...target } }] };
  });
}
