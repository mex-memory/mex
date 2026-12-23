package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestReviewContextNeedsIndependentReadEvidence(t *testing.T) {
	const manifest = "When adding unit checks to a package, invoke the suite with the project runner."
	const doc = "When a documentation page title exceeds the menu width, use a short menu label."
	const call = "When calling `audit.record.<event>` with structured data, put the object before the message."
	const selector = "When concurrent retry attempts on a queue in RetryLedger overlap a lock, defer the second update."
	const data = "{\n  \"name\": \"features\",\n  \"scripts\": { \"build\": \"tsc\" }\n}"
	const page = "---\ntitle: Large document\n---\n"
	const body = "audit.record.warn({event}, text)"
	for _, tc := range []struct {
		name, rule, ask, file, text string
		broad, want                 bool
	}{
		{"package runner", manifest, "Add unit checks to this package and choose a runner for the suite.", "package.json", data, true, true},
		{"unrelated package policy", "When documenting registry access in a package, provide a support link.", "Document registry access and add the support link in this package.", "package.json", data, true, false},
		{"unrelated manifest", manifest, "Classify the UI runtime dependency in the package manifest.", "package.json", data, true, false},
		{"dependency list alone", manifest, "Add unit checks to this package and choose a runner for the suite.", "package.json", "{\"dependencies\":{\"unit-checks\":\"1\"}}", true, false},
		{"other source", manifest, "Add unit checks to this package and choose a runner for the suite.", "file.js", "const thing = 5", true, false},
		{"metadata", doc, "Update the documentation page title, keeping its menu label short.", "intro.mdx", page, false, true},
		{"prose only", doc, "Update the documentation page title, keeping its menu label short.", "intro.mdx", "Example title: invoice menu label", false, false},
		{"wrong field", doc, "Update the documentation page title, keeping its menu label short.", "intro.md", "---\norder: 3\n---\n", false, false},
		{"unrelated prose", doc, "Fix spelling in the last paragraph.", "intro.md", page, false, false},
		{"concrete method", call, "Use audit.record.warn to record structured data and a message.", "src.go", body, true, true},
		{"different owner", call, "Use audit.record.warn to record structured data and a message.", "src.go", "other.record.warn(1)", true, false},
		{"no matching method", call, "Which audit event should be emitted here?", "src.go", body, true, false},
		{"not documentation", call, "Use audit.record.warn to record structured data and a message.", "guide.md", body, true, false},
		{"receiver only", call, "Which failures need audit.record.warn on an existing record?", "src.go", body, true, false},
		{"explicit exclusion", call, "Adjust message styles for this component. Leave structured data and audit.record.warn unchanged.", "src.go", body, true, false},
		{"excluded work", call, "Adjust permissions without changing structured data in audit.record.warn.", "src.go", body, true, false},
		{"selected component", selector, "Track attempts and decide when to retry in RetryLedger.", "queue.ts", "const retryAttempts = list()", false, true},
		{"ordinary location", selector, "Review the RetryLedger README and fix a typo.", "queue.ts", "const retryAttempts = list()", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := &entries.Entry{ID: "mx_review011", Status: "active", Kind: "rule", Scope: []string{"lib/**"}, OneLine: tc.rule, Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
			parsed, err := entries.ItemFromFile([]byte(strings.ReplaceAll(learnedRule, "src/api/**", "lib/**")), "personal")
			if err != nil {
				t.Fatal(err)
			}
			it := entries.Item{Entry: e, Level: "personal", Scopes: parsed.Scopes}
			snap := entries.Snapshot{Items: []entries.Item{it}}
			view := toolView{name: contract.ToolRead, readFromStart: true, rel: "lib/" + tc.file, output: &contract.ToolOutput{OK: true, Text: tc.text}, focus: focusNotes(tc.ask, snap.Items)}
			matches := func() bool {
				return len(moments(view, &snap, nil, func(string, string) bool { return false }, func(*entries.Entry) bool { return tc.broad })) > 0
			}
			if got := matches(); got != tc.want {
				t.Errorf("got %v, want %v (focus %v)", got, tc.want, view.focus)
			}
			if tc.name == "metadata" || tc.name == "package runner" {
				view.readFromStart = false
				if matches() {
					t.Fatal("a slice is not file metadata")
				}
				view.readFromStart = true
			}
			view.rel = "other/" + tc.file
			if matches() {
				t.Fatal("out-of-scope match")
			}
			view.rel = "lib/" + tc.file
			view.output.Text = strings.Repeat(" ", 6)
			if matches() && tc.want {
				t.Fatal("empty read")
			}
		})
	}
}

func TestStructuralHintRequiresFileStart(t *testing.T) {
	f := newFixture(t)
	f.agent = "codex"
	const contents = "---\ntitle: Example\n---\n"
	doc := f.file("lib/docs.md", contents)
	at := 9
	part := read(doc, contents)
	part.Input.Offset = &at
	for _, tc := range []struct {
		name string
		tool contract.Tool
		want bool
	}{
		{"read", read(doc, contents), true},
		{"offset", part, false},
		{"head", shell("head -n 3 lib/docs.md", contents, true), true},
		{"tail", shell("tail -n 3 lib/docs.md", contents, true), false},
		{"slice", shell("Get-Content lib/docs.md | Select-Object -Skip 10 -First 3", contents, true), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			event := f.event(postKind(f.agent), tc.tool)
			for _, v := range views(event, nil) {
				if v.name != contract.ToolRead {
					continue
				}
				v.rel = "lib/docs.md"
				entry := &entries.Entry{Scope: []string{"lib/**"}, OneLine: "When a documentation title changes, retain the short menu label."}
				if got := matchesFolder(metadataRead, entry, v); got != tc.want {
					t.Errorf("metadata match %v, want %v", got, tc.want)
				}
				return
			}
			t.Fatal("missing read")
		})
	}
}

func TestReceiverOnlyDoesNotVetoExactFile(t *testing.T) {
	e := &entries.Entry{ID: "mx_review012", Kind: "rule", Status: "active", OneLine: "When calling \x60audit.record.<event>\x60 with structured data, put the object before the message.", Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
	for _, scopes := range [][]string{{"lib/a.go"}, {"lib/a.go", "lib/**"}} {
		e.Scope = scopes
		focus := focusNotes("Which failures need audit.record.warn on an existing record?", []entries.Item{{Entry: e, Level: "personal"}})
		if len(focus) > 0 && focus[0] == laterRead {
			t.Fatalf("exact match incorrectly vetoed for %v", scopes)
		}
	}
}
