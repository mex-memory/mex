package delivery

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
	"github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

// apiObligation is knowledge-08's CI path obligation for packages/api.
func apiObligation(f *fixture) {
	f.file(".github/workflows/api.yml", "on:\n  pull_request:\n    paths: ['packages/api/**']\n")
	f.file("packages/api/package.json", `{"scripts":{"test":"vitest run"}}`)
	f.entry(ciObligationSpec("mx_factapi", "packages/api", ".github/workflows/api.yml"))
	f.verdict("mx_factapi", held)
}

func ciObligationSpec(id, folder, workflow string) spec {
	scope := folder + "/**"
	command := "npm run -w " + folder + " test"
	return spec{
		id: id, kind: "procedure", scope: scope, evidence: "mined", source: "ci", ref: workflow,
		oneLine: fmt.Sprintf("After changes in `%s`, run `%s` (CI runs it in `%s`).", scope, command, workflow),
		checks: []string{
			fmt.Sprintf(`    - kind: key
      role: complete
      target: {file: %q, pointer: /on/pull_request/paths}
      saw: {value: [%q]}
      files: {}
`, workflow, scope),
			fmt.Sprintf(`    - kind: command
      role: supporting
      target: {run: %q, file: %q, pointer: /scripts/test}
      saw: {exists: true}
      files: {}
`, command, folder+"/package.json"),
		},
	}
}

// journal appends capture rows for the fixture's session.
func (f *fixture) journal(rows ...record.JournalRow) {
	f.t.Helper()
	h, err := record.OpenHooks(record.Location{Directory: f.dir, Hooks: filepath.Join(f.dir, "hooks.db")})
	if err != nil {
		f.t.Fatal(err)
	}
	defer h.Close()
	f.now = f.now.Add(time.Second)
	if err := h.AppendJournal(record.Session{SessionID: f.session, Agent: f.agent, ProjectID: f.project, Checkout: f.root}, f.now.UTC().Format(time.RFC3339Nano), rows); err != nil {
		f.t.Fatal(err)
	}
}

func editRow(rel string) record.JournalRow { return record.JournalRow{Kind: "edit", Text: rel} }

func commandRow(text string, code int) record.JournalRow {
	return record.JournalRow{Kind: "command", Text: text, ExitCode: &code}
}

func stopNow(f *fixture) contract.Reply {
	f.t.Helper()
	return StopChecks(f.event(contract.Stop), f.env())
}

func TestStopSendsBackOnceForAMissedCIObligation(t *testing.T) {
	f := newFixture(t)
	apiObligation(f)
	f.start("startup")
	f.journal(record.JournalRow{Kind: "typed", Text: "add a route"}, editRow("packages/api/src/routes.ts"), commandRow("git status", 0))

	r := stopNow(f)
	if r.Decision != contract.Deny {
		t.Fatalf("missed obligation not sent back: %+v", r)
	}
	for _, want := range []string{"MEX is sending you back once", "`packages/api/src/routes.ts`", "`npm run -w packages/api test`", "`.github/workflows/api.yml`", "(mx_factapi)", "won't send you back for these again"} {
		if !strings.Contains(r.Reason, want) {
			t.Fatalf("reason lacks %q:\n%s", want, r.Reason)
		}
	}
	const ask = "asked the agent to run npm run -w packages/api test before finishing"
	if r.PersonLine != ask || strings.Contains(r.PersonLine, "sending you back") {
		t.Fatalf("person line: %q", r.PersonLine)
	}
	assertShownToPerson(t, r, ask, true)
	// The agent's continuation edits there again and still doesn't run it:
	// never twice for one rule in one epoch.
	f.journal(editRow("packages/api/src/other.ts"))
	if r := stopNow(f); r.Decision != "" || r.PersonLine != "" {
		t.Fatalf("sent back twice: %+v", r)
	}
	// A new epoch (compaction) may send it back once more.
	f.start("compact")
	f.journal(editRow("packages/api/src/third.ts"))
	if r := stopNow(f); r.Decision != contract.Deny {
		t.Fatalf("new epoch: %+v", r)
	}
}

func TestStopObligationSettledByACommandAfterTheLastEdit(t *testing.T) {
	cases := map[string]struct {
		rows []record.JournalRow
		deny bool
	}{
		"ran after the edit":                                           {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("npm run -w packages/api test", 0)}},
		"a failed check does not count":                                {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("npm run -w packages/api test", 1)}, deny: true},
		"an unreported exit still counts":                              {rows: []record.JournalRow{editRow("packages/api/a.ts"), {Kind: "command", Text: "npm run -w packages/api test"}}},
		"a check after the script":                                     {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("node edit.mjs; npm run -w packages/api test", 0)}},
		"a check before the script":                                    {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("npm run -w packages/api test; node edit.mjs", 0)}, deny: true},
		"a failed check after the script":                              {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("node edit.mjs; npm run -w packages/api test", 1)}, deny: true},
		"a check line inside the script":                               {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("cat > /tmp/edit.py <<'EOF'\nnpm run -w packages/api test\nEOF\nnode edit.mjs\n", 0)}, deny: true},
		"the real check after the script":                              {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("cat > /tmp/edit.py <<'EOF'\nnpm run -w packages/api test\nEOF\nnode edit.mjs; npm run -w packages/api test\n", 0)}},
		"writes on both sides of the check":                            {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("node a.mjs; npm run -w packages/api test; node b.mjs", 0)}},
		"a removal after the check":                                    {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("node edit.mjs; npm run -w packages/api test; rm edit.mjs", 0)}},
		"a status without a runner summary leaves the check uncertain": {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("node edit.mjs; npm run -w packages/api test; git status --short", 1)}},
		"and list with a later failure and no summary":                 {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("npm run -w packages/api test && git status", 1)}},
		"a runner summary shows an earlier failure":                    {rows: []record.JournalRow{editRow("packages/api/a.ts"), {Kind: "command", Text: "npm test; git status", RunnerPart: -1}}, deny: true},
		"a truncated command":                                          {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow(shellparse.TruncatedPart+"\nnpm run lint", 0)}},
		"from inside the package":                                      {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("cd packages/api && npm test", 0)}},
		"with env prefix and extra args":                               {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("CI=1 npm run -w packages/api test -- --run", 0)}},
		"ran before the last edit":                                     {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("npm run -w packages/api test", 0), editRow("packages/api/b.ts")}, deny: true},
		"a different script":                                           {rows: []record.JournalRow{editRow("packages/api/a.ts"), commandRow("npm run -w packages/api lint", 0)}, deny: true},
		"edit outside the obligation":                                  {rows: []record.JournalRow{editRow("packages/web/a.ts")}},
		"a turn with no edits":                                         {rows: []record.JournalRow{commandRow("ls", 0)}},
		"the obligation's own config file":                             {rows: []record.JournalRow{editRow("packages/api/package.json")}, deny: true},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			apiObligation(f)
			f.start("startup")
			f.journal(c.rows...)
			if r := stopNow(f); (r.Decision == contract.Deny) != c.deny {
				t.Fatalf("deny=%v, want %v: %+v", r.Decision == contract.Deny, c.deny, r)
			}
		})
	}
}

