package delivery

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
)

// bundleObligation is one saved CI obligation that lists several commands
// from several jobs, the way setup saves a wide workflow.
func bundleObligation(f *fixture, id, area string, commands ...string) {
	const workflow = ".github/workflows/ci.yml"
	steps := ""
	for _, c := range commands {
		steps += fmt.Sprintf("      - run: %q\n", c)
	}
	f.file(workflow, fmt.Sprintf("on:\n  pull_request:\n    paths: ['%s']\njobs:\n  a:\n    steps:\n%s", area, steps))
	f.file("package.json", `{"scripts":{"test":"vitest run","build":"tsup","build:node":"tsup","typecheck":"tsc --noEmit","lint":"eslint ."}}`)
	checks := []string{fmt.Sprintf(`    - kind: key
      role: complete
      target: {file: %q, pointer: /on/pull_request/paths}
      saw: {value: [%q]}
      files: {}
`, workflow, area)}
	for i, c := range commands {
		checks = append(checks, fmt.Sprintf(`    - kind: command
      role: supporting
      target: {run: %q, file: %q, pointer: /jobs/a/steps/%d/run}
      saw: {exists: true}
      files: {}
`, c, workflow, i))
	}
	f.entry(spec{id: id, kind: "procedure", scope: area, evidence: "mined", source: "ci", ref: workflow,
		oneLine: fmt.Sprintf("CI runs %d commands (`%s`).", len(commands), workflow), checks: checks})
	f.verdict(id, held)
}

type obligationCase struct {
	name string
	rows []record.JournalRow
	// asks are the commands the send-back names; none means no send-back.
	asks []string
	// files are the edits the send-back names.
	files []string
}

func TestStopUnavailablePackageManager(t *testing.T) {
	const run = "bun run test"
	for _, tc := range []struct {
		name             string
		attempt          record.JournalRow
		installed, quiet bool
	}{
		{"shell could not find runner", commandRow(run, 127), false, true},
		{"Codex reports exit through the transcript", record.JournalRow{Kind: "command", Text: run, CallID: "unavailable"}, false, true},
		{"an installed runner can return 127 for a missing child", commandRow(run, 127), true, false},
		{"an actual failure", commandRow(run, 1), false, false},
		{"no attempt", commandRow("git status", 0), false, false},
		{"a different check", commandRow("bun run lint", 127), false, false},
		{"ambiguous compound exit", commandRow(run+" && missing", 127), false, false},
		{"a path override", commandRow("PATH=/empty "+run, 127), false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			bundleObligation(f, "mx_factbundle", "**", run)
			f.start("startup")
			f.journal(editRow("src/app.ts"), tc.attempt)
			bin := t.TempDir()
			t.Setenv("PATH", bin)
			addRunner := func() {
				name := "bun"
				if runtime.GOOS == "windows" {
					name += ".exe"
				}
				if err := os.WriteFile(filepath.Join(bin, name), []byte("not invoked"), 0755); err != nil {
					t.Fatal(err)
				}
			}
			if tc.installed {
				addRunner()
			}
			env := f.env()
			env.HostExit = func(id, at string) (int, bool) { return 127, id == "unavailable" }
			r := StopChecks(f.event(contract.Stop), env)
			if !tc.quiet {
				if r.Decision != contract.Deny || !strings.Contains(r.Reason, run) {
					t.Fatalf("lost a required check: %+v", r)
				}
				return
			}
			if r.Decision == contract.Deny || !strings.Contains(r.PersonLine, "bun") || !strings.Contains(r.PersonLine, "unverified") {
				t.Fatalf("expected an unavailable runner notice without a retry: %+v", r)
			}
			// An unavailable runner must not burn this rule's one send-back.
			addRunner()
			f.journal(editRow("src/next.ts"))
			if next := stopNow(f); next.Decision != contract.Deny || !strings.Contains(next.Reason, run) {
				t.Fatalf("missed a later check: %+v", next)
			}
		})
	}
}

func TestStopUnavailableRunnerPreservesOtherChecks(t *testing.T) {
	f := newFixture(t)
	bundleObligation(f, "mx_factbundle", "**", "bun run test", "npm run build")
	f.start("startup")
	f.journal(editRow("src/app.ts"), commandRow("bun run test", 127))
	t.Setenv("PATH", t.TempDir())
	r := stopNow(f)
	if r.Decision != contract.Deny || strings.Contains(r.Reason, "bun run test") || !strings.Contains(r.Reason, "npm run build") {
		t.Fatalf("wrong local checks: %+v", r)
	}
}

