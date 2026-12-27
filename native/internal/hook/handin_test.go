package hook

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/check"
	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

// A strong process rule stops a Claude Code or Codex commit once. A host
// whose pre-tool hook cannot deny, or drops that channel, is left alone.
func TestHandInStopsOnceThroughTheHook(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	seedHandInRule(t, h, root)

	claude := func(session, command string) string {
		t.Helper()
		noteSessionEdit(t, h.mex, "claude-code", session)
		_, out := run(t, []string{"claude-code", "PreToolUse"}, bytes.NewReader(claudeBash(t, "PreToolUse", session, root, command, "")), env)
		return out
	}
	first := claude("hand-claude", "git commit -m save")
	r := parseClaude(t, first)
	if r.HookSpecificOutput.PermissionDecision != "deny" || !strings.Contains(r.HookSpecificOutput.PermissionDecisionReason, "changelog") || !strings.Contains(r.HookSpecificOutput.PermissionDecisionReason, "Run the command again") {
		t.Fatalf("claude commit was not stopped: %s", first)
	}
	if strings.Contains(r.HookSpecificOutput.PermissionDecisionReason, "trial") {
		t.Fatalf("confirmed rule labelled a trial: %s", first)
	}
	second := claude("hand-claude", "git commit -m save")
	if strings.Contains(second, `"deny"`) || strings.Contains(second, "changelog") {
		t.Fatalf("claude commit stopped twice: %s", second)
	}
	stopBody, _ := json.Marshal(map[string]any{"session_id": "hand-claude", "cwd": root, "hook_event_name": "Stop"})
	_, stop := run(t, []string{"claude-code", "Stop"}, bytes.NewReader(stopBody), env)
	if strings.Contains(stop, `"deny"`) || strings.Contains(stop, "Run the command again") || strings.Contains(stop, "changelog") {
		t.Fatalf("stop blocked after the rule was shown: %s", stop)
	}

	noteSessionEdit(t, h.mex, "codex", "hand-codex")
	codexBody, _ := json.Marshal(map[string]any{
		"session_id": "hand-codex", "turn_id": "t1", "cwd": root, "hook_event_name": "PreToolUse",
		"permission_mode": "default", "tool_name": "Bash", "tool_use_id": "call_1",
		"tool_input": map[string]any{"command": "bash -lc 'git commit -m save'"},
	})
	_, codexOut := run(t, []string{"codex", "PreToolUse"}, bytes.NewReader(codexBody), env)
	if !strings.Contains(codexOut, `"deny"`) || !strings.Contains(codexOut, "changelog") || !strings.Contains(codexOut, "Run the command again") {
		t.Fatalf("codex wrapped commit was not stopped: %s", codexOut)
	}

	// Kiro cannot deny. Copilot can deny an edit, but its pre-tool context
	// is dropped, so a hand-in stays as it was: no reminder and no stop.
	for _, tc := range []struct {
		agent, event string
		body         []byte
	}{
		{"kiro", "preToolUse", kiroBash(root, "kr-hand")},
		{"copilot", "preToolUse", copilotBash(t, root, "cp-hand")},
	} {
		noteSessionEdit(t, h.mex, tc.agent, sessionOf(tc.body))
		_, out := run(t, []string{tc.agent, tc.event}, bytes.NewReader(tc.body), env)
		if strings.Contains(out, "deny") || strings.Contains(out, "changelog") || strings.Contains(out, "Run the command again") {
			t.Fatalf("%s was stopped: %s", tc.agent, out)
		}
	}
}

// A shell command can be stopped by an edit rule and also be a hand-in.
// The edit stop is what the person sees. The process reminder stays unused
// until the command is not already stopped.
func TestHandInWaitsWhenAnotherRuleAlreadyStoppedTheCommand(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	seedHandInRule(t, h, root)
	layer := "---\nmex:\n  id: mx_layer1\n  kind: rule\n  scope:\n    - \"core/**\"\n  source:\n    type: mined\n    ref: code\n  evidence: mined\n  one_line: \"`core` never imports `api`; keep the dependency one-way.\"\n  checks:\n    - kind: relation\n      role: complete\n      target: {query: imports, from: \"core/**\", to: \"api/**\"}\n      saw: {count: 0}\n      files: {}\n  status: active\n  created: 2026-11-03\n---\n`core` never imports `api`; keep the dependency one-way.\n"
	write(t, filepath.Join(root, ".mex", "learned", "mx_layer1.md"), layer)
	past := time.Now().Add(-5 * time.Second)
	if err := os.Chtimes(filepath.Join(root, ".mex", "learned", "mx_layer1.md"), past, past); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(root, "core", "order.js"), "export {}\n")
	hooks, err := localrecord.OpenHooks(localrecord.Location{Directory: h.mex, Hooks: filepath.Join(h.mex, "hooks.db")})
	if err != nil {
		t.Fatal(err)
	}
	if err := hooks.PutVerdicts(projectID, root, []localrecord.Verdict{{
		EntryID: "mx_layer1", Verdict: "held", InputsHash: "x", CheckedAt: "2026-11-14T00:00:00Z",
	}}); err != nil {
		t.Fatal(err)
	}
	hooks.Close()

	cmd := "cat > core/order.js <<'EOF'\nimport { warn } from '../api/errors.js'\nEOF\ngit commit -m save\n"
	body := func() []byte {
		b, _ := json.Marshal(map[string]any{
			"session_id": "s-both", "cwd": root, "hook_event_name": "PreToolUse", "tool_name": "Bash",
			"tool_input": map[string]any{"command": cmd},
		})
		return b
	}
	noteSessionEdit(t, h.mex, "claude-code", "s-both")
	_, first := run(t, []string{"claude-code", "PreToolUse"}, bytes.NewReader(body()), env)
	r := parseClaude(t, first)
	if r.HookSpecificOutput.PermissionDecision != "deny" || !strings.Contains(r.HookSpecificOutput.PermissionDecisionReason, "never imports") {
		t.Fatalf("the edit rule did not stop the command: %s", first)
	}
	if strings.Contains(first, "changelog") {
		t.Fatalf("the process reminder was mixed into a stop the person sees for another rule: %s", first)
	}
	_, second := run(t, []string{"claude-code", "PreToolUse"}, bytes.NewReader(body()), env)
	again := parseClaude(t, second)
	if again.HookSpecificOutput.PermissionDecision != "deny" || !strings.Contains(again.HookSpecificOutput.PermissionDecisionReason, "changelog") || !strings.Contains(again.HookSpecificOutput.PermissionDecisionReason, "Run the command again") {
		t.Fatalf("the process reminder was used up by the other stop: %s", second)
	}
}

