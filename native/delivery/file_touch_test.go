package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

func TestFileReminderWaitsForCompletedTool(t *testing.T) {
	for _, tc := range []struct {
		name string
		read bool
	}{
		{"failed read", true}, {"interrupted read", true}, {"no read result", true},
		{"failed edit", false}, {"failed event", false}, {"no edit result", false},
		{"interrupted edit", false}, {"background write", false}, {"failed patch", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			if tc.name == "failed patch" {
				f.agent = "codex"
			}
			const id = "mx_filecheck"
			const line = "Keep the parser fixture in sync."
			path := f.file("src/parse.ts", "x")
			kind := "procedure"
			success := edit(path, "y")
			if tc.read {
				kind, success = "pitfall", read(path, "x")
			}
			f.entry(spec{id: id, kind: kind, scope: "src/parse.ts", oneLine: line})
			f.start("startup")
			bad := success
			result := *success.Output
			bad.Output = &result
			event := postKind(f.agent)
			switch tc.name {
			case "failed read", "failed edit":
				event, bad.Output.OK = contract.PostToolFailure, false
			case "failed event":
				event = contract.PostToolFailure
			case "interrupted read", "interrupted edit":
				bad.Output.Interrupted = true
			case "no read result", "no edit result":
				bad.Output = nil
			case "background write":
				bad = write(path, "y", "started")
				bad.Output.Background = true
			case "failed patch":
				status := 1
				bad = contract.Tool{Name: contract.ToolPatch, Input: contract.ToolInput{
					Files: []contract.PatchFile{{Path: path, Kind: "update", Hunks: []contract.Hunk{{Old: "x", New: "y"}}}},
				}, Output: &contract.ToolOutput{OK: true, ExitCode: &status}}
			}
			if got := f.send(f.event(event, bad)); strings.Contains(got, line) {
				t.Errorf("spent the reminder on an unfinished tool: %s", got)
			}
			if rows := f.rows("entry_id='" + id + "' AND action='given'"); len(rows) != 0 {
				t.Errorf("premature delivery: %v", rows)
			}
			db, err := sqlOpen(f)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			var edited int
			if err := db.QueryRow("SELECT count(*) FROM epoch_files WHERE path='src/parse.ts'").Scan(&edited); err != nil || edited != 0 {
				t.Errorf("unfinished tool recorded an edit: %d, %v", edited, err)
			}
			mustHave(t, f.send(f.event(postKind(f.agent), success)), line)
		})
	}
}

func TestIncompleteFileToolDoesNotHideSuccessfulBatchNeighbor(t *testing.T) {
	f := newFixture(t)
	f.entry(spec{id: "mx_badread", kind: "pitfall", scope: "src/bad.ts", oneLine: "Keep the legacy adapter."})
	f.entry(spec{id: "mx_goodread", kind: "pitfall", scope: "src/good.ts", oneLine: "Keep the new renderer."})
	bad := read(f.file("src/bad.ts", "legacy"), "")
	bad.Output.Interrupted = true
	const body = "Exit code: 1\nThis is file content."
	good := read(f.file("src/good.ts", body), body)
	out := f.send(f.event(contract.PostToolBatch, bad, good))
	mustHave(t, out, "Keep the new renderer.")
	if strings.Contains(out, "Keep the legacy adapter.") {
		t.Fatal(out)
	}
}

func TestIncompleteFileToolLeavesInvestigatingRulePending(t *testing.T) {
	f := newFixture(t)
	f.entry(spec{id: "mx_waitabc", kind: "rule", scope: "src/**", oneLine: "Use the shared logger.", when: []string{"anti:console.log("}})
	p := f.file("src/a.ts", "console.log(1)")
	mustBeEmpty(t, f.send(f.event(contract.PostToolBatch, read(p, "console.log(1)"))))
	cancelled := edit(p, "logger.info(1)")
	cancelled.Output.Interrupted = true
	mustBeEmpty(t, f.send(f.event(contract.PostToolBatch, cancelled)))
	mustHave(t, f.send(f.event(contract.PostToolBatch, edit(p, "logger.info(1)"))), "shared logger")
}

func TestIncompleteFileToolCannotMaskIndependentDiff(t *testing.T) {
	f := newFixture(t)
	f.file("src/a.ts", "changed")
	call := contract.Tool{Name: contract.ToolOther, RawName: "MultiEdit",
		RawInput: []byte(`{"file_path":"src/a.ts","edits":[{"old_string":"a","new_string":"b"}]}`)}
	if got := views(f.event(contract.PreTool, call), nil); len(got) != 1 || got[0].added != "b\n" {
		t.Fatalf("missing pre-tool edit: %+v", got)
	}
	call.Output = &contract.ToolOutput{OK: false}
	ev := f.event(contract.PostToolFailure, call)
	have := views(ev, nil)
	if len(have) != 0 {
		t.Fatalf("failed edit entered delivery: %+v", have)
	}
	env := f.env()
	env.shellChanges = ChangedLines{"src/a.ts": {{From: 1, To: 1}}}
	if diff := shellDiffViews(ev, env, have); len(diff) != 1 || diff[0].rel != "src/a.ts" || !completedTouch(diff[0]) {
		t.Fatalf("lost the independent worktree change: %+v", diff)
	}
}
