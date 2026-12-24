package check

import (
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	localrecord "github.com/mex-memory/mex/native/record"
)

func reviewed(claim string, scopes ...string) *Entry {
	e := &Entry{OneLine: claim, Kind: "rule", Status: "active", Source: entries.Source{Type: "review", Producer: "learn-deeper"}}
	for _, scope := range scopes {
		e.Checks = append(e.Checks, Check{Kind: "scope", Role: Complete, Target: map[string]any{"glob": scope}})
	}
	return e
}

const entityTagSample = `"a,b", W/"c"`

func splitOnCommas(value string) []string {
	parts := strings.Split(value, ",")
	for i := range parts {
		parts[i] = strings.TrimSpace(parts[i])
	}
	return parts
}

func splitOutsideQuotes(value string) []string {
	var parts []string
	start, quoted := 0, false
	for i := 0; i < len(value); i++ {
		switch {
		case value[i] == '"':
			quoted = !quoted
		case value[i] == ',' && !quoted:
			parts = append(parts, strings.TrimSpace(value[start:i]))
			start = i + 1
		}
	}
	return append(parts, strings.TrimSpace(value[start:]))
}

func TestEntityTagCounterexample(t *testing.T) {
	if got := splitOnCommas(entityTagSample); !slices.Equal(got, []string{`"a`, `b"`, `W/"c"`}) {
		t.Fatalf("naive split: %q", got)
	}
	if got := splitOutsideQuotes(entityTagSample); !slices.Equal(got, []string{`"a,b"`, `W/"c"`}) {
		t.Fatalf("quoted split: %q", got)
	}
	const plain = `"a", W/"c"`
	if !slices.Equal(splitOnCommas(plain), splitOutsideQuotes(plain)) {
		t.Fatal("an ordinary list must not be a counterexample")
	}
}

func TestQuotedListRecommendation(t *testing.T) {
	const general = "When parsing a comma-separated header list in the ETag middleware, split on the literal `,` and call `trim()` on each item instead of splitting with `/\\s*,\\s*/`."
	const named = "For `If-None-Match`, split on commas and trim each item."
	const active = `
const strip = (tag: string) => tag.replace(/^W\//, '')
function matches(tag: string, ifNoneMatch: string | null) {
  return (
    ifNoneMatch != null &&
    ifNoneMatch.split(',').some((t) => strip(t.trim()) === strip(tag))
  )
}
export const handler = (c) => {
  const ifNoneMatch = c.req.header('If-None-Match') ?? null
  return matches('x', ifNoneMatch)
}`
	const aware = `
export const handler = (c) => {
  const ifNoneMatch = c.req.header('If-None-Match') ?? null
  return ifNoneMatch?.match(/"[^"]*"/g)
}`
	for _, tt := range []struct {
		name, claim, body string
		want              bool
	}{
		{"active implementation", general, active, true},
		{"direct read", general, "const tags = req.headers.get('if-none-match')?.split(',').map((t) => t.trim())", true},
		{"read with fallback", general, "const tags = (req.headers['if-match'] ?? '').split(',').map((t) => t.trim())", true},
		{"assigned variable", general, "const raw = c.req.header('If-None-Match')\nconst tags = raw.split(',')\n  .map((t) => t.trim())", true},
		{"named header", named, active, true},
		{"named header after the parser was fixed", named, aware, true},

		{"quote-aware code", general, aware, false},
		{"another header", general, "const tag = c.req.header('If-None-Match')\nconst names = c.req.header('Vary').split(',').map((t) => t.trim())", false},
		{"reused variable", general, "let raw = c.req.header('If-None-Match')\nraw = c.req.header('Vary')\nconst names = raw.split(',').map((t) => t.trim())", false},
		{"parameter of the same name", general, "const raw = c.req.header('If-None-Match')\nfunction names(raw) { return raw.split(',').map((t) => t.trim()) }", false},
		{"arrow parameter of the same name", general, "const raw = c.req.header('If-None-Match')\nconst names = lines.map(raw => raw.split(',').map((t) => t.trim()))", false},
		{"two comma lists", general, active + "\nconst names = retained.split(',').map((t) => t.trim())", false},
		{"no trim", general, "const tags = c.req.header('If-None-Match').split(',')\nconst other = name.trim()", false},
		{"comment only", general, "// c.req.header('If-None-Match').split(',').map((t) => t.trim())", false},
		{"string only", general, "const doc = \"c.req.header('If-None-Match').split(',')\"", false},
		{"header written", named, "headers['If-None-Match'] = tag\nheaders.set('If-None-Match', tag)", false},
		{"named header is not read", named, "const tag = c.req.header('If-Match')", false},

		{"caveat", "For `If-None-Match`, split on commas outside quoted strings and trim each item.", active, false},
		{"prohibition", "For `If-None-Match`, do not split on commas and trim each item.", active, false},
		{"different field", "When parsing the `Vary` header list in the ETag middleware, split on `,` and trim each item.", active, false},
		{"different subject", "When parsing the allowed origins, split on `,` and trim each item.", active, false},
		{"different advice", "When parsing a header list in the ETag middleware, trim each item.", active, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			write(t, root, "src/tag/index.ts", tt.body)
			write(t, root, "src/tag/index.test.ts", active)
			ev := evaluator(t, root)
			got := ev.behaviorConflict(reviewed(tt.claim, "src/tag/**"))
			if (got.reason != "") != tt.want {
				t.Fatalf("got %+v", got)
			}
			if tt.want && (got.file != "src/tag/index.ts" || got.hash == "") {
				t.Fatalf("evidence is not concrete: %+v", got)
			}
		})
	}

	root := t.TempDir()
	write(t, root, "src/tag/index.ts", active)
	write(t, root, "src/other/index.ts", "export {}")
	ev := evaluator(t, root)
	for _, scopes := range [][]string{nil, {"src/other/**"}, {"src/tag/**", "src/other/**"}, {"../**"}, {"src/missing/**"}} {
		if got := ev.behaviorConflict(reviewed(general, scopes...)); got.reason != "" {
			t.Errorf("scope %v: %+v", scopes, got)
		}
	}
	person := reviewed(general, "src/tag/**")
	person.Source = entries.Source{Type: "person"}
	if got := ev.behaviorConflict(person); got.reason != "" {
		t.Errorf("personal guidance: %+v", got)
	}
}

