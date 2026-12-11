package hook

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/record/place"
)

// A check that runs after the writing part of the same shell command counts.
// A check before that write, a check the hook can see failed, and an edit
// with no check send the agent back.
func TestStopCountsACheckAfterTheWriteInTheSameCommand(t *testing.T) {
	const entry = `---
mex:
  id: mx_stoporder
  kind: procedure
  scope:
    - "**"
  source:
    type: ci
    ref: .github/workflows/ci.yml
  evidence: mined
  one_line: "CI runs npm run check on push and pull request."
  checks:
    - kind: command
      role: supporting
      target: {run: "npm run check", file: package.json, pointer: /scripts/check}
      saw: {exists: true}
      files: {}
  status: active
  created: 2026-11-03
---
CI runs npm run check.
`
	body := strings.Repeat("s=1\n", 600)
	longScript := "cat > core/order.js <<'EOF'\n" + body + "EOF\nnode edit.mjs; npm run check\n"
	if len(longScript) <= capture.MaxCommand {
		t.Fatalf("fixture is not long enough: %d", len(longScript))
	}
	agents := []struct {
		name, tool string
	}{
		{name: "claude-code", tool: "Bash"},
		{name: "codex", tool: "command_execution"},
	}
	cases := []struct {
		name, command, tool string
		output              string
		exit                int
		back                bool
		kept                bool
		onlyLater           bool
	}{
		{name: "script then check", command: longScript, exit: 0, kept: true},
		{name: "check then edit", command: "npm run check; echo x > core/order.js", exit: 0, back: true},
		{name: "failed check", command: "echo x > core/order.js; npm run check", exit: 1, back: true},
		{name: "edit and no check", command: "echo x > core/order.js", exit: 0, back: true},
		{name: "writes on both sides", command: "echo x > core/a.js; npm run check; echo y > core/b.js", back: true, onlyLater: true},
		{name: "same file on both sides", command: "echo x > core/order.js; npm run check; echo y > core/order.js", back: true},
		{name: "status hides failed check", command: "echo x > core/order.js; npm run check; git status", output: "npm error script failed", back: true},
		{name: "a passing summary before a failed status", command: "echo x > core/order.js; npm run check && git status", output: "Tests  2 passed", exit: 1},
		{name: "failure stops and list", command: "echo x > core/order.js; npm run check && git status", output: "Tests  1 failed", exit: 1, back: true},
		{name: "failure recovered by or list", command: "echo x > core/order.js; npm run check || true", output: "Tests  1 failed", back: true},
		{name: "and list skips check", command: "echo x > core/order.js; false && npm run check", exit: 1, back: true},
		{name: "or list skips check", command: "echo x > core/order.js; true || npm run check", back: true},
		{name: "passing pipeline", command: "echo x > core/order.js; npm run check 2>&1 | tail", output: "Tests  2 passed"},
		{name: "failing pipeline", command: "echo x > core/order.js; npm run check 2>&1 | tail", output: "Tests  1 failed", back: true},
		{name: "script hides a failing pipeline", command: "echo x > core/order.js; node edit.mjs; npm run check 2>&1 | tail", output: "Tests  1 failed", back: true},
		{name: "script beside a passing pipeline", command: "echo x > core/order.js; node edit.mjs; npm run check 2>&1 | tail", output: "Tests  2 passed"},
		{name: "check after write with tee", command: "echo x > core/order.js && npm run check | tee out.txt", output: "Tests  2 passed"},
		{name: "check alone with tee", command: "npm run check | tee out.txt", output: "Tests  1 failed"},
		{name: "check after write with redirect", command: "echo x > core/order.js; npm run check > out.log"},
		{name: "truncated command", command: "echo x > core/order.js; npm run check; " + strings.Repeat("git status; ", 250)},
		{name: "no exit header", command: "echo x > core/order.js; npm run check", output: "Tests  2 passed", exit: -1},
		{name: "ambiguous summary without an exit header", command: "echo x > core/order.js; npm run other; npm run check", output: "Tests  1 failed", exit: -1},
		{name: "npm lifecycle headers separate a failed check from a passing script", command: "echo x > core/order.js; npm run check; npm run lint", output: "\n> app@1.0.0 check\n> vitest run\n\nTests  1 failed\n\n> app@1.0.0 lint\n> eslint .\n", back: true},
		{name: "npm lifecycle headers keep a passing check separate from a failed script", command: "echo x > core/order.js; npm run check; npm run lint", output: "\n> app@1.0.0 check\n> vitest run\n\nTests  2 passed\n\n> app@1.0.0 lint\n> eslint .\n\nnpm error script failed", exit: 1},
		{name: "unique npm error before a second runner", command: "echo x > core/order.js; npm run check; npx vitest run x", output: "npm error script failed\nTests  2 passed", back: true},
		{name: "failed npm check skips the second runner", command: "echo x > core/order.js; npm run check && npx vitest run x", output: "npm error script failed", exit: 1, back: true},
		{name: "anonymous summary between different commands", command: "echo x > core/order.js; npm run check; npx vitest run x", output: "Tests  1 failed"},
		{name: "sed then check", command: "sed -i 's/a/b/' core/order.js; npm run check", exit: 0},
		{name: "check then sed", command: "npm run check; sed -i 's/a/b/' core/order.js", exit: 0, back: true},
		{name: "powershell then check", command: "Set-Content core/order.js -Value 'x'; npm run check", tool: "PowerShell", exit: 0},
		{name: "powershell check then write", command: "npm run check; Set-Content core/order.js -Value 'x'", tool: "PowerShell", exit: 0, back: true},
	}
	for _, agent := range agents {
		for _, c := range cases {
			t.Run(agent.name+"/"+c.name, func(t *testing.T) {
				h, env := fakeHome(t, true)
				root, err := place.RealPath(repo(t, t.TempDir()))
				if err != nil {
					t.Fatal(err)
				}
				register(t, h, root, projectID, "on", "")
				write(t, filepath.Join(root, "package.json"), `{"scripts":{"check":"node scripts/check.mjs"}}`)
				write(t, filepath.Join(root, "scripts", "check.mjs"), "console.log('ok')\n")
				write(t, filepath.Join(root, "core", "order.js"), "export const order = 1\n")
				hooks := seedStopEntry(t, h, root, "mx_stoporder", entry)
				session := "stop-same-" + strings.ReplaceAll(c.name, " ", "-")
				tool := c.tool
				if tool == "" {
					tool = agent.tool
				}
				if agent.name == "codex" {
					tool = "command_execution"
				}
				code, out, stderr := postShell(t, env, agent.name, tool, root, session, c.command, c.exit, c.output)
				if code != 0 || stderr != "" {
					t.Fatalf("shell hook exit %d stderr %q out %s", code, stderr, out)
				}
				if c.kept {
					rows, err := hooks.JournalAfter(session, 0, 20)
					if err != nil {
						t.Fatal(err)
					}
					var text string
					for _, row := range rows {
						if row.Kind == "command" {
							text = row.Text
						}
					}
					if len(text) > capture.MaxCommand || strings.Contains(text, "s=1") || !strings.Contains(text, "npm run check") || !strings.Contains(text, "node edit.mjs") {
						t.Fatalf("journal lost the check: %d %q", len(text), text)
					}
				}
				code, out, stderr = stopShell(t, env, agent.name, root, session)
				if code != 0 || stderr != "" {
					t.Fatalf("stop exit %d stderr %q out %s", code, stderr, out)
				}
				sent := strings.Contains(out, "has not run since") || strings.Contains(out, `"decision":"block"`)
				if sent != c.back {
					t.Fatalf("send-back=%v, want %v: %s", sent, c.back, out)
				}
				if c.onlyLater && (!strings.Contains(out, "core/b.js") || strings.Contains(out, "core/a.js")) {
					t.Fatalf("the earlier write had a passing check: %s", out)
				}
				if !c.back {
					if strings.Contains(out, "has not run since") || strings.Contains(out, `"decision"`) {
						t.Fatalf("a settled check was sent back: %s", out)
					}
					return
				}
				if !strings.Contains(out, "npm run check") || !strings.Contains(out, `"systemMessage":"MEX · asked the agent to run npm run check`) {
					t.Fatalf("send-back lacks the check or the person line: %s", out)
				}
				if agent.name == "claude-code" {
					if strings.Contains(out, `"decision"`) || !strings.Contains(out, "additionalContext") {
						t.Fatalf("claude send-back looked like an error: %s", out)
					}
					return
				}
				if !strings.Contains(out, `"decision":"block"`) {
					t.Fatalf("codex send-back was not a block: %s", out)
				}
			})
		}
	}
}

