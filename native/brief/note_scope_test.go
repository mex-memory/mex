package brief

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/index"
)

// Only the checkout's paths and HEAD are needed to witness a scope.
func noteIndex(t *testing.T, opts Options, head string, paths ...string) {
	t.Helper()
	dir := index.Directory(opts.RecordDirectory, opts.ProjectID)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(dir, "c-1.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec("CREATE TABLE paths(path TEXT PRIMARY KEY,hash TEXT,lang TEXT,is_test INTEGER,mtime_ns TEXT,reason TEXT)"); err != nil {
		t.Fatal(err)
	}
	for _, name := range paths {
		if _, err := db.Exec("INSERT INTO paths VALUES(?, 'abc', 'ts', 0, '1', NULL)", name); err != nil {
			t.Fatal(err)
		}
	}
	put(t, dir, "base-1.db", "")
	key, err := index.CheckoutKey(opts.Checkout)
	if err != nil {
		t.Fatal(err)
	}
	pointer, err := json.Marshal(index.Pointer{Version: index.StoreVersion, Root: opts.Checkout, Snapshot: "c-1.db", Base: "base-1.db", Head: head})
	if err != nil {
		t.Fatal(err)
	}
	put(t, dir, "checkouts/"+key+".json", string(pointer))
}

func TestBriefRequiresLiveIndexedEvidenceForPersonalScopeNotes(t *testing.T) {
	opts := setup(t)
	opts.RecordDirectory = opts.MexHome
	const folder = "src/jsx/**"
	const file = "src/jsx/index.ts"
	const line = "Keep JSX helpers together."
	head := strings.Repeat("a", 40)
	put(t, opts.Checkout, ".git/HEAD", "ref: refs/heads/main\n")
	put(t, opts.Checkout, ".git/refs/heads/main", head)
	put(t, opts.Checkout, file, "export const jsx = true;\n")
	note := func(id, glob, claim string) string {
		c := "[{kind: scope, role: supporting, target: {glob: \"" + glob + "\"}, saw: {count: 1}, files: {}}]"
		text := entry(id, claim, "rule", glob, c)
		text = strings.Replace(text, "type: docs, ref: README.md", "type: person, ref: mex edit 2026-12-18, quote: "+claim, 1)
		return strings.Replace(text, "evidence: docs", "evidence: person", 1)
	}
	write := func(id, glob, claim string) {
		put(t, opts.MexHome, "projects/"+project+"/notes/"+id+".md", note(id, glob, claim))
	}
	write("mx_scope1", folder, line)
	write("mx_scope2", file, "Use the JSX entry point.")
	write("mx_scope3", "**", "Broad scope.")
	write("mx_deep"+strings.Repeat("b", 32), folder, "Keep learned routing.")
	put(t, opts.Checkout, ".mex/learned/mx_scope4.md", note("mx_scope4", folder, "Team scope."))
	check := func(want bool) {
		t.Helper()
		got := build(t, opts).Text
		if strings.Contains(got, line) != want || strings.Contains(got, "Use the JSX entry point.") != want ||
			strings.Contains(got, "Broad scope.") || strings.Contains(got, "Keep learned routing.") || strings.Contains(got, "Team scope.") {
			t.Fatalf("expected only the personal scope notes when live=%v, got %s", want, got)
		}
	}
	check(false) // No index.
	noteIndex(t, opts, head, "src/jsx/absent.ts", file)
	check(true) // The first indexed path is gone. The second proves the folder is live.
	put(t, opts.Checkout, ".git/refs/heads/main", strings.Repeat("b", 40))
	check(false) // The index has not caught up with the checkout.
	put(t, opts.Checkout, ".git/refs/heads/main", head)
	if err := os.Remove(filepath.Join(opts.Checkout, filepath.FromSlash(file))); err != nil {
		t.Fatal(err)
	}
	check(false) // A directory and an index row alone do not prove a live file.
}
