package hook

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/crossing"
	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

const datesEntry = `---
mex:
  id: mx_dates1
  kind: rule
  scope:
    - "apps/api/**"
  source:
    type: person
    ref: typed note
    quote: "Dates stay on date-fns."
  evidence: person
  one_line: "Dates stay on date-fns."
  when:
    - type: anti
      match: literal
      pattern: "from 'moment'"
  checks:
    - kind: pattern
      role: complete
      target: {scope: "apps/api/dates.ts", pattern: "from 'moment'", match: literal, expect: at-most}
      saw: {count: 0}
      files: {}
  status: active
  created: 2026-11-03
---
Dates stay on date-fns.
`

func gitQuiet(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "user.name=Dev", "-c", "user.email=dev@example.com", "-c", "core.autocrlf=false"}, args...)...)
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func hookSend(t *testing.T, env Env, agent, event string, payload map[string]any) string {
	t.Helper()
	body, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	_, out := run(t, []string{agent, event}, bytes.NewReader(body), env)
	return out
}

// A shell write the speed bump stopped, sent through the real hook payload,
// is one person line at Stop and keeps the rule until the edit is committed.
func TestShellCrossThroughTheHook(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	write(t, filepath.Join(root, ".mex", "learned", "mx_dates1.md"), datesEntry)
	past := time.Now().Add(-5 * time.Second)
	if err := os.Chtimes(filepath.Join(root, ".mex", "learned", "mx_dates1.md"), past, past); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(root, "apps", "api", "dates.ts"), "export {}\n")
	hooks, err := localrecord.OpenHooksUnhurried(localrecord.Location{Directory: h.mex, Hooks: filepath.Join(h.mex, "hooks.db")})
	if err != nil {
		t.Fatal(err)
	}
	if err := hooks.PutVerdicts(projectID, root, []localrecord.Verdict{{
		EntryID: "mx_dates1", Verdict: "held", InputsHash: "x", CheckedAt: "2026-11-14T00:00:00Z",
	}}); err != nil {
		t.Fatal(err)
	}

	claudeCmd := "cat > apps/api/dates.ts <<'EOF'\nimport m from 'moment'\nexport {}\nEOF\n"
	claude := map[string]any{
		"session_id": "s-claude", "cwd": root, "hook_event_name": "PreToolUse", "tool_name": "Bash",
		"tool_input": map[string]any{"command": claudeCmd},
	}
	out := hookSend(t, env, "claude-code", "PreToolUse", claude)
	if !strings.Contains(out, "deny") || !strings.Contains(out, "Dates stay on date-fns.") {
		t.Fatalf("claude heredoc not stopped: %s", out)
	}
	out = hookSend(t, env, "claude-code", "PreToolUse", claude)
	if strings.Contains(out, `"deny"`) {
		t.Fatalf("claude heredoc stopped twice: %s", out)
	}
	write(t, filepath.Join(root, "apps", "api", "dates.ts"), "import m from 'moment'\nexport {}\n")
	if !crossing.Open(h.mex, root).Keeps("mx_dates1") {
		t.Fatal("the hook did not record the heredoc crossing")
	}
	if err := hooks.AppendJournal(localrecord.Session{SessionID: "s-claude", Agent: "claude-code", ProjectID: projectID, Checkout: root}, time.Now().UTC().Format(time.RFC3339Nano), []localrecord.JournalRow{{Kind: "edit", Text: "apps/api/dates.ts"}}); err != nil {
		t.Fatal(err)
	}
	stop := hookSend(t, env, "claude-code", "Stop", map[string]any{
		"session_id": "s-claude", "cwd": root, "hook_event_name": "Stop",
	})
	if !strings.Contains(stop, `"systemMessage"`) || !strings.Contains(stop, `\"Dates stay on date-fns\" in apps/api/dates.ts`) || !strings.Contains(stop, "went ahead") || strings.Contains(stop, `"decision":"block"`) {
		t.Fatalf("claude stop: %s", stop)
	}

	// The file is already the violating text. Put the clean bytes back so the
	// Codex cross is noted from those, then written again.
	write(t, filepath.Join(root, "apps", "api", "dates.ts"), "export {}\n")
	ps := "Set-Content -Path apps/api/dates.ts -Value \"import m from 'moment'\""
	codex := map[string]any{
		"session_id": "s-codex", "cwd": root, "hook_event_name": "PreToolUse", "tool_name": "command_execution",
		"tool_input": map[string]any{"command": ps},
	}
	out = hookSend(t, env, "codex", "PreToolUse", codex)
	if !strings.Contains(out, "deny") || !strings.Contains(out, "Dates stay on date-fns.") {
		t.Fatalf("codex Set-Content not stopped: %s", out)
	}
	out = hookSend(t, env, "codex", "PreToolUse", codex)
	if strings.Contains(strings.ToLower(out), "deny") && strings.Contains(out, "Dates stay on date-fns.") {
		t.Fatalf("codex Set-Content stopped twice: %s", out)
	}
	write(t, filepath.Join(root, "apps", "api", "dates.ts"), "import m from 'moment'\nexport {}\n")
	if err := hooks.AppendJournal(localrecord.Session{SessionID: "s-codex", Agent: "codex", ProjectID: projectID, Checkout: root}, time.Now().UTC().Format(time.RFC3339Nano), []localrecord.JournalRow{{Kind: "edit", Text: "apps/api/dates.ts"}}); err != nil {
		t.Fatal(err)
	}
	stop = hookSend(t, env, "codex", "Stop", map[string]any{
		"session_id": "s-codex", "cwd": root, "hook_event_name": "Stop",
	})
	if !strings.Contains(stop, `"systemMessage"`) || !strings.Contains(stop, "went ahead") || !strings.Contains(stop, `\"Dates stay on date-fns\" in apps/api/dates.ts`) ||
		strings.Contains(stop, `"decision":"block"`) || strings.Contains(stop, "additionalContext") {
		t.Fatalf("codex stop: %s", stop)
	}
	events, lines, err := localrecord.ReadSessionActivity(filepath.Join(h.mex, "hooks.db"), "codex", "s-codex", root)
	if err != nil || len(events) != 2 || len(lines) != 2 {
		t.Fatalf("codex activity: %v %v %v", events, lines, err)
	}
	for _, l := range lines {
		if l.ShownAt == "" || l.Moment != "stop" {
			t.Fatalf("codex line was not marked shown at stop: %+v", l)
		}
	}
	if err := hooks.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestBlindShellWriteThroughTheHook(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			gitQuiet(t, root, "init")
			write(t, filepath.Join(root, "apps", "api", "dates.ts"), "export {}\n")
			gitQuiet(t, root, "add", "apps/api/dates.ts")
			gitQuiet(t, root, "commit", "-m", "base")
			register(t, h, root, projectID, "on", "")
			write(t, filepath.Join(root, ".mex", "learned", "mx_dates1.md"), datesEntry)
			past := time.Now().Add(-5 * time.Second)
			if err := os.Chtimes(filepath.Join(root, ".mex", "learned", "mx_dates1.md"), past, past); err != nil {
				t.Fatal(err)
			}
			hooks, err := localrecord.OpenHooksUnhurried(localrecord.Location{Directory: h.mex, Hooks: filepath.Join(h.mex, "hooks.db")})
			if err != nil {
				t.Fatal(err)
			}
			defer hooks.Close()
			if err := hooks.PutVerdicts(projectID, root, []localrecord.Verdict{{
				EntryID: "mx_dates1", Verdict: "held", InputsHash: "x", CheckedAt: "2026-11-14T00:00:00Z",
			}}); err != nil {
				t.Fatal(err)
			}
			tool := "Bash"
			if agent == "codex" {
				tool = "command_execution"
			}
			cmd := "node -e \"const fs=require('fs');const p='apps/api/dates.ts';fs.writeFileSync(p, src)\""
			pre := map[string]any{
				"session_id": "s-blind", "cwd": root, "hook_event_name": "PreToolUse", "tool_name": tool,
				"tool_input": map[string]any{"command": cmd},
			}
			if out := hookSend(t, env, agent, "PreToolUse", pre); strings.Contains(out, "deny") {
				t.Fatalf("blind write stopped: %s", out)
			}
			write(t, filepath.Join(root, "apps", "api", "dates.ts"), "import m from 'moment'\nexport {}\n")
			// Claude Code checks a shell command on PostToolBatch. PostToolUse
			// only trims that call's output. Codex checks PostToolUse.
			event := "PostToolUse"
			post := map[string]any{
				"session_id": "s-blind", "cwd": root, "hook_event_name": event, "tool_name": tool,
				"tool_input": map[string]any{"command": cmd}, "tool_response": "ok",
			}
			if agent == "claude-code" {
				event = "PostToolBatch"
				post = map[string]any{
					"session_id": "s-blind", "cwd": root, "hook_event_name": event,
					"tool_calls": []map[string]any{{
						"tool_name": tool, "tool_input": map[string]any{"command": cmd}, "tool_response": "ok",
					}},
				}
			}
			hookSend(t, env, agent, event, post)
			if !crossing.Open(h.mex, root).Keeps("mx_dates1") {
				t.Fatal("the hook did not hold the blind write")
			}
			if err := hooks.AppendJournal(localrecord.Session{SessionID: "s-blind", Agent: agent, ProjectID: projectID, Checkout: root}, time.Now().UTC().Format(time.RFC3339Nano), []localrecord.JournalRow{{Kind: "edit", Text: "apps/api/dates.ts"}}); err != nil {
				t.Fatal(err)
			}
			stop := hookSend(t, env, agent, "Stop", map[string]any{
				"session_id": "s-blind", "cwd": root, "hook_event_name": "Stop",
			})
			if strings.Contains(stop, "crossed a rule") {
				t.Fatalf("a blind write was told as a knowing cross: %s", stop)
			}
		})
	}
}
