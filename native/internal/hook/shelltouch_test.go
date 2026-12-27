package hook

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

// A heredoc typed at the shell is the same kind of edit as the Edit tool:
// the layer rule stops it once, through the real hook payload.
func TestShellHeredocThroughTheHook(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	learned := filepath.Join(root, ".mex", "learned")
	entry := "---\nmex:\n  id: mx_layer1\n  kind: rule\n  scope:\n    - \"core/**\"\n  source:\n    type: mined\n    ref: code\n  evidence: mined\n  one_line: \"`core` never imports `api`; keep the dependency one-way.\"\n  checks:\n    - kind: relation\n      role: complete\n      target: {query: imports, from: \"core/**\", to: \"api/**\"}\n      saw: {count: 0}\n      files: {}\n  status: active\n  created: 2026-11-03\n---\n`core` never imports `api`; keep the dependency one-way.\n"
	write(t, filepath.Join(learned, "mx_layer1.md"), entry)
	past := time.Now().Add(-5 * time.Second)
	if err := os.Chtimes(filepath.Join(learned, "mx_layer1.md"), past, past); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(root, "core", "order.js"), "export {}\n")
	real, err := place.RealPath(root)
	if err != nil {
		t.Fatal(err)
	}
	hooks, err := localrecord.OpenHooksUnhurried(localrecord.Location{Directory: h.mex, Hooks: filepath.Join(h.mex, "hooks.db")})
	if err != nil {
		t.Fatal(err)
	}
	if err := hooks.PutVerdicts(projectID, real, []localrecord.Verdict{{
		EntryID: "mx_layer1", Verdict: "held", InputsHash: "x", CheckedAt: "2026-11-14T00:00:00Z",
	}}); err != nil {
		t.Fatal(err)
	}
	if err := hooks.Close(); err != nil {
		t.Fatal(err)
	}

	cmd := "cat > core/order.js <<'EOF'\nimport { warn } from '../api/errors.js'\nEOF\n"
	claude, _ := json.Marshal(map[string]any{
		"session_id": "s-shell", "cwd": root, "hook_event_name": "PreToolUse", "tool_name": "Bash",
		"tool_input": map[string]any{"command": cmd},
	})
	_, out := run(t, []string{"claude-code", "PreToolUse"}, bytes.NewReader(claude), env)
	r := parseClaude(t, out)
	if r.HookSpecificOutput.PermissionDecision != "deny" || !strings.Contains(r.HookSpecificOutput.PermissionDecisionReason, "never imports") {
		t.Fatalf("claude bash not stopped: %s", out)
	}
	_, out = run(t, []string{"claude-code", "PreToolUse"}, bytes.NewReader(claude), env)
	if strings.Contains(out, `"deny"`) {
		t.Fatalf("claude bash stopped twice: %s", out)
	}

	ps := "Set-Content -Path core/order.js -Value \"import { warn } from '../api/errors.js'\""
	codexBody, _ := json.Marshal(map[string]any{
		"session_id": "s-codex", "cwd": root, "hook_event_name": "PreToolUse", "tool_name": "command_execution",
		"tool_input": map[string]any{"command": ps},
	})
	_, out = run(t, []string{"codex", "PreToolUse"}, bytes.NewReader(codexBody), env)
	if !strings.Contains(out, "deny") || !strings.Contains(out, "never imports") {
		t.Fatalf("codex command_execution not stopped: %s", out)
	}
	_, out = run(t, []string{"codex", "PreToolUse"}, bytes.NewReader(codexBody), env)
	if strings.Contains(strings.ToLower(out), "deny") && strings.Contains(out, "never imports") {
		t.Fatalf("codex command_execution stopped twice: %s", out)
	}
}
