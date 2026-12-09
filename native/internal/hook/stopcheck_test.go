package hook

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/index/shift"
	"github.com/mex-memory/mex/native/internal/contract"
	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

const stopProofCommand = "npm run -w packages/api test"

func seedStopProof(t *testing.T, h home, root, agent, session string) *localrecord.Hooks {
	t.Helper()
	const entryID = "mx_stopproof"
	write(t, filepath.Join(root, ".github/workflows/api.yml"), "on:\n  pull_request:\n    paths: ['packages/api/**']\n")
	// The API's tests cover its TypeScript and its Python.
	write(t, filepath.Join(root, "packages/api/package.json"), `{"scripts":{"test":"vitest run && pytest"}}`)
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
	return hooks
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
		{name: "Codex blocks for a missed obligation", agent: "codex", event: "Stop", block: true},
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
				} else if c.agent == "claude-code" {
					if strings.Contains(out, `"decision"`) || !strings.Contains(out, "additionalContext") || !strings.Contains(out, stopProofCommand) {
						t.Fatalf("want non-error feedback naming %q, got %s", stopProofCommand, out)
					}
				} else if reply.Decision != "block" || !strings.Contains(reply.Reason, stopProofCommand) {
					t.Fatalf("want a block with reason naming %q, got %s", stopProofCommand, out)
				}
				const ask = "MEX · asked the agent to run " + stopProofCommand + " before finishing"
				// Both hosts show a Stop systemMessage; the model gets only the reason.
				if c.agent == "claude-code" || c.agent == "codex" {
					if !strings.Contains(out, `"systemMessage":"`+ask) || strings.Contains(out, `"additionalContext":"`+ask) ||
						strings.Contains(reply.Reason, ask) {
						t.Fatalf("the person line was not kept off the model prompt: %s", out)
					}
				} else if strings.Contains(out, ask) {
					t.Fatalf("the line reached a surface without a confirmed person channel: %s", out)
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

func TestStopProofIsSilentWithCaptureOff(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			seedStopProof(t, h, root, agent, "old-capture")
			write(t, filepath.Join(h.mex, "hook-capture", projectID+".json"), `{"version":1,"enabled":false}`)
			for _, session := range []string{"old-capture", "never-captured"} {
				code, out, stderr := stopShell(t, env, agent, root, session)
				if code != 0 || strings.TrimSpace(out) != "{}" || stderr != "" {
					t.Fatalf("%s: exit %d, reply %q, stderr %q", session, code, out, stderr)
				}
			}
		})
	}
}

