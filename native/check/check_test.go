package check

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func write(t *testing.T, root, path, content string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(path))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func evaluator(t *testing.T, root string) *Evaluator {
	t.Helper()
	ev, err := NewEvaluator(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ev.Close() })
	return ev
}

// record writes a check against today's files, as a writer would.
func record(t *testing.T, root, kind, role string, target map[string]any) Check {
	t.Helper()
	c, err := evaluator(t, root).Record(kind, role, target)
	if err != nil {
		t.Fatalf("record %s: %v", kind, err)
	}
	return c
}

func verdict(t *testing.T, root string, checks ...Check) Result {
	t.Helper()
	return evaluator(t, root).Evaluate(&Entry{ID: "mx_test01", Status: "active", Checks: checks})
}

const pkg = `{
  "name": "demo",
  "scripts": { "test": "tsc && vitest", "lint": "eslint ." },
  "engines": { "node": ">=22" }
}`

func TestKeyCheck(t *testing.T) {
	root := t.TempDir()
	write(t, root, "package.json", pkg)
	c := record(t, root, "key", Complete, map[string]any{"file": "package.json", "pointer": "/scripts/test"})
	if c.Saw["value"] != "tsc && vitest" || !strings.HasPrefix(c.Files["package.json"], "sha256:") {
		t.Fatalf("recorded %+v", c)
	}

	// Reformatting the file changes its hash but not the value: held.
	write(t, root, "package.json", strings.ReplaceAll(pkg, "  ", "    "))
	if r := verdict(t, root, c); r.Verdict != Held || len(r.Checks[0].FilesChanged) != 1 {
		t.Fatalf("reformatted: %+v", r)
	}
	// A real change to a complete check: broken.
	write(t, root, "package.json", strings.ReplaceAll(pkg, "tsc && vitest", "vitest"))
	if r := verdict(t, root, c); r.Verdict != Broken || r.Checks[0].Status != Fail || r.Checks[0].Now != "vitest" {
		t.Fatalf("changed: %+v", r)
	}
	// The same change to a supporting check only sends it to the judge.
	c.Role = Supporting
	if r := verdict(t, root, c); r.Verdict != Changed {
		t.Fatalf("supporting: %+v", r)
	}
	// The key removed: gone.
	c.Role = Complete
	write(t, root, "package.json", `{"scripts":{}}`)
	if r := verdict(t, root, c); r.Verdict != Broken || r.Checks[0].Status != Gone {
		t.Fatalf("removed: %+v", r)
	}
}

func TestKeyCheckJSONCAndYAML(t *testing.T) {
	root := t.TempDir()
	write(t, root, "tsconfig.json", "{\n  // strict on\n  \"compilerOptions\": { \"strict\": true, \"target\": \"es2022\", },\n}\n")
	write(t, root, ".github/workflows/ci.yml", "jobs:\n  test:\n    runs-on: ubuntu-latest\n    timeout-minutes: 15\n")
	strict := record(t, root, "key", Complete, map[string]any{"file": "tsconfig.json", "pointer": "/compilerOptions/strict"})
	timeout := record(t, root, "key", Complete, map[string]any{"file": ".github/workflows/ci.yml", "pointer": "/jobs/test/timeout-minutes"})
	// Values read back from an entry file are ints, not float64.
	timeout.Saw["value"] = 15
	if r := verdict(t, root, strict, timeout); r.Verdict != Held {
		t.Fatalf("held: %+v", r)
	}
	write(t, root, ".github/workflows/ci.yml", "jobs:\n  test:\n    runs-on: ubuntu-latest\n    timeout-minutes: 30\n")
	if r := verdict(t, root, strict, timeout); r.Verdict != Broken {
		t.Fatalf("broken: %+v", r)
	}
}

