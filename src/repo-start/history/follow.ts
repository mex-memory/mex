/**
 * Required files a team already states in config, with no model.
 * A changeset config becomes a procedure entry. Pull request templates stay
 * available for a person to review on the setup finish screen; they are not
 * turned into agent obligations.
 * Stop reads the changeset `when` type `file`.
 */
import type { Proposal } from "../../knowledge/gate.js";
import { record, RepoFiles, strings } from "../recipes/source.js";

const CHANGESET_CONFIG = ".changeset/config.json";
const CHANGESET_GLOB = ".changeset/*.md";
const TEMPLATE_FILE = /^pull_request_template(?:\.(?:md|txt|rst))?$/iu;
const TEMPLATE_DIR = /^pull_request_template$/iu;
const TEMPLATE_ROOTS = ["", ".github", "docs"];
const CHECKBOX = /^\s*(?:[-*+]|\d{1,3}[.)])\s+\[[ xX]\]\s+(\S.*)$/u;
const FENCE = /^\s*(?:```|~~~)/u;
const TEMPLATE_CAP = 8;
const ITEM_CAP = 40;

export interface FollowPackage { path: string; name: string; kind: string }

/** A pull request template a person can review. Checklist lines are quoted as written. */
export interface TemplateReview {
  path: string;
  items: string[];
}

const code = (text: string) => `\`${text}\``;
const procedure = (fields: Omit<Proposal, "producer" | "model">): Proposal => ({ producer: "code-facts", model: "none", ...fields });
const shortLabel = (text: string, fallback: string) => text.length <= 80 ? text : fallback;

/** Changeset follow-ups for one checkout. Empty when the config is absent. */
export function followUpProposals(checkout: string, packages: readonly FollowPackage[]): Proposal[] {
  const files = new RepoFiles(checkout);
  const changeset = changesetProposal(files, packages);
  return changeset ? [changeset] : [];
}

/**
 * Template locations and visible checklist lines for a person to review.
 * Nothing here is an agent-facing rule.
 */
export function templateReviews(checkout: string): TemplateReview[] {
  const files = new RepoFiles(checkout);
  const out: TemplateReview[] = [];
  for (const path of templateFiles(files)) {
    const body = files.read(path);
    const shown = safeReviewPath(path);
    if (body === undefined || !shown) continue;
    out.push({ path: shown, items: checklistItems(body) });
    if (out.length >= TEMPLATE_CAP) break;
  }
  return out;
}

function changesetProposal(files: RepoFiles, packages: readonly FollowPackage[]): Proposal | undefined {
  if (!files.isFile(CHANGESET_CONFIG) || !files.json(CHANGESET_CONFIG)) return;
  const config = files.json(CHANGESET_CONFIG)!;
  const ignore = new Set(strings(config.ignore));
  const skipPrivatePackages = privateUnversioned(config.privatePackages);
  const kept = packages.filter(pkg => pkg.kind === "node" && pkg.name !== "" && !ignore.has(pkg.name) && !(skipPrivatePackages && isPrivatePackage(files, pkg.path)));
  const nested = kept.filter(pkg => pkg.path !== "");
  const scopes = unique((nested.length ? nested : kept).map(packageScope).filter((scope): scope is string => !!scope)).slice(0, 32);
  if (!scopes.length) return;
  const text = `Changes under the packages need a changeset. Add one matching ${code(CHANGESET_GLOB)} in the same turn.`;
  return procedure({
    key: "follow\nchangeset", kind: "procedure",
    anchors: { scope: scopes, when: [{ type: "file", match: "literal", pattern: CHANGESET_GLOB }] },
    text, oneLine: "This repo adds a changeset for changes there",
    label: shortLabel("from .changeset/config.json", "from a changeset config"),
    source: { type: "config", ref: CHANGESET_CONFIG },
    checks: [{ kind: "source", role: "complete", target: { file: CHANGESET_CONFIG } }],
  });
}

function privateUnversioned(value: unknown): boolean {
  if (value === false) return true;
  const body = record(value);
  return !!body && body.version === false;
}

function isPrivatePackage(files: RepoFiles, path: string): boolean {
  const manifest = files.json(path ? `${path}/package.json` : "package.json");
  return manifest?.private === true;
}

function packageScope(pkg: FollowPackage): string | undefined {
  const path = pkg.path.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (path.split("/").some(part => part === "." || part === "..")) return;
  return path === "" ? "**" : `${path}/**`;
}

function templateFiles(files: RepoFiles): string[] {
  const out: string[] = [];
  for (const dir of TEMPLATE_ROOTS) {
    for (const name of files.filesIn(dir)) {
      if (TEMPLATE_FILE.test(name)) out.push(dir ? `${dir}/${name}` : name);
    }
    for (const name of files.directoriesIn(dir)) {
      if (!TEMPLATE_DIR.test(name)) continue;
      const sub = dir ? `${dir}/${name}` : name;
      for (const file of files.filesIn(sub)) {
        if (/\.(?:md|txt|rst)$/iu.test(file)) out.push(`${sub}/${file}`);
      }
    }
  }
  return out.slice(0, TEMPLATE_CAP);
}

function checklistItems(body: string): string[] {
  const items: string[] = [];
  let fence = false;
  let comment = false;
  for (const line of body.replace(/\r\n/gu, "\n").split("\n")) {
    if (FENCE.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    let rest = line;
    if (comment) {
      const end = rest.indexOf("-->");
      if (end < 0) continue;
      comment = false;
      rest = rest.slice(end + 3);
    }
    const start = rest.indexOf("<!--");
    if (start >= 0 && rest.indexOf("-->", start + 4) < 0) {
      comment = true;
      rest = rest.slice(0, start);
    }
    const match = CHECKBOX.exec(rest);
    if (!match) continue;
    const item = safeReviewText(match[1]!.replace(/<!--[\s\S]*?-->/gu, " ")).replace(/\s+/gu, " ").trim();
    if (item.length > 0 && item.length <= 500) items.push(item);
    if (items.length >= ITEM_CAP) break;
  }
  return items;
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}

/** Drop terminal controls and hidden format characters from review-only template text. */
function safeReviewText(text: string): string {
  return text.replace(/[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, "");
}

/** A relative template path that is safe to show. Links and odd names are left out earlier. */
function safeReviewPath(path: string): string | undefined {
  const cleaned = safeReviewText(path).replace(/[\t\n\r`]/gu, "").replace(/\\/gu, "/").trim();
  if (!cleaned || cleaned.length > 200) return;
  if (cleaned.startsWith("/") || /^[A-Za-z]:/u.test(cleaned)) return;
  if (cleaned.split("/").some(part => !part || part === "." || part === "..")) return;
  return cleaned;
}
