package pipe

import "testing"

func TestOnlyDirectToolEventsCanConsumeInputEarly(t *testing.T) {
	get := func(string) string { return "" }
	for _, agent := range []string{"claude-code", "codex"} {
		args := []string{agent, "PreToolUse"}
		if !eligible(args, get) {
			t.Fatalf("not recognized: %q", args)
		}
		for _, key := range []string{"MEX_OFF", "MEX_BACKGROUND"} {
			if eligible(args, func(k string) string {
				if key == k {
					return "1"
				}
				return ""
			}) {
				t.Fatalf("early input with %s", key)
			}
		}
	}
	for _, args := range [][]string{nil, {"--version"}, {"run", "PreToolUse"}, {"other", "PreToolUse"}, {"codex", "Stop"}, {"claude-code", "PreToolUse", "--mex-managed"}, {"codex", "PreToolUse", "--delivery-trace"}} {
		if eligible(args, get) {
			t.Errorf("early input for %q", args)
		}
	}
}