func TestStopDoesNotRequireACustomCheckForItsOutputFile(t *testing.T) {
	f := newFixture(t)
	f.file(".github/workflows/api.yml", "on:\n  pull_request:\n    paths: ['packages/api/**']\n")
	f.file("packages/api/package.json", `{"scripts":{"quality":"node scripts/quality.mjs"}}`)
	entry := ciObligationSpec("mx_quality", "packages/api", ".github/workflows/api.yml")
	for i := range entry.checks {
		entry.checks[i] = strings.ReplaceAll(entry.checks[i], "/scripts/test", "/scripts/quality")
		entry.checks[i] = strings.ReplaceAll(entry.checks[i], "packages/api test", "packages/api quality")
	}
	f.entry(entry)
	f.verdict(entry.id, held)
	f.start("startup")
	output := record.JournalRow{Kind: "edit", Text: "packages/api/quality.log", ShellPart: 2, ShellOutput: true}
	f.journal(output, commandRow("npm run quality | tee packages/api/quality.log", 0))
	if r := stopNow(f); r != (contract.Reply{}) {
		t.Fatalf("the check's own output: %+v", r)
	}
	f.journal(editRow("packages/api/routes.ts"), output, commandRow("npm run quality | tee packages/api/quality.log", 0))
	if r := stopNow(f); r != (contract.Reply{}) {
		t.Fatalf("the check ran after the source edit: %+v", r)
	}
	f.journal(editRow("packages/api/routes.ts"), output, record.JournalRow{
		Kind: "command", Text: "npm run quality | tee packages/api/quality.log", RunnerPart: -1,
	})
	if r := stopNow(f); r.Decision != contract.Deny || !strings.Contains(r.Reason, "routes.ts") ||
		strings.Contains(r.Reason, "quality.log") {
		t.Fatalf("the failed check still matters for the source: %+v", r)
	}
}

func TestStopKeepsQuietWhenADiscoveredWriteCouldBeBeforeTheCheck(t *testing.T) {
	const check = "npm run -w packages/api test"
	discovered := record.JournalRow{Kind: "edit", Text: "packages/api/routes.ts", ShellPart: -1}
	for _, tc := range []struct {
		name string
		rows []record.JournalRow
		deny bool
	}{
		{"same shell snapshot", []record.JournalRow{discovered, commandRow(check+"; node edit.mjs", 0)}, false},
		{"check in an earlier call", []record.JournalRow{commandRow(check, 0), discovered, commandRow("node edit.mjs", 0)}, true},
		{"check in a later call", []record.JournalRow{discovered, commandRow("node edit.mjs", 0), commandRow(check, 0)}, false},
		{"no passing check", []record.JournalRow{discovered, commandRow("node edit.mjs; "+check, 1)}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			apiObligation(f)
			f.start("startup")
			for _, row := range tc.rows {
				f.journal(row)
			}
			if r := stopNow(f); (r.Decision == contract.Deny) != tc.deny {
				t.Fatalf("want deny=%v: %+v", tc.deny, r)
			}
		})
	}
}

func TestStopReadsEachTurnOnce(t *testing.T) {
	f := newFixture(t)
	apiObligation(f)
	f.start("startup")
	f.journal(editRow("packages/api/a.ts"), commandRow("npm run -w packages/api test", 0))
	if r := stopNow(f); r.Decision != "" {
		t.Fatalf("obligation met: %+v", r)
	}
	// The next turn only runs a command: no edits, nothing to check, even
	// though the earlier turn's edit is still in the journal.
	f.journal(commandRow("git diff", 0))
	if r := stopNow(f); r.Decision != "" {
		t.Fatalf("a turn without edits: %+v", r)
	}
	// A stop with no new rows at all.
	if r := stopNow(f); r.Decision != "" {
		t.Fatalf("no new rows: %+v", r)
	}
}

func TestStopReadsACompleteTurnOrStaysSilent(t *testing.T) {
	for _, n := range []int{2100, 5000} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			f := newFixture(t)
			apiObligation(f)
			f.start("startup")
			rows := []record.JournalRow{editRow("packages/api/first.ts")}
			for range n {
				rows = append(rows, record.JournalRow{Kind: "typed", Text: "continue"})
			}
			rows = append(rows, editRow("packages/api/last.ts"))
			if n == 2100 {
				rows = append(rows, commandRow("npm test", 0))
			}
			f.journal(rows...)
			if r := stopNow(f); r != (contract.Reply{}) {
				t.Fatalf("turn with %d prompts: %+v", n, r)
			}
			if r := stopNow(f); r != (contract.Reply{}) {
				t.Fatalf("idle stop replayed the previous turn: %+v", r)
			}
			f.journal(editRow("packages/api/next.ts"))
			if r := stopNow(f); r.Decision != contract.Deny || !strings.Contains(r.Reason, "next.ts") || strings.Contains(r.Reason, "last.ts") {
				t.Fatalf("next turn: %+v", r)
			}
		})
	}
}

