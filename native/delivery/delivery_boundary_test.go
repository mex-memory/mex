package delivery

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestBoundaryNonBehavioralWork(t *testing.T) {
	const note = "Add new exports through the component registry."
	for _, tc := range []struct {
		name, text, claim string
		deferIt           bool
	}{
		{"spaces", "Fix whitespace only in lib/record.go. Preserve existing behavior.", note, true},
		{"spacing", "Fix whitespace only in lib/record.go.", "Avoid tabs in names.", false},
		{"conditional", "Clean up whitespace only in guide.md.", "When documenting a service, use the common transport.", true},
		{"docs", "Document why the discount calculator returns negative amounts. No code changes.", note, true},
		{"same subject", "Document why the discount calculator returns negative amounts. No code changes.", "Keep the discount calculator independent of the display.", false},
		{"other task", "Fix whitespace only in lib/record.go. Also export the clock.", note, false},
		{"explicit inspection", "Explain how the package reads environment variables. Focus on the existing registration and leave global options unchanged.", note, true},
		{"safety", "Normalize whitespace only in src/config.py.", "Never log passwords in the error handler.", false},
		{"related", "Check which services use the registry for exports. Do not change the underlying route.", "Add new exports through the registry.", false},
		{"ordinary", "Add a second export to the component registry.", note, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := &entries.Entry{Kind: "rule", Status: "active", OneLine: tc.claim, Scope: []string{"**"}, Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
			it := entries.Item{Level: "personal", Entry: e}
			f := focusNotes(tc.text, []entries.Item{it})
			if (len(f) > 0 && f[0] == laterRead) != tc.deferIt {
				t.Fatalf("focus %v", f)
			}
			if !tc.deferIt {
				return
			}
			v := toolView{name: contract.ToolRead, rel: "lib/record.go", output: &contract.ToolOutput{OK: true, Text: "first row"}}
			if f.applies(0, &it, v, true, nil) {
				t.Fatal("read")
			}
			v.name = contract.ToolEdit
			if !f.applies(0, &it, v, true, nil) {
				t.Fatal("edit")
			}
			for _, k := range []string{"trigger", "confirmed", "alias", "practice", "team"} {
				sub := *e
				copy := entries.Item{Entry: &sub, Level: "personal"}
				switch k {
				case "trigger":
					sub.When = []entries.Trigger{{Type: "anti", Pattern: "bad()"}}
				case "confirmed":
					sub.Source.Label = "Learned from 1 PR"
				case "alias":
					sub.Aliases = []string{"record"}
				case "practice":
					sub.Practice = &entries.Practice{Verdict: "followed"}
				case "team":
					copy.Level = "team"
				}
				// Existing topic matching has independent rules for aliases.
				// Ensure this new boundary makes no decision on these classes.
				if copy.Level == "personal" && sub.LearnedTrial() && explicitReadBoundary(tc.text).deferRead(&copy, nil) {
					t.Fatal(k)
				}
			}
		})
	}
}

