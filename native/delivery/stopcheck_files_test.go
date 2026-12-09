package delivery

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
)

// generatedPitfall is knowledge-08's pitfall for files with a generated header.
func generatedPitfall(f *fixture) {
	const id = "mx_factgen"
	f.file(".gitattributes", "src/gen/** linguist-generated=true\n")
	f.entry(generatedPitfallSpec(id, "src/gen"))
	f.verdict(id, held)
}

func generatedPitfallSpec(id, folder string) spec {
	scope := folder + "/**"
	return spec{
		id: id, kind: "pitfall", scope: scope, evidence: "mined", source: "mined", ref: scope,
		oneLine: fmt.Sprintf("Files under `%s/` are generated; don't edit them by hand.", folder),
		checks: []string{fmt.Sprintf(`    - kind: pattern
      role: supporting
      target: {scope: %q, pattern: "DO NOT EDIT", match: literal}
      saw: {count: 2}
      files: {.gitattributes: %s}
`, scope, contentHash("src/gen/** linguist-generated=true\n"))},
	}
}

// The ticket's demo: a generated file edited by hand is sent back once, with
// the reason.
func TestStopSendsBackOnceForAHandEditedGeneratedFile(t *testing.T) {
	f := newFixture(t)
	generatedPitfall(f)
	f.start("startup")
	f.file("src/gen/api.ts", "// DO NOT EDIT\nexport const x = 2\n")
	f.journal(editRow("src/gen/api.ts"))

	r := stopNow(f)
	if r.Decision != contract.Deny {
		t.Fatalf("hand edit not sent back: %+v", r)
	}
	for _, want := range []string{"You edited `src/gen/api.ts` by hand.", "Files under `src/gen/` are generated", "regenerate", "(mx_factgen)"} {
		if !strings.Contains(r.Reason, want) {
			t.Fatalf("reason lacks %q:\n%s", want, r.Reason)
		}
	}
	f.journal(editRow("src/gen/api.ts"))
	if r := stopNow(f); r.Decision != "" {
		t.Fatalf("sent back twice: %+v", r)
	}
}

func TestStopGeneratedFileFixedByALaterCommand(t *testing.T) {
	t.Run("regenerated", func(t *testing.T) {
		f := newFixture(t)
		generatedPitfall(f)
		f.start("startup")
		p := f.file("src/gen/api.ts", "// DO NOT EDIT\nexport const x = 2\n")
		f.journal(editRow("src/gen/api.ts"))
		f.journal(commandRow("npm run generate", 0))
		later := time.Now().Add(time.Minute)
		if err := os.Chtimes(filepath.FromSlash(p), later, later); err != nil {
			t.Fatal(err)
		}
		if r := stopNow(f); r.Decision != "" {
			t.Fatalf("regenerated file sent back: %+v", r)
		}
	})
	t.Run("reverted by deleting", func(t *testing.T) {
		f := newFixture(t)
		generatedPitfall(f)
		f.start("startup")
		p := f.file("src/gen/api.ts", "x\n")
		f.journal(editRow("src/gen/api.ts"))
		f.journal(commandRow("git rm -f src/gen/api.ts", 0))
		if err := os.Remove(filepath.FromSlash(p)); err != nil {
			t.Fatal(err)
		}
		if r := stopNow(f); r.Decision != "" {
			t.Fatalf("removed file sent back: %+v", r)
		}
	})
	t.Run("a command that left the file alone", func(t *testing.T) {
		f := newFixture(t)
		generatedPitfall(f)
		f.start("startup")
		p := f.file("src/gen/api.ts", "x\n")
		past := time.Now().Add(-time.Hour)
		if err := os.Chtimes(filepath.FromSlash(p), past, past); err != nil {
			t.Fatal(err)
		}
		f.journal(editRow("src/gen/api.ts"))
		f.journal(commandRow("git status", 0))
		if r := stopNow(f); r.Decision != contract.Deny {
			t.Fatalf("untouched hand edit not sent back: %+v", r)
		}
	})
	t.Run("outside the generated scope", func(t *testing.T) {
		f := newFixture(t)
		generatedPitfall(f)
		f.start("startup")
		f.file("src/app.ts", "x\n")
		f.journal(editRow("src/app.ts"))
		if r := stopNow(f); r.Decision != "" {
			t.Fatalf("ordinary file sent back: %+v", r)
		}
	})
}

