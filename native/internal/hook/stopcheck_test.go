package hook

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

const stopProofCommand = "npm run -w packages/api test"

func seedStopProof(t *testing.T, h home, root, agent, session string) {
	t.Helper()
	const entryID = "mx_stopproof"
	write(t, filepath.Join(root, ".github/workflows/api.yml"), "on:\n  pull_request:\n    paths: ['packages/api/**']\n")
	write(t, filepath.Join(root, "packages/api/package.json"), `{"scripts":{"test":"vitest run"}}`)
	hooks := seedStopEntry(t, h, root, entryID, `---
mex:
  id: `+entryID+`
  kind: procedure
  scope:
    - "packages/api/**"
  source:
    type: ci
    ref: .github/workflows/api.yml
  evidence: mined
  one_line: "Run `+stopProofCommand+` after changes in packages/api/**."
  checks:
    - kind: key
      role: complete
      target: {file: .github/workflows/api.yml, pointer: /on/pull_request/paths}
      saw: {value: ["packages/api/**"]}
      files: {}
    - kind: command
      role: supporting
      target: {run: "`+stopProofCommand+`", file: packages/api/package.json, pointer: /scripts/test}
      saw: {exists: true}
      files: {}
  status: active
  created: 2026-11-03
---
Run the API test command for changes under packages/api.
`)
	appendStopEdit(t, hooks, localrecord.Session{SessionID: session, Agent: agent, ProjectID: projectID, Checkout: root}, "packages/api/src/routes.ts")
}

func seedStopEntry(t *testing.T, h home, root, entryID, body string) *localrecord.Hooks {
	t.Helper()
	write(t, filepath.Join(root, ".mex", "learned", entryID+".md"), body)
	loc := localrecord.Location{Directory: h.mex, Hooks: filepath.Join(h.mex, "hooks.db")}
	if err := localrecord.PrepareHooks(loc); err != nil {
		t.Fatal(err)
	}
	hooks, err := localrecord.OpenHooks(loc)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := hooks.Close(); err != nil {
			t.Error(err)
		}
	})
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if err := hooks.PutVerdicts(projectID, root, []localrecord.Verdict{{EntryID: entryID, Verdict: "held", InputsHash: "x", CheckedAt: now}}); err != nil {
		t.Fatal(err)
	}
	return hooks
}

func appendStopEdit(t *testing.T, hooks *localrecord.Hooks, session localrecord.Session, file string) {
	t.Helper()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if err := hooks.AppendJournal(session, now, []localrecord.JournalRow{{Kind: "edit", Text: file}}); err != nil {
		t.Fatal(err)
	}
}

func TestStopProofThroughTheHook(t *testing.T) {
	cases := []struct {
		name, agent, event string
		stopActive         bool
		early              bool
		disabled           bool
		block              bool
	}{
		{name: "Claude Code blocks for a missed obligation", agent: "claude-code", event: "Stop", block: true},
		{name: "Claude Code already continuing", agent: "claude-code", event: "Stop", stopActive: true},
		{name: "Stop checks disabled", agent: "claude-code", event: "Stop", disabled: true},
		{name: "Copilot skips proof by default", agent: "copilot", event: "agentStop"},
		{name: "Copilot proof with opt-in", agent: "copilot", event: "agentStop", early: true, block: true},
		{name: "Kiro cannot deny at Stop", agent: "kiro", event: "stop"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			const session = "stop-proof"
			seedStopProof(t, h, root, c.agent, session)
			if c.disabled {
				env = withEnv(env, map[string]string{"MEX_STOP_CHECKS": "0"})
			}
			if c.early {
				env = withEnv(env, map[string]string{"MEX_EARLY_AGENTS": "1"})
			}
			payload, err := json.Marshal(map[string]any{
				"sessionId":        session,
				"session_id":       session,
				"cwd":              root,
				"hook_event_name":  c.event,
				"stop_hook_active": c.stopActive,
			})
			if err != nil {
				t.Fatal(err)
			}
			code, out := run(t, []string{c.agent, c.event}, bytes.NewReader(payload), env)
			switch {
			case c.block:
				if code != 0 {
					t.Fatalf("exit code = %d, want 0", code)
				}
				var reply struct {
					Decision string `json:"decision"`
					Reason   string `json:"reason"`
				}
				if err := json.Unmarshal([]byte(out), &reply); err != nil {
					t.Fatalf("reply %q is not valid JSON: %v", out, err)
				}
				if c.agent == "copilot" {
					if !strings.Contains(out, stopProofCommand) {
						t.Fatalf("want proof reason, got %s", out)
					}
				} else if reply.Decision != "block" || !strings.Contains(reply.Reason, stopProofCommand) {
					t.Fatalf("want a block with reason naming %q, got %s", stopProofCommand, out)
				}
			case c.agent == "kiro":
				if code != 0 || out != "" {
					t.Fatalf("want Kiro's silent reply with exit 0, got exit %d and %q", code, out)
				}
			default:
				assertEmptyReply(t, code, out)
			}

			// Kiro's renderer drops denies. The cursor shows whether the hook
			// skipped the check before it reached the renderer.
			if c.disabled || c.agent == "kiro" || c.agent == "copilot" && !c.early {
				if _, err := os.Stat(filepath.Join(h.mex, "stop-turn")); !os.IsNotExist(err) {
					t.Fatalf("want no Stop cursor, stat error = %v", err)
				}
			}
		})
	}
}

