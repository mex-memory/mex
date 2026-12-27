import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkDependencies } from "../src/drift/checkers/dependency.js";
import type { Claim } from "../src/types.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mex-cargo-go-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const claim = (value: string, kind: Claim["kind"] = "dependency"): Claim =>
  ({ kind, value, source: "test.md", line: 1, section: null, negated: false });

const cargo = (content: string): void => {
  writeFileSync(join(root, "Cargo.toml"), content);
};
const gomod = (content: string): void => {
  writeFileSync(join(root, "go.mod"), content);
};

describe("Cargo.toml dependencies (#326)", () => {
  it("reads crates from the dependencies table", () => {
    cargo([
      "[package]",
      'name = "svc"',
      'version = "0.1.0"',
      "",
      "[dependencies]",
      'serde = "1.0"',
      'tokio = { version = "1.35", features = ["full"] }',
    ].join("\n"));
    const issues = checkDependencies([claim("serde"), claim("tokio")], root);
    expect(issues).toEqual([]);
  });

  it("reads crates from the dev-dependencies and build-dependencies tables", () => {
    cargo([
      "[dev-dependencies]",
      'criterion = "0.5"',
      "",
      "[build-dependencies]",
      'cc = "1.0"',
    ].join("\n"));
    const issues = checkDependencies([claim("criterion"), claim("cc")], root);
    expect(issues).toEqual([]);
  });

  it("reads a crate from a target-specific table", () => {
    cargo([
      "[target.'cfg(unix)'.dependencies]",
      'nix = "0.27"',
    ].join("\n"));
    expect(checkDependencies([claim("nix")], root)).toEqual([]);
  });

  it("matches a crate whose name Cargo normalizes with an underscore", () => {
    cargo(["[dependencies]", 'serde_json = "1.0"'].join("\n"));
    // Cargo accepts `serde_json` and `serde-json` for the same crate.
    expect(checkDependencies([claim("serde-json")], root)).toEqual([]);
  });

  it("reads a crate whose inline table spans several lines", () => {
    cargo([
      "[dependencies]",
      "serde = {",
      '  version = "1.0",',
      '  features = ["derive"],',
      "}",
    ].join("\n"));
    expect(checkDependencies([claim("serde")], root)).toEqual([]);
  });

  it("reads a crate that declares no version of its own", () => {
    cargo(["[dependencies]", 'serde = { features = ["derive"] }'].join("\n"));
    expect(checkDependencies([claim("serde")], root)).toEqual([]);
  });

  it("reports a crate the manifest does not declare", () => {
    cargo(["[dependencies]", 'serde = "1.0"'].join("\n"));
    const issues = checkDependencies([claim("serde"), claim("tokio")], root);
    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe("DEPENDENCY_MISSING");
    expect(issues[0].claim?.value).toBe("tokio");
  });

  it("checks a claimed crate version against the manifest", () => {
    cargo(["[dependencies]", 'serde = "1.0.5"'].join("\n"));
    expect(checkDependencies([claim("serde 1.0.5", "version")], root)).toEqual([]);
    const issues = checkDependencies([claim("serde 2.0.0", "version")], root);
    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe("VERSION_MISMATCH");
  });

  it("reads a crate renamed with a package key under its crate name", () => {
    cargo([
      "[dependencies]",
      'serde = { version = "1.0", package = "serde_really" }',
    ].join("\n"));
    // The manifest resolves the dependency to the `serde_really` crate.
    expect(checkDependencies([claim("serde_really")], root)).toEqual([]);
    // The name the code uses it under resolves to the same crate.
    expect(checkDependencies([claim("serde")], root)).toEqual([]);
  });

  it("reads a crate renamed with a package key across several lines", () => {
    cargo([
      "[dependencies]",
      "serde = {",
      '  version = "1.0",',
      '  package = "serde_really",',
      "}",
    ].join("\n"));
    expect(checkDependencies([claim("serde_really")], root)).toEqual([]);
    expect(checkDependencies([claim("serde")], root)).toEqual([]);
  });

  it("reads a crate from the workspace dependencies table", () => {
    cargo([
      "[workspace]",
      'members = ["crates/core"]',
      "",
      "[workspace.dependencies]",
      'serde = "1.0"',
    ].join("\n"));
    expect(checkDependencies([claim("serde")], root)).toEqual([]);
  });

  it("reads crates that have a table of their own", () => {
    cargo([
      "[dependencies.regex-automata]",
      'version = "0.4.0"',
      "default-features = false",
      "",
      "[target.'cfg(windows)'.dependencies.winapi-util]",
      'version = "0.1.6"',
      "",
      "[dev-dependencies.renamed]",
      'package = "real-crate"',
      'version = "2.0.0"',
    ].join("\n"));
    const issues = checkDependencies([
      claim("regex-automata"), claim("winapi-util"), claim("renamed"), claim("real_crate"),
      claim("regex-automata 0.4.0", "version"), claim("real-crate 2.0.0", "version"),
      claim("default-features"), claim("regex-automata 9.9.9", "version"),
    ], root);
    expect(issues.map((issue) => [issue.code, issue.claim?.value])).toEqual([
      ["DEPENDENCY_MISSING", "default-features"],
      ["VERSION_MISMATCH", "regex-automata 9.9.9"],
    ]);
  });

  it("reads crates declared with dotted keys", () => {
    cargo(["[dependencies]", "serde.workspace = true", 'tokio.version = "1.35"', "tokio.features = [", '  "full",', "]"].join("\n"));
    expect(checkDependencies([claim("serde"), claim("tokio"), claim("tokio 1.35", "version")], root)).toEqual([]);
    expect(checkDependencies([claim("full")], root)).toHaveLength(1);
  });

  it("checks an inherited version against the workspace that declares it", () => {
    mkdirSync(join(root, "api"), { recursive: true });
    writeFileSync(join(root, "api/Cargo.toml"), "[dependencies]\nserde = { workspace = true }\ntokio.workspace = true\n");
    cargo('[workspace.dependencies]\nserde = "1.0.5"\ntokio = { version = "1.35", features = ["full"] }\n');
    expect(checkDependencies([claim("serde 1.0.5", "version"), claim("tokio 1.35", "version")], root)).toEqual([]);
    expect(checkDependencies([claim("serde 2.0.0", "version")], root)).toHaveLength(1);
  });

  it("reads a package key that follows a features list on later lines", () => {
    cargo(["[dependencies]", 'my_alias = { version = "1.0", features = [', '  "derive",', '], package = "real-crate" }', 'cc = "1"'].join("\n"));
    expect(checkDependencies([claim("real-crate"), claim("my-alias"), claim("cc")], root)).toEqual([]);
  });

  it("keeps reading at the next table when an inline table is never closed", () => {
    cargo(["[dependencies]", 'serde = {', '  version = "1.0"', "", "[dev-dependencies]", 'criterion = "0.5"'].join("\n"));
    expect(checkDependencies([claim("serde"), claim("criterion")], root)).toEqual([]);
  });

  it("does not take a crate or a module for an npm or Python package", () => {
    cargo('[dependencies]\nserde = "1.0"\n');
    gomod("module example.com/svc\n\nrequire (\n\tgioui.org v0.7.1\n\tgithub.com/spf13/cobra v1.8.0\n)\n");
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { express: "4.18.0" } }));
    for (const ecosystem of ["npm", "python"] as const) {
      const issues = checkDependencies(["serde", "gioui.org", "cobra"].map((name) => ({ ...claim(name), ecosystem })), root);
      expect(issues.map((issue) => issue.code)).toEqual(Array(3).fill("DEPENDENCY_MISSING"));
    }
  });
});