func TestStopContinuationConsumesItsRowsWithoutSpendingAnotherRule(t *testing.T) {
	f := newFixture(t)
	apiObligation(f)
	f.file(".github/workflows/web.yml", "on:\n  pull_request:\n    paths: ['packages/web/**']\n")
	f.file("packages/web/package.json", `{"scripts":{"test":"vitest run"}}`)
	f.entry(ciObligationSpec("mx_factweb", "packages/web", ".github/workflows/web.yml"))
	f.verdict("mx_factweb", held)
	f.start("startup")
	f.journal(editRow("packages/api/a.ts"))
	if r := stopNow(f); r.Decision != contract.Deny || !strings.Contains(r.Reason, "mx_factapi") {
		t.Fatalf("initial stop: %+v", r)
	}
	f.journal(commandRow("npm test", 0), editRow("packages/web/continuation.ts"))
	ev := f.event(contract.Stop)
	ev.StopActive = true
	if r := StopChecks(ev, f.env()); r != (contract.Reply{}) {
		t.Fatalf("continuation stop: %+v", r)
	}
	if r := stopNow(f); r != (contract.Reply{}) {
		t.Fatalf("idle stop replayed the continuation: %+v", r)
	}
	f.journal(editRow("packages/api/again.ts"), editRow("packages/web/next.ts"))
	if r := stopNow(f); r.Decision != contract.Deny || !strings.Contains(r.Reason, "mx_factweb") ||
		strings.Contains(r.Reason, "mx_factapi") || strings.Contains(r.Reason, "continuation.ts") {
		t.Fatalf("next turn: %+v", r)
	}
}

func TestStopNeverSendsBackAStopThatIsAlreadyContinuing(t *testing.T) {
	f := newFixture(t)
	apiObligation(f)
	f.start("startup")
	f.journal(editRow("packages/api/a.ts"))
	ev := f.event(contract.Stop)
	ev.StopActive = true
	if r := StopChecks(ev, f.env()); r.Decision != "" {
		t.Fatalf("stop_active: %+v", r)
	}
	// The turn was read: the next stop doesn't revisit it.
	if r := stopNow(f); r.Decision != "" {
		t.Fatalf("turn read again after stop_active: %+v", r)
	}
}

func TestStopSharesTheSpeedBumpBudget(t *testing.T) {
	f := newFixture(t)
	apiObligation(f)
	f.start("startup")
	ev := f.event(contract.Stop)
	file := bumpStatePath(f.dir, ev)
	state := loadBumpState(file, currentEpoch(t, f))
	state.Stopped["mx_factapi"] = true
	if err := state.save(file); err != nil {
		t.Fatal(err)
	}
	f.journal(editRow("packages/api/a.ts"))
	if r := stopNow(f); r.Decision != "" {
		t.Fatalf("a rule already stopped this epoch: %+v", r)
	}
}

func TestStopOnlyForObligationsTheCodeStillSupports(t *testing.T) {
	for name, verdict := range map[string]string{"no verdict yet": "", "broken": broken, "changed": changed} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			apiObligation(f)
			if verdict == "" {
				db := fixtureHooksDB(t, f.dir)
				if _, err := db.Exec("DELETE FROM verdicts"); err != nil {
					t.Fatal(err)
				}
				_ = db.Close()
			} else {
				f.verdict("mx_factapi", verdict)
			}
			f.start("startup")
			f.journal(editRow("packages/api/a.ts"))
			if r := stopNow(f); r.Decision != "" {
				t.Fatalf("sent back on a %s obligation: %+v", name, r)
			}
		})
	}
}

func TestStopSilentWhereItCanNotKnow(t *testing.T) {
	t.Run("subagent", func(t *testing.T) {
		f := newFixture(t)
		apiObligation(f)
		f.start("startup")
		f.journal(editRow("packages/api/a.ts"))
		ev := f.event(contract.Stop)
		ev.AgentID = "sub-1"
		if r := StopChecks(ev, f.env()); r.Decision != "" {
			t.Fatalf("%+v", r)
		}
	})
	t.Run("no hooks record", func(t *testing.T) {
		f := uninitializedFixture(t)
		apiObligation(f)
		if r := stopNow(f); r.Decision != "" || !r.Empty() {
			t.Fatalf("%+v", r)
		}
	})
	t.Run("not a stop", func(t *testing.T) {
		f := newFixture(t)
		apiObligation(f)
		f.start("startup")
		f.journal(editRow("packages/api/a.ts"))
		if r := StopChecks(f.event(contract.SessionEnd), f.env()); r.Decision != "" {
			t.Fatalf("%+v", r)
		}
	})
}

const (
	stopSourceFile = "packages/api/src/routes.ts"
	stopTestFile   = "packages/api/tests/routes.test.ts"
)

func stopTestFixture(t *testing.T, indexed bool) *fixture {
	t.Helper()
	f := rescueFixture(t)
	if indexed {
		plantStopTestGraph(t, f)
	}
	f.file(stopSourceFile, "export function parseRoute(route: string) {\n  return route.trim();\n}\n")
	f.file(stopTestFile, "import { parseRoute } from '../src/routes';\ntest('parseRoute trims input', () => {\n  expect(parseRoute('/orders')).toBe('/orders');\n});\n")
	f.start("startup")
	return f
}

func plantStopTestGraph(t *testing.T, f *fixture) {
	t.Helper()
	// The edit will leave the source index stale. The test's call is backed
	// by the graph and rechecked against the test file on disk.
	plantIndex(t, f, map[string][]plantedSymbol{stopSourceFile: {{"parseRoute", "function", 1, 3}}})
	dir := index.Directory(f.dir, f.project)
	const base = "graph-base-test.db"
	db, err := sql.Open("sqlite", filepath.Join(dir, base))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	execSQL := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	execSQL(`CREATE TABLE files(path TEXT PRIMARY KEY, content_hash TEXT);
CREATE TABLE nodes(id TEXT PRIMARY KEY, name TEXT, file_path TEXT, start_line INT, end_line INT, kind TEXT, is_exported INT, signature TEXT, body_hash TEXT, container_id TEXT);
CREATE TABLE edges(source TEXT, target TEXT, kind TEXT, line INT, resolution_method TEXT, provenance TEXT);
CREATE TABLE unresolved_refs(reference_name TEXT, from_node_id TEXT, status TEXT, reference_kind TEXT, candidates TEXT, line INT);`)
	execSQL(`INSERT INTO nodes VALUES
		('parseRoute', 'parseRoute', ?, 1, 3, 'function', 1, '', '', NULL),
		('testParseRoute', '<callback:2>', ?, 2, 4, 'function', 0, '', '', NULL)`, stopSourceFile, stopTestFile)
	execSQL(`INSERT INTO edges VALUES('testParseRoute', 'parseRoute', 'calls', 3, 'explicit-import', NULL)`)
	pointer, err := json.Marshal(map[string]any{"version": 1, "root": f.root, "base": base, "as_of": "2026-11-15T00:00:00Z"})
	if err != nil {
		t.Fatal(err)
	}
	checkouts := filepath.Join(dir, "graph-checkouts")
	if err := os.MkdirAll(checkouts, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(checkouts, place.ShortHash(f.root)+".json"), pointer, 0o600); err != nil {
		t.Fatal(err)
	}
}