func TestCommandCheck(t *testing.T) {
	root := t.TempDir()
	write(t, root, "package.json", pkg)
	write(t, root, "Makefile", "VERSION := 1\n.PHONY: build test\nbuild: deps\n\tgo build ./...\ntest:\n\tgo test ./...\n")
	script := record(t, root, "command", Complete, map[string]any{"run": "npm run lint", "file": "package.json", "pointer": "/scripts/lint"})
	target := record(t, root, "command", Complete, map[string]any{"run": "make build", "file": "Makefile", "pointer": "/build"})
	if r := verdict(t, root, script, target); r.Verdict != Held {
		t.Fatalf("held: %+v", r)
	}
	if _, err := evaluator(t, root).Record("command", Complete, map[string]any{"run": "make VERSION", "file": "Makefile", "pointer": "/VERSION"}); !errors.Is(err, ErrNotRecordable) {
		t.Fatalf("a variable is not a target: %v", err)
	}
	write(t, root, "package.json", `{"scripts":{"test":"vitest"}}`)
	write(t, root, "Makefile", "compile:\n\tgo build ./...\n")
	r := verdict(t, root, script, target)
	if r.Verdict != Broken || r.Checks[0].Status != Gone || r.Checks[1].Status != Gone {
		t.Fatalf("gone: %+v", r)
	}
}

const contributing = `# Contributing

Intro text.

## Dev container

Open the repo in the dev container.
It has Node 22 and Go installed.

### Extensions

The recommended extensions load automatically.

## Releases

Maintainers cut releases.
`

func TestCommandCheckOnAScriptFile(t *testing.T) {
	root := t.TempDir()
	write(t, root, "scripts/check.mjs", "console.log('lint')\n")
	script := record(t, root, "command", Complete, map[string]any{"run": "node scripts/check.mjs", "file": "scripts/check.mjs", "pointer": "/"})
	if r := verdict(t, root, script); r.Verdict != Held {
		t.Fatalf("a non-empty script file is the command: %+v", r)
	}
	write(t, root, "scripts/check.mjs", "console.log('lint')\n// still the same command\n")
	if r := verdict(t, root, script); r.Verdict != Held {
		t.Fatalf("an edit that leaves the script non-empty keeps the check, and must not be changed or broken: %+v", r)
	}
	write(t, root, "scripts/check.mjs", " \n\t")
	if r := verdict(t, root, script); r.Verdict != Broken || r.Checks[0].Status != Gone {
		t.Fatalf("whitespace is not a script: %+v", r)
	}
	if err := os.Remove(filepath.Join(root, "scripts", "check.mjs")); err != nil {
		t.Fatal(err)
	}
	if r := verdict(t, root, script); r.Verdict != Broken || r.Checks[0].Status != Gone {
		t.Fatalf("deleted script: %+v", r)
	}
	write(t, root, "package.json", `{`)
	if _, err := evaluator(t, root).Record("command", Complete, map[string]any{"run": "npm test", "file": "package.json", "pointer": "/scripts/test"}); !errors.Is(err, ErrNotRecordable) {
		t.Fatalf("invalid JSON still can't be recorded: %v", err)
	}
	write(t, root, "package.json", pkg)
	if _, err := evaluator(t, root).Record("command", Complete, map[string]any{"run": "npm test", "file": "package.json", "pointer": "/no/such"}); !errors.Is(err, ErrNotRecordable) {
		t.Fatalf("a missing key was recorded: %v", err)
	}
}