func TestStopStaysSilentWhenALockedJournalMissedTheCheck(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	const session = "stop-capture-gap"
	hooks := seedStopProof(t, h, root, "codex", session)
	db, err := sql.Open("sqlite", filepath.Join(h.mex, "hooks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	conn, err := db.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := conn.ExecContext(t.Context(), "BEGIN IMMEDIATE"); err != nil {
		t.Fatal(err)
	}
	if code, out, stderr := postShell(t, env, "codex", "command_execution", root, session, stopProofCommand, 0); code != 0 || stderr != "" {
		t.Fatalf("shell hook failed with a locked journal: %d %s %s", code, out, stderr)
	}
	if _, err := conn.ExecContext(t.Context(), "ROLLBACK"); err != nil {
		t.Fatal(err)
	}
	rows, err := hooks.JournalAfter(session, 0, 10)
	if err != nil || len(rows) != 1 || rows[0].Kind != "edit" {
		t.Fatalf("fixture did not lose the check row: %+v, %v", rows, err)
	}
	if code, out, stderr := stopShell(t, env, "codex", root, session); code != 0 || strings.TrimSpace(out) != "{}" || stderr != "" {
		t.Fatalf("incomplete turn: %d %s %s", code, out, stderr)
	}
	appendStopEdit(t, hooks, localrecord.Session{SessionID: session, Agent: "codex", ProjectID: projectID, Checkout: root}, "packages/api/src/next.ts")
	if code, out, stderr := stopShell(t, env, "codex", root, session); code != 0 ||
		!strings.Contains(out, "next.ts") || strings.Contains(out, "routes.ts") || stderr != "" {
		t.Fatalf("next complete turn: %d %s %s", code, out, stderr)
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
			if c.agent == "claude-code" {
				if strings.Contains(out, `"decision"`) || !strings.Contains(out, "additionalContext") || !strings.Contains(out, "by hand") || !strings.Contains(out, entryID) {
					t.Fatalf("want non-error feedback naming a hand edit and %q, got %s", entryID, out)
				}
			} else if reply.Decision != "block" || !strings.Contains(reply.Reason, "by hand") || !strings.Contains(reply.Reason, entryID) {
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
	t.Run("a covering check settles direct tests", func(t *testing.T) {
		out := stopDirectTests(t, "stop-direct-cover", "node scripts/check.mjs", "execFileSync(process.execPath, ['--test'])\n")
		if out != "{}" {
			t.Fatalf("a check that runs the tests was sent back: %s", out)
		}
	})
	t.Run("a lint-only check does not settle direct tests", func(t *testing.T) {
		out := stopDirectTests(t, "stop-direct-lint", "eslint .", "")
		if !strings.Contains(out, "packages/api/tests/routes.test.ts") || !strings.Contains(out, "parseRoute") {
			t.Fatalf("lint-only check did not name the test: %s", out)
		}
		if strings.Contains(out, "CI runs") {
			t.Fatalf("the CI obligation fired after the check ran: %s", out)
		}
	})
}

func TestStopDirectTestsForShellAndPatchEdits(t *testing.T) {
	const source = "packages/api/src/routes.ts"
	const test = "packages/api/tests/routes.test.ts"
	const before = "export function parseRoute(route: string) {\n  return route.trim();\n}\n"
	const after = "export function parseRoute(route: string) {\n  return route.toLowerCase();\n}\n"
	for _, tc := range []struct {
		agent, tool, command string
	}{
		{"claude-code", "Bash", "sed -i 's/trim/toLowerCase/' " + source},
		{"codex", "command_execution", "Set-Content " + source + " -Value $body"},
		{"codex", "apply_patch", ""},
	} {
		t.Run(tc.agent+"/"+tc.tool, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := gitRepo(t)
			register(t, h, root, projectID, "on", "")
			file := filepath.Join(root, filepath.FromSlash(source))
			write(t, file, before)
			write(t, filepath.Join(root, filepath.FromSlash(test)),
				"import { parseRoute } from '../src/routes';\ntest('parseRoute trims input', () => {\n  expect(parseRoute('/orders')).toBe('/orders');\n});\n")
			g(t, root, "add", "--", source, test)
			g(t, root, "commit", "-qm", "Track source and test")
			plantHookDirectGraph(t, h.mex, root, source, before)

			for _, pass := range []bool{true, false} {
				session := "direct-" + strconv.FormatBool(pass)
				write(t, file, after)
				if tc.tool == "apply_patch" {
					patch := "*** Begin Patch\n*** Update File: " + source + "\n@@\n-  return route.trim();\n+  return route.toLowerCase();\n*** End Patch"
					code, out, stderr := runCaptured(t, []string{tc.agent, "PostToolUse"}, map[string]any{
						"session_id": session, "cwd": root, "hook_event_name": "PostToolUse", "tool_name": tc.tool,
						"tool_input": map[string]any{"command": patch}, "tool_response": "Success. Updated the following files:\nM " + source,
					}, env)
					if code != 0 || stderr != "" {
						t.Fatalf("patch exit %d: %s %s", code, out, stderr)
					}
				} else {
					code, out, stderr := postShell(t, env, tc.agent, tc.tool, root, session, tc.command, 0)
					if code != 0 || stderr != "" {
						t.Fatalf("shell exit %d: %s %s", code, out, stderr)
					}
					metadata := loadChanged(changedPath(h.mex, contract.Event{Agent: tc.agent, SessionID: session}))
					if len(metadata.StopEdits) == 0 {
						t.Fatalf("missing shell spans: %+v", metadata)
					}
				}
				if pass {
					postShell(t, env, tc.agent, "Bash", root, session, "node --test "+test, 0)
				}
				calls := capture.GitCalls()
				code, out, stderr := stopShell(t, env, tc.agent, root, session)
				if code != 0 || stderr != "" || capture.GitCalls() != calls {
					t.Fatalf("Stop exit %d or repo command: %s %s", code, out, stderr)
				}
				if pass && strings.TrimSpace(out) != "{}" || !pass && !strings.Contains(out, test) {
					t.Fatalf("pass=%v: %s", pass, out)
				}
				write(t, file, before)
			}
		})
	}
}

func TestStopDoesNotClaimConcurrentWritesFromAFailedCall(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := gitRepo(t)
			register(t, h, root, projectID, "on", "")
			const session = "stop-unclaimed"
			hooks := seedStopProof(t, h, root, agent, session)
			postShell(t, env, agent, "Bash", root, session, stopProofCommand, 0)
			before, err := hooks.JournalAfter(session, 0, 30)
			if err != nil || len(before) == 0 {
				t.Fatalf("passing command journal: %+v, %v", before, err)
			}
			write(t, filepath.Join(root, "packages", "api", "watcher.ts"), "export const generated = true\n")
			write(t, filepath.Join(root, "packages", "api", "ide.ts"), "export const draft = true\n")
			postShell(t, env, agent, "Bash", root, session, "node scripts/fix.mjs", 1)
			rows, err := hooks.JournalAfter(session, before[len(before)-1].ID, 30)
			if err != nil {
				t.Fatal(err)
			}
			for _, row := range rows {
				if row.Kind == "edit" {
					t.Fatalf("unproven file entered the journal: %+v", row)
				}
			}
			if code, out, stderr := stopShell(t, env, agent, root, session); code != 0 ||
				strings.TrimSpace(out) != "{}" || stderr != "" {
				t.Fatalf("Stop exit %d: %s %s", code, out, stderr)
			}
		})
	}
}

