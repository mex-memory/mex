package check

import (
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	localrecord "github.com/mex-memory/mex/native/record"
	"go.yaml.in/yaml/v3"
)

func TestWorkflowStepInsertion(t *testing.T) {
	const file = ".github/workflows/check.yml"
	const prefix = "on: push\njobs:\n  check:\n    steps:\n      - uses: actions/checkout@v4\n"
	const test = "      - run: pnpm run test\n"
	const extra = "      - run: pnpm run types\n"
	// A separate job may run the same command. It cannot prove this one.
	const other = "  windows:\n    steps:\n" + test
	const manifest = `{"scripts":{"test":"vitest","types":"tsc --noEmit"}}`
	const at = "/jobs/check/steps/1/run"
	root := t.TempDir()
	recordEntry := func(original string) *Entry {
		write(t, root, file, original)
		write(t, root, "package.json", manifest)
		return &Entry{ID: "mx_factci01", Status: "active", Kind: "procedure", Source: entries.Source{Type: "ci", Ref: file, Producer: "code-facts"},
			OneLine: "CI runs `pnpm run test` on push (`.github/workflows/check.yml`).",
			Checks: []Check{
				record(t, root, "key", Complete, map[string]any{"file": file, "pointer": "/on"}),
				record(t, root, "command", Supporting, map[string]any{"file": "package.json", "pointer": "/scripts/test", "run": "pnpm run test", "checkScript": true}),
				record(t, root, "command", Complete, map[string]any{"file": file, "pointer": at, "run": "pnpm run test", "checkScript": true}),
			}}
	}
	const original = prefix + test + other
	const shifted = prefix + extra + test + other
	e := recordEntry(original)
	raw, err := yaml.Marshal(map[string]*Entry{"mex": e})
	if err != nil {
		t.Fatal(err)
	}
	write(t, root, ".mex/learned/"+e.ID+".md", "---\n"+string(raw)+"---\n"+e.OneLine+"\n")
	opts := StageOptions{Checkout: root, ProjectID: "p1", Store: &memoryStore{rows: map[string]localrecord.Verdict{}}}
	stage := func(verdict string, reused int) {
		t.Helper()
		got, err := RunStage(opts)
		if err != nil || got.Counts[verdict] != 1 || got.Reused != reused {
			t.Fatalf("want %s reused %d: %+v, %v", verdict, reused, got, err)
		}
	}
	stage(Held, 0)
	write(t, root, file, shifted)
	stage(Held, 0)
	stage(Held, 1)
	write(t, root, "package.json", strings.Replace(manifest, "vitest", "echo skipped", 1))
	stage(Broken, 0)
	write(t, root, "package.json", manifest)
	stage(Held, 0)
	for _, body := range []string{shifted, strings.ReplaceAll(shifted, "\n", "\r\n")} {
		write(t, root, file, body)
		ev := evaluator(t, root)
		for _, live := range []bool{false, true} {
			if live {
				ev.LimitDelivery(time.Now().Add(time.Second))
			}
			got := ev.Evaluate(e)
			if got.Verdict != Held || got.Inputs[file] != hashBytes([]byte(body)) || got.Checks[2].Status != Pass || len(got.Checks[2].FilesChanged) != 1 {
				t.Fatalf("live=%v: %+v", live, got)
			}
			if e.Checks[2].Target["pointer"] != at || e.Checks[2].Files[file] != hashBytes([]byte(original)) {
				t.Fatal("mutated stored evidence")
			}
		}
	}
	reject := func(e *Entry, body, pkg string) {
		t.Helper()
		write(t, root, file, body)
		write(t, root, "package.json", pkg)
		if got := evaluator(t, root).Evaluate(e); got.Verdict != Broken {
			t.Fatalf("lost broken verdict for %s with %s: %+v", body, pkg, got)
		}
	}
	for _, body := range []string{
		prefix + extra + other,
		prefix + extra + extra + test + other,
		prefix + extra + test + "        if: false\n" + other,
		prefix + extra + test + "        working-directory: lib\n" + other,
		prefix + extra + "        env: {X: changed}\n" + test + other,
		strings.Replace(shifted, "on: push", "on: pull_request", 1),
		strings.Replace(shifted, "pnpm run test", "npm run test", 1),
		strings.Replace(shifted, "pnpm run types", "pnpm run types && echo done", 1),
		strings.Replace(shifted, "@v4", "@v5", 1),
	} {
		reject(e, body, manifest)
	}
	for _, pkg := range []string{
		strings.Replace(manifest, "vitest", "echo skipped", 1),
		strings.Replace(manifest, `"test"`, `"renamed"`, 1),
		`{"scripts":{"types":"tsc --noEmit"}}`,
		strings.Replace(manifest, "tsc --noEmit", "echo X=1 >> $GITHUB_ENV", 1),
		strings.Replace(manifest, "tsc --noEmit", "tsc --noEmit\",\"posttypes\":\"node init.js", 1),
		strings.Replace(manifest, "vitest", "vitest\",\"pretest\":\"node init.js", 1),
		"{",
	} {
		reject(e, shifted, pkg)
	}
	reject(recordEntry(prefix+test+test), prefix+extra+test+test, manifest)
	e.Checks[1].Saw["hash"] = hashBytes([]byte("different"))
	reject(e, shifted, manifest)
	e = recordEntry(original)
	e.Source.Producer = "judge"
	reject(e, shifted, manifest)
	e.Source.Producer = "code-facts"
	delete(e.Checks[0].Files, file)
	reject(e, shifted, manifest)
}