func TestSectionCheck(t *testing.T) {
	root := t.TempDir()
	write(t, root, "CONTRIBUTING.md", contributing)
	c := record(t, root, "section", Complete, map[string]any{"file": "CONTRIBUTING.md", "heading": "Dev container"})

	// Re-wrapping and editing another section: held.
	reflowed := strings.Replace(contributing, "dev container.\nIt has", "dev container. It\nhas", 1)
	reflowed = strings.Replace(reflowed, "Maintainers cut releases.", "Only maintainers cut releases.", 1)
	write(t, root, "CONTRIBUTING.md", strings.ReplaceAll(reflowed, "\n", "\r\n"))
	if r := verdict(t, root, c); r.Verdict != Held {
		t.Fatalf("reflowed: %+v", r)
	}
	// Editing a subsection is editing the section.
	write(t, root, "CONTRIBUTING.md", strings.Replace(contributing, "load automatically", "must be installed by hand", 1))
	if r := verdict(t, root, c); r.Verdict != Broken || r.Checks[0].Status != Fail {
		t.Fatalf("edited: %+v", r)
	}
	// A heading inside a code fence doesn't count; the real one is gone.
	write(t, root, "CONTRIBUTING.md", "# Contributing\n\n```md\n## Dev container\n```\n")
	if r := verdict(t, root, c); r.Checks[0].Status != Gone {
		t.Fatalf("fenced: %+v", r)
	}
}

func TestSetextSection(t *testing.T) {
	data := []byte("Setup\n=====\n\nRun it.\n\nUsage\n-----\nCall it.\n\nOther\n=====\n")
	body, ok := section(data, "Usage")
	if !ok || strings.TrimSpace(body) != "Call it." {
		t.Fatalf("usage: %q %v", body, ok)
	}
	body, ok = section(data, "Setup")
	if !ok || !strings.Contains(body, "Run it.") || !strings.Contains(body, "Call it.") {
		t.Fatalf("setup holds its subsection: %q", body)
	}
}

func TestSourceCheck(t *testing.T) {
	root := t.TempDir()
	write(t, root, "docs/review-4412.md", "Never call the payments API from a hook.\n")
	file := record(t, root, "source", Supporting, map[string]any{"file": "docs/review-4412.md"})
	write(t, root, "docs/review-4412.md", "Never call the payments API\nfrom a hook.\n\n")
	if r := verdict(t, root, file); r.Verdict != Held {
		t.Fatalf("whitespace: %+v", r)
	}
	write(t, root, "docs/review-4412.md", "Call the payments API from a hook if you must.\n")
	if r := verdict(t, root, file); r.Verdict != Changed {
		t.Fatalf("edited supporting source: %+v", r)
	}
}

func TestFloor(t *testing.T) {
	root := t.TempDir()
	write(t, root, "src/cors.ts", "export const defaults = { allowMethods: ['GET'] }\n")
	url := Check{Kind: "source", Role: Complete, Target: map[string]any{"url": "https://example.com/pr/1"}, Saw: map[string]any{"hash": "sha256:x"}}
	if r := verdict(t, root, url); r.Verdict != Unknown || r.Checks[0].Status != Floor {
		t.Fatalf("a URL with no files is unknown: %+v", r)
	}

	hash := hashBytes([]byte("export const defaults = { allowMethods: ['GET'] }\n"))
	value := Check{Kind: "relation", Role: Complete, Target: map[string]any{}, Saw: map[string]any{}, Files: map[string]string{"src/cors.ts": hash}}
	if r := verdict(t, root, value); r.Verdict != Held || r.Inputs["src/cors.ts"] != hash {
		t.Fatalf("unchanged floor: %+v", r)
	}
	write(t, root, "src/cors.ts", "export const defaults = { allowMethods: ['GET', 'POST'] }\n")
	if r := verdict(t, root, value); r.Verdict != Changed || r.Checks[0].FilesChanged[0] != "src/cors.ts" {
		t.Fatalf("changed floor never says held: %+v", r)
	}
	if err := os.Remove(filepath.Join(root, "src", "cors.ts")); err != nil {
		t.Fatal(err)
	}
	if r := verdict(t, root, value); r.Verdict != Changed || r.Inputs["src/cors.ts"] != "missing" {
		t.Fatalf("missing floor: %+v", r)
	}
}

