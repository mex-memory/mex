import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RepoFiles } from "../../recipes/source.js";
import { checkSpan, ciCheckCommand, ciKnownFrom, finishHit, isNotFullCheck, resolveCiLine } from "../commands.js";

const temps: string[] = [];
afterAll(() => { for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true }); });

function repo(files: Record<string, string> = {}): RepoFiles {
  const root = mkdtempSync(join(tmpdir(), "mex-cmd-"));
  temps.push(root);
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return new RepoFiles(root);
}

describe("repo check commands", () => {
  it("records a test runner where the command starts, and not a compile, an assemble, or a skipped test", () => {
    const files = repo({
      gradlew: "#!/bin/sh\n",
      "pom.xml": "<project></project>\n",
      "go.mod": "module example.com/app\n",
      "Cargo.toml": "[package]\nname = \"app\"\n",
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.16)\n",
      "app.csproj": "<Project></Project>\n",
    });
    expect(ciCheckCommand(files, "./gradlew check")).toBe("./gradlew check");
    expect(ciCheckCommand(files, "./gradlew build")).toBe("./gradlew build");
    expect(ciCheckCommand(files, "./gradlew assemble")).toBeUndefined();
    expect(ciCheckCommand(files, "./gradlew check -x test")).toBeUndefined();
    expect(ciCheckCommand(files, "mvn verify")).toBe("mvn verify");
    expect(ciCheckCommand(files, "mvn verify javadoc:jar")).toBe("mvn verify javadoc:jar");
    expect(ciCheckCommand(files, "mvn -DskipTests=false verify")).toBe("mvn -DskipTests=false verify");
    expect(ciCheckCommand(files, "mvn verify -DskipTests")).toBeUndefined();
    expect(ciCheckCommand(files, "mvn verify -Dmaven.test.skip=true")).toBeUndefined();
    expect(ciCheckCommand(files, "mvn compile")).toBeUndefined();
    expect(ciCheckCommand(files, "go test ./...")).toBe("go test ./...");
    expect(ciCheckCommand(files, "go test -c")).toBeUndefined();
    expect(ciCheckCommand(files, "cargo test --workspace")).toBe("cargo test --workspace");
    expect(ciCheckCommand(files, "cargo build")).toBeUndefined();
    expect(ciCheckCommand(files, "ctest --output-on-failure")).toBe("ctest --output-on-failure");
    expect(ciCheckCommand(files, "dotnet test")).toBe("dotnet test");
    expect(ciCheckCommand(files, "pytest -q")).toBe("pytest -q");
    expect(isNotFullCheck("mvn compile")).toBe(true);
    expect(isNotFullCheck("./gradlew assemble")).toBe(true);
    expect(isNotFullCheck("mvn verify")).toBe(false);
  });

  it("does not treat an echo, a comment, or an argument as the runner", () => {
    const files = repo();
    expect(ciCheckCommand(files, "echo npm test")).toBeUndefined();
    expect(ciCheckCommand(files, "echo \"--test\"")).toBeUndefined();
    expect(ciCheckCommand(files, "echo \"running npm test\"")).toBeUndefined();
    expect(ciCheckCommand(files, "# npm test")).toBeUndefined();
    expect(ciCheckCommand(files, "eslint . --rule no-test")).toBeUndefined();
    expect(ciCheckCommand(files, "pnpm --filter api test")).toBeUndefined();
  });

  it("normalizes a cargo expression and drops other Actions tokens", () => {
    const files = repo({ "Cargo.toml": "[package]\nname = \"app\"\n" });
    expect(ciCheckCommand(files, "${{ env.CARGO }} test --workspace")).toBe("cargo test --workspace");
    expect(ciCheckCommand(files, "${{ env.CARGO }} test --verbose --workspace ${{ env.TARGET_FLAGS }}")).toBe("cargo test --verbose --workspace");
    expect(ciCheckCommand(files, "mvn verify javadoc:jar ${{ matrix.extra }}")).toBe("mvn verify javadoc:jar");
    expect(ciCheckCommand(files, "ctest -C ${{matrix.build_type}} -V")).toBe("ctest -V");
    expect(ciCheckCommand(files, "ctest -j `nproc` --test-dir ../build")).toBe("ctest -j --test-dir ../build");
    expect(ciCheckCommand(files, "ctest -N")).toBeUndefined();
    expect(ciCheckCommand(files, "vendor/bin/phpunit ${{ matrix.analysis && '--coverage-clover clover.xml' || '--no-coverage' }}")).toBe("vendor/bin/phpunit");
  });

  it("reads a make, just, or task recipe instead of trusting the target name", () => {
    const files = repo({
      Makefile: "check:\n\teslint .\nci:\n\tpython -m pytest tests\nrichtest:\n\trichgo test ./...\nfmt:\n\tgofmt -w .\n",
      justfile: "fmt:\n    echo lint\nunit:\n    cargo test\n",
      "Taskfile.yml": "version: \"3\"\ntasks:\n  test:\n    cmds:\n      - go test ./...\n  lint:\n    cmds:\n      - echo lint\n",
    });
    expect(ciCheckCommand(files, "make check")).toBe("make check");
    expect(ciCheckCommand(files, "make ci")).toBe("make ci");
    expect(ciCheckCommand(files, "make richtest")).toBe("make richtest");
    expect(ciCheckCommand(files, "RICHGO_FORCE_COLOR=1 PATH=$HOME/go/bin/:$PATH make richtest")).toBe("make richtest");
    expect(ciCheckCommand(files, "make fmt")).toBeUndefined();
    expect(ciCheckCommand(files, "just fmt")).toBeUndefined();
    expect(ciCheckCommand(files, "just unit")).toBe("just unit");
    expect(ciCheckCommand(files, "task test")).toBe("task test");
    expect(ciCheckCommand(files, "task lint")).toBeUndefined();
  });

  it("follows a make prerequisite to the recipe that runs the tests", () => {
    const files = repo({ Makefile: "suite: fmt test\nfmt:\n\teslint .\ntest:\n\tgo test ./...\n" });
    expect(ciCheckCommand(files, "make suite")).toBe("make suite");
  });

  it("records rake, composer, cargo make, and a python test file from what they run", () => {
    const files = repo({
      Rakefile: "task default: :test\nMinitest::TestTask.create\n",
      "composer.json": JSON.stringify({ scripts: { test: ["@phpunit", "@phpcs"], phpunit: "phpunit", phpcs: "phpcs" } }),
      "Makefile.toml": "[tasks.ci]\ndependencies = [\"test\"]\n\n[tasks.test]\ncommand = \"cargo\"\nargs = [\"test\"]\n",
      "xtask/Cargo.toml": "[package]\nname = \"xtask\"\n",
      "xtask/src/main.rs": "fn main() {\n    let _ = Command::new(\"cargo\").arg(\"test\");\n}\n",
      "tests/runtests.py": "from django.test.runner import get_runner\n",
      "scripts/check.mjs": "console.log('--test')\n",
      "scripts/echo.mjs": "echo npm test\n",
    });
    expect(ciCheckCommand(files, "bundle exec rake")).toBe("bundle exec rake");
    expect(ciCheckCommand(files, "composer test")).toBe("composer test");
    expect(ciCheckCommand(files, "composer phpcs")).toBeUndefined();
    expect(ciCheckCommand(files, "cargo make ci")).toBe("cargo make ci");
    expect(ciCheckCommand(files, "cargo xtask ci")).toBe("cargo xtask ci");
    expect(ciCheckCommand(files, "python -Wall tests/runtests.py")).toBe("python -Wall tests/runtests.py");
    expect(ciCheckCommand(files, "node scripts/check.mjs")).toBe("node scripts/check.mjs");
    expect(ciCheckCommand(files, "node scripts/echo.mjs")).toBeUndefined();
    expect(ciCheckCommand(files, "turbo run test")).toBe("turbo run test");
    expect(ciCheckCommand(files, "npx nx run-many -t test")).toBe("npx nx run-many -t test");
    expect(ciCheckCommand(files, "turbo run build")).toBeUndefined();
  });

  it("points a finish line at the script or the definition, and ignores an echo", () => {
    const files = repo({
      "scripts/check.mjs": "console.log('lint')\n",
      gradlew: "#!/bin/sh\n",
      "go.mod": "module example.com/app\n",
      "composer.json": JSON.stringify({ scripts: { test: "phpunit" } }),
    });
    expect(finishHit(files, "node scripts/check.mjs")).toEqual({ command: "node scripts/check.mjs", file: "scripts/check.mjs", pointer: "/" });
    expect(finishHit(files, "./gradlew check")).toEqual({ command: "./gradlew check", file: "gradlew", pointer: "/" });
    expect(finishHit(files, "go test ./...")).toEqual({ command: "go test ./...", file: "go.mod", pointer: "/" });
    expect(finishHit(files, "composer test")?.file).toBe("composer.json");
    expect(finishHit(files, "composer test")?.pointer).toBe("/scripts/test");
    expect(finishHit(files, "echo \"--test\"")).toBeUndefined();
    expect(finishHit(files, "npm run check")).toBeUndefined();
    expect(finishHit(files, "./gradlew assemble")).toBeUndefined();
    expect(finishHit(files, "mvn verify -DskipTests")).toBeUndefined();
  });

  it("tells a full run from a feature run, a filter, and a lint step", () => {
    expect(checkSpan("pnpm run check")).toEqual({ kind: "full", script: true, umbrella: true });
    expect(checkSpan("pnpm run test")).toEqual({ kind: "full", script: true });
    expect(checkSpan("pnpm run test:bun")).toEqual({ kind: "narrow" });
    expect(checkSpan("pnpm --filter @hono/deno run test:deno")).toEqual({ kind: "narrow" });
    expect(checkSpan("cargo test --verbose --workspace")).toEqual({ kind: "full" });
    expect(checkSpan("cargo test --verbose --workspace --features pcre2")).toEqual({ kind: "extra", note: "with the pcre2 feature" });
    expect(checkSpan("cargo test --manifest-path crates/cli/Cargo.toml --lib print_hostname").kind).toBe("narrow");
    expect(checkSpan("pytest")).toEqual({ kind: "full" });
    expect(checkSpan("pytest -k unit").kind).toBe("narrow");
    expect(checkSpan("python -Wall tests/runtests.py -v2")).toEqual({ kind: "full" });
    expect(checkSpan("python -Wall tests/runtests.py -v2 sphinx_tests").kind).toBe("narrow");
    expect(checkSpan("python -m unittest discover -v -s scripts/").kind).toBe("narrow");
    expect(checkSpan("mvn verify javadoc:jar")).toEqual({ kind: "full" });
    expect(checkSpan("mvn clean test --projects gson").kind).toBe("narrow");
    expect(checkSpan("make lint").kind).toBe("side");
    expect(checkSpan("make ci")).toEqual({ kind: "full" });
    expect(checkSpan("node scripts/ci.ts refresh")).toEqual({ kind: "full" });
    expect(checkSpan("pnpm exec pytest").kind).toBe("full");
    expect(checkSpan("pnpm exec pytest").script).not.toBe(true);
  });

  it("does not erase a required runner selector or take a later argument as its value", () => {
    const files = repo({ "tox.ini": "[tox]\n" });
    const many = ciKnownFrom({}, { strategy: { matrix: { job: ["unit", "lint"] } } }, {});
    for (const line of [
      "tox -e ${{ matrix.job }}", 'uv run tox -e "${{ matrix.job }}" -v', "tox -e py-${{ matrix.job }}",
      "tox --env=${{ matrix.job }}", "tox -e ${{ matrix.job }} tests", "tox -e", "tox -e -- tests",
      "tox -epy${{ matrix.python }}", "tox -e${{ matrix.job }}", "tox -e $MISSING",
      "python -m pytest -k ${{ matrix.job }} tests", "nox -s ${{ matrix.job }}",
    ]) {
      expect(resolveCiLine(line, many), line).toBeUndefined();
      expect(ciCheckCommand(files, line), line).toBeUndefined();
    }
    const one = ciKnownFrom({}, { strategy: { matrix: { job: ["unit"] } } }, {});
    expect(resolveCiLine("tox -e ${{ matrix.job }}", one)).toBe("tox -e unit");
    expect(resolveCiLine("tox -e unit ${{ matrix.extra }}", many)).toBe("tox -e unit");
    expect(ciCheckCommand(files, "tox -e unit")).toBe("tox -e unit");
    expect(ciCheckCommand(files, "tox -epy311")).toBe("tox -epy311");
    expect(resolveCiLine("tox -- -e")).toBe("tox -- -e");
    expect(resolveCiLine("pytest -q ${{ matrix.extra }}", many)).toBe("pytest -q");
  });

  it("fills a shell variable from one env or matrix value and drops the rest", () => {
    const known = ciKnownFrom(
      {},
      { env: { TASK: "${{ inputs.task || 'refresh' }}", OTHER: "${{ matrix.task }}" }, strategy: { matrix: { task: ["rebuild"], os: ["linux", "mac"] } } },
      {},
    );
    expect(resolveCiLine("node scripts/ci.ts \"$TASK\"", known)).toBe("node scripts/ci.ts refresh");
    expect(resolveCiLine("node scripts/ci.ts \"$OTHER\"", known)).toBe("node scripts/ci.ts rebuild");
    expect(resolveCiLine("node scripts/ci.ts \"$MISSING\"", known)).toBeUndefined();
    expect(resolveCiLine("ctest -C ${{matrix.build_type}} -V", known)).toBe("ctest -V");
    expect(resolveCiLine("RICHGO_FORCE_COLOR=1 PATH=$HOME/go/bin/:$PATH make richtest", known)).toBe("make richtest");
    const many = ciKnownFrom({}, { env: { TASK: "${{ matrix.task }}" }, strategy: { matrix: { task: ["refresh", "rebuild"] } } }, {});
    expect(resolveCiLine("node scripts/ci.ts \"$TASK\"", many)).toBeUndefined();
    expect(resolveCiLine("mvn verify javadoc:jar ${{ matrix.extra }}", ciKnownFrom({}, { strategy: { matrix: { include: [{ extra: "-pl gson" }] } } }, {}))).toBe("mvn verify javadoc:jar");
    expect(resolveCiLine("vendor/bin/phpunit ${{ matrix.analysis && '--coverage-clover clover.xml' || '--no-coverage' }}")).toBe("vendor/bin/phpunit");
  });
});
