package hook

import (
	"strings"
	"testing"
)

// A test run the agent moves to the background has started when its
// PostToolUse arrives, and Claude Code hands its result back to the agent
// when it ends. A real session edited a file, ran its package's tests in the
// background, and was sent back at Stop to run them. That run counts now,
// whoever started it. A run cut short does not, nor one started before the
// last edit.
func TestStopTakesATestRunMovedToTheBackground(t *testing.T) {
	const sub = "a92f9967819918727"
	background := func(command string) map[string]any {
		return map[string]any{"tool_name": "Bash", "duration_ms": 1000,
			"tool_input":    map[string]any{"command": command, "run_in_background": true},
			"tool_response": map[string]any{"stdout": "", "stderr": "", "interrupted": false, "backgroundTaskId": "b2cf1p0h5"}}
	}
	for _, c := range []struct {
		name     string
		steps    []string
		sendBack bool
	}{
		{"main agent, after the edit", []string{"edit", "background"}, false},
		{"subagent, after the edit", []string{"edit", "subagent background"}, false},
		{"after a subagent's edit", []string{"subagent edit", "background"}, false},
		{"started before the last edit", []string{"background", "edit"}, true},
		{"cut short", []string{"edit", "interrupted"}, true},
		{"another command in the background", []string{"edit", "other background"}, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, env, root := subagentRepo(t, "claude-code")
			const session = "bg-run"
			for _, step := range c.steps {
				switch step {
				case "edit":
					subagentEdit(t, env, "claude-code", session, root, "")
				case "subagent edit":
					subagentEdit(t, env, "claude-code", session, root, sub)
				case "background":
					personHook(t, env, "claude-code", "PostToolUse", session, root, background(stopProofCommand))
				case "other background":
					personHook(t, env, "claude-code", "PostToolUse", session, root, background("npm run build"))
				case "subagent background":
					payload := background(stopProofCommand)
					payload["agent_id"], payload["agent_type"] = sub, "general-purpose"
					personHook(t, env, "claude-code", "PostToolUse", session, root, payload)
				case "interrupted":
					personHook(t, env, "claude-code", "PostToolUseFailure", session, root, map[string]any{"tool_name": "Bash",
						"tool_input": map[string]any{"command": stopProofCommand}, "error": "Interrupted by user", "is_interrupt": true})
				}
			}
			line, out := personHook(t, env, "claude-code", "Stop", session, root, nil)
			if got := strings.Contains(out, "sending you back once"); got != c.sendBack {
				t.Fatalf("send-back %v, want %v: %q %s", got, c.sendBack, line, out)
			}
			if c.sendBack && !strings.Contains(out, stopProofCommand) {
				t.Fatalf("the send-back does not name the command: %s", out)
			}
		})
	}
}
