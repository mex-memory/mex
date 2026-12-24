import type { KnowledgeOptions, KnowledgeProject } from "./context.js";
import type { KnowledgeEntry } from "./entry.js";
import { assertNoSecrets } from "./gates.js";
import { deriveNoteChecks } from "./note-checks.js";

/** Use only the gated personal claim. Record its new baselines before taking a writer lock. */
export function withPersonalNoteChecks(entry: KnowledgeEntry, project: KnowledgeProject, options: KnowledgeOptions): KnowledgeEntry {
  const { one_line, scope } = entry.mex;
  // The one-line claim may name a command or file that the explanation leaves out.
  // A complete value check needs agreement, even if only one field changed.
  const valueClaims = one_line === entry.text.replace(/\s+/gu, " ") ? undefined : [one_line, entry.text];
  const text = valueClaims?.join("\n") ?? entry.text;
  const checks = deriveNoteChecks(text, project.root, {
    env: options.env, scope, valueClaims, projectId: project.projectId, recordDirectory: project.location.directory,
  });
  assertNoSecrets(checks);
  return { ...entry, mex: { ...entry.mex, checks } };
}