func TestVerdictOrder(t *testing.T) {
	root := t.TempDir()
	write(t, root, "package.json", pkg)
	ok := record(t, root, "key", Complete, map[string]any{"file": "package.json", "pointer": "/name"})
	if r := evaluator(t, root).Evaluate(&Entry{ID: "mx_none01", Status: "active"}); r.Verdict != Unknown {
		t.Fatalf("no checks: %+v", r)
	}
	if r := evaluator(t, root).Evaluate(&Entry{ID: "mx_gone01", Status: "retired", Checks: []Check{ok}}); r.Verdict != Broken {
		t.Fatalf("retired: %+v", r)
	}
	bad := ok
	bad.Saw = map[string]any{"value": "other"}
	bad.Role = Supporting
	if r := verdict(t, root, ok, bad); r.Verdict != Changed {
		t.Fatalf("one supporting failure: %+v", r)
	}
}

// A note that names two scripts holds them as supporting checks. With both
// scripts gone the free checks decide it is broken; nothing waits for a judge.
// One script left, or a gone key that is not a script, still goes to one.
func TestEveryNamedScriptGoneIsBroken(t *testing.T) {
	root := t.TempDir()
	write(t, root, "package.json", `{"name":"shop","scripts":{"test":"vitest","test:unit":"vitest --dir src","lint":"eslint ."}}`)
	unit := record(t, root, "key", Supporting, map[string]any{"file": "package.json", "pointer": "/scripts/test:unit"})
	full := record(t, root, "key", Supporting, map[string]any{"file": "package.json", "pointer": "/scripts/test"})
	run := record(t, root, "command", Supporting, map[string]any{"file": "package.json", "pointer": "/scripts/lint", "run": "npm run lint"})
	name := record(t, root, "key", Supporting, map[string]any{"file": "package.json", "pointer": "/name"})
	write(t, root, "package.json", `{"scripts":{"test":"vitest run","test:quick":"vitest --dir src","lint":"eslint ."}}`)
	if r := verdict(t, root, unit, full); r.Verdict != Changed {
		t.Fatalf("one script left: %+v", r)
	}
	write(t, root, "package.json", `{"scripts":{"test:ci":"vitest","test:quick":"vitest --dir src"}}`)
	if r := verdict(t, root, unit, full, run); r.Verdict != Broken {
		t.Fatalf("every named script gone: %+v", r)
	}
	if r := verdict(t, root, unit, name); r.Verdict != Changed {
		t.Fatalf("a gone key that is not a script is left to the judge: %+v", r)
	}
}

func TestReadsStayInTheCheckout(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "repo")
	write(t, parent, "secret.json", `{"token":"x"}`)
	write(t, root, "package.json", pkg)
	ev := evaluator(t, root)
	for _, file := range []string{"../secret.json", "/etc/passwd", "C:/x.json", "a/../../secret.json"} {
		if _, err := ev.Record("key", Complete, map[string]any{"file": file, "pointer": "/token"}); err == nil {
			t.Fatalf("%s was read", file)
		}
	}
	if err := os.Symlink(filepath.Join(parent, "secret.json"), filepath.Join(root, "link.json")); err == nil {
		if _, err := ev.Record("key", Complete, map[string]any{"file": "link.json", "pointer": "/token"}); err == nil {
			t.Fatal("a link out of the checkout was followed")
		}
	}
}

func TestRecordRefusesWhatDoesNotPass(t *testing.T) {
	root := t.TempDir()
	write(t, root, "README.md", "# Demo\n")
	ev := evaluator(t, root)
	cases := []struct {
		kind   string
		target map[string]any
	}{
		{"key", map[string]any{"file": "missing.json", "pointer": "/a"}},
		{"command", map[string]any{"run": "npm test", "file": "package.json", "pointer": "/scripts/test"}},
		{"section", map[string]any{"file": "README.md", "heading": "Install"}},
		{"source", map[string]any{"url": "https://example.com"}},
		{"value", map[string]any{"file": "README.md", "symbol": "x"}},
		{"relation", map[string]any{"query": "imports", "from": "a/**", "to": "b/**"}},
	}
	for _, c := range cases {
		if _, err := ev.Record(c.kind, Complete, c.target); !errors.Is(err, ErrNotRecordable) {
			t.Fatalf("%s %v: %v", c.kind, c.target, err)
		}
	}
	if _, err := ev.Record("section", "strong", map[string]any{"file": "README.md", "heading": "Demo"}); err == nil {
		t.Fatal("unknown role accepted")
	}
}

