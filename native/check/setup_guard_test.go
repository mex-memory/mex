package check

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	pathscope "github.com/mex-memory/mex/native/internal/scope"
	localrecord "github.com/mex-memory/mex/native/record"
	"go.yaml.in/yaml/v3"
)

// Every claim here is recorded against the bytes it is then checked with, so
// all hashes match. Only the claim itself can be wrong.
func guardResult(t *testing.T, ev *Evaluator, e *Entry, guarded bool) Result {
	t.Helper()
	res := ev.Evaluate(e)
	want := Held
	if guarded {
		want = Broken
	}
	if res.Verdict != want || res.SetupGuarded() != guarded || res.CompleteGone() != guarded {
		t.Fatalf("guarded=%v: %+v", guarded, res)
	}
	if guarded {
		// A confirmation bound to these inputs can't restore it, and the
		// reason must be usable in a session correction.
		settle(&res, nil, false, true)
		reason := ""
		for _, c := range res.Checks {
			if c.Status == Fail {
				reason = c.Reason
			}
		}
		if res.Verdict != Broken || reason == "" || strings.ContainsAny(reason, "`\n") {
			t.Fatalf("restored or unexplained: %+v", res)
		}
	}
	return res
}

func TestSetupGuardWithholdsCIOnlyStepsSavedAsLocalChecks(t *testing.T) {
	const file = ".github/workflows/ops.yml"
	for _, tc := range []struct {
		name, top, job, run, step, command, script string
		guarded                                    bool
	}{
		{name: "identity token", top: "permissions: {id-token: write, contents: read}\n", run: "node tools/ci.ts refresh", guarded: true},
		{name: "write all", job: "    permissions: write-all\n", run: "node tools/ci.ts refresh", guarded: true},
		{name: "event argument", run: "node tools/ci.ts pr ${{ github.event.number }}", command: "node tools/ci.ts pr", guarded: true},
		{name: "event environment", run: "node tools/ci.ts pr", step: "        env: {PR: '${{ github.event.pull_request.number }}'}\n", guarded: true},
		{name: "event gate", run: "node tools/ci.ts pr", step: "        if: github.event_name == 'pull_request'\n", guarded: true},
		{name: "token", run: "node tools/ci.ts pr", job: "    env: {GH_TOKEN: '${{ github.token }}'}\n", guarded: true},
		{name: "deployment environment", run: "bash tools/ci.sh", job: "    environment: preview\n", guarded: true},
		{name: "event payload in the script", run: "node tools/ci.ts pr", script: "read(process.env.GITHUB_EVENT_PATH)", guarded: true},
		{name: "folder", top: "permissions: write-all\n", run: "node ci.ts refresh", step: "        working-directory: tools\n", command: "cd tools && node ci.ts refresh", guarded: true},
		{name: "flags before the script", top: "permissions: write-all\n", run: "node --import tsx tools/ci.ts refresh", guarded: true},

		{name: "plain script", run: "node tools/ci.ts check"},
		{name: "read only", top: "permissions: {contents: read}\n", run: "node tools/ci.ts check"},
		{name: "job narrows the workflow", top: "permissions: write-all\n", job: "    permissions: {contents: read}\n", run: "node tools/ci.ts check"},
		{name: "draft filter", job: "    if: github.event.pull_request.draft == false\n", run: "node tools/ci.ts check"},
		{name: "node test runner", top: "permissions: write-all\n", run: "node --test"},
		{name: "node test runner with a file", top: "permissions: write-all\n", run: "node --test tests/a.test.mjs"},
		{name: "python module", top: "permissions: write-all\n", run: "python -m pytest"},
		{name: "known suite", top: "permissions: write-all\n", run: "python tests/runtests.py"},
		{name: "cargo", top: "permissions: write-all\n", run: "cargo test --workspace"},
		{name: "installed tool", top: "permissions: write-all\n", run: "node node_modules/vitest/vitest.mjs run"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			if tc.command == "" {
				tc.command = tc.run
			}
			if tc.script == "" {
				tc.script = "export {}\n"
			}
			write(t, root, "tools/ci.ts", tc.script)
			write(t, root, file, "on: pull_request\n"+tc.top+"jobs:\n  ops:\n"+tc.job+"    steps:\n      - run: "+tc.run+"\n"+tc.step)
			trigger := record(t, root, "key", Complete, map[string]any{"file": file, "pointer": "/on"})
			step := record(t, root, "command", Complete, map[string]any{"file": file, "pointer": "/jobs/ops/steps/0/run", "checkScript": true, "run": tc.command})
			e := &Entry{ID: "mx_fact" + strings.Repeat("a", 32), Kind: "procedure", Status: "active", Checks: []Check{trigger, step},
				Source:  entries.Source{Type: "ci", Ref: file, Producer: "code-facts"},
				OneLine: "Local checks from `" + file + "` on pull request include `" + tc.command + "`."}
			ev := evaluator(t, root)
			res := guardResult(t, ev, e, tc.guarded)
			if tc.guarded && (res.Checks[0].Status != Pass || res.Checks[1].Status != Fail) {
				t.Fatalf("the reason belongs on the step: %+v", res)
			}
			// A shared copy has no producer. Its id still says who wrote it.
			e.Source.Producer = ""
			guardResult(t, ev, e, tc.guarded)
			// The same words from a person are theirs to keep.
			own := *e
			own.ID, own.Source.Type = "mx_person01", "person"
			guardResult(t, ev, &own, false)
			// Older entries recorded the trigger only.
			e.Checks = e.Checks[:1]
			guardResult(t, ev, e, tc.guarded)
		})
	}
}

