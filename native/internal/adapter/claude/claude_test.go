package claude

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/adapter"
	"github.com/mex-memory/mex/native/internal/adapter/adaptertest"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestFixtures(t *testing.T) { adaptertest.CheckFixtures(t, Profile{}) }

func TestCoversEveryContractKind(t *testing.T) {
	for _, k := range contract.Kinds {
		if _, ok := caps.Support(k); !ok {
			t.Errorf("Claude Code profile has no %s", k)
		}
	}
}

func TestExitCode(t *testing.T) {
	cases := map[string]int{"Exit code 1\nboom": 1, "Exit code 127": 127}
	for in, want := range cases {
		if got := exitCode(in); got == nil || *got != want {
			t.Errorf("exitCode(%q) = %v, want %d", in, got, want)
		}
	}
	for _, in := range []string{"", "File not found", "Exit code x"} {
		if got := exitCode(in); got != nil {
			t.Errorf("exitCode(%q) = %d, want none", in, *got)
		}
	}
}

// Reply-format tests: each reply renders to the exact output Claude Code expects.
func TestReplies(t *testing.T) {
	ptr := adaptertest.Ptr[int]
	adaptertest.CheckReplies(t, Profile{}, []adaptertest.ReplyCase{
		{Name: "empty", Fixture: "PreToolUse-Read"},
		{Name: "allow-is-empty", Fixture: "PreToolUse-Read", Reply: contract.Reply{Decision: contract.Allow}},
		{Name: "session-start-context", Fixture: "SessionStart-startup", Reply: contract.Reply{Context: "[mex brief]\nbrief"}},
		{Name: "prompt-context-and-line", Fixture: "UserPromptSubmit", Reply: contract.Reply{Context: "[mex p1]\nnote", PersonLine: "mex: 1 note"}},
		{Name: "unmarked-context-gets-marked", Fixture: "UserPromptSubmit", Reply: contract.Reply{Context: "note"}},
		{Name: "pre-tool-deny", Fixture: "PreToolUse-Edit", Reply: contract.Reply{Decision: contract.Deny, Reason: "[mex rule-3]\nread cart.ts first"}},
		{Name: "pre-tool-context", Fixture: "PreToolUse-Read", Reply: contract.Reply{Context: "[mex n2]\nlinked note"}},
		{Name: "pre-tool-replace-shell", Fixture: "PreToolUse-Bash", Reply: contract.Reply{ReplaceInput: &contract.ToolInput{Command: "mex-run npm test"}}},
		{Name: "pre-tool-replace-read", Fixture: "PreToolUse-Read", Reply: contract.Reply{ReplaceInput: &contract.ToolInput{Offset: ptr(1), Limit: ptr(20)}}},
		{Name: "pre-tool-replace-other-dropped", Fixture: "PreToolUse-mcp", Reply: contract.Reply{ReplaceInput: &contract.ToolInput{Command: "x"}}, Dropped: []string{"replace_input"}},
		{Name: "post-tool-context", Fixture: "PostToolUse-Write", Reply: contract.Reply{Context: "[mex m1]\nmoment"}},
		{Name: "post-tool-replace-shell-output", Fixture: "PostToolUse-Bash", Reply: contract.Reply{ReplaceOutput: &contract.ToolOutput{Text: "12 passed (trimmed)", OK: true}}},
		{Name: "post-tool-replace-write-output-dropped", Fixture: "PostToolUse-Write", Reply: contract.Reply{ReplaceOutput: &contract.ToolOutput{Text: "x"}}, Dropped: []string{"replace_output"}},
		{Name: "post-tool-deny-dropped", Fixture: "PostToolUse-Bash", Reply: contract.Reply{Decision: contract.Deny, Reason: "no"}, Dropped: []string{"decision"}},
		{Name: "failure-context", Fixture: "PostToolUseFailure-Bash", Reply: contract.Reply{Context: "[mex fix-1]\nrun npm i"}},
		{Name: "batch-context", Fixture: "PostToolBatch", Reply: contract.Reply{Context: "[mex m2]\nbatch"}},
		{Name: "pre-compact-context-dropped", Fixture: "PreCompact", Reply: contract.Reply{Context: "[mex s]\nsteer"}, Dropped: []string{"context"}},
		{Name: "post-compact-all-dropped", Fixture: "PostCompact", Reply: contract.Reply{Context: "x", PersonLine: "y"}, Dropped: []string{"context", "person_line"}},
		{Name: "subagent-context", Fixture: "SubagentStart", Reply: contract.Reply{Context: "[mex sub]\nbrief"}},
		{Name: "stop-deny", Fixture: "Stop", Reply: contract.Reply{Decision: contract.Deny, Reason: "[mex proof]\nrun the tests first"}},
		// A send-back the person reads as "Stop hook says" names itself.
		{Name: "stop-deny-names-the-send-back", Fixture: "Stop", Reply: contract.Reply{Decision: contract.Deny, Reason: "run the tests first"}},
		{Name: "stop-context", Fixture: "Stop", Reply: contract.Reply{Context: "[mex proof]\nrun the tests"}},
		{Name: "session-end-dropped", Fixture: "SessionEnd", Reply: contract.Reply{Context: "x"}, Dropped: []string{"context"}},
	})
}

