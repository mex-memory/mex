package delivery

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func quoteFixture(path, trigger, before, fixed, current string) *entries.Entry {
	region := func(s string) map[string]any { return map[string]any{"text": s, "hash": contentHash(s)} }
	head := strings.Repeat("d", 40)
	pair := map[string]any{"path": path, "commit": head, "before": region(before), "after": region(fixed)}
	pin := map[string]string{path: contentHash(current)}
	return &entries.Entry{
		ID: "mx_deep_quote", Status: "active", Kind: "rule", Evidence: "review", Scope: []string{path},
		Source: entries.Source{Type: "review", Producer: "learn-deeper"},
		Fix:    &entries.Fix{Path: path, Commit: head, Snippet: fixed},
		When:   []entries.Trigger{{Type: "anti", Match: "literal", Pattern: trigger}},
		Checks: []entries.Check{
			{Kind: "fixture", Role: "complete", Target: map[string]any{"pairs": []any{pair}, "proves": []any{float64(0)}}, Saw: map[string]any{"ok": true}},
			{Kind: "pattern", Role: "supporting", Files: pin, Target: map[string]any{"scope": path, "pattern": trigger, "match": "literal", "expect": "at-most"}, Saw: map[string]any{"count": float64(0)}},
			{Kind: "pattern", Role: "complete", Files: pin, Target: map[string]any{"scope": path, "pattern": fixed, "match": "literal", "expect": "present"}, Saw: map[string]any{"count": float64(1)}},
		},
	}
}

func quotedStop(t *testing.T, e *entries.Entry, v toolView, current string) string {
	t.Helper()
	v.checkout = t.TempDir()
	if err := os.WriteFile(filepath.Join(v.checkout, v.rel), []byte(current), 0600); err != nil {
		t.Fatal(err)
	}
	light := *e
	light.Checks, light.Fix = nil, nil
	snap := &entries.Snapshot{Light: true, Items: []entries.Item{{Entry: &light}}}
	for _, b := range reviewedEdits(snap, v, nil) {
		if b.review.proved(e, b.rel, b.check, b.trigger.Pattern) {
			return b.trigger.Pattern
		}
	}
	return ""
}

func TestReviewedEditRestoresAProvenLine(t *testing.T) {
	for _, tc := range []struct{ file, trigger, other, before, after string }{
		{"client.ts", "Omit<Key, '$private'>", "Omit<Key, \"$private\">", "type Visible = Omit<Key, '$private'>;", "type Visible = Omit<Key, PrivateName>;"},
		{"index.js", "cache.get(\"default\")", "cache.get('default')", "return cache.get(\"default\");", "return cache.get(defaultKey);"},
	} {
		current := "const enabled = true;\n" + tc.after + "\n"
		e := quoteFixture(tc.file, tc.trigger, tc.before, tc.after, current)
		added := strings.Replace(tc.before, tc.trigger, tc.other, 1)
		for _, kind := range []contract.ToolName{contract.ToolEdit, contract.ToolPatch} {
			v := toolView{knownEdit: true, name: kind, rel: tc.file, removed: tc.after, added: added}
			if kind == contract.ToolPatch {
				v.added += "\n"
			}
			if got := quotedStop(t, e, v, current); got != tc.other {
				t.Errorf("%s %s: got %q", kind, tc.file, got)
			}
			if e.When[0].Pattern != tc.trigger {
				t.Fatal("rewrote the saved trigger")
			}
		}
	}
}

func TestReviewedEditRequiresTheExactProofAndBaseline(t *testing.T) {
	const file = "page.ts"
	const trigger = "read('key')"
	const fixed = "return read(field);"
	const before = "return read('key');"
	const opposite = "return read(\"key\");"
	const clean = fixed + "\n"
	v := toolView{name: contract.ToolEdit, knownEdit: true, rel: file, removed: fixed, added: opposite}
	for _, tc := range []struct {
		name   string
		mutate func(*entries.Entry)
	}{
		{"human", func(e *entries.Entry) { e.Source.Producer = ""; e.Source.Type = "person" }},
		{"proposal", func(e *entries.Entry) { e.Status = "proposed" }},
		{"decision", func(e *entries.Entry) { e.Kind = "decision" }},
		{"broad", func(e *entries.Entry) { e.Scope = []string{"**"} }},
		{"different file", func(e *entries.Entry) { e.Scope = []string{"other.ts"} }},
		{"no checks", func(e *entries.Entry) { e.Checks = nil }},
		{"no fix", func(e *entries.Entry) { e.Fix = nil }},
		{"wrong commit", func(e *entries.Entry) { e.Fix.Commit = strings.Repeat("f", 40) }},
		{"not proven", func(e *entries.Entry) { e.Checks[0].Saw["ok"] = false }},
		{"different proof", func(e *entries.Entry) { e.Checks[0].Target["proves"] = []any{float64(1)} }},
		{"nonzero baseline", func(e *entries.Entry) { e.Checks[1].Saw["count"] = float64(1) }},
		{"no current fix check", func(e *entries.Entry) { e.Checks = e.Checks[:2] }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := quoteFixture(file, trigger, before, fixed, clean)
			tc.mutate(e)
			if quotedStop(t, e, v, clean) != "" {
				t.Fatal("triggered without a matching proof")
			}
		})
	}
	e := quoteFixture(file, trigger, before, fixed, clean)
	for _, added := range []string{
		"return read(field);", "return read(\"keys\");", "return read( \"key\" );", "return other.read(\"key\");",
		"return read(\"ke\\u0079\");", "return read(\x60key\x60);", "return read(\x60\x24{key}\x60);", "// " + opposite,
		"/* " + opposite + " */", "/" + opposite + "/", "'" + opposite + "'", "const example = \x60" + opposite + "\x60;", opposite + "\nnext();",
	} {
		edit := v
		edit.added = added
		if got := quotedStop(t, e, edit, clean); got != "" {
			t.Errorf("false stop for %q", added)
		}
	}
	moved := v
	moved.removed = before
	if quotedStop(t, e, moved, clean) != "" {
		t.Fatal("delimiter-only edit")
	}
	if quotedStop(t, e, v, clean+"\n") != "" {
		t.Fatal("changed file was no longer pinned")
	}
	for _, current := range []string{opposite + "\n" + clean, "return read( \"key\" );\n" + clean, clean + clean,
		"/*\n" + clean + "*/\n", "const example = \x60\n" + clean + "\x60;\n", clean + strings.Repeat(" ", 64<<10)} {
		entry := quoteFixture(file, trigger, before, fixed, current)
		if quotedStop(t, entry, v, current) != "" {
			t.Fatal("ambiguous or existing occurrence at baseline")
		}
	}
	for _, literal := range []string{"'key'", "read(\x60key\x60)", "read('a\\'b')", "read('x','y')", "read('\x24{key}')", "read('key'>", "from 'key'"} {
		if got := reviewSpelling(file, literal); got != "" {
			t.Errorf("accepted %q", literal)
		}
	}
	if reviewSpelling("example.go", trigger) != "" || reviewSpelling("example.js", "Base<T, 'key'>") != "" {
		t.Fatal("wrong language")
	}
}
