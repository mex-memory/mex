package check

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
)

func TestWorkflowClaimMustMatchActualPackageManager(t *testing.T) {
	root := t.TempDir()
	const file = ".github/workflows/ci.yml"
	write(t, root, file, "on: push\njobs:\n  first:\n    steps:\n      - name: npm run test:ci\n        run: |\n          pnpm run test:ci\n  second:\n    steps:\n      - run: yarn run test:ci\n")
	write(t, root, "package.json", "{\"scripts\":{\"test:ci\":\"vitest run\"}}")
	key := record(t, root, "key", Complete, map[string]any{"file": file, "pointer": "/on"})
	cmd := record(t, root, "command", Supporting, map[string]any{"file": "package.json", "pointer": "/scripts/test:ci", "run": "npm run test:ci"})
	step := func(job string) Check {
		return record(t, root, "command", Complete, map[string]any{"file": file, "pointer": "/jobs/" + job + "/steps/0/run", "checkScript": true, "run": "npm run test:ci"})
	}
	first, second := step("first"), step("second")
	e := Entry{ID: "mx_factci01", Kind: "procedure", Status: "active", Source: entries.Source{Type: "ci", Ref: file}}
	check := func(want, line string, steps ...Check) {
		t.Helper()
		e.Checks = append([]Check{key, cmd}, steps...)
		e.OneLine = line
		if got := evaluator(t, root).Evaluate(&e); got.Verdict != want {
			t.Fatalf("%q with %d pins: wanted %s; got %+v", line, len(steps), want, got)
		}
	}
	const old = "CI runs `npm run test:ci` on push (`.github/workflows/ci.yml`)."
	check(Changed, old)
	check(Changed, old, first)
	check(Changed, "CI runs `yarn run test:ci` on push.", first)
	check(Held, "CI runs `pnpm run test:ci` on push.")
	check(Held, "After changes in `src/**`, run `pnpm run test:ci` (CI runs it in `.github/workflows/ci.yml`).", first)
	check(Changed, "After changes in `src/**`, run `npm run test:ci` (CI runs it in `.github/workflows/ci.yml`).", first)
	check(Held, "CI runs `pnpm run test:ci` and `yarn run test:ci` on push. Locally, run `npm run test:ci`.", first, second)
	check(Held, "After changes in `src/**`, run `npm run test:ci` locally. CI runs `yarn run test:ci` in `.github/workflows/ci.yml`.", second)
}

func TestWorkflowClaimUsesOnlyObservedFilters(t *testing.T) {
	const file = ".github/workflows/build.yml"
	const body = `on: pull_request
jobs:
  gate:
    outputs:
      enabled: ${{ steps.check.outputs.enabled }}
    steps:
      - id: check
        run: echo enabled=true
  build:
    needs: [gate]
    if: needs.gate.outputs.enabled == 'true'
    steps:
      - uses: actions/setup-node@v4
      - if: github.event_name == 'pull_request'
        run: npm run build
`
	root := t.TempDir()
	write(t, root, file, body)
	e := Entry{Kind: "procedure", Status: "active", Source: entries.Source{Type: "ci", Ref: file, Producer: "code-facts"},
		OneLine: "CI can run `npm run build` on pull request (`.github/workflows/build.yml`)."}
	key := func(pointer string) Check {
		return record(t, root, "key", Complete, map[string]any{"file": file, "pointer": pointer})
	}
	e.Checks = []Check{key("/on"), record(t, root, "command", Complete, map[string]any{
		"file": file, "pointer": "/jobs/build/steps/1/run", "checkScript": true, "run": "npm run build",
	})}
	pins := []Check{key("/jobs/gate/outputs/enabled"), key("/jobs/build/if"), key("/jobs/build/needs"), key("/jobs/build/steps/1/if")}
	check := func(text, want string) {
		t.Helper()
		write(t, root, file, text)
		if got := evaluator(t, root).Evaluate(&e); got.Verdict != want {
			t.Fatalf("wanted %s for %s, got %+v", want, text, got)
		}
	}
	upgrade := strings.Replace(body, "@v4", "@v5", 1)
	check(body, Held)
	check(upgrade, Changed)
	e.Checks = append(e.Checks, pins...)
	check(upgrade, Held)
	for _, replacement := range [][2]string{
		{"== 'true'", "== 'false'"}, {"== 'pull_request'", "== 'push'"},
		{"[gate]", "[gate, extra]"}, {"steps.check.outputs.enabled", "steps.other.outputs.enabled"},
	} {
		check(strings.Replace(body, replacement[0], replacement[1], 1), Broken)
	}
	check(strings.Replace(body, "  gate:", "  gate:\n    if: false", 1), Changed)
}

func TestWorkflowClaimChecksContextEvenWithAnUnchangedRun(t *testing.T) {
	const file = ".github/workflows/ci.yml"
	const workflow = "on:\n  pull_request:\n    paths: ['src/**']\njobs:\n  test:\n    steps:\n      - run: bash tools/check.sh\n"
	root := t.TempDir()
	entry := func(body string, keys ...string) *Entry {
		write(t, root, file, body)
		e := &Entry{Kind: "procedure", Status: "active", Source: entries.Source{Type: "ci", Ref: file, Producer: "code-facts"},
			OneLine: "After changes in `src/**`, run `bash tools/check.sh` (CI runs it in `.github/workflows/ci.yml`)."}
		for _, key := range append(keys, "/on/pull_request/paths") {
			e.Checks = append(e.Checks, record(t, root, "key", Complete, map[string]any{"file": file, "pointer": key}))
		}
		e.Checks = append(e.Checks, record(t, root, "command", Complete, map[string]any{"file": file, "pointer": "/jobs/test/steps/0/run", "checkScript": true, "run": "bash tools/check.sh"}))
		return e
	}
	check := func(e *Entry, body, want string) {
		t.Helper()
		write(t, root, file, body)
		if got := evaluator(t, root).Evaluate(e); got.Verdict != want {
			t.Fatalf("wanted %s for %s, got %+v", want, body, got)
		}
	}
	e := entry(workflow)
	check(e, workflow+"# comment\n", Held)
	check(e, workflow+"  deploy:\n    if: false\n    steps: []\n", Held)
	job := func(field string) string {
		return strings.Replace(workflow, "    steps:", "    "+field+"\n    steps:", 1)
	}
	for _, body := range []string{
		workflow + "        if: false\n", workflow + "        working-directory: app\n", workflow + "        shell: python\n",
		job("if: github.ref == 'refs/heads/main'"), job("needs: deploy"), job("defaults: {run: {working-directory: app}}"),
		"defaults: {run: {working-directory: app}}\n" + workflow,
		strings.Replace(workflow, "    paths:", "    branches: [release]\n    paths:", 1),
	} {
		check(e, body, Changed)
	}
	// An already observed job default remains checked after an incidental
	// edit, but a new step override defeats that observation.
	withDefault := job("defaults: {run: {working-directory: app}}")
	e = entry(withDefault, "/jobs/test/defaults/run/working-directory")
	check(e, withDefault+"# comment\n", Held)
	check(e, withDefault+"        working-directory: other\n", Changed)
	conditional := workflow + "        if: ${{ success() }}\n"
	check(entry(conditional), conditional, Held)
	e = entry(workflow)
	check(e, conditional+"        env: {RUNTIME: '24'}\n", Held)
	check(e, job("needs: [lint]")+"  lint:\n    steps: []\n", Held)
	check(e, job("needs: [lint]")+"  lint:\n    if: false\n    steps: []\n", Changed)
	check(e, job("needs: [test]"), Changed)
}
