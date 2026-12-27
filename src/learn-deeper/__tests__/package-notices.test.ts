import { expect, it, vi } from "vitest";
import { PinnedTree } from "../git.js";
import { migrationNotice, readPackageNotices } from "../package-notices.js";

const rst = "Client\n======\n\n.. note::\n\n   This package is being migrated as \x60\x60new-client\x60\x60 to\n"
  + "   \x60org/next <https://github.com/org/next/tree/main/client>\x60_.\n   Future development will happen there.\n";
const md = "# Client\n\n> [!IMPORTANT]\n> This library has moved to [org/next](https://github.com/org/next).\n"
  + "> Future development will continue there.\n";
const manifest = '[project]\nname = "client"\nreadme = "README.rst"\n';
const plan = { origin: { host: "github.com", slug: "org/project" }, until: "2026-05-01T00:00:00.000Z" } as const;
const pinned = (files: Record<string, string | undefined>) => {
  const tree = new PinnedTree("unused", "a".repeat(40), new Map(Object.keys(files).map(path => [path, "b".repeat(40)])));
  vi.spyOn(tree, "read").mockImplementation(async path => files[path]);
  vi.spyOn(tree, "readMany").mockImplementation(async paths => paths.map(path => files[path]));
  vi.spyOn(tree, "lastChanged").mockResolvedValue("2026-04-01T00:00:00.000Z");
  return tree;
};

it("locates complete affirmative notices without delivering a policy or copying the destination", async () => {
  const tree = pinned({
    "pyproject.toml": manifest, "README.rst": rst.replaceAll("\n", "\r\n"), "src/client/tests/a.py": "",
    "src/plugin/pyproject.toml": '[project]\nname = "plugin"\nreadme = { file = "ReadMe.md", content-type = "text/markdown" }',
    "src/plugin/ReadMe.md": md, "src/plugin/test/check.py": "", "src/plugin/lib.py": "",
    "tests/nested/pyproject.toml": "", "tests/nested/src/a.py": "",
  });
  const result = await readPackageNotices(tree, plan);
  expect(result.complete).toBe(true);
  expect(result.proposals).toMatchObject([
    { text: "Package guidance · README.rst#L4-L8", model: "none", anchors: { scope: ["src/**/*.py"] },
      source: { quote: "Future development will happen there." }, evidence: ["pyproject.toml", "README.rst"] },
    { text: "Package guidance · src/plugin/ReadMe.md#L3-L5", model: "none", anchors: { scope: ["src/plugin/test/**/*.py"] } },
  ]);
  for (const p of result.proposals) {
    expect(p.checks?.map(check => check.kind)).toEqual(["scope", "quote", "source", "key", "key"]);
    expect(p.oneLine).toBe(p.text);
  }
  expect(tree.lastChanged).toHaveBeenCalledTimes(4);
  expect(result.proposals[1]?.checks?.slice(-2)).toMatchObject([
    { target: { pointer: "/project/name" }, saw: { value: "plugin" } },
    { target: { pointer: "/project/readme/file" }, saw: { value: "ReadMe.md" } },
  ]);
});

it.each([
  ["consumer guide", rst.replace("This package", "Your application")],
  ["exception", rst.replace("is being", "is not being")],
  ["conditional", rst.replace("will happen", "may happen")],
  ["clipped qualifier", rst + "   Except for existing versions.\n"],
  ["example", "Examples\n\n" + rst],
  ["unknown link", rst.replace("github.com", "github.com.invalid")],
  ["reversal", rst + "\nCorrection. Development has resumed here."],
  ["second decision", rst + "\nWork continues here for 1.x."],
  ["backports", rst + "\nWe accept local backports."],
  ["private", rst + "\n<private>not for sharing</private>"],
  ["generated", rst + "\n<!-- mex:generated -->"],
  ["other block", rst + "\n" + rst],
])("abstains on %s", (_, raw) => {
  expect(migrationNotice("README.rst", raw)).toBeUndefined();
});

it("does not read notices inside Markdown examples or accept malformed links", () => {
  expect(migrationNotice("README.md", "~~~md\n" + md + "~~~")).toBeUndefined();
  expect(migrationNotice("README.md", md.replace("org/next).", "org/../)."))).toBeUndefined();
  expect(migrationNotice("README.md", md.replace(">\u0020Future", "Future"))).toBeUndefined();
});

it("requires the exact local declaration, code, a readable source and current branch", async () => {
  const files = { "pyproject.toml": manifest, "README.rst": rst, "src/client.py": "" };
  for (const declaration of ["", "[project", "[project]\nreadme = 'README.rst'", "[tool]\nreadme = 'README.rst'", manifest.replace("README", "../README"),
    manifest.replace("README", "readme"), manifest + "# <private>"]) {
    expect((await readPackageNotices(pinned({ ...files, "pyproject.toml": declaration }), plan)).proposals).toEqual([]);
  }
  for (const prefix of ["vendor/", "app/examples/", "tests/fixtures/"]) {
    const tree = pinned(Object.fromEntries(Object.entries(files).map(([name, value]) => [prefix + name, value])));
    expect((await readPackageNotices(tree, plan)).proposals).toEqual([]);
  }
  expect((await readPackageNotices(pinned({ ...files, "README.rst": rst + "\nStatus: archived" }), plan)).proposals).toEqual([]);
  expect((await readPackageNotices(pinned({ "pyproject.toml": manifest, "README.rst": rst }), plan)).proposals).toEqual([]);
  for (const key of ["pyproject.toml", "README.rst"]) {
    const tree = pinned({ ...files, [key]: undefined });
    expect(await readPackageNotices(tree, plan)).toEqual({ proposals: [], complete: false });
  }
  const late = pinned(files);
  vi.mocked(late.lastChanged).mockResolvedValueOnce("2026-06-01T00:00:00.000Z");
  expect(await readPackageNotices(late, plan)).toEqual({ proposals: [], complete: false });
  await expect(readPackageNotices(late, plan, AbortSignal.abort())).rejects.toThrow();
});

it("never reports complete coverage when the scan is capped", async () => {
  const files: Record<string, string> = {};
  for (let n = 0; n < 513; n++) {
    files[n + "/pyproject.toml"] = manifest;
    files[n + "/README.rst"] = rst;
  }
  expect(await readPackageNotices(pinned(files), plan)).toEqual({ proposals: [], complete: false });
  for (let n = 0; n < 65; n++) files[n + "/src/client.py"] = "";
  const scan = await readPackageNotices(pinned(files), plan);
  expect(scan.complete).toBe(false);
  expect(scan.proposals).toHaveLength(64);
});