func TestStopDoesNotSendBackForAFileTheCheckItselfWrote(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := gitRepo(t)
			register(t, h, root, projectID, "on", "")
			const session = "stop-check-output"
			seedStopProof(t, h, root, agent, session)
			write(t, filepath.Join(root, "packages", "api", "fmt.ts"), "export const formatted = true\n")
			if code, out, stderr := postShell(t, env, agent, "Bash", root, session, stopProofCommand, 0); code != 0 || stderr != "" {
				t.Fatalf("shell exit %d: %s %s", code, out, stderr)
			}
			calls := capture.GitCalls()
			code, out, stderr := stopShell(t, env, agent, root, session)
			if code != 0 || stderr != "" || strings.TrimSpace(out) != "{}" || capture.GitCalls() != calls {
				t.Fatalf("the check's own file: exit %d calls %d->%d %s %s", code, calls, capture.GitCalls(), out, stderr)
			}
		})
	}
}

func TestStopCountsAFileAScriptChangedDuringTheCall(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		for _, checked := range []bool{false, true} {
			t.Run(agent+"/checked="+strconv.FormatBool(checked), func(t *testing.T) {
				h, env := fakeHome(t, true)
				root := gitRepo(t)
				register(t, h, root, projectID, "on", "")
				const session = "stop-scripted"
				seedStopProof(t, h, root, agent, session)
				postShell(t, env, agent, "Bash", root, session, stopProofCommand, 0)
				ide := filepath.Join(root, "packages", "api", "ide.ts")
				write(t, ide, "export const draft = true\n")
				earlier := time.Now().Add(-time.Minute)
				if err := os.Chtimes(ide, earlier, earlier); err != nil {
					t.Fatal(err)
				}
				write(t, filepath.Join(root, "packages", "api", "fixed.ts"), "export const fixed = true\n")
				postShell(t, env, agent, "Bash", root, session, "python scripts/fix.py", 0)
				if checked {
					postShell(t, env, agent, "Bash", root, session, stopProofCommand, 0)
				}
				code, out, stderr := stopShell(t, env, agent, root, session)
				if code != 0 || stderr != "" || strings.Contains(out, "ide.ts") {
					t.Fatalf("Stop exit %d or a file from before the call: %s %s", code, out, stderr)
				}
				if checked && strings.TrimSpace(out) != "{}" || !checked && !strings.Contains(out, "fixed.ts") {
					t.Fatalf("checked=%v: %s", checked, out)
				}
			})
		}
	}
}

