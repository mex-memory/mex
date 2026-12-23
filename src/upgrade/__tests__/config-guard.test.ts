import { mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shareRepo } from "../../knowledge/__tests__/share-fixtures.js";
import { prepareUpgrade } from "../plan.js";

const now = new Date("2026-11-15T12:00:00Z");
const dummy = "DUMMY_UPGRADE_CONFIG_SECRET";
const safe = '{\n  "scaffold_id": "kept-id",\n  "origin": null\n}\n';
function put(root: string, path: string, text: string) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
function fixture() {
  const f = shareRepo(), root = realpathSync(f.root);
  put(root, ".mex/context/cache.md", "# Cache\nA tracked note for the review branch.\n");
  put(root, ".mex/ROUTER.md", "# Router\n");
  f.git("add", "."); f.git("commit", "-qm", "legacy scaffold");
  return { ...f, root, options: { projectPath: root } };
}
function blocked(plan: ReturnType<typeof prepareUpgrade>, code: "CONFIG_SECRET" | "CONFIG_AMBIGUOUS") {
  expect(plan.ready).toBe(false);
  expect(plan.issues).toContainEqual({ code, path: ".mex/config.json", blocking: true });
  const dumped = JSON.stringify(plan);
  expect(dumped).not.toContain(dummy);
  expect(plan.diff).not.toContain(dummy);
  for (const change of [...plan.tracked, ...plan.local]) {
    expect(change.before ?? "").not.toContain(dummy);
    expect(change.after ?? "").not.toContain(dummy);
  }
}
afterEach(() => { vi.unstubAllEnvs(); });

describe("upgrade config guard", () => {
  it.each([
    { label: "GITHUB_TOKEN", text: `{\n  "scaffold_id": "kept-id",\n  "GITHUB_TOKEN": "${dummy}",\n  "origin": null\n}\n` },
    { label: "escaped GITHUB_TOKEN", text: `{\n  "scaffold_id": "kept-id",\n  "GITHUB\\u005fTOKEN": "${dummy}"\n}\n` },
    { label: "nested pretty TOKEN", text: `{\n  "auth": {\n    "GITHUB_TOKEN":\n      "${dummy}"\n  }\n}\n` },
    { label: "nested SECRET", text: `{\n  "auth": {\n    "CLIENT_SECRET": "${dummy}"\n  }\n}\n` },
  ])("blocks untracked config with $label before review output", ({ text }) => {
    const f = fixture();
    put(f.root, ".mex/config.json", text);
    blocked(prepareUpgrade(f.options, now), "CONFIG_SECRET");
  });

  it.each([
    { label: "untracked", tracked: false },
    { label: "committed", tracked: true },
  ])("blocks $label duplicate api_key ending in null", ({ tracked }) => {
    const f = fixture();
    const text = `{\n  "scaffold_id": "kept-id",\n  "api_key": "${dummy}",\n  "api_key": null\n}\n`;
    put(f.root, ".mex/config.json", text);
    if (tracked) { f.git("add", ".mex/config.json"); f.git("commit", "-qm", "dup config"); }
    blocked(prepareUpgrade(f.options, now), "CONFIG_AMBIGUOUS");
  });

  it("blocks nested and escaped duplicate keys", () => {
    const f = fixture();
    put(f.root, ".mex/config.json", `{\n  "auth": {\n    "api_key": "${dummy}",\n    "api\\u005fkey": null\n  }\n}\n`);
    blocked(prepareUpgrade(f.options, now), "CONFIG_AMBIGUOUS");
  });

  it("blocks a dirty safe checkout over a secret HEAD", () => {
    const f = fixture();
    put(f.root, ".mex/config.json", `{\n  "scaffold_id": "kept-id",\n  "GITHUB_TOKEN": "${dummy}"\n}\n`);
    f.git("add", ".mex/config.json"); f.git("commit", "-qm", "secret config");
    put(f.root, ".mex/config.json", safe);
    blocked(prepareUpgrade(f.options, now), "CONFIG_SECRET");
  });

  it("blocks a dirty secret checkout over a sanitized HEAD", () => {
    const f = fixture();
    put(f.root, ".mex/config.json", safe);
    f.git("add", ".mex/config.json"); f.git("commit", "-qm", "safe config");
    put(f.root, ".mex/config.json", `{\n  "scaffold_id": "kept-id",\n  "api_key": "${dummy}"\n}\n`);
    blocked(prepareUpgrade(f.options, now), "CONFIG_SECRET");
  });

  it("blocks a staged secret config against a sanitized HEAD", () => {
    const f = fixture();
    put(f.root, ".mex/config.json", safe);
    f.git("add", ".mex/config.json"); f.git("commit", "-qm", "safe config");
    put(f.root, ".mex/config.json", `{\n  "scaffold_id": "kept-id",\n  "GITHUB_TOKEN": "${dummy}"\n}\n`);
    f.git("add", ".mex/config.json");
    blocked(prepareUpgrade(f.options, now), "CONFIG_SECRET");
  });

  it("blocks missing current config when HEAD still holds a secret", () => {
    const f = fixture();
    put(f.root, ".mex/config.json", `{\n  "scaffold_id": "kept-id",\n  "GITHUB_TOKEN": "${dummy}"\n}\n`);
    f.git("add", ".mex/config.json"); f.git("commit", "-qm", "secret config");
    unlinkSync(join(f.root, ".mex/config.json"));
    blocked(prepareUpgrade(f.options, now), "CONFIG_SECRET");
  });

  it("keeps malformed current config as invalid JSON rather than a secret finding", () => {
    const f = fixture();
    put(f.root, ".mex/config.json", "{not json");
    const plan = prepareUpgrade(f.options, now);
    expect(plan.ready).toBe(false);
    expect(plan.issues.map(issue => issue.code)).toContain("LEGACY_INVALID_CONFIG");
    expect(plan.issues.map(issue => issue.code)).not.toContain("CONFIG_SECRET");
    expect(plan.issues.map(issue => issue.code)).not.toContain("CONFIG_AMBIGUOUS");
  });

  it("lets a legitimate valid config through", () => {
    const f = fixture();
    put(f.root, ".mex/config.json", safe);
    const plan = prepareUpgrade(f.options, now);
    expect(plan.ready).toBe(true);
    expect(plan.issues.filter(issue => issue.blocking)).toEqual([]);
    expect(plan.local).toContainEqual({ path: ".mex/config.json", before: safe, after: null });
  });

  it("skips the review-branch guard on a personal-only checkout", () => {
    const f = shareRepo(), root = realpathSync(f.root);
    put(root, ".mex/context/cache.md", "# Cache\nA personal untracked note.\n");
    put(root, ".mex/ROUTER.md", "# Router\n");
    put(root, ".mex/config.json", `{\n  "scaffold_id": "kept-id",\n  "GITHUB_TOKEN": "${dummy}"\n}\n`);
    const plan = prepareUpgrade({ projectPath: root }, now);
    expect(plan.tracked).toEqual([]);
    expect(plan.entries.every(entry => entry.level === "personal")).toBe(true);
    expect(plan.issues.map(issue => issue.code)).not.toContain("CONFIG_SECRET");
    expect(JSON.stringify(plan)).not.toContain(dummy);
    expect(plan.diff).not.toContain(dummy);
  });
});
