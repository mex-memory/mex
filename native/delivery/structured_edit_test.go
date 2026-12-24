package delivery

import (
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestStructuredEditsCarryTheBytesTheToolSent(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 11, 27, 0, 0, 0, 0, time.UTC)
	ok := &contract.ToolOutput{OK: true}
	anti := &entries.Item{Entry: &entries.Entry{ID: "mx_anti", Source: entries.Source{Producer: "learn-deeper"},
		When: []entries.Trigger{{Type: "anti", Match: "literal", Pattern: "console.log("}}}}
	view := func(name, raw string) (toolView, bool) {
		ev := contract.Event{Agent: "claude-code", Cwd: dir, Checkout: dir, Kind: contract.PostToolBatch,
			Tool: &contract.Tool{Name: contract.ToolOther, RawName: name, RawInput: []byte(raw), UseID: "call-1", Output: ok}}
		got := viewsAt(ev, nil, at)
		if len(got) == 0 {
			return toolView{}, false
		}
		return got[0], true
	}
	clean, okClean := view("MultiEdit", `{"file_path":"logger.ts","edits":[{"old_string":"a","new_string":"logger.info(1)"}]}`)
	if !okClean || ruleEditOutcome(anti, clean) != "followed" || clean.editKey == "" {
		t.Fatalf("clean multi edit: %+v", clean)
	}
	bad, okBad := view("MultiEdit", `{"file_path":"logger.ts","edits":[{"old_string":"a","new_string":"logger.info(1)"},{"old_string":"b","new_string":"console.log(1)"}]}`)
	if !okBad || ruleEditOutcome(anti, bad) != "missed" {
		t.Fatalf("multi edit that adds the pattern: %+v", bad)
	}
	// A missing side, a path with no hunks, and a tool we have no byte schema
	// for must not become a followed or ignored edit.
	for _, c := range []struct{ name, raw string }{
		{"MultiEdit", `{"file_path":"logger.ts","edits":[{"old_string":"a"}]}`},
		{"MultiEdit", `{"file_path":"logger.ts"}`},
		{"NotebookEdit", `{"notebook_path":"notes.ipynb"}`},
		{"multi_replace_file_content", `{"TargetFile":"logger.ts","edits":[{"old_string":"a","new_string":"logger.info(1)"}]}`},
	} {
		if _, found := view(c.name, c.raw); found {
			t.Fatalf("%s %s was judged without bytes", c.name, c.raw)
		}
	}
	inserted, okIns := view("NotebookEdit", `{"notebook_path":"notes.ipynb","edit_mode":"insert","new_source":"console.log(1)"}`)
	if !okIns || !inserted.created || ruleEditOutcome(anti, inserted) != "missed" {
		t.Fatalf("inserted cell: %+v", inserted)
	}
	replaced, okRep := view("NotebookEdit", `{"notebook_path":"notes.ipynb","new_source":"console.log(1)"}`)
	if !okRep || replaced.created || ruleEditOutcome(anti, replaced) != "" {
		t.Fatalf("replaced cell that still contains the pattern must stay unknown: %+v", replaced)
	}
	cleared, okClear := view("NotebookEdit", `{"notebook_path":"notes.ipynb","edit_mode":"replace","new_source":"logger.info(1)"}`)
	if !okClear || ruleEditOutcome(anti, cleared) != "followed" {
		t.Fatalf("clean cell: %+v", cleared)
	}
	deleted, okDel := view("NotebookEdit", `{"notebook_path":"notes.ipynb","edit_mode":"delete"}`)
	if !okDel || ruleEditOutcome(anti, deleted) != "followed" {
		t.Fatalf("deleted cell: %+v", deleted)
	}
}

func TestShellWriteKeyFollowsWhatTheHostProved(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 11, 27, 0, 0, 0, 0, time.UTC)
	anti := &entries.Item{Entry: &entries.Entry{ID: "mx_anti", Source: entries.Source{Producer: "learn-deeper"},
		When: []entries.Trigger{{Type: "anti", Match: "literal", Pattern: "console.log("}}}}
	writeOf := func(agent, command, response string, failed bool) (toolView, bool) {
		out := &contract.ToolOutput{OK: !failed, Text: response}
		kind := contract.PostTool
		if failed {
			kind = contract.PostToolFailure
		}
		ev := contract.Event{Agent: agent, Cwd: dir, Checkout: dir, Kind: kind,
			Tool: &contract.Tool{Name: contract.ToolShell, UseID: "sh", Input: contract.ToolInput{Command: command}, Output: out}}
		for _, v := range viewsAt(ev, nil, at) {
			if v.name == contract.ToolWrite {
				return v, true
			}
		}
		return toolView{}, false
	}
	claude, okClaude := writeOf("claude-code", `echo "console.log('x')" >> logger.ts`, "done", false)
	if !okClaude || claude.editKey == "" || claude.blind || ruleEditOutcome(anti, claude) != "missed" {
		t.Fatalf("claude visible shell write: %+v", claude)
	}
	blind, okBlind := writeOf("claude-code", "cp other.ts logger.ts", "done", false)
	if !okBlind || !blind.blind || ruleEditOutcome(anti, blind) != "" {
		t.Fatalf("blind shell write must stay unknown: %+v", blind)
	}
	// The bytes are visible, so the text alone would be "missed". The missing
	// exit line is what withholds the key, and without a key nothing is recorded.
	codex, okCodex := writeOf("codex", `echo "console.log('x')" >> logger.ts`, "Output:\n", false)
	if !okCodex || codex.editKey != "" {
		t.Fatalf("codex without an exit line must not be scored: %+v", codex)
	}
	proven, okProven := writeOf("codex", `echo "logger.info('x')" >> logger.ts`, "Exit code: 0\nOutput:\n", false)
	if !okProven || proven.editKey == "" || ruleEditOutcome(anti, proven) != "followed" {
		t.Fatalf("codex with an exit line: %+v", proven)
	}
	failed, okFailed := writeOf("claude-code", `echo "console.log('x')" >> logger.ts`, "no", true)
	if okFailed && (failed.editKey != "" || ruleEditOutcome(anti, failed) != "") {
		t.Fatalf("failed shell write was scored: %+v", failed)
	}
	if strings.Contains(claude.added, "console.log(") == false {
		t.Fatalf("visible bytes were dropped: %q", claude.added)
	}
}