func setupRecipeEntry(t *testing.T, root, file, pointer, run string, pin bool) *Entry {
	t.Helper()
	target := map[string]any{"file": file, "pointer": pointer, "run": run}
	if pin {
		target["checkScript"] = true
	}
	return &Entry{ID: "mx_setup" + strings.Repeat("a", 24), Kind: "recipe", Status: "active", OneLine: "Tests: `" + run + "`",
		Source: entries.Source{Type: "config", Ref: file, Producer: "setup-recipe"}, Checks: []Check{record(t, root, "command", Complete, target)}}
}

func TestSetupGuardWithholdsPlaceholderScripts(t *testing.T) {
	for _, tc := range []struct {
		scripts string
		guarded bool
	}{
		{`{"test":"echo No tests"}`, true},
		{`{"test":"vitest run --passWithNoTests"}`, true},
		{`{"test":"vitest run --passWithNoTests=false"}`, false},
		{`{"test":"echo \"Error: no test specified\" && exit 1"}`, true},
		{`{"test":"echo 'none; yet' >&2 ; exit 0"}`, true},
		{`{"test":"if [ -d tests ]; then vitest run; else echo 'No tests, skip'; fi"}`, true},
		{`{"test":"test -d tests && vitest run || echo skip"}`, true},
		{`{"test":"if exist tests (vitest run) else (echo skip)"}`, true},
		// The folder is there, so the other branch runs.
		{`{"test":"if [ -d src ]; then vitest run; else echo skip; fi"}`, false},
		{`{"test":"[ -d ./src ] && vitest run || echo skip"}`, false},
		// What the test depends on can't be read from here.
		{`{"test":"if [ -d $SUITE ]; then vitest run; else echo skip; fi"}`, false},
		{`{"test":"if [ -d tests ]; then vitest run; else node check.mjs; fi"}`, false},
		{`{"test":"echo start && vitest run"}`, false},
		{`{"test":"echo $(node check.mjs)"}`, false},
		{`{"test":"echo data | node check.mjs"}`, false},
		{`{"test":"echo ok > out.txt"}`, false},
		{`{"test":"node --test"}`, false},
		{`{"pretest":"node --test","test":"echo done"}`, false},
		{`{"pretest":"echo start","test":"echo done"}`, true},
	} {
		t.Run(tc.scripts, func(t *testing.T) {
			for _, file := range []string{"package.json", "packages/api/package.json"} {
				root := t.TempDir()
				write(t, root, file, `{"scripts":`+tc.scripts+`}`)
				write(t, root, strings.TrimSuffix(file, "package.json")+"src/a.ts", "export {}")
				for _, pin := range []bool{true, false} {
					e := setupRecipeEntry(t, root, file, "/scripts/test", "npm run test", pin)
					ev := evaluator(t, root)
					guardResult(t, ev, e, tc.guarded)
					own := *e
					own.ID, own.Source = "mx_person01", entries.Source{Type: "person", Ref: "mex note"}
					guardResult(t, ev, &own, false)
				}
			}
		})
	}
}

