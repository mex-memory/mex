package delivery

import (
	"crypto/sha256"
	"database/sql"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/brief"
	"github.com/mex-memory/mex/native/check"
	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/record"
)

// A real checkout snapshot and stage verdict distinguish file drift from
// declaration drift. No generator or truth labels participate in delivery.
func TestDeliveryRechecksTheIndexedMemberAfterSiblingEdits(t *testing.T) {
	const id, file = "mx_method1", "src/formatter.ts"
	const claim = "Formatter.render escapes the value."
	const original = "class Formatter {\n  render(value) { return escape(value) }\n}\n"
	f := rescueFixture(t)
	f.project = "g-0123456789abcdef01234567"
	plantIndex(t, f, map[string][]plantedSymbol{file: nil})

	indexFile := func(src string, line int) {
		t.Helper()
		indexedSource(t, f, file, src)
		db, err := sql.Open("sqlite", filepath.Join(index.Directory(f.dir, f.project), "c-test.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		digest := fmt.Sprintf("%x", sha256.Sum256([]byte(src)))[:32]
		outline := fmt.Sprintf(`{"outline":[{"name":"Formatter","kind":"class","start":1,"end":%d},{"name":"render","kind":"method","start":%d,"end":%d,"parent":0}]}`, line+1, line, line)
		if _, err = db.Exec("INSERT INTO records VALUES(?,?,?)", digest, "ts", outline); err != nil {
			t.Fatal(err)
		}
		if _, err = db.Exec("UPDATE paths SET hash=? WHERE path=?", digest, file); err != nil {
			t.Fatal(err)
		}
	}
	indexFile(original, 2)
	reader, err := index.Open(f.dir, f.project, f.root)
	if err != nil {
		t.Fatal(err)
	}
	ev, err := check.NewEvaluator(f.root)
	if err != nil {
		reader.Close()
		t.Fatal(err)
	}
	ev.UseIndex(reader)
	symbol, err := ev.Record("symbol", check.Supporting, map[string]any{"file": file, "symbol": "Formatter.render"})
	ev.Close()
	reader.Close()
	if err != nil {
		t.Fatal(err)
	}
	note := spec{id: id, kind: "fact", source: "docs", ref: file, evidence: "docs", scope: file, oneLine: claim, checks: []string{fmt.Sprintf(`    - kind: symbol
      role: supporting
      target: {file: %q, symbol: Formatter.render}
      saw: {fingerprint: %q}
      files: {%q: %q}
`, file, symbol.Saw["fingerprint"], file, symbol.Files[file])}}
	f.entry(note)
	// The brief admits personal facts only. Isolate this copy from the
	// hook fixture while sharing its real checkout and index.
	personal := *f
	personal.home = t.TempDir()
	note.level, note.id = "personal", "mx_note1234"
	personal.entry(note)
	start := func(want bool, dir string, deadline time.Time) {
		t.Helper()
		b, err := brief.Build(brief.Options{Checkout: f.root, RecordDirectory: dir, ProjectID: f.project,
			MexHome: personal.home, Agent: "codex", Path: file, Deadline: deadline})
		if err != nil || strings.Contains(b.Text, claim) != want {
			t.Fatalf("brief want %v, got %+v, %v", want, b, err)
		}
	}
	stage := func(want string) {
		t.Helper()
		h, err := record.OpenHooks(record.Location{Directory: f.dir, Hooks: filepath.Join(f.dir, "hooks.db")})
		if err != nil {
			t.Fatal(err)
		}
		defer h.Close()
		report, err := check.RunStage(check.StageOptions{Checkout: f.root, ProjectID: f.project, MexHome: f.home, RecordDirectory: f.dir, Store: h})
		if err != nil || report.Counts[want] != 1 {
			t.Fatalf("stage want %s, got %+v, %v", want, report, err)
		}
	}
	probe := func(full bool) {
		t.Helper()
		rows, err := Probe(f.env(), f.project, f.root, []string{id})
		if err != nil || len(rows) != 1 || (rows[0].Form == "full") != full || strings.Contains(rows[0].Text, claim) != full {
			t.Fatalf("full=%v got %+v error %v", full, rows, err)
		}
	}
	stage(held)
	probe(true)
	start(true, f.dir, time.Time{})
	sibling := strings.Replace(original, "  render", "  reset() { return 0 }\n  render", 1)
	indexFile(sibling, 3)
	stage(held)
	probe(true)
	start(true, f.dir, time.Time{})
	start(false, t.TempDir(), time.Time{})
	start(false, f.dir, time.Now().Add(-time.Second))

	// Keep the same outline and mtime. Only a content-bound check can
	// detect that the cached stage verdict is too old for these bytes.
	changedBody := strings.Replace(sibling, "escape(", "bypass(", 1)
	indexedSource(t, f, file, changedBody)
	probe(false)
	start(false, f.dir, time.Time{})
	indexFile(changedBody, 3)
	probe(false)
	start(false, f.dir, time.Time{})
	stage(changed)
	probe(false)
}

func TestGeneratedRecipeNeverRestoredByScriptExistence(t *testing.T) {
	for _, pin := range []bool{false, true} {
		t.Run(fmt.Sprint("pinned=", pin), func(t *testing.T) {
			f := newFixture(t)
			const file = "packages/api/package.json"
			const run = "pnpm --filter @acme/api run test"
			target, saw := "", ""
			if pin {
				target = ", checkScript: true"
				saw = fmt.Sprintf(", hash: \"sha256:%x\"", sha256.Sum256([]byte("vitest")))
			}
			f.file(file, `{"name":"@acme/api","scripts":{"test":"vitest"}}`)
			f.entry(spec{id: "mx_setup" + strings.Repeat("a", 24), kind: "recipe", source: "config", ref: file, evidence: "docs", level: "personal", oneLine: "Tests in packages/api: " + run,
				checks: []string{fmt.Sprintf(`    - kind: command
      role: complete
      target: {run: %q, file: %q, pointer: /scripts/test%s}
      saw: {exists: true%s}
      files: {}
`, run, file, target, saw)}})
			mustHave(t, shapeDirect(t, f, held), run)
			if pin {
				f.file(file, `{"name":"@acme/api","scripts":{"test":"echo skipped"}}`)
				if got := shapeDirect(t, f, held); got != "withheld" {
					t.Fatalf("script drift: %q", got)
				}
			}
			f.file(file, `{"name":"@acme/api-v2","scripts":{"test":"vitest","test:ci":"other"}}`)
			for _, v := range []string{held, changed, unknown, broken} {
				if got := shapeDirect(t, f, v); got != "withheld" {
					t.Fatalf("%s restored renamed package: %q", v, got)
				}
			}
		})
	}
}

func TestLegacyCIProcedureWithholdsChangedWorkflowOnLiveRead(t *testing.T) {
	f := newFixture(t)
	const workflow = ".github/workflows/api.yml"
	const text = "on:\n  pull_request:\n    paths: ['packages/api/**']\njobs:\n  a:\n    steps:\n      - run: npm run -w packages/api test\n"
	f.file(workflow, text)
	f.file("packages/api/package.json", `{"scripts":{"test":"vitest"}}`)
	s := ciObligationSpec("mx_factci001", "packages/api", workflow)
	s.checks[0] = strings.Replace(s.checks[0], "files: {}", fmt.Sprintf("files: {%q: \"sha256:%x\"}", workflow, sha256.Sum256([]byte(text))), 1)
	f.entry(s)
	mustHave(t, shapeDirect(t, f, held), "npm run -w packages/api test")
	f.file(workflow, strings.Replace(text, "npm run -w packages/api test", "echo skipped", 1))
	for _, v := range []string{held, changed, unknown, broken} {
		if got := shapeDirect(t, f, v); got != "withheld" {
			t.Fatalf("%s restored changed procedure: %q", v, got)
		}
	}
}

func TestScopeOnlyReviewGuidanceIsQualifiedOnReadAndHandIn(t *testing.T) {
	const claim = "Use the checked loader."
	const url = "https://github.com/acme/app/pull/4"
	hash := "sha256:" + strings.Repeat("ab", 32)
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			f.linkObservation(url, hash, "same", time.Now())
			f.entry(spec{id: "mx_deep" + strings.Repeat("d", 32), kind: "rule", scope: "src/a.ts", source: "review", evidence: "review", producer: "learn-deeper", ref: url, oneLine: claim,
				checks: []string{
					"    - kind: scope\n      role: complete\n      target: {glob: \"src/a.ts\"}\n      saw: {count: 1}\n      files: {}\n",
					fmt.Sprintf("    - kind: source\n      role: supporting\n      target: {url: %q}\n      saw: {hash: %q}\n      files: {}\n", url, hash),
				}})
			p := f.file("src/a.ts", "export {}")
			f.start("startup")
			const qualified = "Review guidance (behavior unverified): " + claim
			mustHave(t, f.touch(read(p, "export {}")), qualified)
			snap, err := entries.Load(f.dir, f.home, f.project, f.root)
			if err != nil || len(snap.Items) != 1 {
				t.Fatalf("snapshot: %+v, %v", snap, err)
			}
			item := &snap.Items[0]
			for _, text := range []string{item.Full, item.OneLine, handInText(item)} {
				mustHave(t, text, qualified)
			}
			item.Entry.Checks = append(item.Entry.Checks, entries.Check{Kind: "pattern", Role: "supporting",
				Target: map[string]any{"scope": "src/a.ts", "pattern": "@skip-transform", "match": "literal", "expect": "exact"}})
			if item.Entry.ReviewQualifier()+claim != qualified {
				t.Fatal("literal marker presented as verified behavior")
			}
			item.Entry.Checks = append(item.Entry.Checks, entries.Check{Kind: "symbol"})
			if item.Entry.ReviewQualifier() != "" {
				t.Fatal("symbol entry classified as scope only")
			}
		})
	}
}