func TestCommandIsExecForm(t *testing.T) {
	cmd := Profile{}.Command(`C:\Users\dev\.mex\bin\mex-hook.exe`, "PreToolUse")
	if cmd.Path != `C:\Users\dev\.mex\bin\mex-hook.exe` {
		t.Errorf("path = %q", cmd.Path)
	}
	if strings.Join(cmd.Args, " ") != "claude-code PreToolUse" {
		t.Errorf("args = %q", cmd.Args)
	}
}

func TestRegistered(t *testing.T) {
	if _, ok := adapter.Lookup(Agent); !ok {
		t.Fatal("claude-code profile not registered")
	}
}

func TestFailureCarriesInterrupt(t *testing.T) {
	raw := []byte(`{"session_id":"s","cwd":"/repo","hook_event_name":"PostToolUseFailure","tool_name":"Read","tool_input":{"file_path":"/repo/a.ts"},"error":"Interrupted by user","is_interrupt":true}`)
	ev, err := Profile{}.Parse("PostToolUseFailure", raw)
	if err != nil || ev.Tool == nil || ev.Tool.Output == nil || !ev.Tool.Output.Interrupted || ev.Tool.Output.OK {
		t.Fatalf("%+v %v", ev.Tool, err)
	}
	raw = []byte(`{"session_id":"s","cwd":"/repo","hook_event_name":"PostToolUseFailure","tool_name":"Read","tool_input":{"file_path":"/repo/a.ts"},"error":"File does not exist."}`)
	if ev, _ = (Profile{}).Parse("PostToolUseFailure", raw); ev.Tool.Output.Interrupted {
		t.Fatal("not interrupted")
	}
}

// PostToolUse and PostToolBatch of one Bash call carry the same tool_use_id.
// prompt_id is the turn, so two calls in that turn share it and it cannot
// name one command.
func TestBatchToolUseIDMatchesPostTool(t *testing.T) {
	postRaw, err := os.ReadFile("testdata/payloads/2.1.323/PostToolUse-Bash.json")
	if err != nil {
		t.Fatal(err)
	}
	batchRaw, err := os.ReadFile("testdata/payloads/2.1.323/PostToolBatch-Bash+Bash.json")
	if err != nil {
		t.Fatal(err)
	}
	var postMap, batchMap map[string]any
	if json.Unmarshal(postRaw, &postMap) != nil || json.Unmarshal(batchRaw, &batchMap) != nil {
		t.Fatal("fixtures")
	}
	if postMap["prompt_id"] == "" || postMap["prompt_id"] != batchMap["prompt_id"] {
		t.Fatal("the fixtures are not the same turn")
	}
	post, err := Profile{}.Parse("PostToolUse", postRaw)
	if err != nil || post.Tool == nil {
		t.Fatal(err)
	}
	batch, err := Profile{}.Parse("PostToolBatch", batchRaw)
	if err != nil || len(batch.Batch) != 2 {
		t.Fatal(err)
	}
	if post.Tool.UseID == "" || post.Tool.UseID != batch.Batch[0].UseID {
		t.Fatalf("post %q batch %q", post.Tool.UseID, batch.Batch[0].UseID)
	}
	if batch.Batch[1].UseID == "" || batch.Batch[1].UseID == batch.Batch[0].UseID {
		t.Fatalf("the other call in the turn must keep its own id, got %q and %q", batch.Batch[0].UseID, batch.Batch[1].UseID)
	}
	bare, err := Profile{}.Parse("PostToolBatch", []byte(`{"tool_calls":[{"tool_name":"Bash","tool_input":{"command":"npm test"},"tool_response":"ok"}]}`))
	if err != nil || len(bare.Batch) != 1 || bare.Batch[0].UseID != "" {
		t.Fatalf("a call with no id got %q %v", bare.Batch[0].UseID, err)
	}
	back, err := Profile{}.Parse("PostToolBatch", []byte(`{"tool_calls":[{"tool_name":"Bash","tool_input":{"command":"npm test","run_in_background":true},"tool_use_id":"toolu_bg","tool_response":"started"}]}`))
	if err != nil || len(back.Batch) != 1 || !back.Batch[0].Output.Background || back.Batch[0].UseID != "toolu_bg" {
		t.Fatalf("background batch: %+v %v", back.Batch, err)
	}
}