func TestStopUnverifiedCheckKeepsObligationWithoutBlindRetry(t *testing.T) {
	for _, tc := range []struct {
		name string
		run  string
		exit int
	}{
		{"failed", "bun run test", 1},
		{"interrupted", "bun run test", 130},
		{"narrower wrapped run", "env -u NO_COLOR bun run test --project main --coverage.enabled=false", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			bundleObligation(f, "mx_factbundle", "**", "bun run test", "npm run build")
			f.start("startup")
			f.journal(editRow("src/app.ts"), commandRow(tc.run, tc.exit))
			r := stopNow(f)
			if r.Decision != contract.Deny || !strings.Contains(r.Reason, "bun run test") || !strings.Contains(r.Reason, "npm run build") {
				t.Fatalf("lost a required check: %+v", r)
			}
			if strings.Contains(r.Reason, "not run since") || !strings.Contains(r.Reason, "unverified") ||
				!strings.Contains(r.Reason, "blocked") || !strings.Contains(r.Reason, "conditions change") {
				t.Fatalf("the agent needs to distinguish unfinished checks from a blocked retry: %+v", r)
			}
		})
	}
}

func TestStopInterruptedSuiteAfterFocusedTests(t *testing.T) {
	f := newFixture(t)
	bundleObligation(f, "mx_factbundle", "**", "bun run test")
	f.start("startup")
	f.journal(editRow("src/router/node.ts"), editRow("src/router/node.test.ts"))
	f.journal(commandRow("bunx vitest --run src/router --coverage.enabled=false > /tmp/tests.log 2>&1", 0))
	f.journal(record.JournalRow{Kind: "command", Text: "bun run test > /tmp/all.log 2>&1", CallID: "suite", ShellObserved: true})
	env := f.env()
	env.HostExit = func(id, at string) (int, bool) { return 130, id == "suite" }
	r := StopChecks(f.event(contract.Stop), env)
	if r.Decision != contract.Deny || !strings.Contains(r.Reason, "`bun run test` did not succeed") ||
		strings.Contains(r.Reason, "Run `bun run test`") || !strings.Contains(r.Reason, "report the blocker") {
		t.Fatalf("keep the full check open without directing an unchanged retry: %+v", r)
	}
}

func TestStopDistinguishesUnsuccessfulCIFromPendingChecks(t *testing.T) {
	const run = "bun run test"
	for _, tc := range []struct {
		name    string
		attempt record.JournalRow
		changed bool
		failed  bool
	}{
		{"interrupted", commandRow(run, 130), false, true},
		{"failed", commandRow(run, 1), false, true},
		{"redirected Codex exit", record.JournalRow{Kind: "command", Text: run + " > /tmp/test.log 2>&1", CallID: "interrupted"}, false, true},
		{"later edit", commandRow(run, 130), true, false},
		{"a different command", commandRow("bun run lint", 1), false, false},
		{"narrow run", commandRow(run+" src/other", 1), false, false},
		{"chained failure", commandRow("false && "+run, 1), false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			bundleObligation(f, "mx_factbundle", "**", run, "npm run build")
			f.start("startup")
			f.journal(editRow("src/app.ts"))
			f.journal(tc.attempt)
			if tc.changed {
				f.journal(editRow("src/next.ts"))
			}
			env := f.env()
			env.HostExit = func(id, at string) (int, bool) { return 130, id == "interrupted" }
			r := StopChecks(f.event(contract.Stop), env)
			if r.Decision != contract.Deny || !strings.Contains(r.Reason, "unverified") ||
				!strings.Contains(r.Reason, "`npm run build`") || !strings.Contains(r.Reason, "`bun run test`") {
				t.Fatalf("lost a required check: %+v", r)
			}
			if strings.Contains(r.Reason, "`bun run test` did not succeed") != tc.failed ||
				tc.failed && (strings.Contains(r.Reason, "Run `bun run test`") || !strings.Contains(r.Reason, "Run `npm run build`")) {
				t.Fatalf("wrong retry guidance: %s", r.Reason)
			}
		})
	}
}

