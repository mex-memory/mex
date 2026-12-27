package devin

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/adapter"
	"github.com/mex-memory/mex/native/internal/adapter/adaptertest"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestFixtures(t *testing.T) { adaptertest.CheckFixtures(t, Profile{}) }

func TestRegistered(t *testing.T) {
	if _, ok := adapter.Lookup(Agent); !ok {
		t.Fatal("profile not registered")
	}
	if caps.FailureBlocks {
		t.Fatal("a failing MEX hook must not block this agent")
	}
}

func TestPostCompactionIsPostCompact(t *testing.T) {
	ev := adaptertest.ParseFixture(t, Profile{}, "PostCompaction")
	if ev.Kind != contract.PostCompact || ev.Agent != Agent {
		t.Fatalf("got %+v", ev)
	}
}

func TestReplies(t *testing.T) {
	adaptertest.CheckReplies(t, Profile{}, []adaptertest.ReplyCase{
		{Name: "empty", Fixture: "PreToolUse-Bash"},
		{Name: "session-start-context", Fixture: "SessionStart", Reply: contract.Reply{Context: "[mex brief]\nbrief", PersonLine: "mex: ready"}, Dropped: []string{"person_line"}},
		{Name: "prompt-context", Fixture: "UserPromptSubmit", Reply: contract.Reply{Context: "[mex p1]\nnote"}},
		{Name: "prompt-consume-dropped", Fixture: "UserPromptSubmit", Reply: contract.Reply{ConsumePrompt: true}, Dropped: []string{"consume_prompt"}},
		{Name: "pre-tool-deny", Fixture: "PreToolUse-Edit", Reply: contract.Reply{Decision: contract.Deny, Reason: "[mex rule-3]\nread cart.ts first"}},
		{Name: "pre-tool-replace-input-dropped", Fixture: "PreToolUse-Bash", Reply: contract.Reply{ReplaceInput: &contract.ToolInput{Command: "x"}}, Dropped: []string{"replace_input"}},
		{Name: "post-tool-context", Fixture: "PostToolUse-Bash", Reply: contract.Reply{Context: "[mex m1]\nrecipe"}},
		{Name: "post-tool-replace-output-dropped", Fixture: "PostToolUse-Bash", Reply: contract.Reply{ReplaceOutput: &contract.ToolOutput{Text: "x"}}, Dropped: []string{"replace_output"}},
		{Name: "post-compaction-context-dropped", Fixture: "PostCompaction", Reply: contract.Reply{Context: "x"}, Dropped: []string{"context"}},
		{Name: "stop-deny", Fixture: "Stop", Reply: contract.Reply{Decision: contract.Deny, Reason: "[mex proof]\nrun the tests first"}},
	})
}

// TestStopSendBackStaysABlock proves a Stop denial is a decision block, and
// that the Claude Code Stop shape does not leak in with it. Other replies
// still render through Claude Code.
func TestStopSendBackStaysABlock(t *testing.T) {
	ev := adaptertest.ParseFixture(t, Profile{}, "Stop")
	out, dropped := Profile{}.Render(ev, contract.Reply{
		Decision:   contract.Deny,
		Reason:     "[mex proof]\nrun the tests first",
		Context:    "[mex extra]\nnot for Devin",
		PersonLine: "mex: run the tests",
	})
	if strings.Join(dropped, ",") != "context,person_line" {
		t.Fatalf("dropped %v", dropped)
	}
	const want = "{\"decision\":\"block\",\"reason\":\"[mex proof]\\nrun the tests first\"}\n"
	if string(out) != want {
		t.Fatalf("got %s", out)
	}
	for _, absent := range []string{"additionalContext", "hookSpecificOutput", "systemMessage", "not for Devin", "mex: run the tests"} {
		if strings.Contains(string(out), absent) {
			t.Fatalf("Stop send-back contains %q: %s", absent, out)
		}
	}

	// A denial with no reason is still a block, not an empty reply and not
	// Claude Code's additionalContext.
	bare, bareDropped := Profile{}.Render(ev, contract.Reply{Decision: contract.Deny})
	if len(bareDropped) != 0 || string(bare) != "{\"decision\":\"block\"}\n" {
		t.Fatalf("bare denial: dropped %v out %s", bareDropped, bare)
	}
	if strings.Contains(string(bare), "additionalContext") || strings.Contains(string(bare), "hookSpecificOutput") {
		t.Fatalf("bare denial used Claude's Stop shape: %s", bare)
	}

	// Context alone is not a send-back, and it must not become additionalContext.
	onlyContext, contextDropped := Profile{}.Render(ev, contract.Reply{Context: "[mex proof]\nrun the tests"})
	if string(onlyContext) != "{}\n" || strings.Join(contextDropped, ",") != "context" {
		t.Fatalf("context-only Stop: dropped %v out %s", contextDropped, onlyContext)
	}
	if strings.Contains(string(onlyContext), "additionalContext") || strings.Contains(string(onlyContext), "decision") {
		t.Fatalf("context-only Stop was sent back: %s", onlyContext)
	}

	prompt := adaptertest.ParseFixture(t, Profile{}, "UserPromptSubmit")
	promptOut, promptDropped := Profile{}.Render(prompt, contract.Reply{Context: "[mex p1]\nnote"})
	if len(promptDropped) != 0 || strings.Contains(string(promptOut), `"decision"`) || !strings.Contains(string(promptOut), "additionalContext") || !strings.Contains(string(promptOut), `[mex p1]\nnote`) {
		t.Fatalf("prompt reply changed: dropped %v out %s", promptDropped, promptOut)
	}
	pre := adaptertest.ParseFixture(t, Profile{}, "PreToolUse-Edit")
	preOut, preDropped := Profile{}.Render(pre, contract.Reply{Decision: contract.Deny, Reason: "[mex rule-3]\nread cart.ts first"})
	if len(preDropped) != 0 || strings.Contains(string(preOut), `"decision"`) || !strings.Contains(string(preOut), `"permissionDecision":"deny"`) {
		t.Fatalf("pre-tool deny changed: dropped %v out %s", preDropped, preOut)
	}
}