// stopDirectTests plants the test graph the stop hook reads, edits a placed
// range of parseRoute, and runs npm run check. The reply is the Stop payload.
func stopDirectTests(t *testing.T, session, script, body string) string {
	t.Helper()
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	const source = "packages/api/src/routes.ts"
	const testFile = "packages/api/tests/routes.test.ts"
	write(t, filepath.Join(root, "package.json"), `{"scripts":{"check":"`+script+`"}}`)
	if body != "" {
		write(t, filepath.Join(root, "scripts", "check.mjs"), body)
	}
	sourceText := "export function parseRoute(route: string) {\n  return route.trim();\n}\n"
	testText := "import { parseRoute } from '../src/routes';\ntest('parseRoute trims input', () => {\n  expect(parseRoute('/orders')).toBe('/orders');\n});\n"
	write(t, filepath.Join(root, filepath.FromSlash(source)), sourceText)
	write(t, filepath.Join(root, filepath.FromSlash(testFile)), testText)
	plantHookDirectGraph(t, h.mex, root, source, sourceText)
	hooks := seedStopEntry(t, h, root, "mx_checkcmd", `---
mex:
  id: mx_checkcmd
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
`)
	sess := localrecord.Session{SessionID: session, Agent: "codex", ProjectID: projectID, Checkout: root}
	at := time.Now().UTC().Format(time.RFC3339Nano)
	if err := hooks.AppendJournal(sess, at, []localrecord.JournalRow{{Kind: "edit", Text: source}}); err != nil {
		t.Fatal(err)
	}
	notePlacedEdit(t, h.mex, "codex", session, source, at)
	appendStopCommand(t, hooks, sess, "npm run check")
	return sendStopPayload(t, env, "codex", root, session)
}

