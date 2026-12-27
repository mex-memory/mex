package delivery

import (
	"os"
	"path/filepath"
	"testing"
)

func coverRepo(t *testing.T, files map[string]string) *scriptCover {
	t.Helper()
	root := t.TempDir()
	for rel, text := range files {
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return newScriptCover(root)
}

func TestCommandCoverProbes(t *testing.T) {
	lintMake := coverRepo(t, map[string]string{"Makefile": "check:\n\teslint .\n"})
	if commandCoversTests("make check", lintMake) || testCommand("make check") {
		t.Fatal("a lint-only make check counted as tests")
	}
	if commandCoversTests("mvn verify -DskipTests", newScriptCover(t.TempDir())) {
		t.Fatal("mvn verify -DskipTests counted as tests")
	}
	if commandCoversTests("./gradlew assemble", newScriptCover(t.TempDir())) || testCommand("./gradlew assemble") {
		t.Fatal("gradle assemble counted as tests")
	}
	if commandCoversTests("ctest -N", newScriptCover(t.TempDir())) || testCommand("ctest -N") {
		t.Fatal("ctest -N counted as tests")
	}
	for _, command := range []string{"go test -list .", "go test -run=X -list=Y ./...", "go test --list .", "cargo test --no-run", "dotnet test --list-tests", "pytest --collect-only"} {
		if commandCoversTests(command, newScriptCover(t.TempDir())) || testCommand(command) {
			t.Errorf("%s counted as test execution", command)
		}
	}
	if !testCommand("go test ./list") {
		t.Error("a package named list counted as listing tests")
	}
	echo := coverRepo(t, map[string]string{"scripts/lint.mjs": "console.log('--test')\nconsole.log('npm test')\n"})
	if commandCoversTests("echo \"npm test --test\"", echo) || commandCoversTests("node scripts/lint.mjs", echo) {
		t.Fatal("an echo of --test counted as tests")
	}
	filtered := coverRepo(t, map[string]string{
		"package.json":              "{\n  \"name\": \"root\",\n  \"workspaces\": [\"packages/*\"]\n}\n",
		"packages/api/package.json": "{\n  \"name\": \"@acme/api\",\n  \"scripts\": {\"test\": \"eslint .\"}\n}\n",
	})
	if commandCoversTests("pnpm --filter @acme/api test", filtered) {
		t.Fatal("a filtered package whose test script lints counted as tests")
	}
	if !filtered.notTests["pnpm --filter @acme/api test"] {
		t.Fatal("the lint script was left able to match a test file by name")
	}
}

func TestCommandCoverReadsTheBody(t *testing.T) {
	files := map[string]string{
		"Makefile":          "ci: test\ntest:\n\tpython -m pytest tests\nrichtest:\n\trichgo test ./...\ncheck:\n\teslint .\n",
		"scripts/ci.mjs":    "node scripts/test.mjs\n",
		"scripts/test.mjs":  "execFileSync(process.execPath, ['--test'])\n",
		"scripts/check.mjs": "import { execFileSync } from 'node:child_process';\nexecFileSync(process.execPath, ['--test']);\n",
		"package.json":      "{\"scripts\":{\"check\":\"node scripts/check.mjs\",\"test\":\"tsc && vp test --run\",\"lint\":\"vp check\"}}",
		"justfile":          "unit:\n    cargo test\n",
		"Taskfile.yml":      "version: \"3\"\ntasks:\n  test:\n    cmds:\n      - go test ./...\n",
		"Rakefile":          "task default: :test\nMinitest::TestTask.create\n",
		"composer.json":     "{\"scripts\":{\"test\":[\"@phpunit\",\"@phpcs\"],\"phpunit\":\"phpunit\"}}",
		"tests/runtests.py": "from django.test.runner import get_runner\n",
		"Makefile.toml":     "[tasks.ci]\ndependencies = [\"test\"]\n\n[tasks.test]\ncommand = \"cargo\"\nargs = [\"test\"]\n",
	}
	for _, command := range []string{
		"make ci", "make richtest", "node scripts/ci.mjs", "npm run check", "pnpm run test",
		"./gradlew check", "./gradlew build", "mvn verify", "mvn -DskipTests=false verify",
		"go test ./...", "just unit", "task test", "bundle exec rake", "composer test",
		"python tests/runtests.py", "cargo make ci",
	} {
		if !commandCoversTests(command, coverRepo(t, files)) {
			t.Errorf("%s did not count as tests", command)
		}
	}
	repo := coverRepo(t, files)
	if commandCoversTests("pnpm run lint", repo) || commandCoversTests("make check", repo) {
		t.Fatal("a lint command counted as tests")
	}
	if commandCoversTests("npm test src/a.test.ts", repo) {
		t.Fatal("a named file was treated as the whole suite")
	}
}