func TestStopDistinguishesGeneratedOutputFromNamedWrites(t *testing.T) {
	for _, tc := range []struct {
		name, command string
		part          int
		deny          bool
	}{
		{"discovered output", "npm run generate", -1, false},
		{"output of a script it didn't name", "python scripts/build_api.py", -1, false},
		{"redirected generator output", "npm run generate > src/gen/api.ts", 1, false},
		{"in place edit", "sed -i 's/a/b/' src/gen/api.ts", 1, true},
		{"literal shell write", "cat > src/gen/api.ts <<'EOF'\n// DO NOT EDIT\nEOF\n", 1, true},
		{"generator after the hand edit", "sed -i 's/a/b/' src/gen/api.ts; npm run generate", 1, false},
		{"descriptor generator only writes another file", "sed -i 's/a/b/' src/gen/api.ts; protoc --descriptor_set_out=other.pb schema.proto", 1, true},
		{"descriptor generator names the edited file", "sed -i 's/a/b/' src/gen/api.ts; protoc --descriptor_set_out=src/gen/api.ts schema.proto", 1, false},
		{"descriptor generator also has a plugin output", "sed -i 's/a/b/' src/gen/api.ts; protoc --descriptor_set_out=other.pb --custom_out=src/gen schema.proto", 1, false},
		{"generator after the hand edit was skipped", "sed -i 's/a/b/' src/gen/api.ts; false && npm run generate", 1, true},
		{"generator before the hand edit", "npm run generate; sed -i 's/a/b/' src/gen/api.ts", 2, true},
		{"later generator left the file alone", "npm run generate", 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			generatedPitfall(f)
			f.start("startup")
			const rel = "src/gen/api.ts"
			p := f.file(rel, "// DO NOT EDIT\nexport const x = 2\n")
			// The journal row is written after the command, so a generator in
			// that command cannot leave a newer mtime than the edit row.
			past := time.Now().Add(-time.Hour)
			if err := os.Chtimes(filepath.FromSlash(p), past, past); err != nil {
				t.Fatal(err)
			}
			row := editRow(rel)
			row.ShellPart = tc.part
			f.journal(row, commandRow(tc.command, 0))
			if r := stopNow(f); (r.Decision == contract.Deny) != tc.deny {
				t.Fatalf("want deny=%v: %+v", tc.deny, r)
			}
		})
	}
}

// recipesFacts writes setup's recipes.json for the fixture's project.
func recipesFacts(f *fixture, body string) {
	f.t.Helper()
	dir := filepath.Join(f.home, "projects", f.project)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "recipes.json"), []byte(body), 0o600); err != nil {
		f.t.Fatal(err)
	}
}

const pnpmRepo = `{"version":1,"manager":"pnpm","packages":[{"path":"","name":"root","kind":"node"},{"path":"packages/api","name":"api","kind":"node"}],"recipes":[],"review":[]}`

func TestStopSendsBackForTheWrongLockfile(t *testing.T) {
	f := newFixture(t)
	recipesFacts(f, pnpmRepo)
	f.file("pnpm-lock.yaml", "lockfileVersion: 9\n")
	f.start("startup")
	f.journal(commandRow("cd packages/api && npm install", 0))
	f.file("packages/api/package-lock.json", "{}\n")

	r := stopNow(f)
	if r.Decision != contract.Deny {
		t.Fatalf("wrong lockfile not sent back: %+v", r)
	}
	for _, want := range []string{"`packages/api/package-lock.json`", "a lockfile from npm", "this repo uses pnpm", "`pnpm install`"} {
		if !strings.Contains(r.Reason, want) {
			t.Fatalf("reason lacks %q:\n%s", want, r.Reason)
		}
	}
	const ask = "asked the agent to fix packages/api/package-lock.json before finishing"
	if r.PersonLine != ask || strings.Contains(r.Reason, ask) {
		t.Fatalf("person line: %q\nreason: %s", r.PersonLine, r.Reason)
	}
	assertShownToPerson(t, r, ask, true)
	f.journal(commandRow("npm install", 0))
	if r := stopNow(f); r.Decision != "" {
		t.Fatalf("sent back twice: %+v", r)
	}
}

func TestStopLockfileSilentCases(t *testing.T) {
	cases := map[string]struct {
		recipes string
		setup   func(*fixture)
		rows    []record.JournalRow
	}{
		"the repo's own lockfile": {recipes: pnpmRepo, setup: func(f *fixture) { f.file("pnpm-lock.yaml", "x\n") }, rows: []record.JournalRow{commandRow("pnpm install", 0)}},
		"older than the turn": {recipes: pnpmRepo, setup: func(f *fixture) {
			p := f.file("package-lock.json", "{}\n")
			past := time.Now().Add(-time.Hour)
			_ = os.Chtimes(filepath.FromSlash(p), past, past)
		}, rows: []record.JournalRow{commandRow("ls", 0)}},
		"no command this turn":                 {recipes: pnpmRepo, setup: func(f *fixture) { f.file("package-lock.json", "{}\n") }, rows: []record.JournalRow{editRow("a.ts")}},
		"lockfile beside an unrelated command": {recipes: pnpmRepo, setup: func(f *fixture) { f.file("package-lock.json", "{}\n") }, rows: []record.JournalRow{commandRow("git status", 0)}},
		"no manager found":                     {recipes: `{"version":1,"manager":null,"packages":[],"review":[]}`, setup: func(f *fixture) { f.file("package-lock.json", "{}\n") }, rows: []record.JournalRow{commandRow("npm install", 0)}},
		"repo keeps two":                       {recipes: `{"version":1,"manager":"pnpm","packages":[],"review":[{"kind":"two-lockfiles"}]}`, setup: func(f *fixture) { f.file("package-lock.json", "{}\n") }, rows: []record.JournalRow{commandRow("npm install", 0)}},
		"no setup facts":                       {setup: func(f *fixture) { f.file("package-lock.json", "{}\n") }, rows: []record.JournalRow{commandRow("npm install", 0)}},
		"unknown facts version":                {recipes: `{"version":2,"manager":"pnpm"}`, setup: func(f *fixture) { f.file("package-lock.json", "{}\n") }, rows: []record.JournalRow{commandRow("npm install", 0)}},
		"not a package folder":                 {recipes: pnpmRepo, setup: func(f *fixture) { f.file("tools/package-lock.json", "{}\n") }, rows: []record.JournalRow{commandRow("cd tools && npm install", 0)}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			if c.recipes != "" {
				recipesFacts(f, c.recipes)
			}
			f.start("startup")
			f.journal(c.rows...)
			c.setup(f)
			if r := stopNow(f); r.Decision != "" {
				t.Fatalf("sent back: %+v", r)
			}
		})
	}
}

