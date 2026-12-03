import { expect, it } from "vitest";
import { docKind, documentCandidates } from "../harvest/documents.js";
import { Gaps } from "../harvest/evidence.js";
import { Reviewers } from "../reviewers.js";

it.each([
  "docs/CODE_OF_CONDUCT.md", "SECURITY.md",
  ".github/ISSUE_TEMPLATE/bug.md", "docs/nested/code-of-conduct.md", "docs/policies/Security Policy.rst",
  "docs/LICENCE.adoc", "docs/history.md", "docs/CHANGELOG/2.0.md", "docs/AGENTS.override.md", "docs/GEMINI.md", ".claude/workflows/development.md", ".cursor/rules/STYLE.txt", "docs/decisions/release-notes.mdx",
  "docs/funding.md", "docs/SUPPORT.md", "docs/AUTHORS.md", "docs/contributor_list.md", "docs/governance/process.md",
  "docs/ISSUE_TEMPLATE/bug.md", "docs/release_notes/upgrading.md",
  ".claude/AI_POLICY.md", "vendor/AI_POLICY.md",
])("excludes repository policy or boilerplate at %s", path => {
  expect(docKind(path)).toBeUndefined();
});

it.each(["docs/CONTRIBUTING.md", ".github/CONTRIBUTING.txt", ".github/PULL_REQUEST_TEMPLATE.md", "docs/internals/contributing/coding-style.txt", "docs/development/supporting-formats.md", "docs/contributors/testing.md",
  "AI_POLICY.md", ".github/ai-usage-policy.md", "docs/contributing/AI_Contribution_Policy.mdx",
  "docs/html/development/architecture/overview.rst", "MAINTAINING.md", "HACKING.md", "STYLE.md", "release-process.md"])(
  "keeps contributor guidance at %s", path => {
    expect(docKind(path)).toBe("doc");
  },
);

it.each([
  ["docs/html/installation.md", "# Installation\n\nInstall the package."],
  ["docs/html/topics/configuration.md", "# Configuration\n\nSet the port.\n\n## Development\n\nSee the repository."],
  ["docs/html/user-guide.rst", "User Guide\n==========\n\nStart the service."],
  ["docs/platform/developer/webhooks/event-types.mdx", "## Event types\n\nSubscribe to delivery events."],
  ["docs/platform/developers/limits.mdx", "## Product limits\n\nThe API accepts 100 requests per minute."],
  ["docs/platform/novu-for/developers.mdx", "## Developers and engineers\n\nSet up notifications for your app."],
  ["docs/platform/inbox/configuration/styling.mdx", "## Style the Inbox UI elements\n\nChange the component color."],
  ["docs/platform/inbox.mdx", "---\ntitle: 'Inbox - In-App Notification Component'\n---\n\n## What is the composable Inbox architecture?\n\nRender the component in your app."],
  ["docs/platform/how-it-works.mdx", "---\ntitle: 'Product Overview and Architecture'\n---\n\n## Notifications\n\nCreate a workflow."],
])("requires a contributor topic in the path or first heading at %s", (path, text) => {
  expect(docKind(path)).toBeUndefined();
  expect(docKind(path, text)).toBeUndefined();
  expect(documentCandidates({ id: path, at: "2026-05-01T00:00:00Z" }, "doc", text, new Reviewers(), new Gaps())).toEqual([]);
});

it.each([
  ["docs/security-review.md", "# Maintaining the review checklist"],
  ["docs/security/hardening.md", "# Running tests for transport hardening"],
  ["docs/html/working-copy.rst", "Building from source\n===================="],
  ["docs/html/bundles.adoc", "= Release process"],
  ["docs/setup.mdx", "# Development setup"],
  ["docs/workspace.mdx", "# Developing this package"],
  ["docs/workspace.mdx", "# Developer guide for this project"],
  ["docs/workspace.mdx", "# Developer setup"],
  ["docs/workspace.mdx", "# Code style"],
  ["docs/workspace.mdx", "# Style guide"],
  ["docs/workspace.mdx", "# Coding conventions"],
])("accepts a contributor first heading at %s", (path, text) => {
  expect(docKind(path)).toBeUndefined();
  expect(docKind(path, text)).toBe("doc");
  expect(documentCandidates({ id: path, at: "2026-05-01T00:00:00Z" }, "doc", text + "\n\nUse the repository checks.",
    new Reviewers(), new Gaps())).toMatchObject([{ text: "Use the repository checks." }]);
});

it("keeps contributor titles and headings in titled MDX pages", () => {
  const path = "docs/workspace.mdx";
  for (const [title, section] of [["Development setup", "Prerequisites"], ["Project handbook", "Contributing"]]) {
    const text = `---\ntitle: "${title}"\n---\n\n## ${section}\n\nUse the repository checks.`;
    expect(docKind(path, text)).toBe("doc");
    expect(documentCandidates({ id: path, at: "2026-05-01T00:00:00Z" }, "doc", text, new Reviewers(), new Gaps()))
      .toContainEqual(expect.objectContaining({ text: "Use the repository checks." }));
  }
  expect(docKind(path, "---\ntitle: [invalid\n---\n\n# Contributing\n")).toBe("doc");
});

it("reads the first title, not a heading hidden in a fence or a quote", () => {
  const hidden = "```\n# Contributing\n```\n\n# Installation\n";
  const quoted = "> # Contributing\n";
  const fencedOnly = "```\n# Local setup\n```\n";
  const matter = "---\ntitle: notes\n---\n\n# Architecture of the worker\n";
  const marked = "# **Contributing**\n";
  const linked = "# [Running tests](https://example.com/tests)\n";
  const indented = "    # Contributing\n";
  expect(docKind("docs/topic.md", hidden)).toBeUndefined();
  expect(docKind("docs/topic.md", quoted)).toBeUndefined();
  expect(docKind("docs/topic.md", fencedOnly)).toBeUndefined();
  expect(docKind("docs/topic.md", indented)).toBeUndefined();
  expect(docKind("docs/topic.md", matter)).toBe("doc");
  expect(docKind("docs/topic.md", marked)).toBe("doc");
  expect(docKind("docs/topic.md", linked)).toBe("doc");
  expect(docKind("docs/topic.md", "Contributing\n============\n")).toBe("doc");
});

it("keeps a dedicated AI usage policy passage in the contributor docs input", () => {
  const point = { id: ".github/ai-usage-policy.md", at: "2026-05-01T00:00:00Z" };
  const text = "Disclose tool use in the pull request.";
  expect(documentCandidates(point, "doc", "# AI Usage Policy\n\n" + text, new Reviewers(), new Gaps()))
    .toMatchObject([{ text, document: { consumerUsage: false } }]);
});