func runObligationCases(t *testing.T, commands []string, cases []obligationCase, setup ...func(*fixture)) {
	t.Helper()
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFixture(t)
			for _, s := range setup {
				s(f)
			}
			bundleObligation(f, "mx_factbundle", "**", commands...)
			f.start("startup")
			f.journal(c.rows...)
			r := stopNow(f)
			if len(c.asks) == 0 {
				if r.Decision == contract.Deny {
					t.Fatalf("sent back:\n%s", r.Reason)
				}
				return
			}
			if r.Decision != contract.Deny {
				t.Fatalf("not sent back for %v: %+v", c.asks, r)
			}
			if strings.Contains(r.Reason, "CI runs") || !strings.Contains(r.Reason, "local CI check") {
				t.Fatalf("expected local instructions without claiming the exact CI invocation:\n%s", r.Reason)
			}
			for _, want := range c.asks {
				if !strings.Contains(r.Reason, "`"+want+"`") {
					t.Fatalf("reason lacks %q:\n%s", want, r.Reason)
				}
			}
			for _, other := range commands {
				if !contains(c.asks, other) && strings.Contains(r.Reason, "`"+other+"`") {
					t.Fatalf("reason names %q, which doesn't check this edit or was settled:\n%s", other, r.Reason)
				}
			}
			for _, file := range c.files {
				if !strings.Contains(r.Reason, "`"+file+"`") {
					t.Fatalf("reason lacks the edit %q:\n%s", file, r.Reason)
				}
			}
			if !strings.Contains(r.PersonLine, "run "+c.asks[0]) {
				t.Fatalf("person line: %q", r.PersonLine)
			}
		})
	}
}

func TestStopObligationRequiresRunnerSelector(t *testing.T) {
	runObligationCases(t, []string{"tox -e", "uv run tox -e -- tests", "pytest -k", "tox -e unit"}, []obligationCase{
		{name: "ignore incomplete selectors in saved commands", rows: []record.JournalRow{editRow("src/client.py")}, asks: []string{"tox -e unit"}},
	})
}