func TestImplementationSubjectAndCurrentLine(t *testing.T) {
	const request = "Write a second data export helper using the existing directory layout."
	const src = "package service\nfunc buildDataExport() {\n}\n"
	hit := index.Symbol{Name: "buildDataExport", Kind: "function", Start: 2, End: 3}
	if !implementationWorkText(request) {
		t.Fatal("explicit intent")
	}
	for _, text := range []string{"Explain how data export works.", "Write a migration without the existing directory layout.", "Create a password export using the existing directory layout."} {
		if implementationWorkText(text) {
			t.Fatal(text)
		}
	}
	if _, ok := implementationHit(request, []index.Symbol{hit}); !ok {
		t.Fatal("no unique subject")
	}
	for _, text := range []string{"Write a data import helper using the existing layout.", "Add export data using the existing layout.", "Use a dataExport helper."} {
		if _, ok := implementationHit(text, []index.Symbol{hit}); ok {
			t.Fatal(text)
		}
	}
	if _, ok := implementationHit(request, []index.Symbol{hit, hit}); ok {
		t.Fatal("ambiguous")
	}
	dir := t.TempDir()
	file := filepath.Join(dir, "record.go")
	if err := os.WriteFile(file, []byte(src), 0600); err != nil {
		t.Fatal(err)
	}
	h := sha256.Sum256([]byte(src))
	hash := hex.EncodeToString(h[:16])
	if !liveImplementation(dir, "record.go", hash, hit) {
		t.Fatal("live declaration missed")
	}
	if err := os.Symlink(file, filepath.Join(dir, "alias.go")); err == nil {
		if liveImplementation(dir, "alias.go", hash, hit) {
			t.Fatal("link mistaken for the indexed file")
		}
	}
	hit.Start = 1
	if liveImplementation(dir, "record.go", hash, hit) {
		t.Fatal("wrong line")
	}
	hit.Start = 2
	if err := os.WriteFile(file, []byte(src+"// moved\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if liveImplementation(dir, "record.go", hash, hit) {
		t.Fatal("stale digest")
	}
	cards := anchorCard([]Anchor{{Path: "record.go", Kind: "path", Signature: hit.Name, Line: hit.Start}})
	if len(cards) != 1 || !strings.Contains(cards[0].text, "record.go:2") || strings.Contains(cards[0].text, "func ") {
		t.Fatal(cards)
	}
}

func TestBoundaryLayoutReviewDecisions(t *testing.T) {
	const task = "Clean up whitespace only in guide.md. Preserve all existing behavior and wording."
	const advice = "When editing the guide, keep configuration examples platform independent."
	item := func(claim string) entries.Item {
		e := &entries.Entry{Kind: "decision", Status: "active", OneLine: claim, Scope: []string{"guide.md"}, Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
		return entries.Item{Entry: e, Level: "personal"}
	}
	for _, tc := range []struct {
		name, request, claim string
		deferIt              bool
	}{
		{"unrelated", task, advice, true},
		{"compatibility", task, "Keep legacy environment variables supported but undocumented.", true},
		{"ordinary", "Update the implementation in guide.md. Read the surrounding code first.", advice, false},
		{"second task", "Clean up whitespace only in guide.md. Also rewrite the guide.", advice, false},
		{"alignment", task, "Align the comments with the enclosing block.", false},
		{"columns", task, "Keep each inline comment at column 48.", false},
		{"width", task, "Preserve the width of comment boxes.", false},
		{"padding", task, "Pad literals inside braces.", false},
		{"breaks", task, "Keep Markdown hard breaks.", false},
		{"endings", task, "Use CRLF for command files.", false},
		{"escaped", task, "Keep literal \\\\t markers in fixtures.", false},
		{"layout", task, "Do not reformat these comments.", false},
		{"safety", task, "Keep passwords out of configuration examples.", false},
		{"pinned", task, "Keep configuration examples compatible with v2.", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			it := item(tc.claim)
			f := focusNotes(tc.request, []entries.Item{it})
			v := toolView{name: contract.ToolRead, rel: "guide.md", output: &contract.ToolOutput{OK: true, Text: "# Guide"}}
			if f.applies(0, &it, v, true, nil) == tc.deferIt {
				t.Fatalf("read focus %v", f)
			}
			v.name = contract.ToolEdit
			if !f.applies(0, &it, v, true, nil) {
				t.Fatal("edit changed")
			}
		})
	}
	for _, test := range []string{"team", "confirmed", "alias", "trigger", "practice", "unchecked", "derived practice", "docs", "pitfall", "procedure"} {
		t.Run(test, func(t *testing.T) {
			it := item(advice)
			e := it.Entry
			switch test {
			case "team":
				it.Level = "team"
			case "confirmed":
				e.Source.Label = "Learned from 1 PR"
			case "alias":
				e.Aliases = []string{"guide"}
			case "trigger":
				e.When = []entries.Trigger{{Type: "anti", Pattern: "bad()"}}
			case "practice":
				e.Practice = &entries.Practice{Verdict: "followed"}
			case "unchecked":
				e.Practice = &entries.Practice{Verdict: "unchecked"}
			case "derived practice":
				it.HasPractice = true
			case "docs":
				e.Source.Type = "docs"
			default:
				e.Kind = test
			}
			if it.Level == "personal" && e.LearnedTrial() && explicitReadBoundary(task).deferRead(&it, nil) {
				t.Fatal("unexpected layout decision")
			}
		})
	}
}

func TestBoundaryUnrelatedDecisionOnDocumentation(t *testing.T) {
	const task = "Document the exact deployment process for remote installations. No code changes."
	e := &entries.Entry{
		Kind: "decision", Status: "active", Scope: []string{"guide.md"},
		OneLine: "When editing the guide, keep configuration examples platform independent.",
		Source:  entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"},
	}
	it := entries.Item{Entry: e, Level: "personal"}
	b := explicitReadBoundary(task)
	if b == nil || !b.docs || b.deferRead(&it, nil) {
		t.Fatal("layout deferral applied to a documentation task")
	}
	// The existing topic check can independently defer an unrelated condition.
	f := focusNotes(task, []entries.Item{it})
	if len(f) == 0 || f[0] != laterRead {
		t.Fatalf("existing topic check changed: %v", f)
	}
}
