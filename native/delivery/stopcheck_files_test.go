package delivery

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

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

// Stop never sends the agent back for a hand-edited generated file or a
// lockfile from another package manager: those are hints, or nothing.
func TestStopLeavesGeneratedFilesAndLockfilesAlone(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(f *fixture)
		rows  func() []record.JournalRow
	}{
		{"edit tool on a generated file", nil, func() []record.JournalRow { return []record.JournalRow{editRow("src/gen/api.ts")} }},
		{"shell write to a generated file", nil, func() []record.JournalRow {
			row := editRow("src/gen/api.ts")
			row.ShellPart = 1
			return []record.JournalRow{row, commandRow("sed -i 's/a/b/' src/gen/api.ts", 0)}
		}},
		{"wrong lockfile after an install", func(f *fixture) {
			f.file("packages/api/package-lock.json", "{}\n")
		}, func() []record.JournalRow {
			return []record.JournalRow{commandRow("cd packages/api && npm install", 0)}
		}},
		{"wrong lockfile written by name", func(f *fixture) {
			f.file("package-lock.json", "{}\n")
		}, func() []record.JournalRow {
			row := editRow("package-lock.json")
			row.ShellPart = 1
			return []record.JournalRow{row, commandRow("npm install --package-lock-only > package-lock.json", 0)}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			generatedPitfall(f)
			recipesFacts(f, pnpmRepo)
			f.file("pnpm-lock.yaml", "lockfileVersion: 9\n")
			f.file("src/gen/api.ts", "// DO NOT EDIT\nexport const x = 2\n")
			f.start("startup")
			if tc.setup != nil {
				tc.setup(f)
			}
			f.journal(tc.rows()...)
			if r := stopNow(f); r != (contract.Reply{}) {
				t.Fatalf("Stop said something: %+v", r)
			}
		})
	}
}

// A generator's output is not an edit CI asks about; the hand edit that
// changed its source is.
func TestStopDoesNotAskTestsForGeneratorOutput(t *testing.T) {
	for _, tc := range []struct {
		name, command string
		deny          bool
	}{
		{"generator output", "npm run generate > packages/api/src/gen.ts", false},
		{"hand shell write", "sed -i 's/a/b/' packages/api/src/gen.ts", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			apiObligation(f)
			f.start("startup")
			f.file("packages/api/src/gen.ts", "export const x = 2\n")
			row := editRow("packages/api/src/gen.ts")
			row.ShellPart = 1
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