func TestStopGeneratedFileThroughTheHook(t *testing.T) {
	const (
		entryID    = "mx_stopgen"
		editedFile = "src/gen/api.ts"
	)
	cases := []struct {
		name, agent string
		stopActive  bool
	}{
		{name: "claude-code/sent back once", agent: "claude-code"},
		{name: "claude-code/already continuing", agent: "claude-code", stopActive: true},
		{name: "codex/sent back once", agent: "codex"},
		{name: "codex/already continuing", agent: "codex", stopActive: true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			file := filepath.Join(root, filepath.FromSlash(editedFile))
			write(t, file, "// DO NOT EDIT\nexport const x = 2\n")
			past := time.Now().Add(-time.Hour)
			if err := os.Chtimes(file, past, past); err != nil {
				t.Fatal(err)
			}
			hooks := seedStopEntry(t, h, root, entryID, `---
mex:
  id: `+entryID+`
  kind: pitfall
  scope:
    - "src/gen/**"
  source:
    type: mined
    ref: "src/gen/**"
  evidence: mined
  one_line: "Files under src/gen/ are generated."
  checks:
    - kind: pattern
      role: supporting
      target: {scope: "src/gen/api.ts", pattern: "DO NOT EDIT", match: literal}
      saw: {count: 1}
      files: {}
  status: active
  created: 2026-11-03
---
Regenerate files under src/gen/ after changing their inputs.
`)
			session := localrecord.Session{SessionID: "stop-generated-file", Agent: c.agent, ProjectID: projectID, Checkout: root}
			appendStopEdit(t, hooks, session, editedFile)

			payload, err := json.Marshal(map[string]any{
				"session_id":       session.SessionID,
				"cwd":              root,
				"hook_event_name":  "Stop",
				"stop_hook_active": c.stopActive,
			})
			if err != nil {
				t.Fatal(err)
			}
			args := []string{c.agent, "Stop"}
			code, out := run(t, args, bytes.NewReader(payload), env)
			if c.stopActive {
				assertEmptyReply(t, code, out)
				return
			}
			if code != 0 {
				t.Fatalf("first Stop exit code = %d, want 0 (reply %q)", code, out)
			}
			var reply struct {
				Decision string `json:"decision"`
				Reason   string `json:"reason"`
			}
			if err := json.Unmarshal([]byte(out), &reply); err != nil {
				t.Fatalf("first Stop reply %q is not valid JSON: %v", out, err)
			}
			if reply.Decision != "block" || !strings.Contains(reply.Reason, "by hand") || !strings.Contains(reply.Reason, entryID) {
				t.Fatalf("want a block with reason naming a hand edit and %q, got %s", entryID, out)
			}

			appendStopEdit(t, hooks, session, editedFile)
			code, out = run(t, args, bytes.NewReader(payload), env)
			assertEmptyReply(t, code, out)
		})
	}
}

func TestStopProofForCodeAndDocumentationEdits(t *testing.T) {
	const session = "stop-edit"
	cases := []struct {
		name, agent, rel, before, after string
		argv, structured, block         bool
	}{
		{name: "Codex JSDoc in CRLF", agent: "codex", rel: "packages/api/routes.ts",
			before: "export const route = '/';\n", after: "/** Describes the route. */\nexport const route = '/';\n"},
		{name: "Codex argv code in CRLF", agent: "codex", rel: "packages/api/routes.ts",
			before: "export const route = '/';\nexport const other = '/help';\n",
			after:  "export const route = '/orders';\nexport const other = '/help';\n", argv: true, block: true},
		{name: "Claude Python docstring", agent: "claude-code", rel: "packages/api/routes.py",
			before: "    old text\n", after: "    clearer text\n"},
		{name: "Claude structured Python docstring", agent: "claude-code", rel: "packages/api/routes.py",
			before: "    old text\n", after: "    clearer text\n", structured: true},
		{name: "Claude code", agent: "claude-code", rel: "packages/api/routes.py",
			before: "    return '/old'\n", after: "    return '/'\n", block: true},
		{name: "Codex unplaced edit", agent: "codex", rel: "packages/api/routes.ts",
			before: "export const route = '/';\n", after: "export const route = '/orders';\n"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			seedStopProof(t, h, root, c.agent, "seed")
			file := filepath.Join(root, filepath.FromSlash(c.rel))
			payload := map[string]any{"session_id": session, "cwd": root, "hook_event_name": "PostToolUse"}
			if c.agent == "codex" {
				content := strings.ReplaceAll(c.after, "\n", "\r\n")
				if c.name == "Codex unplaced edit" {
					content += content // With no context there are two possible locations.
				}
				write(t, file, content)
				patchPath := c.rel
				if runtime.GOOS == "windows" && c.name == "Codex JSDoc in CRLF" {
					patchPath = "packages/api/Routes.ts"
				}
				var patch strings.Builder
				patch.WriteString("*** Begin Patch\n*** Update File: " + patchPath + "\n@@\n")
				for _, line := range strings.Split(strings.TrimSuffix(c.before, "\n"), "\n") {
					patch.WriteString("-" + line + "\n")
				}
				for _, line := range strings.Split(strings.TrimSuffix(c.after, "\n"), "\n") {
					patch.WriteString("+" + line + "\n")
				}
				patch.WriteString("*** End Patch")
				var command any = patch.String()
				if c.argv {
					command = []string{"bash", "-lc", patch.String()}
				}
				payload["tool_name"] = "apply_patch"
				payload["tool_input"] = map[string]any{"command": command}
				payload["tool_response"] = "Success. Updated the following files:\nM " + c.rel
			} else {
				content := "def route():\n    \"\"\"\n    clearer text\n    \"\"\"\n    return '/'\n"
				payload["tool_name"] = "Edit"
				payload["tool_input"] = map[string]any{"file_path": file, "old_string": c.before, "new_string": c.after}
				payload["tool_response"] = map[string]any{"filePath": file}
				if c.structured {
					payload["tool_response"] = map[string]any{"structuredPatch": []map[string]any{
						{"oldStart": 3, "newStart": 3, "lines": []string{"-    old text", "+    clearer text"}},
					}}
				}
				write(t, file, content)
			}
			send(t, env, c.agent, "PostToolUse", payload)
			out := sendStopPayload(t, env, c.agent, root, session)
			if c.block {
				if !strings.Contains(out, stopProofCommand) {
					t.Fatalf("expected CI send-back, got %s", out)
				}
			} else if out != "{}" {
				t.Fatalf("expected a quiet Stop, got %s", out)
			}
		})
	}
}