// The wide bundle: each command checks only what it names.
func TestStopObligationJudgesEachCommandOfABundle(t *testing.T) {
	commands := []string{
		"node --test scripts/ci/*.test.mjs",
		"node --test scripts/release/*.test.mjs",
		"npx vitest run --maxWorkers=1 src/hooks/__tests__/binary.test.ts src/knowledge/__tests__/check.test.ts",
		"cd native/engine && cargo test --locked",
	}
	edit := editRow
	ran := func(text string) record.JournalRow { return commandRow(text, 0) }
	runObligationCases(t, commands, []obligationCase{
		{name: "a source edit no command names", rows: []record.JournalRow{edit("src/status.ts"), ran("npx vitest run src/__tests__/status.test.ts")}},
		{name: "a test edit nothing ran for", rows: []record.JournalRow{edit("scripts/release/policy.test.mjs")},
			asks: []string{"node --test scripts/release/*.test.mjs"}, files: []string{"scripts/release/policy.test.mjs"}},
		{name: "one file of the glob", rows: []record.JournalRow{edit("scripts/release/policy.test.mjs"), ran("node --test scripts/release/policy.test.mjs")}},
		{name: "another file of the glob still counts", rows: []record.JournalRow{edit("scripts/release/policy.test.mjs"), ran("node --test scripts/release/cli.test.mjs")}},
		{name: "a file of another glob does not", rows: []record.JournalRow{edit("scripts/release/policy.test.mjs"), ran("node --test scripts/ci/policy.test.mjs")},
			asks: []string{"node --test scripts/release/*.test.mjs"}},
		{name: "the whole glob after a cd", rows: []record.JournalRow{edit("scripts/release/policy.test.mjs"), ran("cd scripts/release && node --test *.test.mjs")}},
		{name: "a failed run does not count", rows: []record.JournalRow{edit("scripts/release/policy.test.mjs"), commandRow("node --test scripts/release/policy.test.mjs", 1)},
			asks: []string{"node --test scripts/release/*.test.mjs"}},
		{name: "a named test file, run by its own name", rows: []record.JournalRow{edit("src/knowledge/__tests__/check.test.ts"), ran("npx vitest run src/knowledge/__tests__/check.test.ts")}},
		{name: "a named test file, run with its folder", rows: []record.JournalRow{edit("src/knowledge/__tests__/check.test.ts"), ran("npx vitest run src/knowledge")}},
		{name: "a named test file, run by the runner's entry file", rows: []record.JournalRow{edit("src/knowledge/__tests__/check.test.ts"), ran("node node_modules/vitest/vitest.mjs run src/knowledge/__tests__/check.test.ts")}},
		{name: "a named test file, in a script block logging to an expression", rows: []record.JournalRow{edit("src/knowledge/__tests__/check.test.ts"),
			ran("$scratch = 'C:/scratch'\n& { $env:CI='1'\nnode node_modules/vitest/vitest.mjs run src/knowledge/__tests__/check.test.ts --maxWorkers=1 } *> (Join-Path $scratch 'final.log')\nexit $LASTEXITCODE")}},
		{name: "a named test file, the whole runner", rows: []record.JournalRow{edit("src/knowledge/__tests__/check.test.ts"), ran("npx vitest run")}},
		{name: "a named test file, another runner", rows: []record.JournalRow{edit("src/knowledge/__tests__/check.test.ts"), ran("node --test src/knowledge/__tests__/check.test.ts")},
			asks: []string{commands[2]}, files: []string{"src/knowledge/__tests__/check.test.ts"}},
		{name: "a crate edit with no cargo run", rows: []record.JournalRow{edit("native/engine/src/lib.rs"), ran("npx vitest run")},
			asks: []string{"cd native/engine && cargo test --locked"}, files: []string{"native/engine/src/lib.rs"}},
		{name: "cargo test in the crate", rows: []record.JournalRow{edit("native/engine/src/lib.rs"), ran("cd native/engine && cargo test")}},
		{name: "a narrowed cargo test", rows: []record.JournalRow{edit("native/engine/src/lib.rs"), ran("cargo test parse_ --locked")}},
		{name: "cargo check is not a test run", rows: []record.JournalRow{edit("native/engine/src/lib.rs"), ran("cd native/engine && cargo check")},
			asks: []string{"cd native/engine && cargo test --locked"}},
		{name: "the crate's command stays quiet for src edits", rows: []record.JournalRow{edit("src/a.ts"), edit("native/record/db.go")}},
		{name: "two commands, each for its own edit", rows: []record.JournalRow{edit("native/engine/src/lib.rs"), edit("scripts/ci/scope.test.mjs"), ran("node --test scripts/ci/scope.test.mjs")},
			asks: []string{"cd native/engine && cargo test --locked"}, files: []string{"native/engine/src/lib.rs"}},
	})
}

