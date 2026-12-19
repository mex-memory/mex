package check

import (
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