func stopWithChangedFile(f *fixture, rel string) contract.Reply {
	f.t.Helper()
	env := f.env()
	file := filepath.ToSlash(filepath.Join(f.root, rel))
	env.Changed = ChangedLines{file: {{From: 2, To: 3}}}
	return StopChecks(f.event(contract.Stop), env)
}

func TestStopDirectTests(t *testing.T) {
	edit := editRow(stopSourceFile)
	cases := []struct {
		name    string
		changed string
		rows    []record.JournalRow
		noGraph bool
		deny    bool
	}{
		{name: "no test command", changed: stopSourceFile, rows: []record.JournalRow{edit}, deny: true},
		{name: "full suite after edit", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("npm test", 0)}},
		{name: "test path after edit", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("npx vitest run "+stopTestFile, 0)}},
		{name: "test base name after edit", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("npx vitest run routes.test.ts", 0)}},
		{name: "test folder after edit", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("npx vitest run packages/api/tests/", 0)}},
		{name: "test command before last edit", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("npm test", 0), edit}, deny: true},
		{name: "only a test file edited", changed: stopTestFile, rows: []record.JournalRow{editRow(stopTestFile)}},
		{name: "no graph or file index", changed: stopSourceFile, rows: []record.JournalRow{edit}, noGraph: true},
		// The repo's documented way to run vitest starts it by its entry file.
		{name: "vitest started by its entry file", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("node node_modules/vitest/vitest.mjs run "+stopTestFile+" --maxWorkers=4", 0)}},
		{name: "a failing run by the entry file still ran", changed: stopSourceFile, rows: []record.JournalRow{edit, {Kind: "command", Text: "node node_modules/vitest/vitest.mjs run packages/api/tests"}}},
		{name: "vitest from node_modules/.bin", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("node ./node_modules/.bin/vitest run routes.test.ts", 0)}},
		{name: "the entry file passed by a wrapper", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("& C:/scratch/isolated.ps1 -Command node -CommandArgs @('node_modules/vitest/vitest.mjs', 'run', '"+stopTestFile+"')", 0)}},
		{name: "a test script MEX can't see into", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("& C:/scratch/run.ps1 '& C:/scratch/test-affected.ps1'", 0)}},
		{name: "the entry file on another test", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("node node_modules/vitest/vitest.mjs run packages/web/tests/other.test.ts", 0)}, deny: true},
		{name: "a node script that isn't a runner", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("node scripts/build.mjs "+stopTestFile, 0)}, deny: true},
		{name: "the entry file before the last edit", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("node node_modules/vitest/vitest.mjs run "+stopTestFile, 0), edit}, deny: true},
		// A run whose tests failed still ran them; the agent saw the result.
		{name: "a failed run of the test", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("npx vitest run "+stopTestFile, 1)}},
		{name: "a failed run that skipped the test", changed: stopSourceFile, rows: []record.JournalRow{edit, {Kind: "command", Text: "npm run build && npx vitest run " + stopTestFile, RunnerPart: -1}}, deny: true},
		// A wrapper script given the command as a string, as Codex runs it on Windows.
		{name: "the test run through a wrapper", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("& 'C:/scratch/run.ps1' 'npx vitest run "+stopTestFile+" > C:/scratch/v.log 2>&1'", 0)}},
		{name: "a wrapper running something else", changed: stopSourceFile, rows: []record.JournalRow{edit, commandRow("& 'C:/scratch/run.ps1' 'npm run lint > C:/scratch/l.log 2>&1'", 0)}, deny: true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := stopTestFixture(t, !c.noGraph)
			f.journal(c.rows...)
			r := stopWithChangedFile(f, c.changed)
			if !c.deny {
				if r != (contract.Reply{}) {
					t.Fatalf("want an empty reply, got %+v", r)
				}
				return
			}
			if r.Decision != contract.Deny {
				t.Fatalf("missed direct tests did not deny: %+v", r)
			}
			if strings.Contains(r.Reason, "You changed `parseRoute`") {
				t.Fatalf("an overlapping edit does not prove the named function changed: %s", r.Reason)
			}
			for _, want := range []string{"Your edit is near `parseRoute`", "`" + stopTestFile + "`", "Run it now"} {
				if !strings.Contains(r.Reason, want) {
					t.Fatalf("reason lacks %q:\n%s", want, r.Reason)
				}
			}
			const ask = "asked the agent to run " + stopTestFile + " before finishing"
			if r.PersonLine != ask || strings.Contains(r.Reason, ask) {
				t.Fatalf("person line: %q\nreason: %s", r.PersonLine, r.Reason)
			}
			assertShownToPerson(t, r, ask, true)
		})
	}
}

func TestStopCIObligationSuppressesDirectTestsForTheSameFile(t *testing.T) {
	f := stopTestFixture(t, true)
	apiObligation(f)
	f.journal(editRow(stopSourceFile))

	r := stopWithChangedFile(f, stopSourceFile)
	if r.Decision != contract.Deny {
		t.Fatalf("missed obligation did not deny: %+v", r)
	}
	if strings.Count(r.Reason, "\n\n- ") != 1 || !strings.Contains(r.Reason, "`npm run -w packages/api test`") ||
		!strings.Contains(r.Reason, "(mx_factapi)") || strings.Contains(r.Reason, stopTestFile) || strings.Contains(r.Reason, "`parseRoute`") {
		t.Fatalf("reason should name only the CI obligation:\n%s", r.Reason)
	}
}