describe("go.mod dependencies (#326)", () => {
  it("reads modules from a require block", () => {
    gomod([
      "module example.com/svc",
      "",
      "go 1.22",
      "",
      "require (",
      "\tgithub.com/spf13/cobra v1.8.0",
      "\tgolang.org/x/sync v0.5.0",
      ")",
    ].join("\n"));
    const issues = checkDependencies([claim("github.com/spf13/cobra"), claim("golang.org/x/sync")], root);
    expect(issues).toEqual([]);
  });

  it("reads a module required on a single line", () => {
    gomod([
      "module example.com/svc",
      "",
      "require github.com/spf13/cobra v1.8.0",
    ].join("\n"));
    expect(checkDependencies([claim("github.com/spf13/cobra")], root)).toEqual([]);
  });

  it("reads a module marked indirect", () => {
    gomod([
      "module example.com/svc",
      "",
      "require (",
      "\tgithub.com/spf13/cobra v1.8.0 // indirect",
      ")",
    ].join("\n"));
    expect(checkDependencies([claim("github.com/spf13/cobra")], root)).toEqual([]);
  });

  it("matches a module named by its last path segment", () => {
    gomod([
      "module example.com/svc",
      "",
      "require github.com/spf13/cobra v1.8.0",
    ].join("\n"));
    expect(checkDependencies([claim("cobra")], root)).toEqual([]);
  });

  it("reports a module the manifest does not require", () => {
    gomod([
      "module example.com/svc",
      "",
      "require github.com/spf13/cobra v1.8.0",
    ].join("\n"));
    const issues = checkDependencies([claim("github.com/spf13/cobra"), claim("github.com/gin-gonic/gin")], root);
    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe("DEPENDENCY_MISSING");
    expect(issues[0].claim?.value).toBe("github.com/gin-gonic/gin");
  });

  it("checks a claimed module version against the manifest", () => {
    gomod([
      "module example.com/svc",
      "",
      "require github.com/spf13/cobra v1.8.0",
    ].join("\n"));
    expect(checkDependencies([claim("github.com/spf13/cobra v1.8.0", "version")], root)).toEqual([]);
    const issues = checkDependencies([claim("github.com/spf13/cobra v2.0.0", "version")], root);
    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe("VERSION_MISMATCH");
  });

  it("names a module that carries a major version suffix by its package", () => {
    gomod([
      "module example.com/svc",
      "",
      "require github.com/go-chi/chi/v5 v5.0.0",
    ].join("\n"));
    // `v5` is the module path's major version, not a package of its own.
    expect(checkDependencies([claim("chi")], root)).toEqual([]);
    expect(checkDependencies([claim("github.com/go-chi/chi/v5")], root)).toEqual([]);
  });

  it("matches a module written without its major version", () => {
    gomod("module example.com/svc\n\nrequire (\n\tgithub.com/go-chi/chi/v5 v5.0.0\n\tgopkg.in/yaml.v3 v3.0.1\n)\n");
    expect(checkDependencies([
      claim("github.com/go-chi/chi"), claim("yaml"), claim("yaml.v3"), claim("gopkg.in/yaml.v3"),
    ], root)).toEqual([]);
    expect(checkDependencies([claim("v5")], root)).toHaveLength(1);
  });

  it("reads a module path with a tilde", () => {
    gomod("module example.com/svc\n\nrequire (\n\tgithub.com/spf13/cobra v1.8.0\n\tgit.sr.ht/~sbinet/gg v0.6.0\n)\n");
    expect(checkDependencies([claim("gg")], root)).toEqual([]);
  });
});