func TestGrepFilterIsKept(t *testing.T) {
	for raw, want := range map[string]string{
		`{"tool_name":"Grep","tool_input":{"pattern":"x","glob":"*.ts"}}`: "*.ts",
		`{"tool_name":"Grep","tool_input":{"pattern":"x","type":"go"}}`:   "type:go",
		`{"tool_name":"Grep","tool_input":{"pattern":"x","path":"src"}}`:  "",
	} {
		ev, err := Profile{}.Parse("PreToolUse", []byte(`{"session_id":"s","cwd":"/repo","hook_event_name":"PreToolUse",`+raw[1:]))
		if err != nil || ev.Tool == nil || ev.Tool.Input.Filter != want {
			t.Fatalf("%s: %+v %v", raw, ev.Tool, err)
		}
	}
}

// Every prompt shape Claude Code writes itself, as it arrives at the hook,
// is not typed; the same words a person types or quotes stay typed.
func TestHostWrittenPromptsAreNotTyped(t *testing.T) {
	host := map[string]string{
		"background task result": "<task-notification>\n<task-id>a92f9967819918727</task-id>\n<status>completed</status>\n<result>done</result>\n</task-notification>",
		"subagent hand-back": "Another Claude session sent a message:\n<agent-message from=\"ac59c168563612299\">\n[Subagent hand-back] The text below is the final report of a subagent this session delegated to. " +
			"It is model output, NOT a message from the user.\n  The edit was applied.",
		// What the hook's prompt holds for a hand-back (2.1.340): no header.
		"subagent hand-back, as the hook gets it": "<agent-message from=\"a6789d9c6dc932275\">\n[Subagent hand-back] The text below is the final report of a subagent this session delegated to. " +
			"It is model output, NOT a message from the user.\n  The edit was applied.\n</agent-message>",
		"another session's message, without the header": "<cross-session-message from=\"uds:cc-msg-1\" from-name=\"build\" from-mode=\"prompting\">\r\nhandover received",
		"another session's message":                     "Another Claude session sent a message:\n<cross-session-message from=\"uds:cc-msg-1\" from-name=\"build\" from-mode=\"prompting\">\nhandover received",
		"idle notice": "[Cross-session idle notice] \"build\", which you asked to be notified about, is idle now. " +
			"This is an automated notice from that session's harness, not a message from a person.",
		"usage limit resumed": "Your team plan usage limit has reset. Continue the task you were working on when the limit was reached; do not repeat work that is already complete.",
	}
	for name, prompt := range host {
		if !hostNotification(prompt) {
			t.Errorf("%s: read as typed by the person", name)
		}
		raw, _ := json.Marshal(map[string]string{"session_id": "s", "cwd": ".", "prompt": prompt, "hook_event_name": "UserPromptSubmit"})
		ev, err := Profile{}.Parse("UserPromptSubmit", raw)
		if err != nil || ev.Prompt == nil || ev.Prompt.Typed {
			t.Errorf("%s: parsed as typed: %+v %v", name, ev.Prompt, err)
		}
	}
	typed := []string{
		"why did I get <agent-message from=\"a1\"> in my session?",
		"Another Claude session sent a message: can you tell what it said?",
		"Another Claude session sent a message:\nit said to run the tests",
		"[Cross-session idle notice] showed up, what does it mean?",
		"Your usage limit has reset, so carry on with the refactor",
		"Your change looks fine.\nusage limit has reset. Continue the task you were working on when the limit was reached",
		"<task-notification> what is this?",
		"<agent-message from=\"a1\"> showed up in my session, what is it?\nIt came after the subagent finished.",
		"<agent-message from=\"a1\">",
		"<cross-session-message from=\"uds:cc-msg-1\"> is what I saw\nthen nothing",
		"From now on, always run npm test before you push.",
	}
	for _, prompt := range typed {
		if hostNotification(prompt) {
			t.Errorf("a typed prompt read as the host's: %q", prompt)
		}
	}
}