func notePlacedEdit(t *testing.T, recordDirectory, agent, session, rel, at string) {
	t.Helper()
	file := filepath.Join(recordDirectory, "changed", agent, session+".json")
	payload, err := json.Marshal(map[string]any{
		"lines": map[string]any{},
		"stop_edits": []map[string]any{{
			"path": rel, "at": at, "placed": true,
			"ranges": []shift.Range{{From: 2, To: 2, Delta: 0}},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	write(t, file, string(payload))
}

func plantHookDirectGraph(t *testing.T, recordDirectory, root, source, sourceText string) {
	t.Helper()
	real, err := place.RealPath(root)
	if err != nil {
		t.Fatal(err)
	}
	dir := index.Directory(recordDirectory, projectID)
	if err := os.MkdirAll(filepath.Join(dir, "checkouts"), 0o700); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Join(root, filepath.FromSlash(source)))
	if err != nil {
		t.Fatal(err)
	}
	open := func(name, tables string) *sql.DB {
		t.Helper()
		db, err := sql.Open("sqlite", filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		if tables != "" {
			if _, err := db.Exec(tables); err != nil {
				t.Fatal(err)
			}
		}
		return db
	}
	base := open("base-test.db", `CREATE TABLE records(hash TEXT NOT NULL, lang TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(hash, lang)) WITHOUT ROWID;
CREATE TABLE symbols(name TEXT NOT NULL, hash TEXT NOT NULL, lang TEXT NOT NULL, ord INTEGER NOT NULL, kind TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, PRIMARY KEY(name, hash, lang, ord)) WITHOUT ROWID;
CREATE TABLE counts(hash TEXT NOT NULL, lang TEXT NOT NULL, pattern TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(hash, lang, pattern)) WITHOUT ROWID;
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;`)
	base.Close()
	snap := open("c-test.db", `CREATE TABLE records(hash TEXT NOT NULL, lang TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(hash, lang)) WITHOUT ROWID;
CREATE TABLE symbols(name TEXT NOT NULL, hash TEXT NOT NULL, lang TEXT NOT NULL, ord INTEGER NOT NULL, kind TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, PRIMARY KEY(name, hash, lang, ord)) WITHOUT ROWID;
CREATE TABLE counts(hash TEXT NOT NULL, lang TEXT NOT NULL, pattern TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(hash, lang, pattern)) WITHOUT ROWID;
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE paths(path TEXT PRIMARY KEY, hash TEXT, lang TEXT, is_test INTEGER NOT NULL, size INTEGER NOT NULL, mtime_ns TEXT NOT NULL, reason TEXT, name TEXT NOT NULL) WITHOUT ROWID;`)
	const hash = "h-routes"
	if _, err := snap.Exec(`INSERT INTO paths VALUES(?,?,?,0,?,?,NULL,?)`, source, hash, "ts", len(sourceText), strconv.FormatInt(info.ModTime().UnixNano(), 10), path.Base(source)); err != nil {
		t.Fatal(err)
	}
	if _, err := snap.Exec(`INSERT INTO records VALUES(?,?,?)`, hash, "ts", `{"outline":[{"name":"parseRoute","kind":"function","start":1,"end":3}],"imports":[],"exports":[],"names":[],"patterns":{},"tokens":1,"lines":3}`); err != nil {
		t.Fatal(err)
	}
	if _, err := snap.Exec(`INSERT INTO symbols VALUES(?,?,?,?,?,?,?)`, "parseRoute", hash, "ts", 0, "function", 1, 3); err != nil {
		t.Fatal(err)
	}
	snap.Close()
	pointer, err := json.Marshal(index.Pointer{Version: index.StoreVersion, Root: real, Snapshot: "c-test.db", Base: "base-test.db", AsOf: "2026-11-15T00:00:00Z"})
	if err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dir, "checkouts", place.ShortHash(real)+".json"), string(pointer))

	const graphBase = "graph-base-test.db"
	db := open(graphBase, `CREATE TABLE files(path TEXT PRIMARY KEY, content_hash TEXT);
CREATE TABLE nodes(id TEXT PRIMARY KEY, name TEXT, file_path TEXT, start_line INT, end_line INT, kind TEXT, is_exported INT, signature TEXT, body_hash TEXT, container_id TEXT);
CREATE TABLE edges(source TEXT, target TEXT, kind TEXT, line INT, resolution_method TEXT, provenance TEXT);
CREATE TABLE unresolved_refs(reference_name TEXT, from_node_id TEXT, status TEXT, reference_kind TEXT, candidates TEXT, line INT);`)
	testFile := "packages/api/tests/routes.test.ts"
	if _, err := db.Exec(`INSERT INTO nodes VALUES
		('parseRoute', 'parseRoute', ?, 1, 3, 'function', 1, '', '', NULL),
		('testParseRoute', '<callback:2>', ?, 2, 4, 'function', 0, '', '', NULL)`, source, testFile); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO edges VALUES('testParseRoute', 'parseRoute', 'calls', 3, 'explicit-import', NULL)`); err != nil {
		t.Fatal(err)
	}
	db.Close()
	graphPointer, err := json.Marshal(map[string]any{"version": 1, "root": real, "base": graphBase, "as_of": "2026-11-15T00:00:00Z"})
	if err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dir, "graph-checkouts", place.ShortHash(real)+".json"), string(graphPointer))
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