func TestDatesReadAsText(t *testing.T) {
	root := t.TempDir()
	write(t, root, "release.yml", "released: 2026-11-14\n")
	c := record(t, root, "key", Complete, map[string]any{"file": "release.yml", "pointer": "/released"})
	if c.Saw["value"] != "2026-11-14" {
		t.Fatalf("saw %#v", c.Saw["value"])
	}
	e, err := ParseEntry([]byte(strings.Replace(entryFile, `saw: {value: "tsc && vitest"}`, "saw: {value: 2026-11-14}", 1)))
	if err != nil || !equalValues(e.Checks[0].Saw["value"], "2026-11-14") {
		t.Fatalf("entry date: %v %#v", err, e)
	}
}

func TestTOMLAndINIKeyAndCommandChecks(t *testing.T) {
	root := t.TempDir()
	write(t, root, "Cargo.toml", "[package]\nname = \"demo\"\nversion = \"0.1.0\"\n\n[workspace]\nmembers = [\"crates/*\"]\n")
	write(t, root, "tox.ini", "[tox]\nenvlist = py311, lint\n\n[testenv]\ncommands =\n    pytest {posargs}\n    # a comment line\n    coverage report\n\n[testenv:lint]\ncommands = ruff check .\n")
	write(t, root, "gradle/wrapper/gradle-wrapper.properties", "distributionUrl=https\\://services.gradle.org/distributions/gradle-8.9-bin.zip\n")

	key := record(t, root, "key", Complete, map[string]any{"file": "Cargo.toml", "pointer": "/package/name"})
	if key.Saw["value"] != "demo" {
		t.Fatalf("toml key saw %v", key.Saw["value"])
	}
	tox := record(t, root, "key", Complete, map[string]any{"file": "tox.ini", "pointer": "/testenv/commands"})
	if tox.Saw["value"] != "pytest {posargs}\ncoverage report" {
		t.Fatalf("ini key saw %q", tox.Saw["value"])
	}
	lint := record(t, root, "command", Supporting, map[string]any{"run": "tox -e lint", "file": "tox.ini", "pointer": "/testenv:lint/commands"})
	wrapper := record(t, root, "command", Complete, map[string]any{"run": "./gradlew test", "file": "gradle/wrapper/gradle-wrapper.properties", "pointer": "/distributionUrl"})

	ev := evaluator(t, root)
	for _, c := range []Check{key, tox, lint, wrapper} {
		if got := ev.run(c); got.Status != Pass {
			t.Fatalf("%s %v: %s", c.Kind, c.Target, got.Reason)
		}
	}

	write(t, root, "tox.ini", "[tox]\nenvlist = py311\n\n[testenv]\ncommands = pytest -x\n")
	write(t, root, "Cargo.toml", "[package]\nname = \"renamed\"\n")
	ev = evaluator(t, root)
	if got := ev.run(tox); got.Status != Fail {
		t.Fatalf("changed tox commands: %s", got.Status)
	}
	if got := ev.run(lint); got.Status != Gone {
		t.Fatalf("removed tox env: %s", got.Status)
	}
	if got := ev.run(key); got.Status != Fail {
		t.Fatalf("renamed crate: %s", got.Status)
	}
}

func TestParseINI(t *testing.T) {
	doc := parseINI([]byte("top=1\r\n[a]\nk: v\n  more\n; c\nk2 = \n  first\n[a]\nk = last\n"))
	a := doc["a"].(map[string]any)
	if doc["top"] != "1" || a["k"] != "last" || a["k2"] != "first" {
		t.Fatalf("parsed %#v", doc)
	}
}