func TestStopIgnoresALockfileThePersonWrote(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			recipesFacts(f, pnpmRepo)
			f.start("startup")
			found := editRow("package-lock.json")
			found.ShellPart = -1
			f.journal(editRow("src/app.ts"), commandRow("npm test", 0), found)
			f.file("package-lock.json", "{}\n")
			if r := stopNow(f); r.Decision != "" {
				t.Fatalf("a discovered lockfile sent the agent back: %+v", r)
			}
		})
	}
}

func TestStopSendsBackWhenTheAgentWritesTheWrongLockfile(t *testing.T) {
	cases := []struct {
		name, agent, command string
		part                 int
	}{
		{"named shell write", "claude-code", "git status", 1},
		{"tool edit", "codex", "git status", 0},
		{"wrong manager install", "claude-code", "npm install", -1},
		{"wrong manager add", "codex", "npm add left-pad", -1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			f.agent = tc.agent
			recipesFacts(f, pnpmRepo)
			f.start("startup")
			row := editRow("package-lock.json")
			row.ShellPart = tc.part
			f.journal(commandRow(tc.command, 0), row)
			f.file("package-lock.json", "{}\n")
			r := stopNow(f)
			if r.Decision != contract.Deny {
				t.Fatalf("agent lockfile not sent back: %+v", r)
			}
			if !strings.Contains(r.Reason, "`package-lock.json`") {
				t.Fatalf("reason: %s", r.Reason)
			}
		})
	}
}

func TestStopOtherAgentsStillUseLockfileTime(t *testing.T) {
	f := newFixture(t)
	f.agent = "cursor"
	recipesFacts(f, pnpmRepo)
	f.start("startup")
	f.journal(commandRow("git status", 0))
	f.file("package-lock.json", "{}\n")
	if r := stopNow(f); r.Decision != contract.Deny {
		t.Fatalf("cursor stayed quiet on a new lockfile: %+v", r)
	}
}

func TestStopChecksTimingWithFileChecks(t *testing.T) {
	const (
		generatedCount = 64
		packageCount   = 63
	)
	f := rescueFixture(t)
	f.start("startup")
	generatedVerdicts := make([]record.Verdict, 0, generatedCount)
	for i := range generatedCount {
		id := fmt.Sprintf("mx_stopgen%02d", i)
		folder := fmt.Sprintf("src/gen-%02d", i)
		f.entry(generatedPitfallSpec(id, folder))
		generatedVerdicts = append(generatedVerdicts, record.Verdict{EntryID: id, Verdict: held, InputsHash: "x", CheckedAt: f.now.UTC().Format(time.RFC3339Nano)})
	}

	packages := make([]map[string]string, 0, packageCount)
	for i := range packageCount {
		name := fmt.Sprintf("node-%02d", i)
		folder := "packages/" + name
		f.file(folder+"/package.json", fmt.Sprintf("{\"name\":%q}\n", name))
		packages = append(packages, map[string]string{"path": folder, "name": name, "kind": "node"})
	}
	facts, err := json.Marshal(map[string]any{"version": 1, "manager": "pnpm", "packages": packages})
	if err != nil {
		t.Fatal(err)
	}
	recipesFacts(f, string(facts))

	checkStopTiming(f, generatedVerdicts)
}

func TestStopSkipsCIForDocumentationFiles(t *testing.T) {
	for _, test := range []struct {
		name, file string
		deny       bool
	}{
		{"readme", "packages/api/README.md", false},
		{"documentation", "packages/api/docs/reference.rst", false},
		{"runnable example", "packages/api/docs/example.ts", true},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newFixture(t)
			apiObligation(f)
			f.start("startup")
			f.journal(editRow(test.file))
			r := stopNow(f)
			if (r.Decision == contract.Deny) != test.deny {
				t.Fatalf("unexpected Stop decision: %+v", r)
			}
		})
	}
}