func TestStopDirectTestsSpendOneBudgetPerEpoch(t *testing.T) {
	f := stopTestFixture(t, true)
	f.journal(editRow(stopSourceFile))
	if r := stopWithChangedFile(f, stopSourceFile); r.Decision != contract.Deny {
		t.Fatalf("first turn should deny: %+v", r)
	}
	ev := f.event(contract.Stop)
	state := loadBumpState(bumpStatePath(f.dir, ev), currentEpoch(t, f))
	if !state.Stopped["mex:direct-tests"] {
		t.Fatalf("direct-tests rule was not recorded in the stop budget: %v", state.Stopped)
	}

	f.journal(editRow(stopSourceFile))
	if r := stopWithChangedFile(f, stopSourceFile); r != (contract.Reply{}) {
		t.Fatalf("second turn in the same epoch should be silent: %+v", r)
	}
}

func TestStopChecksTiming(t *testing.T) {
	f := rescueFixture(t)
	f.start("startup")
	checkStopTiming(f, nil)
}

func checkStopTiming(f *fixture, generatedVerdicts []record.Verdict) {
	t := f.t
	t.Helper()
	const (
		obligationCount = 64
		rowCount        = 2000
		runCount        = 5
	)
	verdicts := make([]record.Verdict, 0, obligationCount+len(generatedVerdicts))
	verdicts = append(verdicts, generatedVerdicts...)
	for i := range obligationCount {
		id := fmt.Sprintf("mx_stop%02d", i)
		folder := fmt.Sprintf("packages/ci-%02d", i)
		workflow := fmt.Sprintf(".github/workflows/ci-%02d.yml", i)
		f.entry(ciObligationSpec(id, folder, workflow))
		verdicts = append(verdicts, record.Verdict{EntryID: id, Verdict: held, InputsHash: "x", CheckedAt: f.now.UTC().Format(time.RFC3339Nano)})
	}

	rows := make([]record.JournalRow, 0, rowCount)
	command := commandRow("git status --short", 0)
	for i := range rowCount / 2 {
		rel := fmt.Sprintf("packages/unrelated/file-%04d.ts", i)
		rows = append(rows, editRow(rel), command)
	}
	// One command reads a Makefile and two scripts. The reads stay inside the stop budget.
	f.file("Makefile", "ci:\n\tnode scripts/ci.mjs\n")
	f.file("scripts/ci.mjs", "node scripts/test.mjs\n")
	f.file("scripts/test.mjs", "execFileSync(process.execPath, ['--test'])\n")
	rows[len(rows)-1] = commandRow("make ci", 0)
	f.journal(rows...)

	h, err := record.OpenHooks(record.Location{Directory: f.dir, Hooks: filepath.Join(f.dir, "hooks.db")})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.PutVerdicts(f.project, f.root, verdicts); err != nil {
		h.Close()
		t.Fatal(err)
	}
	journal, err := h.JournalAfter(f.session, 0, rowCount+1)
	if closeErr := h.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	if err != nil || len(journal) != rowCount {
		t.Fatalf("journal fixture has %d rows, want %d (read error: %v)", len(journal), rowCount, err)
	}
	lastRow := journal[len(journal)-1].ID

	file := f.file(rows[0].Text, "export const route = '/orders';\n")
	ev, env := f.event(contract.Stop), f.env()
	env.Changed = ChangedLines{file: {{From: 1, To: 1}}}
	cursor := stopCursorPath(f.dir, ev)
	timings := make([]time.Duration, runCount)
	for i := range timings {
		// Reread the full turn on every sample.
		if err := os.Remove(cursor); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		start := time.Now()
		r := StopChecks(ev, env)
		timings[i] = time.Since(start)
		if r != (contract.Reply{}) {
			t.Fatalf("run %d: want an empty reply, got %+v", i+1, r)
		}
		if got := loadStopCursor(cursor).Last; got != lastRow {
			t.Fatalf("run %d: stopped reading at journal row %d, want %d", i+1, got, lastRow)
		}
	}

	snap, err := entries.LoadLight(f.dir, f.home, f.project, f.root)
	if err != nil || len(snap.Items) != len(verdicts) {
		t.Fatalf("entry fixture has %d entries, want %d (load error: %v)", len(snap.Items), len(verdicts), err)
	}
	generated := 0
	for _, item := range snap.Items {
		if item.Entry.Kind == "pitfall" && item.Generated {
			generated++
		}
	}
	if generated != len(generatedVerdicts) {
		t.Fatalf("entry fixture has %d generated-file pitfalls, want %d", generated, len(generatedVerdicts))
	}
	slices.Sort(timings)
	median, slowest := timings[runCount/2], timings[runCount-1]
	t.Logf("StopChecks median %v, slowest %v (%d runs)", median, slowest, runCount)
	if median >= 250*time.Millisecond {
		t.Errorf("median %v, want under 250ms", median)
	}
	if slowest >= time.Second {
		t.Errorf("slowest run %v, want under 1s", slowest)
	}
}

func TestSameCommand(t *testing.T) {
	cases := []struct {
		segment, command string
		want             bool
	}{
		{"npm run -w packages/api test", "npm run -w packages/api test", true},
		{"  npm   run -w packages/api   test ", "npm run -w packages/api test", true},
		{"NODE_ENV=test npm run -w packages/api test", "npm run -w packages/api test", true},
		{"npm test", "npm run -w packages/api test", true},
		{"pnpm --filter api test", "pnpm --filter api run test", true},
		{"yarn workspace api test", "yarn workspace api test", true},
		{"pnpm test", "npm run -w packages/api test", false},
		{"npm run lint", "npm run -w packages/api test", false},
		{"npm run -- test", "npm run -w packages/api test", false},
		{"make test", "make test", true},
		{"make lint", "make test", false},
		{"", "make test", false},
	}
	for _, c := range cases {
		if got := sameCommand(c.segment, c.command); got != c.want {
			t.Errorf("sameCommand(%q, %q) = %v, want %v", c.segment, c.command, got, c.want)
		}
	}
}

// Codex ran `go -C native test ./pattern ./delivery` after its last Go edit.
func TestNamesAnyGoPackagesFromAnotherFolder(t *testing.T) {
	tests := []string{"native/delivery/moments_test.go"}
	for segment, want := range map[string]bool{
		"go -C native test ./pattern ./delivery ./internal/hook": true,
		"go test ./delivery":                            true,
		"go test -p 4 ./pattern ./delivery/... ./check": true,
		"go test ./pattern":                             false,
		"go -C native test ./internal/hook":             false,
	} {
		if got := testCommand(segment) && namesAny(segment, tests); got != want {
			t.Errorf("%q = %v, want %v", segment, got, want)
		}
	}
}