func postShell(t *testing.T, env Env, agent, tool, root, session, command string, exit int, outputs ...string) (int, string, string) {
	t.Helper()
	payload := map[string]any{
		"session_id": session, "cwd": root, "tool_name": tool,
		"tool_input":  map[string]any{"command": command},
		"duration_ms": 1000,
	}
	output := "done"
	if len(outputs) > 0 && outputs[0] != "" {
		output = outputs[0]
	}
	switch {
	case agent == "codex":
		payload["hook_event_name"] = "PostToolUse"
		payload["turn_id"] = "t1"
		header := "Exit code: " + strconv.Itoa(exit) + "\nWall time: 1 seconds\nOutput:\n"
		if exit < 0 {
			header = ""
		}
		payload["tool_response"] = header + output + "\n"
	case exit > 0:
		payload["hook_event_name"] = "PostToolUseFailure"
		payload["error"] = "Exit code " + strconv.Itoa(exit) + "\n" + output
	default:
		payload["hook_event_name"] = "PostToolUse"
		payload["tool_response"] = output
	}
	return runCaptured(t, []string{agent, payload["hook_event_name"].(string)}, payload, env)
}

func stopShell(t *testing.T, env Env, agent, root, session string) (int, string, string) {
	t.Helper()
	return runCaptured(t, []string{agent, "Stop"}, map[string]any{
		"session_id": session, "cwd": root, "hook_event_name": "Stop", "stop_hook_active": false,
	}, env)
}

func runCaptured(t *testing.T, args []string, payload map[string]any, env Env) (int, string, string) {
	t.Helper()
	body, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	var out, errb bytes.Buffer
	code := Run(args, bytes.NewReader(body), &out, &errb, env)
	return code, out.String(), errb.String()
}