func TestSetupGuardComparesMypyWithItsConfiguredFiles(t *testing.T) {
	for _, tc := range []struct {
		name, file, pointer, config, other string
		guarded                            bool
	}{
		{"list", "pyproject.toml", "/tool/mypy", "[tool.mypy]\nfiles = [\"src\", \"tests\"]\n", "", true},
		{"string", "pyproject.toml", "/tool/mypy", "[tool.mypy]\nfiles = \"src, tests\"\n", "", true},
		{"setup.cfg", "setup.cfg", "/mypy", "[mypy]\nfiles =\n  src,\n  tests\n", "", true},
		{"whole checkout", "pyproject.toml", "/tool/mypy", "[tool.mypy]\nfiles = [\".\", \"src\"]\n", "", false},
		{"no files", "pyproject.toml", "/tool/mypy", "[tool.mypy]\nstrict = true\n", "", false},
		{"mypy.ini wins", "pyproject.toml", "/tool/mypy", "[tool.mypy]\nfiles = [\"src\"]\n", "[mypy]\nstrict = True\n", false},
		{"mypy.ini narrows", "pyproject.toml", "/tool/mypy", "[tool.mypy]\nstrict = true\n", "[mypy]\nfiles = src\n", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			write(t, root, tc.file, tc.config)
			if tc.other != "" {
				write(t, root, "mypy.ini", tc.other)
			}
			guardResult(t, evaluator(t, root), setupRecipeEntry(t, root, tc.file, tc.pointer, "mypy .", false), tc.guarded)
			// The configured command is right.
			guardResult(t, evaluator(t, root), setupRecipeEntry(t, root, tc.file, tc.pointer, "mypy", false), false)
		})
	}
}

// pathIndex lists planted paths the way the file index does.
type pathIndex struct {
	*fakeIndex
	paths []string
}

func (f pathIndex) PathsMatching(glob string, limit int) ([]string, bool, error) {
	re, err := pathscope.CompileGlob(glob)
	if err != nil {
		return nil, false, err
	}
	var out []string
	for _, p := range f.paths {
		if re.MatchString(p) {
			if len(out) == limit {
				return out, true, nil
			}
			out = append(out, p)
		}
	}
	return out, false, nil
}

type recordedOwnerIndex struct {
	pathIndex
	queries []string
}

func (ix *recordedOwnerIndex) PathsMatching(glob string, limit int) ([]string, bool, error) {
	ix.queries = append(ix.queries, glob)
	return ix.pathIndex.PathsMatching(glob, limit)
}

func TestOwnerFolderUsesLiveIndexedPrefix(t *testing.T) {
	for _, tc := range []struct {
		name    string
		members []string
		target  string
		short   bool
	}{
		{"live child", []string{".tools/check"}, "folder", true},
		{"only stale children", []string{".tools/gone", "pkg/.tools"}, "file", false},
		{"unindexed root child", []string{"pkg/.tools"}, "file", false},
		{"nested folder", []string{"pkg/.tools", "other/.tools/check"}, "folder", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			for _, name := range []string{".tools/check", "pkg/.tools", "other/.tools/check"} {
				write(t, root, name, "x")
			}
			ix := &recordedOwnerIndex{pathIndex: pathIndex{&fakeIndex{}, tc.members}}
			ev := evaluator(t, root)
			ev.UseIndex(ix)
			if got := ev.ownerTarget("**/.tools"); got != tc.target || len(ix.queries) == 0 || ix.queries[0] != ".tools/**/*" || (len(ix.queries) == 1) != tc.short {
				t.Fatalf("target %q, queries %v", got, ix.queries)
			}
		})
	}
}