func TestNamesAnyTestFile(t *testing.T) {
	tests := []string{"packages/api/test/routes.test.ts"}
	for segment, want := range map[string]bool{
		"":       false,
		"vitest": false,
		"vitest packages/api/test/routes.test.ts": true,
		"vitest ./test/routes.test.ts":            true,
		"vitest routes.test.ts":                   true,
		"vitest packages/api/test":                true,
		"vitest packages/api/test/":               true,
		"vitest packages/web":                     false,
		"vitest --run":                            false,
		// A folder named from where the command ran.
		"vitest ./api/test": true,
		"vitest ./web/test": false,
		"vitest test":       false,
	} {
		if got := namesAny(segment, tests); got != want {
			t.Errorf("namesAny(%q) = %v, want %v", segment, got, want)
		}
	}
}

func TestPruneStopCursorsKeepsThoseTheJournalStillCovers(t *testing.T) {
	dir := t.TempDir()
	old := stopCursorPath(dir, contract.Event{Agent: "claude-code", SessionID: "old"})
	fresh := stopCursorPath(dir, contract.Event{Agent: "claude-code", SessionID: "fresh"})
	for _, f := range []string{old, fresh} {
		if err := saveStopCursor(f, stopCursor{Last: 7}); err != nil {
			t.Fatal(err)
		}
	}
	gone := time.Now().Add(-record.JournalMaxAge - time.Hour)
	if err := os.Chtimes(old, gone, gone); err != nil {
		t.Fatal(err)
	}
	PruneStopCursors(dir, time.Now())
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Fatal("a cursor past the journal's age was kept")
	}
	if loadStopCursor(fresh).Last != 7 {
		t.Fatal("a cursor the journal still covers was removed")
	}
	PruneStopCursors(t.TempDir(), time.Now()) // no folder yet: nothing to do
}

// A learned obligation sends the agent back only while the inputs its checks
// read still support the hold cached at session start.
func TestStopLearnedObligationNeedsCurrentInputs(t *testing.T) {
	for _, tc := range []struct {
		name     string
		workflow string
		deny     bool
	}{
		{"inputs unchanged", "on:\n  pull_request:\n    paths: [\"packages/api/**\"]\n", true},
		{"workflow changed on disk", "on:\n  pull_request:\n    paths: [\"packages/web/**\"]\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			id := "mx_deep" + strings.Repeat("e", 32)
			f.file(".github/workflows/api.yml", "on:\n  pull_request:\n    paths: [\"packages/api/**\"]\n")
			f.file("packages/api/package.json", `{"scripts":{"test":"vitest"}}`)
			f.heldLearned(ciObligationSpec(id, "packages/api", ".github/workflows/api.yml"))
			f.start("startup")
			f.file(".github/workflows/api.yml", tc.workflow)
			h := fixtureHooksDB(t, f.dir)
			var verdict string
			if err := h.QueryRow("SELECT verdict FROM verdicts WHERE entry_id=?", id).Scan(&verdict); err != nil || verdict != held {
				t.Fatalf("expected the session-start hold to stay cached: %q, %v", verdict, err)
			}
			_ = h.Close()
			f.journal(editRow("packages/api/src/routes.ts"))
			r := stopNow(f)
			if tc.deny != (r.Decision == contract.Deny) {
				t.Fatalf("deny = %v, want %v: %+v", r.Decision == contract.Deny, tc.deny, r)
			}
			if !tc.deny && strings.Contains(r.Reason+r.Context, "npm run -w packages/api test") {
				t.Fatalf("stale obligation text reached the agent: %+v", r)
			}
		})
	}
}

func TestStopDirectTestsIgnoresHelperCallers(t *testing.T) {
	for _, test := range []struct{ name, file, source string }{
		{"helper path", "packages/api/tests/base.ts", "test('parseRoute', () => {\n  return parseRoute('/');\n});\n"},
		{"helper function", stopTestFile, "function helper() {\n  return parseRoute('/');\n}\n"},
		{"unrelated case", stopTestFile, "test('builds an order', () => {\n  return parseRoute('/');\n});\n"},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := stopTestFixture(t, true)
			f.file(test.file, "\n"+test.source)
			db, err := sql.Open("sqlite", filepath.Join(index.Directory(f.dir, f.project), "graph-base-test.db"))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec("UPDATE nodes SET file_path=? WHERE id='testParseRoute'", test.file); err != nil {
				t.Fatal(err)
			}
			if err := db.Close(); err != nil {
				t.Fatal(err)
			}
			f.journal(editRow(stopSourceFile))
			if r := stopWithChangedFile(f, stopSourceFile); r != (contract.Reply{}) {
				t.Fatalf("a helper triggered Stop: %+v", r)
			}
		})
	}
}

func TestStopDirectTestsKeepsChangeInsideDefinition(t *testing.T) {
	for _, test := range []struct {
		name, source string
		span         LineSpan
		deny         bool
	}{
		{"unplaced edit", "export function parseRoute(route: string) {\n  return route.trim();\n}\n", wholeFile()[0], false},
		{"new neighboring function", "export function parseRoute(route: string) {\n  return route.trim();\n}\nexport function buildRoute() { return '/'; }\n", LineSpan{4, 4}, false},
		{"changed function", "export function parseRoute(route: string) {\n  return route.toLowerCase();\n}\n", LineSpan{2, 2}, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := stopTestFixture(t, true)
			f.file(stopSourceFile, test.source)
			f.journal(editRow(stopSourceFile))
			env := f.env()
			env.Changed = ChangedLines{filepath.Join(f.root, stopSourceFile): {test.span}}
			r := StopChecks(f.event(contract.Stop), env)
			if (r.Decision == contract.Deny) != test.deny {
				t.Fatalf("unexpected Stop decision: %+v", r)
			}
		})
	}
}

