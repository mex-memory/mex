package delivery

import (
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
)

func TestPlannedFollowUp(t *testing.T) {
	const rule = "When adding a serialization format, update `formats.md` in the same pull request."
	e := &entries.Entry{Kind: "rule", Status: "active", OneLine: rule, Scope: []string{"lib/serialize.go", "formats.md"},
		Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 2 PRs"}}
	focus := func(q string) bool {
		f := focusNotes(q, []entries.Item{{Entry: e, Level: "personal"}})
		return len(f) > 0 && f[0] == plannedRead
	}
	const yes = "Add a serialization format for invoices. Outline a PR checklist."
	if !focus(yes) || !followUpSource(e, e.Scope[0]) || followUpSource(e, e.Scope[1]) || followUpSource(e, "lib/other.go") {
		t.Fatal("require the exact subject file and separate obligation")
	}
	for _, q := range []string{
		"Add a serialization format for invoices.",
		"Add an export dialog. Include a PR plan.",
		"Add a serialization format. Do not include the pull request plan.",
		"Add a serialization format. Don’t include a PR plan.",
		"Add a serialization format without changing docs. Outline the PR checklist.",
		"Review and describe a PR plan for invoice serialization formats.",
	} {
		if focus(q) {
			t.Errorf("unexpected early reminder for %q", q)
		}
	}
	e.Scope[0] = "lib/**"
	if followUpSource(e, "lib/serialize.go") {
		t.Fatal("expanded a directory")
	}
	e.Scope[0] = "lib/serialize.go"
	e.Source.Type = "docs"
	if focus(yes) {
		t.Fatal("non-review promoted")
	}
	e.Source.Type = "review"
	e.OneLine = "When adding a serialization format, target the stable branch in the pull request."
	if focus(yes) {
		t.Fatal("ordinary hand-in rule promoted")
	}
}