describe("manifest discovery across ecosystems (#326)", () => {
  it("reads a nested Cargo.toml", () => {
    mkdirSync(join(root, "crates/core"), { recursive: true });
    writeFileSync(join(root, "crates/core/Cargo.toml"), ["[dependencies]", 'serde = "1.0"'].join("\n"));
    expect(checkDependencies([claim("serde")], root)).toEqual([]);
  });

  it("reads a nested go.mod", () => {
    mkdirSync(join(root, "services/api"), { recursive: true });
    writeFileSync(join(root, "services/api/go.mod"), [
      "module example.com/api",
      "",
      "require github.com/spf13/cobra v1.8.0",
    ].join("\n"));
    expect(checkDependencies([claim("github.com/spf13/cobra")], root)).toEqual([]);
  });

  it("reads every ecosystem in one repository", () => {
    cargo(["[dependencies]", 'serde = "1.0"'].join("\n"));
    gomod([
      "module example.com/svc",
      "",
      "require github.com/spf13/cobra v1.8.0",
    ].join("\n"));
    writeFileSync(join(root, "pyproject.toml"), '[project]\nname = "svc"\ndependencies = ["httpx>=0.27"]\n');
    const issues = checkDependencies([claim("serde"), claim("github.com/spf13/cobra"), claim("httpx")], root);
    expect(issues).toEqual([]);
  });

  it("still reports a dependency missing from every ecosystem", () => {
    cargo(["[dependencies]", 'serde = "1.0"'].join("\n"));
    gomod([
      "module example.com/svc",
      "",
      "require github.com/spf13/cobra v1.8.0",
    ].join("\n"));
    const issues = checkDependencies([claim("nonexistent-package")], root);
    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe("DEPENDENCY_MISSING");
  });
});
