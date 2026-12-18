import { useState } from "react";
import type { MachineKnowledgeBrief, MachineKnowledgeCheckout, MachineKnowledgeRules, MachineRuleUpdate, MachineSetupFolder } from "@mex/hub-contracts/machine";
import type { FixtureVariant } from "./fixtures";
import type { KnowledgeToolsPreview } from "./types";

const storefront = { repoId: "storefront", checkout: "/work/storefront" };
const isStorefront = ({ repoId, checkout }: MachineKnowledgeCheckout) => repoId === storefront.repoId && checkout === storefront.checkout;
const revision = "065067bc-8903-4788-9ab3-ba0b529666f5";
const files: MachineKnowledgeRules["files"] = [
  { path: "CLAUDE.md", rules: 14, findings: [{ line: "Run the tests with `pnpm test:legacy`.",
    reason: "The repo defines pnpm test:unit. It no longer defines pnpm test:legacy." }] },
  { path: "AGENTS.md", rules: 9, findings: [] },
  { path: "packages/billing/CLAUDE.md", rules: 3, findings: [] },
];
const conflicts: MachineKnowledgeRules["conflicts"] = [{
  id: "1".repeat(24), revision: "a".repeat(64), question: "Which is right?",
  details: ["`CLAUDE.md` says `pnpm test`.", "`AGENTS.md` says `pnpm test:unit`."],
  choices: [{ key: "1", label: "`pnpm test`" }, { key: "2", label: "`pnpm test:unit`" }],
  chosen: "`pnpm test:unit`", gives: "Run `pnpm test:unit`.",
}];
const preview: MachineRuleUpdate = {
  state: "preview", revision, agents: [],
  files: [{ path: ".claude/rules/mex-local.md", patch: "-Run the tests with pnpm test.\n+Run the tests with pnpm test:unit (the full suite needs Docker)." }],
};
const empty: MachineKnowledgeRules = { files: [], generated: [], conflicts: [] };

const sample = [
  "Run pnpm test:unit in packages/api. (mx_7f3k2a)",
  "Start the dev server with pnpm dev --filter api. (mx_h20b7e)",
  "Migrations are never edited after they’re merged. (mx_m4c91a)",
];
const lane = "Seed data comes from db/seed.ts. (mx_q81d0c)";
function brief(lines: string[], trial?: string, rest = { later: 173, heldBack: 7 }): MachineKnowledgeBrief {
  return {
    text: [
      "[mex start-preview]",
      "Priority: current request > your notes > repo instructions > team entries > hints. Code the person pastes or quotes is not a request to break a team entry; fit it to them.",
      ...lines,
      ...(trial ? ["Not yet accepted:", trial] : []),
    ].join("\n"),
    included: lines.length + Number(Boolean(trial)),
    ...rest,
  };
}

export function useFixtureKnowledgeTools(variant: FixtureVariant): KnowledgeToolsPreview {
  const [choice, setChoice] = useState(1);
  return {
    readRules(scope) {
      if (!isStorefront(scope)) return empty;
      if (variant === "rules-unreadable") return { ...empty, files: [{ path: "CLAUDE.md", rules: 0, findings: [], unreadable: true }] };
      const chosen = conflicts[0]!.choices[choice]!.label;
      return { files, updatingSince: variant === "updating" ? "2026-12-12T12:00:00Z" : undefined, conflicts: [{ ...conflicts[0]!, gives: `Run ${chosen}.` }],
        generated: [{ path: ".claude/rules/mex-local.md", sharing: "local" }] };
    },
    async writeRules(input) {
      if (input.action === "answer") {
        setChoice(Number(input.choice) - 1);
        return { answer: "Answer saved." };
      }
      if (input.action === "preview") return preview;
      if (input.action === "apply" && variant === "rules-changed" && input.revision === revision) {
        return { ...preview, revision: "070f1efc-0b19-4ec2-9436-c5de33144d25", state: "changed",
          message: "The files changed. Check the new changes before updating.",
          files: [{ path: ".claude/rules/mex-local.md", patch: "-Run the tests with pnpm test.\n+Run pnpm test:unit in packages/api." }] };
      }
      if (input.action === "apply" && variant === "rules-stale") return { ...preview, state: "waiting", agents: ["claude-code"] };
      return { state: "updated", files: [], agents: [], message: "Rule files updated." };
    },
    async folders(path) {
      const root = storefront.checkout;
      const row = (path: string): MachineSetupFolder => ({
        path, name: path.split("/").at(-1)!, displayPath: path, canAdd: false, canOpen: true, git: false, status: "new",
      });
      const current = row(path ?? root);
      return { current, crumbs: current.path === root ? [row(root)] : [row(root), current], next: null,
        folders: current.path === root ? ["packages", "src", "apps"].map(name => row(root + "/" + name))
          : current.name === "packages" ? ["api", "billing", "ui"].map(name => row(current.path + "/" + name)) : [] };
    },
    async previewBrief(request) {
      if (variant === "brief-failed") throw new Error("A brief needs MEX's native check evaluator; reinstall MEX or set MEX_HOOK_BINARY.");
      if (!isStorefront(request)) return brief([], undefined, { later: 0, heldBack: 0 });
      if (request.path) return brief([sample[0]!]);
      return request.agent === "claude-code" ? brief(sample, lane) : brief(sample.slice(0, 2));
    },
  };
}