func TestQuotedListInPython(t *testing.T) {
	const claim = "When parsing the header list of entity tags, split on `,` and trim each item."
	for body, want := range map[string]bool{
		"tags = [t.strip() for t in request.headers.get(\"If-None-Match\", \"\").split(\",\")]":        true,
		"tags = request.headers.get(\"If-None-Match\", \"\").strip().split(\",\")":                     false,
		"tag = request.headers.get(\"If-None-Match\")\nnames = [t.strip() for t in vary.split(\",\")]": false,
	} {
		root := t.TempDir()
		write(t, root, "src/tags.py", body)
		if got := evaluator(t, root).behaviorConflict(reviewed(claim, "src/tags.py")); (got.reason != "") != want {
			t.Errorf("%s: %+v", body, got)
		}
	}
}

const optInClaim = "If adding randomized test runs, keep them opt-in locally and in CI; a dedicated tox environment is optional."

const nightlyWorkflow = `name: Nightly tests
on:
  schedule:
    - cron: '0 6 * * *'
  workflow_dispatch:
jobs:
  race-tests:
    name: ${{ matrix.config.name }}
    runs-on: ${{ matrix.config.os || 'ubuntu-latest' }}
    strategy:
      matrix:
        branch: [main, stable]
        config:
          - {name: Random, python: '3.14', tox: random}
          - {name: Soak, python: '3.14', tox: soak}
    steps:
      - uses: actions/checkout@v7
        with:
          ref: ${{ matrix.branch }}
      - run: uv run --locked --no-default-groups --group dev tox run
        env:
          TOX_ENV: ${{ matrix.config.tox }}
`

const toxProject = `[tool.tox]
env_list = ["py3.14", "random"]

[tool.tox.env_run_base]
commands = [["pytest", "-v", {replace = "posargs", default = [], extend = true}]]

[tool.tox.env.random]
description = "randomized tests"
commands = [["pytest", "-v", "--numprocesses=auto", {replace = "posargs", default = [], extend = true}]]
`

