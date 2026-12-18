import { MachineKnowledgeBriefRequestSchema, MachineKnowledgeBriefSchema } from "@mex/hub-contracts/machine";
import { previewBriefAsync, type BriefPreview } from "../../knowledge/brief.js";
import { hasSecret, stripHidden } from "../../knowledge/gates.js";
import { KnowledgeError } from "../../knowledge/contract.js";
import type { LocationOptions } from "../../record/location.js";
import type { KnowledgeSnapshot } from "./knowledge-snapshot.js";
import { parseKnowledgeCheckout, registeredKnowledgeCheckout } from "./knowledge-checkout.js";
import { badKnowledgeRequest } from "./knowledge-list.js";
import { HubRequestError } from "./security.js";

/**
 * What the brief leaves for later and what it holds back, counted from the
 * repo's knowledge: everything up to date or unchecked arrives when the agent
 * opens or edits the files it's about; out-of-date items are never given.
 */
export function briefCounts(preview: Pick<BriefPreview, "items" | "lane">, snapshot: KnowledgeSnapshot | undefined, repoId: string) {
  const given = new Set([...preview.items, ...preview.lane ?? []].map(({ id }) => id));
  const project = snapshot?.projects.get(repoId);
  if (!project || project.partial) return { included: given.size };
  const later = new Set<string>(), heldBack = new Set<string>();
  for (const row of project.rows.values()) {
    if (given.has(row.id)) continue;
    (row.status === "outOfDate" ? heldBack : later).add(row.id);
  }
  for (const id of heldBack) later.delete(id);
  return { included: given.size, later: later.size, heldBack: heldBack.size };
}

function projectBrief(preview: BriefPreview, counts: ReturnType<typeof briefCounts>) {
  const text = stripHidden(preview.text);
  // Check the whole value as well as individual lines so a multiline secret
  // can never cross the browser boundary in separate fragments.
  const safe = hasSecret(preview.text) || hasSecret(text) ? "[Hidden because the brief may contain a secret]" : text;
  return MachineKnowledgeBriefSchema.parse({ text: safe, ...counts });
}

export class KnowledgeBriefs {
  #pending = new Set<string>();
  #stop = new AbortController();

  constructor(private readonly location: LocationOptions, private readonly env?: NodeJS.ProcessEnv,
    private readonly knowledge?: () => KnowledgeSnapshot | undefined) {}

  async preview(input: unknown) {
    const result = MachineKnowledgeBriefRequestSchema.safeParse(input);
    if (!result.success) throw badKnowledgeRequest("Choose a registered repo, checkout, and supported agent.");
    const { agent, path, ...scope } = result.data;
    const target = registeredKnowledgeCheckout(this.location, parseKnowledgeCheckout(scope));
    if (this.#pending.has(scope.checkout)) {
      throw new HubRequestError(503, "MEX_BUSY", "mex is busy", "A brief preview is already running for this checkout.");
    }
    this.#pending.add(scope.checkout);
    try {
      const brief = await previewBriefAsync(target, agent, path, { env: this.env, signal: this.#stop.signal });
      return projectBrief(brief, briefCounts(brief, this.knowledge?.(), scope.repoId));
    } catch (error) {
      if (error instanceof KnowledgeError) {
        if (error.code === "INVALID_PATH" || error.code === "INVALID_AGENT") throw badKnowledgeRequest(error.message);
        if (error.code === "CHECKS_UNAVAILABLE") throw new HubRequestError(424, "CHECKS_UNAVAILABLE", "Brief unavailable", error.message);
        if (error.code === "BRIEF_UNAVAILABLE") throw new HubRequestError(502, "BRIEF_UNAVAILABLE", "Brief unavailable", error.message);
      }
      throw new HubRequestError(502, "BRIEF_UNAVAILABLE", "Brief unavailable", "The session-start brief could not be read.");
    } finally {
      this.#pending.delete(scope.checkout);
    }
  }

  close() {
    this.#stop.abort();
  }
}