// Commands that name no path, at the root.
func TestStopObligationRootCommandsAcceptEquivalentRuns(t *testing.T) {
	commands := []string{"npm test", "npm run build", "npm run lint"}
	edit := editRow
	ran := func(text string) record.JournalRow { return commandRow(text, 0) }
	runObligationCases(t, commands, []obligationCase{
		{name: "nothing ran", rows: []record.JournalRow{edit("src/a.ts")}, asks: commands, files: []string{"src/a.ts"}},
		{name: "focused tests, build:node and the linter", rows: []record.JournalRow{edit("src/a.ts"), ran("npx vitest run src/__tests__/a.test.ts"), ran("npm run build:node"), ran("npx eslint src/a.ts")},
			asks: nil},
		{name: "typecheck stands for the build", rows: []record.JournalRow{edit("src/a.ts"), ran("npm run typecheck"), ran("npm test"), ran("npm run lint")}},
		{name: "tsc stands for the build", rows: []record.JournalRow{edit("src/a.ts"), ran("npx tsc --noEmit"), ran("npm test"), ran("npm run lint")}},
		{name: "a build logging every stream with *>", rows: []record.JournalRow{edit("src/a.ts"), ran("$lane='C:/scratch'\nnpm run typecheck *> \"$lane/typecheck.log\"\nexit $LASTEXITCODE"), ran("npm test"), ran("npm run lint")}},
		{name: "typecheck through a wrapper", rows: []record.JournalRow{edit("src/a.ts"), ran("& 'C:/scratch/run.ps1' 'npm run typecheck > C:/scratch/t.log 2>&1'"), ran("npm test"), ran("npm run lint")}},
		{name: "build through -Command and -CommandArgs", rows: []record.JournalRow{edit("src/a.ts"), ran("& 'C:/scratch/isolated.ps1' -Command npm -CommandArgs @('run','build:node')"), ran("npm test"), ran("npm run lint")}},
		{name: "a test run is not a build", rows: []record.JournalRow{edit("src/a.ts"), ran("npx vitest run"), ran("npm run lint")},
			asks: []string{"npm run build"}},
		{name: "go test is not a node test run", rows: []record.JournalRow{edit("src/a.ts"), ran("go test ./..."), ran("npm run build"), ran("npm run lint")},
			asks: []string{"npm test"}},
		{name: "a Go edit needs none of them", rows: []record.JournalRow{edit("native/record/db.go"), ran("go test ./record")}},
		{name: "a build leaves a plain script out", rows: []record.JournalRow{edit("scripts/release/cli.mjs"), ran("npm test"), ran("npm run lint")}},
		{name: "a build leaves a test edit out", rows: []record.JournalRow{edit("src/__tests__/a.test.ts"), ran("npx vitest run src/__tests__/a.test.ts"), ran("npm run lint")}},
		{name: "a test edit still needs its tests", rows: []record.JournalRow{edit("scripts/b.test.mjs"), ran("npm run lint")}, asks: []string{"npm test"}},
		{name: "a test file edit, run by name", rows: []record.JournalRow{edit("src/__tests__/a.test.ts"), ran("npx vitest run src/__tests__/a.test.ts"), ran("npm run build:node"), ran("npm run lint")}},
		{name: "a test file edit, another test run", rows: []record.JournalRow{edit("src/__tests__/a.test.ts"), ran("npx vitest run src/__tests__/b.test.ts"), ran("npm run build:node"), ran("npm run lint")},
			asks: []string{"npm test"}},
		{name: "the run before the last edit", rows: []record.JournalRow{edit("src/a.ts"), ran("npm test"), ran("npm run build"), ran("npm run lint"), edit("src/b.ts")},
			asks: commands, files: []string{"src/b.ts"}},
	})
}

// A Go job runs in `native`: its commands check only that folder's Go files.
func TestStopObligationFolderCommands(t *testing.T) {
	commands := []string{"cd native && go vet ./...", "cd native && gofmt -l .", "cd native && go test -count=1 ./..."}
	edit := editRow
	ran := func(text string) record.JournalRow { return commandRow(text, 0) }
	runObligationCases(t, commands, []obligationCase{
		{name: "an edit outside the folder", rows: []record.JournalRow{edit("src/a.ts"), edit("scripts/gates/replay.mjs")}},
		{name: "a Rust file inside the folder", rows: []record.JournalRow{edit("native/engine/src/lib.rs")}},
		{name: "nothing ran", rows: []record.JournalRow{edit("native/record/db.go")}, asks: commands, files: []string{"native/record/db.go"}},
		{name: "a package's tests settle vet and test", rows: []record.JournalRow{edit("native/record/db.go"), ran("cd native && go test ./record"), ran("gofmt -l native/record")}},
		{name: "go build settles vet only", rows: []record.JournalRow{edit("native/record/db.go"), ran("go build ./..."), ran("gofmt -w record/db.go")},
			asks: []string{"cd native && go test -count=1 ./..."}},
		{name: "another package's tests", rows: []record.JournalRow{edit("native/record/db.go"), ran("go test ./delivery"), ran("gofmt -l ."), ran("go vet ./...")},
			asks: []string{"cd native && go test -count=1 ./..."}},
		{name: "go -C from the root", rows: []record.JournalRow{edit("native/record/db.go"), ran("go -C native test ./record ./delivery"), ran("gofmt -l native"), ran("go -C native vet ./...")}},
		{name: "go -C on another package", rows: []record.JournalRow{edit("native/record/db.go"), ran("go -C native test ./delivery"), ran("gofmt -l native"), ran("go -C native vet ./...")},
			asks: []string{"cd native && go test -count=1 ./..."}},
	})
}

// Where MEX can't tell what a command checks, it stays quiet.
func TestStopObligationQuietWhenACommandCantBeJudged(t *testing.T) {
	commands := []string{
		"npm ci && npm test",
		"node --test $SCRIPTS/*.test.mjs",
		"node --test ../shared/*.test.mjs",
		"cd $ENGINE && cargo test",
		"bash -c 'npm test'",
	}
	runObligationCases(t, commands, []obligationCase{
		{name: "an edit and no run", rows: []record.JournalRow{editRow("src/a.ts"), editRow("native/engine/src/lib.rs")}},
	})
}