func TestOptInTestsAgainstAutomaticWorkflow(t *testing.T) {
	swap := func(pairs ...string) string {
		t.Helper()
		for i := 0; i < len(pairs); i += 2 {
			if !strings.Contains(nightlyWorkflow, pairs[i]) {
				t.Fatalf("workflow has no %q", pairs[i])
			}
		}
		return strings.NewReplacer(pairs...).Replace(nightlyWorkflow)
	}
	const schedule = "  schedule:\n    - cron: '0 6 * * *'\n"
	const job = "    name: ${{ matrix.config.name }}\n"
	const command = "uv run --locked --no-default-groups --group dev tox run"
	const variable = "\n        env:\n          TOX_ENV: ${{ matrix.config.tox }}"
	for _, tt := range []struct {
		name, workflow string
		want           bool
	}{
		{"scheduled matrix", nightlyWorkflow, true},
		{"windows line endings", strings.ReplaceAll(nightlyWorkflow, "\n", "\r\n"), true},
		{"unfiltered push", swap(schedule, "  push:\n"), true},
		{"schedule condition", swap(job, "    if: github.event_name == 'schedule'\n"), true},
		{"environment flag", swap(command+variable, "tox run -e ${{ matrix.config.tox }}"), true},
		{"literal environment", swap(command+variable, "python -m tox -e random -- -x"), true},
		{"older variable", swap("TOX_ENV", "TOXENV"), true},
		{"fallback expression", swap("${{ matrix.config.tox }}", "${{ matrix.config.tox || format('py{0}', matrix.python) }}"), true},

		{"manual only", swap(schedule, ""), false},
		{"filtered push", swap(schedule, "  push:\n    branches: [random]\n"), false},
		{"schedule without a cron", swap("    - cron: '0 6 * * *'\n", "    []\n"), false},
		{"manual condition", swap(job, "    if: github.event_name == 'workflow_dispatch'\n"), false},
		{"disabled job", swap(job, "    if: false\n"), false},
		{"skipped dependency", swap(job, "    needs: gate\n") + "  gate:\n    if: false\n    steps: []\n", false},
		{"disabled step", swap("- run: "+command, "- if: inputs.random\n        run: "+command), false},
		{"commented case", swap("          - {name: Random,", "          # - {name: Random,"), false},
		{"job name only", swap("tox: random", "tox: py3.14"), false},
		{"excluded case", swap("        config:\n", "        exclude:\n          - {branch: main}\n        config:\n"), false},
		{"unused matrix value", swap("${{ matrix.config.tox }}", "py3.14"), false},
		{"flag overrides variable", swap(command, command+" -e py3.14"), false},
		{"printed command", swap(command, "echo tox run"), false},
		{"installed only", swap(command, "uv pip install tox"), false},
		{"listed only", swap(command, "tox list"), false},
		{"not run", swap(command, "tox run --notest"), false},
		{"guarded script", swap("run: "+command, "run: test -n \"$RANDOM_TESTS\" && tox run"), false},
		{"another repository", swap("          ref: ${{ matrix.branch }}", "          repository: example/other"), false},
		{"another directory", swap("        env:\n", "        working-directory: plugins\n        env:\n"), false},
		{"invalid yaml", nightlyWorkflow + "\t: [", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			write(t, root, ".github/workflows/tests.yaml", "on: push\njobs: {}\n")
			write(t, root, ".github/workflows/nightly.yaml", tt.workflow)
			write(t, root, "pyproject.toml", toxProject)
			got := evaluator(t, root).behaviorConflict(reviewed(optInClaim, "tests/**"))
			if (got.reason != "") != tt.want {
				t.Fatalf("got %+v", got)
			}
			if tt.want && (got.file != ".github/workflows/nightly.yaml" || got.hash == "" || !strings.Contains(got.reason, "random")) {
				t.Fatalf("evidence is not concrete: %+v", got)
			}
		})
	}
}

func TestOptInTestsNeedARealEnvironment(t *testing.T) {
	const ini = "[testenv]\ncommands = pytest {posargs}\n"
	for _, tt := range []struct {
		name, file, config string
		want               bool
	}{
		{"ini", "tox.ini", ini + "[testenv:random]\ncommands =\n    pytest -p randomly {posargs}\n", true},
		{"ini inherits", "tox.ini", ini + "[testenv:random]\ndeps = pytest-randomly\n", true},
		{"toml", "tox.toml", "[env.random]\ncommands = [[\"python\", \"-m\", \"pytest\"]]\n", true},
		{"undefined", "tox.ini", ini, false},
		{"not a test", "tox.ini", ini + "[testenv:random]\ncommands = echo pytest\n", false},
		{"collect only", "tox.ini", ini + "[testenv:random]\ncommands = pytest --collect-only\n", false},
		{"no tox configuration", "pyproject.toml", "[project]\nname = \"demo\"\n", false},
		{"unreadable size", "tox.ini", ini + "[testenv:random]\n" + strings.Repeat("# padding\n", 7000), false},
	} {
		root := t.TempDir()
		write(t, root, ".github/workflows/nightly.yml", nightlyWorkflow)
		write(t, root, tt.file, tt.config)
		if got := evaluator(t, root).behaviorConflict(reviewed(optInClaim, "tests/**")); (got.reason != "") != tt.want {
			t.Errorf("%s: %+v", tt.name, got)
		}
	}
}