func TestStopPrefersTestsNamedForTheChangedPythonSymbol(t *testing.T) {
	f := stopTestFixture(t, true)
	const (
		source    = "src/text.py"
		dedicated = "tests/test_capfirst.py"
		common    = "tests/test_strings.py"
		helper    = "tests/test_forms.py"
	)
	f.file(source, "def capfirst(value):\n    return value[0].upper() + value[1:]\n")
	f.file(dedicated, "def test_capfirst():\n    assert capfirst('word') == 'Word'\n")
	f.file(common, "def test_capfirst_in_a_list():\n    assert capfirst('word') == 'Word'\n")
	f.file(helper, "def test_form_label():\n    assert label(capfirst('word')) == 'Word'\n")
	db, err := sql.Open("sqlite", filepath.Join(index.Directory(f.dir, f.project), "graph-base-test.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO nodes VALUES
		('capfirst', 'capfirst', ?, 1, 2, 'function', 1, '', '', NULL),
		('dedicated', 'test_capfirst', ?, 1, 2, 'function', 0, '', '', NULL),
		('common', 'test_capfirst_in_a_list', ?, 1, 2, 'function', 0, '', '', NULL),
		('helper', 'test_form_label', ?, 1, 2, 'function', 0, '', '', NULL);
		INSERT INTO edges VALUES
		('dedicated', 'capfirst', 'calls', 2, 'explicit-import', NULL),
		('common', 'capfirst', 'calls', 2, 'explicit-import', NULL),
		('helper', 'capfirst', 'calls', 2, 'explicit-import', NULL)`, source, dedicated, common, helper); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	f.journal(editRow(source))
	r := stopWithChangedFile(f, source)
	if r.Decision != contract.Deny || !strings.Contains(r.Reason, dedicated) ||
		strings.Contains(r.Reason, common) || strings.Contains(r.Reason, helper) {
		t.Fatalf("want only the dedicated test, got %+v", r)
	}
}

func TestStopCIUsesTheLastCodeEdit(t *testing.T) {
	f := newFixture(t)
	apiObligation(f)
	f.start("startup")
	f.journal(editRow(stopSourceFile))
	codeAt := f.now.UTC().Format(time.RFC3339Nano)
	f.journal(commandRow("npm run -w packages/api test", 0))
	f.journal(editRow(stopSourceFile))
	env := f.env()
	env.StopEdits = []StopEdit{
		{Path: stopSourceFile, At: codeAt, Placed: true},
		{Path: stopSourceFile, At: f.now.UTC().Format(time.RFC3339Nano), Placed: true, Documentation: true},
	}
	if r := StopChecks(f.event(contract.Stop), env); r != (contract.Reply{}) {
		t.Fatalf("documentation restarted the CI obligation: %+v", r)
	}
}

func checkScript(f *fixture, body string) {
	f.t.Helper()
	f.file("package.json", `{"scripts":{"check":"node scripts/check.mjs","test":"node --test"}}`)
	f.file("scripts/check.mjs", body)
}

func repoCheckObligation(f *fixture) {
	f.t.Helper()
	f.entry(spec{
		id: "mx_factci01", kind: "procedure", scope: "**", evidence: "mined", source: "ci",
		ref:     ".github/workflows/ci.yml",
		oneLine: "CI runs `npm run check` on push and pull request (`.github/workflows/ci.yml`).",
		checks: []string{`    - kind: command
      role: supporting
      target: {run: "npm run check", file: package.json, pointer: /scripts/check}
      saw: {exists: true}
      files: {}
`},
	})
	f.verdict("mx_factci01", held)
}

func TestStopRepoWideCheckSendsBackOnce(t *testing.T) {
	f := newFixture(t)
	checkScript(f, "execFileSync(process.execPath, ['--test']);\n")
	repoCheckObligation(f)
	f.start("startup")
	f.journal(editRow("core/money.js"))

	r := stopNow(f)
	if r.Decision != contract.Deny {
		t.Fatalf("missed check not sent back: %+v", r)
	}
	if strings.Count(r.Reason, "\n\n- ") != 1 {
		t.Fatalf("sent back more than once:\n%s", r.Reason)
	}
	for _, want := range []string{"`core/money.js`", "`npm run check`", "`.github/workflows/ci.yml`", "(mx_factci01)"} {
		if !strings.Contains(r.Reason, want) {
			t.Fatalf("reason lacks %q:\n%s", want, r.Reason)
		}
	}
	if strings.Contains(r.Reason, "calls it directly") {
		t.Fatalf("direct tests fired beside the check:\n%s", r.Reason)
	}
	f.journal(editRow("core/order.js"))
	if again := stopNow(f); again.Decision != "" {
		t.Fatalf("sent back twice in one epoch: %+v", again)
	}
}

func TestStopRepoWideCheckAlreadyRan(t *testing.T) {
	f := newFixture(t)
	checkScript(f, "execFileSync(process.execPath, ['--test']);\n")
	repoCheckObligation(f)
	f.start("startup")
	f.journal(editRow("core/money.js"), commandRow("npm run check", 0))
	if r := stopNow(f); r != (contract.Reply{}) {
		t.Fatalf("a check that already ran was sent back: %+v", r)
	}
}

func TestStopFinishLineSendsBackOnce(t *testing.T) {
	f := newFixture(t)
	checkScript(f, "execFileSync(process.execPath, ['--test']);\n")
	f.entry(spec{
		id: "mx_finish01", kind: "procedure", scope: "**", evidence: "mined", source: "rule-file",
		ref:     "AGENTS.md",
		oneLine: "Before you finish, run `npm run check` (`AGENTS.md`).",
		checks: []string{`    - kind: command
      role: supporting
      target: {run: "npm run check", file: package.json, pointer: /scripts/check}
      saw: {exists: true}
      files: {}
`},
	})
	f.verdict("mx_finish01", held)
	f.start("startup")
	f.journal(editRow("core/money.js"))
	r := stopNow(f)
	if r.Decision != contract.Deny || !strings.Contains(r.Reason, "`AGENTS.md` says to run `npm run check`") {
		t.Fatalf("finish line not sent back: %+v", r)
	}
	f.journal(editRow("core/order.js"))
	if again := stopNow(f); again.Decision != "" {
		t.Fatalf("sent back twice in one epoch: %+v", again)
	}
}

func TestStopCoveringCheckSatisfiesDirectTests(t *testing.T) {
	f := stopTestFixture(t, true)
	checkScript(f, "import { execFileSync } from 'node:child_process';\nexecFileSync(process.execPath, ['--test']);\n")
	f.journal(editRow(stopSourceFile), commandRow("npm run check", 0))
	if r := stopWithChangedFile(f, stopSourceFile); r != (contract.Reply{}) {
		t.Fatalf("a check that runs the tests was sent back: %+v", r)
	}
}

func TestStopWorkspaceScriptInsideCheckSatisfiesDirectTests(t *testing.T) {
	f := stopTestFixture(t, true)
	f.file("package.json", `{"scripts":{"check":"npm run -w packages/api unit"}}`)
	f.file("packages/api/package.json", `{"scripts":{"unit":"node --test"}}`)
	f.journal(editRow(stopSourceFile), commandRow("npm run check", 0))
	if r := stopWithChangedFile(f, stopSourceFile); r != (contract.Reply{}) {
		t.Fatalf("a check that runs a package test script was sent back: %+v", r)
	}

	lint := stopTestFixture(t, true)
	lint.file("package.json", `{"scripts":{"check":"npm run -w packages/api unit"}}`)
	lint.file("packages/api/package.json", `{"scripts":{"unit":"eslint ."}}`)
	lint.journal(editRow(stopSourceFile), commandRow("npm run check", 0))
	r := stopWithChangedFile(lint, stopSourceFile)
	if r.Decision != contract.Deny || !strings.Contains(r.Reason, stopTestFile) {
		t.Fatalf("a package lint script was treated as tests: %+v", r)
	}
}

func TestStopLintOnlyCheckDoesNotSatisfyDirectTests(t *testing.T) {
	f := stopTestFixture(t, true)
	f.file("package.json", `{"scripts":{"check":"eslint ."}}`)
	f.journal(editRow(stopSourceFile), commandRow("npm run check", 0))
	r := stopWithChangedFile(f, stopSourceFile)
	if r.Decision != contract.Deny || !strings.Contains(r.Reason, stopTestFile) {
		t.Fatalf("lint-only check was treated as tests: %+v", r)
	}
	if strings.Contains(r.Reason, "CI runs") {
		t.Fatalf("lint-only check became a CI obligation: %+v", r)
	}
}

func TestStopLintOnlyMakeCheckDoesNotSatisfyDirectTests(t *testing.T) {
	f := stopTestFixture(t, true)
	f.file("Makefile", "check:\n\teslint .\n")
	f.journal(editRow(stopSourceFile), commandRow("make check", 0))
	r := stopWithChangedFile(f, stopSourceFile)
	if r.Decision != contract.Deny || !strings.Contains(r.Reason, stopTestFile) {
		t.Fatalf("lint-only make check was treated as tests: %+v", r)
	}
}

func TestStopMakeThatRunsTestsSatisfiesDirectTests(t *testing.T) {
	f := stopTestFixture(t, true)
	f.file("Makefile", "ci: test\ntest:\n\tgo test ./...\n")
	f.journal(editRow(stopSourceFile), commandRow("make ci", 0))
	if r := stopWithChangedFile(f, stopSourceFile); r != (contract.Reply{}) {
		t.Fatalf("make ci that runs tests was sent back: %+v", r)
	}
}

func TestStopFilteredLintPackageDoesNotSatisfyDirectTests(t *testing.T) {
	f := stopTestFixture(t, true)
	f.file("pnpm-workspace.yaml", "packages:\n  - \"packages/*\"\n")
	f.file("packages/api/package.json", "{\"name\":\"@acme/api\",\"scripts\":{\"test\":\"eslint .\"}}\n")
	f.journal(editRow(stopSourceFile), commandRow("pnpm --filter @acme/api test", 0))
	r := stopWithChangedFile(f, stopSourceFile)
	if r.Decision != contract.Deny || !strings.Contains(r.Reason, stopTestFile) {
		t.Fatalf("a filtered lint script was treated as tests: %+v", r)
	}
}

func TestStopNodeTestNamesTheEditedFile(t *testing.T) {
	cases := []struct {
		name, command string
		deny          bool
	}{
		{name: "the edited function's test", command: "node --test " + stopTestFile},
		{name: "whole suite", command: "node --test"},
		{name: "a different file", command: "node --test test/other.test.js", deny: true},
		{name: "a name filter", command: "node --test --test-name-pattern other", deny: true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := stopTestFixture(t, true)
			f.journal(editRow(stopSourceFile), commandRow(c.command, 0))
			r := stopWithChangedFile(f, stopSourceFile)
			if !c.deny {
				if r != (contract.Reply{}) {
					t.Fatalf("want an empty reply, got %+v", r)
				}
				return
			}
			if r.Decision != contract.Deny || !strings.Contains(r.Reason, stopTestFile) {
				t.Fatalf("filtered run did not send back: %+v", r)
			}
		})
	}
}

func TestStopPersonLineNamesWhatWasAsked(t *testing.T) {
	cases := []struct {
		found []stopFinding
		want  string
	}{
		{[]stopFinding{{checkKind: "command", proof: []string{"npm test"}}}, "asked the agent to run npm test before finishing"},
		{[]stopFinding{{checkKind: "tests", proof: []string{"src/a.test.ts"}}, {checkKind: "lockfile", files: []string{"yarn.lock"}}},
			"asked the agent to run src/a.test.ts and fix yarn.lock before finishing"},
		{[]stopFinding{{checkKind: "generated", files: []string{"api.gen.ts"}}}, "asked the agent to regenerate api.gen.ts before finishing"},
		// A finding without its target still says something true instead of failing.
		{[]stopFinding{{checkKind: "command", title: "Run the API checks."}}, `asked the agent to follow up on "Run the API checks" before finishing`},
		{[]stopFinding{{checkKind: "follow", proof: []string{".changeset/*.md"}}}, "asked the agent to add .changeset/*.md before finishing"},
		{[]stopFinding{{checkKind: "command", title: "Run every check the API package lists in its contributing guide before you open a pull request."}},
			`asked the agent to follow up on "Run every check the API package lists in its contributi…" before finishing`},
		{[]stopFinding{{checkKind: "new"}}, "asked the agent to follow up on a check before finishing"},
		{nil, ""},
	}
	for _, c := range cases {
		if got := stopPersonLine(c.found); got != c.want {
			t.Errorf("%+v: got %q, want %q", c.found, got, c.want)
		}
	}
}
