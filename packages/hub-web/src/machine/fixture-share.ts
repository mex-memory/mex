import type { MachineShareSnapshot } from "@mex/hub-contracts/machine";
import type { ShareFixture } from "./KnowledgeShare";

const branch = "mex/share-2026-12-11";
const revision = "a930bd2b-fbd7-419d-a9c8-130efdc7212b";
export function fixtureShare(variant: string): ShareFixture {
  const snapshot: MachineShareSnapshot = {
    visibility: variant === "share-public" ? "public" : variant === "share-no-remote" ? "unknown" : "private",
    identityMissing: false,
    offered: variant === "share-empty" ? [] : [
      { id: "mx_runtests", title: "Run `pnpm test:unit` in `packages/api`, not `pnpm test`.", given: 23, wrong: false },
      { id: "mx_seeddata", title: "Seed data comes from `db/seed.ts`; never edit the SQL dumps.", given: 11, wrong: false },
      { id: "mx_uiimports", title: "Prefer named exports in `packages/ui`.", given: 9, wrong: false, trial: true },
    ],
    excluded: variant === "share-empty" ? [] : [
      { id: "mx_buildcache", title: "Clear the build cache after changing `turbo.json`.", reason: "Its checks haven’t held against today’s code." },
    ],
    blocked: variant === "share-empty" ? [] : [{ id: "mx_staging", title: "Staging data lives on `db.staging.acme.internal`.", reasons: ["server"] }],
    pending: variant === "share-stopped" ? {
      branch: "mex/share-2026-12-10", started: "2026-12-10", running: false,
      branchExists: true, branchKept: true, revision: "f".repeat(64),
    } : undefined,
  };
  return {
    snapshot,
    async write(action) {
      if (action.action === "check") return { type: "preview", revision, selected: action.selected, snapshot, changed: false,
        files: [
          ...snapshot.offered.filter(({ id }) => action.selected.includes(id)).map(({ id, title }) => ({
            path: `.mex/learned/${id}.md`, patch: `@@ -0,0 +1 @@\n+${title}`,
          })),
          { path: ".mex/config.json", patch: '@@ -1 +1 @@\n+  "knowledge": { "version": 1, "shared": true }' },
          { path: ".mex/sources.json", patch: '@@ -0,0 +1 @@\n+  "rule_files": []' },
          { path: ".claude/rules/mex.md", patch: "@@ -0,0 +1 @@\n+Shared notes for this repo" },
        ] };
      if (action.action === "discard") return { type: "discarded", branch, branchKept: true };
      if (action.action === "edit") return { type: "edited" };
      if (action.action === "open") return { type: "pullRequest", status: "opened", url: "https://github.com/acme/api/pull/42" };
      return { type: "branch", branch, commit: "a1b2c3d4e5f6".padEnd(40, "0"), revision, visibility: snapshot.visibility,
        pushCommand: variant === "share-no-remote" ? undefined : `git push -u origin ${branch}`,
        pullRequestBlocked: variant === "share-no-remote" ? "This repo has no remote" : undefined };
    },
  };
}