func TestOptInTestClaims(t *testing.T) {
	root := t.TempDir()
	write(t, root, ".github/workflows/nightly.yaml", nightlyWorkflow)
	write(t, root, "pyproject.toml", toxProject)
	ev := evaluator(t, root)
	for claim, want := range map[string]bool{
		optInClaim: true,
		"Do not run randomized tests by default in CI.":                           true,
		"In CI, random test runs must be disabled by default.":                    true,
		"Keep randomized tests opt-in in CI except for the nightly job.":          false,
		"Keep randomized tests opt-in in pull request CI.":                        false,
		"Keep randomized tests opt-in locally.":                                   false,
		"Don't make randomized tests opt-in in CI.":                               false,
		"Keep fuzz tests opt-in in CI.":                                           false,
		"Keep random test data in fixtures; new CI jobs are opt-in.":              false,
		"Keep the new checks opt-in locally and in CI.":                           false,
		"Run randomized tests in CI.":                                             false,
		"Seed randomized tests with a fixed value. Publishing from CI is opt-in.": false,
	} {
		if got := ev.behaviorConflict(reviewed(claim, "tests/**")); (got.reason != "") != want {
			t.Errorf("%s: %+v", claim, got)
		}
	}
	if got := ev.behaviorConflict(reviewed(optInClaim, "packages/plugin/tests/**")); got.reason != "" {
		t.Errorf("nested project: %+v", got)
	}
	person := reviewed(optInClaim, "tests/**")
	person.Source = entries.Source{Type: "person"}
	if got := ev.behaviorConflict(person); got.reason != "" {
		t.Errorf("personal guidance: %+v", got)
	}
	ev.deadline = time.Now().Add(-time.Second)
	if got := ev.behaviorConflict(reviewed(optInClaim, "tests/**")); got.reason != "" {
		t.Errorf("kept reading after the deadline: %+v", got)
	}
}

func TestBehaviorTouched(t *testing.T) {
	const tags = "For `If-None-Match`, split on commas and trim each item."
	for _, tt := range []struct {
		entry *Entry
		path  string
		want  bool
	}{
		{reviewed(optInClaim, "tests/**"), ".github/workflows/new.yaml", true},
		{reviewed(optInClaim, "tests/**"), "pyproject.toml", true},
		{reviewed(optInClaim, "tests/**"), "src/main.py", false},
		{reviewed(tags, "src/tag/**"), "src/tag/index.ts", true},
		{reviewed(tags, "src/tag/**"), "src/other/index.ts", false},
		{reviewed(tags, "src/tag/**"), "src/tag/README.md", false},
		{reviewed("Keep tests small.", "tests/**"), ".github/workflows/new.yaml", false},
	} {
		if got := behaviorTouched(tt.entry, map[string]bool{tt.path: true}); got != tt.want {
			t.Errorf("%s after %s: %v", tt.entry.OneLine, tt.path, got)
		}
	}
}

// This test covers the call from conflict and the trigger in policyTouched.
func TestAutomaticWorkflowInvalidatesWarmHold(t *testing.T) {
	root := t.TempDir()
	const id = "mx_deep00112233445566778899aabbccddeeff"
	const workflow = ".github/workflows/nightly.yaml"
	write(t, root, "package.json", pkg)
	write(t, root, "pyproject.toml", toxProject)
	manual := strings.Replace(nightlyWorkflow, "  schedule:\n    - cron: '0 6 * * *'\n", "", 1)
	write(t, root, workflow, manual)
	teamEntry(t, root, id, record(t, root, "key", Complete, map[string]any{"file": "package.json", "pointer": "/scripts/test"}))
	file := root + "/.mex/learned/" + id + ".md"
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	write(t, root, ".mex/learned/"+id+".md", strings.NewReplacer("one_line: x", "one_line: "+optInClaim, "type: config", "type: review, producer: learn-deeper").Replace(string(data)))
	opts := StageOptions{Checkout: root, ProjectID: "p", Store: &memoryStore{rows: map[string]localrecord.Verdict{}}}
	run := func(want string, reused int) {
		t.Helper()
		r, err := RunStage(opts)
		if err != nil || len(r.Items) != 1 || r.Items[0].Verdict != want || r.Reused != reused || (r.Items[0].Conflict != "") != (want == Changed) {
			t.Fatalf("want %s, reused %d: %+v %v", want, reused, r, err)
		}
	}
	run(Held, 0)
	run(Held, 1)
	opts.Paths = []string{workflow}
	if !ReadTouchesEntries(opts) {
		t.Fatal("workflow update skipped")
	}
	write(t, root, workflow, nightlyWorkflow)
	run(Changed, 0)
	run(Changed, 1)
	write(t, root, workflow, manual)
	run(Held, 0)
}
