package codex

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/adapter"
	"github.com/mex-memory/mex/native/internal/adapter/adaptertest"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestFixtures(t *testing.T) { adaptertest.CheckFixtures(t, Profile{}) }

func TestCoversContractKinds(t *testing.T) {
	// Codex has no batch event; everything else is covered.
	for _, k := range contract.Kinds {
		if _, ok := caps.Support(k); !ok && k != contract.PostToolBatch {
			t.Errorf("Codex profile has no %s", k)
		}
	}
}

func TestFailedCommandIsAFailure(t *testing.T) {
	ev := adaptertest.ParseFixture(t, Profile{}, "PostToolUse-Bash-failed")
	if ev.Kind != contract.PostToolFailure || ev.Tool.Output.OK || *ev.Tool.Output.ExitCode != 1 {
		t.Fatalf("got %+v", ev.Tool.Output)
	}
	if strings.HasPrefix(ev.Tool.Output.Text, "Exit code") {
		t.Errorf("header not stripped: %q", ev.Tool.Output.Text)
	}
}

func TestRecordedPatchIsParsed(t *testing.T) {
	ev := adaptertest.ParseFixture(t, Profile{}, "PostToolUse-apply_patch-recorded")
	if ev.Tool.Name != contract.ToolPatch || len(ev.Tool.Input.Files) != 1 {
		t.Fatalf("got %+v", ev.Tool)
	}
	if !strings.HasSuffix(strings.ReplaceAll(ev.Tool.Input.Files[0].Path, `\`, "/"), "math.js") {
		t.Errorf("path = %q", ev.Tool.Input.Files[0].Path)
	}
	if !ev.Tool.Output.OK || *ev.Tool.Output.ExitCode != 0 {
		t.Errorf("output = %+v", ev.Tool.Output)
	}
}

func TestReplies(t *testing.T) {
	adaptertest.CheckReplies(t, Profile{}, []adaptertest.ReplyCase{
		{Name: "empty", Fixture: "PreToolUse-Bash"},
		{Name: "session-start-context", Fixture: "SessionStart-recorded", Reply: contract.Reply{Context: "[mex brief]\nbrief", PersonLine: "mex: ready"}},
		{Name: "prompt-context", Fixture: "UserPromptSubmit-recorded", Reply: contract.Reply{Context: "[mex p1]\nnote"}},
		{Name: "unmarked-context-gets-marked", Fixture: "UserPromptSubmit-recorded", Reply: contract.Reply{Context: "note"}},
		{Name: "pre-tool-deny", Fixture: "PreToolUse-apply_patch", Reply: contract.Reply{Decision: contract.Deny, Reason: "[mex rule-3]\nread cart.ts first"}},
		{Name: "pre-tool-context", Fixture: "PreToolUse-Bash", Reply: contract.Reply{Context: "[mex n2]\nlinked note"}},
		{Name: "pre-tool-replace-input-dropped", Fixture: "PreToolUse-Bash", Reply: contract.Reply{ReplaceInput: &contract.ToolInput{Command: "x"}}, Dropped: []string{"replace_input"}},
		{Name: "pre-tool-person-line-dropped", Fixture: "PreToolUse-Bash", Reply: contract.Reply{PersonLine: "x"}, Dropped: []string{"person_line"}},
		{Name: "post-tool-context", Fixture: "PostToolUse-Bash-recorded", Reply: contract.Reply{Context: "[mex m1]\nmoment"}},
		{Name: "post-tool-replace-output", Fixture: "PostToolUse-Bash-recorded", Reply: contract.Reply{ReplaceOutput: &contract.ToolOutput{Text: "3 lines (trimmed)", OK: true}}},
		{Name: "failure-context", Fixture: "PostToolUse-Bash-failed", Reply: contract.Reply{Context: "[mex fix-1]\nrun npm i"}},
		{Name: "failure-replace-output-dropped", Fixture: "PostToolUse-Bash-failed", Reply: contract.Reply{ReplaceOutput: &contract.ToolOutput{Text: "x"}}, Dropped: []string{"replace_output"}},
		{Name: "pre-compact-context-dropped", Fixture: "PreCompact", Reply: contract.Reply{Context: "x"}, Dropped: []string{"context"}},
		{Name: "subagent-context", Fixture: "SubagentStart", Reply: contract.Reply{Context: "[mex sub]\nbrief"}},
		{Name: "stop-deny", Fixture: "Stop-recorded", Reply: contract.Reply{Decision: contract.Deny, Reason: "[mex proof]\nrun the tests first"}},
		{Name: "stop-context-dropped", Fixture: "Stop-recorded", Reply: contract.Reply{Context: "x"}, Dropped: []string{"context"}},
		{Name: "session-end-dropped", Fixture: "SessionEnd", Reply: contract.Reply{Context: "x"}, Dropped: []string{"context"}},
	})
}

func TestCommandExecutionIsAShell(t *testing.T) {
	raw := []byte(`{"session_id":"s","cwd":"/repo","hook_event_name":"PreToolUse","tool_name":"command_execution","tool_input":{"command":"Get-Content core/order.js"}}`)
	ev, err := Profile{}.Parse("PreToolUse", raw)
	if err != nil {
		t.Fatal(err)
	}
	if ev.Tool == nil || ev.Tool.Name != contract.ToolShell || ev.Tool.Input.Command != "Get-Content core/order.js" {
		t.Fatalf("got %+v", ev.Tool)
	}
}

func TestCommand(t *testing.T) {
	cmd := Profile{}.Command("/home/dev/.mex/bin/mex-hook", "Stop")
	if cmd.Path != "/home/dev/.mex/bin/mex-hook" || strings.Join(cmd.Args, " ") != "codex Stop" {
		t.Errorf("got %+v", cmd)
	}
}

func TestRegistered(t *testing.T) {
	if _, ok := adapter.Lookup(Agent); !ok {
		t.Fatal("codex profile not registered")
	}
}

// The app's hidden suggestions thread, from its real payloads: no rollout and
// approvals skipped. Every event of it is skipped; a person's thread is not,
// whatever its permission mode.
func TestHiddenSuggestionsThreadIsSkipped(t *testing.T) {
	const prompt = "# Overview\n\nGenerate 0 to 3 hyperpersonalized suggestions for what this user can do with Codex in this local project: …"
	hidden := map[string]string{
		"SessionStart":     `{"session_id":"01a26075-ed67-7000-8000-000000000000","transcript_path":null,"cwd":"C:\\proj","hook_event_name":"SessionStart","model":"gpt-6-luna","permission_mode":"bypassPermissions","source":"startup"}`,
		"UserPromptSubmit": `{"session_id":"01a26075-ed67-7000-8000-000000000000","turn_id":"t1","transcript_path":null,"cwd":"C:\\proj","hook_event_name":"UserPromptSubmit","model":"gpt-6-luna","permission_mode":"bypassPermissions","prompt":` + strings.ReplaceAll(strings.ReplaceAll(`"`+prompt+`"`, "\n", `\n`), "…", `\u2026`) + `}`,
		"PostToolUse":      `{"session_id":"01a26075-ed67-7000-8000-000000000000","turn_id":"t1","transcript_path":null,"cwd":"C:\\proj","hook_event_name":"PostToolUse","permission_mode":"bypassPermissions","tool_name":"Bash","tool_input":{"command":"npm test"},"tool_response":"ok","tool_use_id":"exec-1"}`,
		"Stop":             `{"session_id":"01a26075-ed67-7000-8000-000000000000","turn_id":"t1","transcript_path":null,"cwd":"C:\\proj","hook_event_name":"Stop","permission_mode":"bypassPermissions","stop_hook_active":false}`,
	}
	for event, raw := range hidden {
		if _, err := (Profile{}).Parse(event, []byte(raw)); err != adapter.ErrSkip {
			t.Errorf("%s: err=%v, want skip", event, err)
		}
	}
	person := []string{
		// A person's app thread.
		`{"session_id":"s","transcript_path":"C:\\Users\\u\\.codex\\sessions\\rollout-x-s.jsonl","cwd":"C:\\proj","permission_mode":"default","prompt":"Fix the bug"}`,
		// A person who skips approvals still has a rollout.
		`{"session_id":"s","transcript_path":"C:\\Users\\u\\.codex\\sessions\\rollout-x-s.jsonl","cwd":"C:\\proj","permission_mode":"bypassPermissions","prompt":"Fix the bug"}`,
		// A host that sends no transcript and no mode.
		`{"session_id":"s","cwd":"C:\\proj","prompt":"Fix the bug"}`,
	}
	for _, raw := range person {
		ev, err := (Profile{}).Parse("UserPromptSubmit", []byte(raw))
		if err != nil || !ev.Prompt.Typed {
			t.Errorf("%s: err=%v typed=%v", raw, err, ev.Prompt != nil && ev.Prompt.Typed)
		}
	}
	// The prompt alone, should the thread ever get a rollout, is the host's,
	// unless the person only quotes it.
	ev, _ := (Profile{}).Parse("UserPromptSubmit", []byte(`{"session_id":"s","transcript_path":"C:\\r-s.jsonl","permission_mode":"default","prompt":`+strings.ReplaceAll(`"`+prompt[:60]+`"`, "\n", `\n`)+`}`))
	if ev.Prompt.Typed {
		t.Error("suggestions prompt taken as typed")
	}
	ev, _ = (Profile{}).Parse("UserPromptSubmit", []byte(`{"session_id":"s","transcript_path":"C:\\r-s.jsonl","permission_mode":"default","prompt":"Why does it say # Overview\n\nGenerate 0 to 3 hyperpersonalized suggestions?"}`))
	if !ev.Prompt.Typed {
		t.Error("a person quoting the prompt is not typed")
	}
}