// An obligation saved by beta.2 has no folder and a single root command.
// It still sends the agent back when nothing equivalent ran.
func TestStopObligationFromAnOlderSetup(t *testing.T) {
	runObligationCases(t, []string{"cargo test --locked"}, []obligationCase{
		{name: "a crate edit", rows: []record.JournalRow{editRow("crates/core/src/lib.rs")}, asks: []string{"cargo test --locked"}},
		{name: "a TypeScript edit", rows: []record.JournalRow{editRow("src/a.ts")}},
		{name: "a narrower cargo test", rows: []record.JournalRow{editRow("crates/core/src/lib.rs"), commandRow("cargo test -p core", 0)}},
	})
}

// A command that names test files also checks the source files those tests
// cover, found by the same filename convention as the direct-tests check.
func TestStopObligationReachesTheSourceOfANamedTest(t *testing.T) {
	files := func(f *fixture) {
		f.file("tests/pkg/test_db.py", "def test_open():\n    assert open_db()\n")
		f.file("src/pkg/db.py", "def open_db():\n    return 1\n")
		f.file("src/pkg/other.py", "def other():\n    return 2\n")
	}
	runObligationCases(t, []string{"pytest tests/pkg/test_db.py"}, []obligationCase{
		{name: "the source of the named test", rows: []record.JournalRow{editRow("src/pkg/db.py")}, asks: []string{"pytest tests/pkg/test_db.py"}, files: []string{"src/pkg/db.py"}},
		{name: "its test, narrowed by name", rows: []record.JournalRow{editRow("src/pkg/db.py"), commandRow("python -m pytest tests/pkg/test_db.py -k open", 0)}},
		{name: "a source with no named test", rows: []record.JournalRow{editRow("src/pkg/other.py")}},
	}, files)
}

// A package script checks the toolchains its body runs.
func TestStopObligationReadsWhatAPackageScriptRuns(t *testing.T) {
	withGo := func(f *fixture) {
		f.file("package.json", `{"scripts":{"build":"npm run build:node && npm run build:hook","build:node":"tsup","build:hook":"cd native && go build ./cmd/hook"}}`)
	}
	named := func(f *fixture) {
		f.file("package.json", `{"workspaces":["packages/*"],"scripts":{"build":"npm run build:node && npm run build --workspace @acme/hub","build:node":"tsup"}}`)
		f.file("packages/hub/package.json", `{"name":"@acme/hub","scripts":{"build":"vite build"}}`)
	}
	listed := func(f *fixture) {
		f.file("package.json", `{"workspaces":["packages/hub"],"scripts":{"build":"npm run build --workspace @acme/hub"}}`)
		f.file("packages/hub/package.json", `{"name":"@acme/hub","scripts":{"build":"vite build"}}`)
	}
	opaque := func(f *fixture) {
		f.file("package.json", `{"scripts":{"build":"./build.sh"}}`)
	}
	for name, c := range map[string]struct {
		setup func(*fixture)
		rows  []record.JournalRow
		deny  bool
	}{
		"a Go edit when the build compiles Go":      {withGo, []record.JournalRow{editRow("native/a.go")}, true},
		"go build settles it for the Go edit":       {withGo, []record.JournalRow{editRow("native/a.go"), commandRow("cd native && go build ./...", 0)}, false},
		"a script MEX can't read checks every file": {opaque, []record.JournalRow{editRow("native/a.go")}, true},
		"a TypeScript build doesn't check Go":       {nil, []record.JournalRow{editRow("native/a.go")}, false},
		"a workspace listed by its folder":          {listed, []record.JournalRow{editRow("native/a.go")}, false},
		"a workspace named by package":              {named, []record.JournalRow{editRow("native/a.go")}, false},
		"a workspace build checks TypeScript":       {named, []record.JournalRow{editRow("packages/hub/src/a.ts")}, true},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			bundleObligation(f, "mx_factbundle", "**", "npm run build")
			if c.setup != nil {
				c.setup(f)
			}
			f.start("startup")
			f.journal(c.rows...)
			if r := stopNow(f); (r.Decision == contract.Deny) != c.deny {
				t.Fatalf("deny=%v: %+v", c.deny, r)
			}
		})
	}
}