func TestSetupGuardChecksFolderScopesMadeFromOwnerPatterns(t *testing.T) {
	const owners = ".github/CODEOWNERS"
	for _, tc := range []struct {
		name, raw, scope string
		files            []string
		guarded          bool
	}{
		{"file anywhere", "**/Dockerfile", "**/Dockerfile/**", []string{"docker/Dockerfile"}, true},
		{"bare file name", "Dockerfile", "**/Dockerfile/**", []string{"docker/Dockerfile"}, true},
		{"file at a path", "/docker/Dockerfile", "docker/Dockerfile/**", []string{"docker/Dockerfile"}, true},
		{"folder anywhere", "**/Dockerfile", "**/Dockerfile/**", []string{"images/Dockerfile/base.txt"}, false},
		{"folder at a path", "/docs", "docs/**", []string{"docs/a.md"}, false},
		{"a folder and a file", "**/Dockerfile", "**/Dockerfile/**", []string{"docker/Dockerfile", "images/Dockerfile/base.txt"}, false},
		{"explicit folder", "Dockerfile/", "**/Dockerfile/**", []string{"docker/Dockerfile"}, false},
		{"exact scope", "**/Dockerfile", "**/Dockerfile", []string{"docker/Dockerfile"}, false},
		{"nothing to go by", "**/Dockerfile", "**/Dockerfile/**", nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			literal := tc.raw + " @acme/ops"
			write(t, root, owners, literal+"\n")
			for _, file := range tc.files {
				write(t, root, file, "x")
			}
			e := &Entry{ID: "mx_fact" + strings.Repeat("b", 32), Kind: "fact", Status: "active", Scope: []string{tc.scope},
				OneLine: "Changes under `" + tc.scope + "` are reviewed by @acme/ops in `" + owners + "`.",
				Source:  entries.Source{Type: "mined", Ref: owners, Producer: "code-facts"},
				Checks: []Check{{Kind: "pattern", Role: Complete, Target: map[string]any{"scope": owners, "pattern": literal}, Saw: map[string]any{"count": 1},
					Files: map[string]string{owners: hashBytes([]byte(literal + "\n"))}}}}
			at := func() *Evaluator {
				ev := evaluator(t, root)
				ev.UseIndex(pathIndex{&fakeIndex{counts: map[string]int{PatternID(literal): 1}}, tc.files})
				return ev
			}
			guardResult(t, at(), e, tc.guarded)
			own := *e
			own.ID, own.Source = "mx_person01", entries.Source{Type: "person", Ref: owners}
			guardResult(t, at(), &own, false)
			// An indexed path that left the disk proves nothing.
			if tc.name == "file anywhere" {
				if err := os.Remove(filepath.Join(root, "docker", "Dockerfile")); err != nil {
					t.Fatal(err)
				}
				guardResult(t, at(), e, false)
			}
		})
	}
}

// The folder a script tests for is in no check, so no recorded hash moves.
// The stored verdict must still follow it in both directions.
func TestSetupGuardOutcomeIsPartOfTheStoredKey(t *testing.T) {
	root := t.TempDir()
	write(t, root, "package.json", `{"scripts":{"test":"if [ -d tests ]; then vitest run; else echo skip; fi"}}`)
	e := setupRecipeEntry(t, root, "package.json", "/scripts/test", "npm run test", true)
	raw, err := yaml.Marshal(map[string]Entry{"mex": *e})
	if err != nil {
		t.Fatal(err)
	}
	write(t, root, ".mex/learned/"+e.ID+".md", "---\n"+string(raw)+"---\nTests.\n")
	store := &memoryStore{rows: map[string]localrecord.Verdict{}}
	run := func(want string, reused int) {
		t.Helper()
		report, err := RunStage(StageOptions{Checkout: root, ProjectID: "p1", Store: store})
		if err != nil || report.Counts[want] != 1 || report.Reused != reused || len(report.Items) != 1 || (report.Items[0].Conflict != "") != (want == Broken) {
			t.Fatalf("want %s reused %d, got %+v, %v", want, reused, report, err)
		}
	}
	write(t, root, "tests/a.test.ts", "export {}")
	run(Held, 0)
	run(Held, 1)
	if err := os.RemoveAll(filepath.Join(root, "tests")); err != nil {
		t.Fatal(err)
	}
	run(Broken, 0)
	run(Broken, 1)
	write(t, root, "tests/a.test.ts", "export {}")
	run(Held, 0)
}