func sessionOf(body []byte) string {
	var fields struct {
		SessionID string `json:"session_id"`
		Session   string `json:"sessionId"`
	}
	_ = json.Unmarshal(body, &fields)
	if fields.SessionID != "" {
		return fields.SessionID
	}
	return fields.Session
}

func noteSessionEdit(t *testing.T, dir, agent, session string) {
	t.Helper()
	write(t, changedPath(dir, contract.Event{Agent: agent, SessionID: session}), `{"lines":{"src/a.ts":[{"from":1,"to":1}]}}`)
}

func kiroBash(root, session string) []byte {
	b, _ := json.Marshal(map[string]any{
		"hook_event_name": "preToolUse", "session_id": session, "cwd": root,
		"tool_name": "execute_bash", "tool_input": map[string]any{"command": "git commit -m save"},
	})
	return b
}

func copilotBash(t *testing.T, root, session string) []byte {
	t.Helper()
	args, err := json.Marshal(map[string]any{"command": "git commit -m save"})
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(map[string]any{
		"sessionId": session, "timestamp": time.Now().UnixMilli(), "cwd": root,
		"toolName": "bash", "toolArgs": string(args),
	})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func seedHandInRule(t *testing.T, h home, root string) {
	t.Helper()
	write(t, filepath.Join(root, "policy.json"), "{\"active\":true}\n")
	write(t, filepath.Join(root, "src", "a.ts"), "export {}\n")
	const id = "mx_review1"
	entry := `---
mex:
  id: mx_review1
  kind: rule
  scope:
    - "**"
  source:
    type: review
    ref: "https://github.com/acme/app/pull/4"
    producer: "learn-deeper"
    label: "Learned from 2 PRs, 1 maintainer"
  fix:
    snippet: "fragment()\n"
    path: src/example.ts
    commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    lines: '1-1'
  evidence: review
  one_line: "Add a changelog fragment before you push."
  when:
    - type: hand-in
      match: structural
      pattern: "hand-in"
  checks:
    - kind: key
      role: complete
      target: {file: policy.json, pointer: /active}
      saw: {value: true}
      files: {}
  practice:
    verdict: followed
    form: co-change
    n: 10
    follows: 9
    newest: 10
    prs: [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]
    until: "2026-11-01T00:00:00.000Z"
    check:
      form: co-change
      when: "src/**"
      then: ".changelog/**"
  status: active
  created: 2026-11-03
---
Add a changelog fragment before you push.
`
	if _, err := entries.Parse([]byte(entry)); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, ".mex", "learned", id+".md")
	write(t, path, entry)
	past := time.Now().Add(-5 * time.Second)
	if err := os.Chtimes(path, past, past); err != nil {
		t.Fatal(err)
	}
	loc := localrecord.Location{Directory: h.mex, Hooks: filepath.Join(h.mex, "hooks.db")}
	if err := localrecord.PrepareHooks(loc); err != nil {
		t.Fatal(err)
	}
	hooks, err := localrecord.OpenHooks(loc)
	if err != nil {
		t.Fatal(err)
	}
	defer hooks.Close()
	result, err := check.RunStage(check.StageOptions{Checkout: root, ProjectID: projectID, MexHome: h.mex, RecordDirectory: h.mex})
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range result.Results {
		if item.EntryID == id && item.Verdict == check.Held {
			if err := hooks.PutVerdicts(projectID, root, []localrecord.Verdict{{EntryID: id, Verdict: item.Verdict, InputsHash: check.StoredKey(item.EvaluationHash)}}); err != nil {
				t.Fatal(err)
			}
			return
		}
	}
	t.Fatalf("entry did not evaluate to held: %+v", result.Results)
}
