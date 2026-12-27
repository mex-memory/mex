package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/record"
)

// Each kind of send-back names a subagent as the editor only when every
// edit to its files this turn was a subagent's.
func TestStopReasonOpeningNamesTheEditor(t *testing.T) {
	main := []record.JournalEntry{
		{TS: "2026-12-09T10:00:00Z", JournalRow: record.JournalRow{Kind: "edit", Text: "src/main.js", ShellPart: -2}},
	}
	sub := []SubagentRow{
		{Agent: "a1", Seq: 1, TS: "2026-12-09T10:00:01Z", Row: record.JournalRow{Kind: "edit", Text: "src/price.js", ShellPart: -2}},
		{Agent: "a1", Seq: 2, TS: "2026-12-09T10:00:02Z", Row: record.JournalRow{Kind: "edit", Text: "src/main.js", ShellPart: -2}},
	}
	rows, bySubagent := withSubagentRows(main, sub)
	turn := readTurn(rows, nil, nil)
	turn.markSubagentEdits(bySubagent)
	if !turn.subagentOnly["src/price.js"] || turn.subagentOnly["src/main.js"] {
		t.Fatalf("subagent-only files: %v", turn.subagentOnly)
	}
	follow := func(files ...string) string {
		return followLine("Changes need a changeset", files, []string{".changeset/*.md"}, "mx_1", turn.editorOf(files))
	}
	if got := follow("src/price.js"); !strings.HasPrefix(got, "Your subagent changed `src/price.js`.") {
		t.Fatalf("subagent's edit: %s", got)
	}
	for _, files := range [][]string{{"src/main.js"}, {"src/price.js", "src/main.js"}} {
		if got := follow(files...); !strings.HasPrefix(got, "You changed ") {
			t.Fatalf("mixed edits: %s", got)
		}
	}
	if got := (stopTurn{}).editorOf([]string{"src/price.js"}); got.subagent {
		t.Fatal("a turn without subagents named one")
	}
}