func TestStopCheckCommandThroughTheHook(t *testing.T) {
	const entryID = "mx_checkcmd"
	body := `---
mex:
  id: ` + entryID + `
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
	t.Run("claude edits and runs nothing", func(t *testing.T) {
		h, env := fakeHome(t, true)
		root, err := place.RealPath(repo(t, t.TempDir()))
		if err != nil {
			t.Fatal(err)
		}
		register(t, h, root, projectID, "on", "")
		write(t, filepath.Join(root, "package.json"), `{"scripts":{"check":"node scripts/check.mjs"}}`)
		write(t, filepath.Join(root, "scripts", "check.mjs"), "execFileSync(process.execPath, ['--test'])\n")
		const session = "stop-check-claude"
		hooks := seedStopEntry(t, h, root, entryID, body)
		sess := localrecord.Session{SessionID: session, Agent: "claude-code", ProjectID: projectID, Checkout: root}
		appendStopEdit(t, hooks, sess, "core/money.js")
		out := sendStopPayload(t, env, "claude-code", root, session)
		if !strings.Contains(out, "npm run check") || !strings.Contains(out, entryID) {
			t.Fatalf("want one send-back naming npm run check, got %s", out)
		}
		appendStopEdit(t, hooks, sess, "core/order.js")
		if again := sendStopPayload(t, env, "claude-code", root, session); again != "{}" {
			t.Fatalf("sent back twice in one epoch: %s", again)
		}
	})
	t.Run("codex already ran the check", func(t *testing.T) {
		h, env := fakeHome(t, true)
		root, err := place.RealPath(repo(t, t.TempDir()))
		if err != nil {
			t.Fatal(err)
		}
		register(t, h, root, projectID, "on", "")
		write(t, filepath.Join(root, "package.json"), `{"scripts":{"check":"node scripts/check.mjs"}}`)
		write(t, filepath.Join(root, "scripts", "check.mjs"), "execFileSync(process.execPath, ['--test'])\n")
		const session = "stop-check-codex"
		hooks := seedStopEntry(t, h, root, entryID, body)
		sess := localrecord.Session{SessionID: session, Agent: "codex", ProjectID: projectID, Checkout: root}
		appendStopEdit(t, hooks, sess, "core/money.js")
		appendStopCommand(t, hooks, sess, "npm run check")
		if out := sendStopPayload(t, env, "codex", root, session); out != "{}" {
			t.Fatalf("check already ran, got %s", out)
		}
	})
}

func appendStopCommand(t *testing.T, hooks *localrecord.Hooks, session localrecord.Session, command string) {
	t.Helper()
	code := 0
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if err := hooks.AppendJournal(session, now, []localrecord.JournalRow{{Kind: "command", Text: command, ExitCode: &code}}); err != nil {
		t.Fatal(err)
	}
}

func sendStopPayload(t *testing.T, env Env, agent, root, session string) string {
	t.Helper()
	payload, err := json.Marshal(map[string]any{
		"session_id": session, "cwd": root, "hook_event_name": "Stop", "stop_hook_active": false,
	})
	if err != nil {
		t.Fatal(err)
	}
	code, out := run(t, []string{agent, "Stop"}, bytes.NewReader(payload), env)
	if code != 0 {
		t.Fatalf("Stop exit code %d: %s", code, out)
	}
	return strings.TrimSpace(out)
}