// A check recorded in a checkout with LF line endings holds in one with CRLF (Git's
// autocrlf on Windows), and the other way round: line endings aren't a change.
func TestLineEndingsDontChangeChecks(t *testing.T) {
	files := map[string]string{
		"package.json":             "{\n  \"scripts\": {\n    \"test\": \"vitest\"\n  }\n}\n",
		"Makefile":                 ".PHONY: test\ntest: deps\n\tgo test ./...\n\tgo vet ./...\n",
		"tox.ini":                  "[testenv]\ncommands =\n    pytest {posargs}\n    coverage report\n",
		"pyproject.toml":           "[tool.pytest.ini_options]\naddopts = \"\"\"\n-q\n--strict-markers\"\"\"\n[project]\nname = \"demo\"\n",
		".github/workflows/ci.yml": "jobs:\n  test:\n    steps:\n      - run: |\n          npm ci\n          npm test\n",
		"setup.cfg":                "[tool:pytest]\ntestpaths =\n    tests\n",
	}
	checks := []struct {
		kind, role string
		target     map[string]any
	}{
		{"command", Complete, map[string]any{"run": "npm test", "file": "package.json", "pointer": "/scripts/test"}},
		{"command", Complete, map[string]any{"run": "make test", "file": "Makefile", "pointer": "/test"}},
		{"key", Complete, map[string]any{"file": "tox.ini", "pointer": "/testenv/commands"}},
		{"key", Complete, map[string]any{"file": "pyproject.toml", "pointer": "/tool/pytest/ini_options/addopts"}},
		{"key", Complete, map[string]any{"file": "pyproject.toml", "pointer": "/project/name"}},
		{"key", Complete, map[string]any{"file": ".github/workflows/ci.yml", "pointer": "/jobs/test/steps/0/run"}},
		{"key", Complete, map[string]any{"file": "setup.cfg", "pointer": "/tool:pytest/testpaths"}},
	}
	for _, from := range []string{"\n", "\r\n"} {
		to := map[string]string{"\n": "\r\n", "\r\n": "\n"}[from]
		root := t.TempDir()
		for name, content := range files {
			write(t, root, name, strings.ReplaceAll(content, "\n", from))
		}
		recorded := make([]Check, len(checks))
		for i, c := range checks {
			recorded[i] = record(t, root, c.kind, c.role, c.target)
		}
		for name, content := range files {
			write(t, root, name, strings.ReplaceAll(content, "\n", to))
		}
		ev := evaluator(t, root)
		for _, c := range recorded {
			if got := ev.run(c); got.Status != Pass {
				t.Errorf("recorded with %q, read with %q: %s %v saw %q: %s %s", from, to, c.Kind, c.Target, c.Saw["value"], got.Status, got.Reason)
			}
		}
	}
}

// TOML dates and times without an offset keep their text, so a check doesn't
// depend on the time zone of the machine that recorded or reads it.
func TestTOMLLocalDatesKeepTheirText(t *testing.T) {
	v, err := parseConfig("x.toml", []byte("d = 2026-11-14\ndt = 2026-11-14T08:30:00\nt = 08:30:00\no = 2026-11-14T08:30:00Z\nn = 3\n[[a]]\nb = [1, 2]\n"))
	if err != nil {
		t.Fatal(err)
	}
	doc := v.(map[string]any)
	want := map[string]any{"d": "2026-11-14", "dt": "2026-11-14T08:30:00", "t": "08:30:00", "o": "2026-11-14T08:30:00Z", "n": float64(3)}
	for key, value := range want {
		if doc[key] != value {
			t.Errorf("%s = %#v, want %#v", key, doc[key], value)
		}
	}
	if b := doc["a"].([]any)[0].(map[string]any)["b"].([]any); len(b) != 2 || b[1] != float64(2) {
		t.Errorf("array of tables: %#v", doc["a"])
	}
}
