package delivery

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestDocumentTwinRequiresOneIndexedCurrentCounterpart(t *testing.T) {
	root := t.TempDir()
	const from = "old/guides/client.rst"
	const to = "new/guides/client.md"
	const body = "When converting client configuration into database requests always verify timeout options before starting each transaction. Include examples for server connections."
	scopes := []string{"old/**", "new/**"}
	paths := map[string]bool{from: true, to: true}
	write := func(rel, text string) {
		full := filepath.Join(root, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	check := func(file, want string) {
		t.Helper()
		got := matchingDocument(root, scopes, file, func(p string) bool { return paths[p] })
		if got != want {
			t.Fatalf("counterpart for %q: got %q want %q", file, got, want)
		}
	}
	write(from, body)
	check(from, "")
	write(to, "# Introduction\n"+body)
	check(from, to)
	check(to, from)
	paths[to] = false
	check(from, "")
	paths[to] = true
	paths["new/guides/client.mdx"] = true
	check(from, "")
	delete(paths, "new/guides/client.mdx")
	for _, bad := range []string{"Different subject", strings.Repeat("z", 97<<10), string([]byte{0xff}) + body, body + "\x00"} {
		write(to, bad)
		check(from, "")
	}
	write(from, "# Introduction")
	write(to, "# Introduction")
	check(from, "")
	write(from, body)
	write(to, body)
	for _, invalid := range [][]string{{"old/**", "old/**"}, {"old/**", "new/../new/**"}, {"old/**", "new/**", "more/**"}, {"old/**", "new*"}} {
		scopes = invalid
		check(from, "")
	}
	scopes = []string{"old/**", "new/**"}
	if err := os.Remove(filepath.Join(root, to)); err != nil {
		t.Fatal(err)
	}
	if os.Symlink(filepath.Join(root, from), filepath.Join(root, to)) == nil {
		check(from, "")
	}
}

func TestDocumentTwinSkipsRedundantAndMixedBatches(t *testing.T) {
	const pair = "site/intro.md"
	v := toolView{name: contract.ToolRead, rel: pair, output: &contract.ToolOutput{OK: true, Text: "source text"}}
	if !documentHandled([]toolView{v}, pair) || documentHandled([]toolView{v}, "site/other.md") {
		t.Fatal("only a read of the counterpart should suppress its pointer")
	}
	v.output.Interrupted = true
	if documentHandled([]toolView{v}, pair) {
		t.Fatal("an interrupted read should leave the pointer available")
	}
	if !documentHandled([]toolView{v, {name: contract.ToolEdit, rel: "docs/intro.md"}}, pair) {
		t.Fatal("a mixed batch should suppress the pointer")
	}
}

func TestMirrorReadNeedsARealToolResult(t *testing.T) {
	e := &entries.Entry{ID: "mx_deepmirror", Kind: "rule", Status: "active", Scope: []string{"docs/**", "site/**"},
		Source: entries.Source{Producer: "learn-deeper", Type: "mined", Label: "Mined folder mirrors from 7 commits"},
		When:   []entries.Trigger{{Type: "hand-in", Pattern: "hand-in", Match: "literal"}}}
	f := newFixture(t)
	f.entry(spec{id: "mx_mirror1", kind: "rule", scope: "docs/**", oneLine: "Compare the two guides."})
	snap, err := entries.Load(f.dir, f.home, f.project, f.root)
	if err != nil || len(snap.Items) != 1 {
		t.Fatalf("load scope: %v, %d entries", err, len(snap.Items))
	}
	snap.Items[0].Entry = e
	snap.Light = true
	v := toolView{name: contract.ToolRead, rel: "docs/intro.md", output: &contract.ToolOutput{OK: true, Text: "source text"}}
	assertCount := func(want int) {
		t.Helper()
		got := moments(v, &snap, nil, func(string, string) bool { return false }, func(*entries.Entry) bool { return false })
		if len(got) != want {
			t.Fatalf("got %d candidates want %d", len(got), want)
		}
		if want > 0 && (got[0].reserve || got[0].exempt || !got[0].anchorRelease) {
			t.Fatal("unexpected budget or read state")
		}
	}
	assertCount(1)
	v.output.Text = " "
	assertCount(0)
	v.output.Text = "text"
	v.unconfirmedShell = true
	assertCount(0)
	v.unconfirmedShell = false
	v.output.Interrupted = true
	assertCount(0)
	v.output.Interrupted = false
	v.output.Background = true
	assertCount(0)
	v.output.Background = false
	v.rel = "other/intro.md"
	assertCount(0)
	v.rel = "docs/intro.md"
	e.Source.Label = "Mined unrelated rule"
	assertCount(0)
}
