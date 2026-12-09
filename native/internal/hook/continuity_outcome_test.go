package hook

import (
	"bytes"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/capture"
)

// The next session must not be handed a finished request as a new instruction,
// and must not be handed exploration or a failure a different command did not fix.

func carryPrompt(t *testing.T, env Env, agent, root, session, text string) {
	t.Helper()
	b, _ := json.Marshal(map[string]any{"session_id": session, "hook_event_name": "UserPromptSubmit", "cwd": root, "prompt": text})
	run(t, []string{agent, "UserPromptSubmit"}, bytes.NewReader(b), env)
}

func carryStart(t *testing.T, env Env, agent, root, session string) string {
	t.Helper()
	b, _ := json.Marshal(map[string]any{"session_id": session, "hook_event_name": "SessionStart", "source": "startup", "cwd": root})
	_, out := run(t, []string{agent, "SessionStart"}, bytes.NewReader(b), env)
	return out
}

func carryShell(t *testing.T, env Env, agent, root, session, command string, exit int) {
	t.Helper()
	var event string
	var payload map[string]any
	if agent == "codex" {
		event = "PostToolUse"
		payload = map[string]any{
			"session_id": session, "hook_event_name": event, "cwd": root,
			"tool_name": "shell", "tool_use_id": "call-" + strings.ReplaceAll(command, " ", "-"),
			"tool_input":    map[string]any{"command": command},
			"tool_response": fmt.Sprintf("Exit code: %d\nWall time: 0.1 seconds\nOutput:\ndone\n", exit),
		}
	} else if exit != 0 {
		event = "PostToolUseFailure"
		payload = map[string]any{
			"session_id": session, "hook_event_name": event, "cwd": root,
			"tool_name": "Bash", "tool_input": map[string]any{"command": command},
			"error": fmt.Sprintf("Exit code %d\nboom", exit),
		}
	} else {
		event = "PostToolUse"
		payload = map[string]any{
			"session_id": session, "hook_event_name": event, "cwd": root,
			"tool_name": "Bash", "tool_input": map[string]any{"command": command},
			"tool_response": map[string]any{"stdout": "ok", "stderr": ""},
		}
	}
	b, _ := json.Marshal(payload)
	run(t, []string{agent, event}, bytes.NewReader(b), env)
}

func carryHome(t *testing.T) (home, Env, string) {
	t.Helper()
	h, env := fakeHome(t, true)
	root := gitRepo(t)
	register(t, h, root, projectID, "on", "")
	return h, env, root
}

func assertNoCarry(t *testing.T, out string, banned ...string) {
	t.Helper()
	if strings.Contains(out, "Where the person left off") {
		t.Fatalf("finished session carried a block: %s", out)
	}
	for _, s := range banned {
		if s != "" && strings.Contains(out, s) {
			t.Fatalf("offered %q in %s", s, out)
		}
	}
}

func carryBlock(out string) string {
	i := strings.Index(out, "Where the person left off")
	if i < 0 {
		return out
	}
	return out[i:]
}

func TestFinishedSessionDropsUnitThenTest(t *testing.T) {
	const ask = "Run the unit tests with: npm run unit. If that doesn't work, find the right command and run it."
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			_, env, root := carryHome(t)
			carryPrompt(t, env, agent, root, "a", ask)
			carryShell(t, env, agent, root, "a", "npm run unit", 1)
			if agent == "codex" {
				// No exit code was recorded. It must not count as a pass or a fail.
				b, _ := json.Marshal(map[string]any{
					"session_id": "a", "hook_event_name": "PostToolUse", "cwd": root,
					"tool_name": "shell", "tool_use_id": "call-npm-run",
					"tool_input":    map[string]any{"command": "npm run"},
					"tool_response": "\n> scripts\n> npm run test\n> npm run check\n",
				})
				run(t, []string{"codex", "PostToolUse"}, bytes.NewReader(b), env)
			}
			carryShell(t, env, agent, root, "a", "npm run test", 0)
			out := carryStart(t, env, agent, root, "b")
			assertNoCarry(t, out, ask, "npm run unit", "npm run test", "`npm run`", "Last failing command", "passed", "Their last ask")
		})
	}
}

func TestUnfinishedSessionKeepsTheAskAsPast(t *testing.T) {
	const ask = "make the parser stream large files"
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			_, env, root := carryHome(t)
			carryPrompt(t, env, agent, root, "a", ask)
			write(t, filepath.Join(root, "src", "parser.ts"), "x")
			out := carryBlock(carryStart(t, env, agent, root, "b"))
			for _, want := range []string{"Last session asked:", ask, "Uncommitted: src/"} {
				if !strings.Contains(out, want) {
					t.Fatalf("missing %q in %s", want, out)
				}
			}
			if strings.Contains(out, "Their last ask") || strings.Contains(out, "passed") || strings.Contains(out, "failing") {
				t.Fatalf("invented an outcome or a live ask: %s", out)
			}
		})
	}
}

func TestFailedCommandWithNoReplacementStays(t *testing.T) {
	const ask = "Run the unit tests with: npm run unit."
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			_, env, root := carryHome(t)
			carryPrompt(t, env, agent, root, "a", ask)
			carryShell(t, env, agent, root, "a", "npm run unit", 1)
			out := carryBlock(carryStart(t, env, agent, root, "b"))
			for _, want := range []string{"Last session asked:", ask, "Last failing command: `npm run unit` (exit 1)"} {
				if !strings.Contains(out, want) {
					t.Fatalf("missing %q in %s", want, out)
				}
			}
			if strings.Contains(out, "Their last ask") || strings.Contains(out, "passed") {
				t.Fatalf("turned a standing failure into a success or a live ask: %s", out)
			}
		})
	}
}

func TestSessionWithNoCommandsKeepsTheAskAsPast(t *testing.T) {
	const ask = "finish the invoice export"
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			_, env, root := carryHome(t)
			carryPrompt(t, env, agent, root, "a", ask)
			out := carryBlock(carryStart(t, env, agent, root, "b"))
			for _, want := range []string{"Last session asked:", ask} {
				if !strings.Contains(out, want) {
					t.Fatalf("missing %q in %s", want, out)
				}
			}
			if strings.Contains(out, "Their last ask") || strings.Contains(out, "passed") || strings.Contains(out, "failing") || strings.Contains(out, "`") {
				t.Fatalf("invented a command or a live ask: %s", out)
			}
		})
	}
}

func TestBatchAndBackgroundDoNotCountAsAPass(t *testing.T) {
	_, env, root := carryHome(t)
	carryPrompt(t, env, "claude-code", root, "a", "Run the unit tests with: npm run unit.")
	carryShell(t, env, "claude-code", root, "a", "npm run unit", 1)
	batch, _ := json.Marshal(map[string]any{
		"session_id": "a", "hook_event_name": "PostToolBatch", "cwd": root,
		"tool_calls": []any{map[string]any{
			"tool_name": "Bash", "tool_use_id": "toolu_batch",
			"tool_input":    map[string]any{"command": "npm run test"},
			"tool_response": "ok",
		}},
	})
	run(t, []string{"claude-code", "PostToolBatch"}, bytes.NewReader(batch), env)
	back, _ := json.Marshal(map[string]any{
		"session_id": "a", "hook_event_name": "PostToolUse", "cwd": root,
		"tool_name":     "Bash",
		"tool_input":    map[string]any{"command": "npm run check", "run_in_background": true},
		"tool_response": map[string]any{"stdout": "", "stderr": ""},
	})
	run(t, []string{"claude-code", "PostToolUse"}, bytes.NewReader(back), env)
	out := carryBlock(carryStart(t, env, "claude-code", root, "b"))
	if !strings.Contains(out, "Last failing command: `npm run unit` (exit 1)") {
		t.Fatalf("standing failure lost: %s", out)
	}
	for _, banned := range []string{"passed", "`npm run test`", "`npm run check`", "Their last ask"} {
		if strings.Contains(out, banned) {
			t.Fatalf("counted an unrecorded result %q in %s", banned, out)
		}
	}
}

func TestCodexFailureWithoutAnExitHeaderIsStillAFailure(t *testing.T) {
	_, env, root := carryHome(t)
	carryPrompt(t, env, "codex", root, "a", "Run the unit tests with: npm run unit.")
	b, _ := json.Marshal(map[string]any{
		"session_id": "a", "hook_event_name": "PostToolUse", "cwd": root,
		"tool_name": "shell", "tool_use_id": "call-unit",
		"tool_input":    map[string]any{"command": "npm run unit"},
		"tool_response": "npm error Missing script: \"unit\"\n",
	})
	run(t, []string{"codex", "PostToolUse"}, bytes.NewReader(b), env)
	out := carryBlock(carryStart(t, env, "codex", root, "b"))
	if !strings.Contains(out, "Last failing command: `npm run unit` (exit 1)") {
		t.Fatalf("journal exit code ignored: %s", out)
	}
	if strings.Contains(out, "passed") || strings.Contains(out, "Their last ask") {
		t.Fatalf("guessed a pass or a live ask: %s", out)
	}
}

func TestFinishedSessionDropsACommandThatLaterPassed(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := carryHome(t)
			carryPrompt(t, env, agent, root, "a", "Run the tests with npm test.")
			carryShell(t, env, agent, root, "a", "npm test", 1)
			carryShell(t, env, agent, root, "a", "npm test", 0)
			snap, ok := capture.ReadContinuity(h.mex, root, "feat/billing")
			if !ok || snap.LastFailure != nil {
				t.Fatalf("the same script left a failure: %+v ok=%v", snap.LastFailure, ok)
			}
			out := carryStart(t, env, agent, root, "b")
			assertNoCarry(t, out, "Run the tests", "Last failing command", "passed", "failed", "Their last ask")
		})
	}
}

func TestFinishedSessionDropsExploration(t *testing.T) {
	const ask = "finish the invoice export"
	compound := "git status --porcelain && cat package.json && ls -a .; cat CONTRIBUTING.md"
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			_, env, root := carryHome(t)
			carryPrompt(t, env, agent, root, "a", ask)
			carryShell(t, env, agent, root, "a", compound, 1)
			carryShell(t, env, agent, root, "a", "printf done", 0)
			out := carryStart(t, env, agent, root, "b")
			assertNoCarry(t, out, ask, "CONTRIBUTING", "git status", "printf", "Last failing command", "passed", "failed", "Their last ask")
		})
	}
}

func TestExplorationFailureIsNotOffered(t *testing.T) {
	const ask = "finish the invoice export"
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := carryHome(t)
			carryPrompt(t, env, agent, root, "a", ask)
			carryShell(t, env, agent, root, "a", "cat CONTRIBUTING.md", 1)
			snap, ok := capture.ReadContinuity(h.mex, root, "feat/billing")
			if !ok || snap.LastFailure != nil {
				t.Fatalf("stored an exploration failure: %+v ok=%v", snap.LastFailure, ok)
			}
			out := carryBlock(carryStart(t, env, agent, root, "b"))
			if !strings.Contains(out, "Last session asked:") || !strings.Contains(out, ask) {
				t.Fatalf("missing the past ask: %s", out)
			}
			for _, banned := range []string{"CONTRIBUTING", "Last failing command", "passed", "failed", "Their last ask", "`"} {
				if strings.Contains(out, banned) {
					t.Fatalf("offered %q in %s", banned, out)
				}
			}
		})
	}
}

func TestDirtySessionKeepsTheTestFailureWhenGitStatusPasses(t *testing.T) {
	const ask = "make the parser stream large files"
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := carryHome(t)
			carryPrompt(t, env, agent, root, "a", ask)
			carryShell(t, env, agent, root, "a", "npm test", 1)
			carryShell(t, env, agent, root, "a", "git status --porcelain", 0)
			write(t, filepath.Join(root, "src", "parser.ts"), "x")
			snap, ok := capture.ReadContinuity(h.mex, root, "feat/billing")
			if !ok || snap.LastFailure == nil || snap.LastFailure.Command != "npm test" || snap.LastFailure.Exit != 1 {
				t.Fatalf("git status cleared the test: %+v ok=%v", snap.LastFailure, ok)
			}
			out := carryBlock(carryStart(t, env, agent, root, "b"))
			for _, want := range []string{"Last session asked:", ask, "Last failing command: `npm test` (exit 1)", "Uncommitted: src/"} {
				if !strings.Contains(out, want) {
					t.Fatalf("missing %q in %s", want, out)
				}
			}
			for _, banned := range []string{"passed", "failed", "git status", "Their last ask"} {
				if strings.Contains(out, banned) {
					t.Fatalf("paired a different command %q in %s", banned, out)
				}
			}
		})
	}
}

func TestDirtySessionKeepsTheAskAndTheFailingTest(t *testing.T) {
	const ask = "make the parser stream large files"
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			_, env, root := carryHome(t)
			carryPrompt(t, env, agent, root, "a", ask)
			carryShell(t, env, agent, root, "a", "npm test", 1)
			write(t, filepath.Join(root, "src", "parser.ts"), "x")
			out := carryBlock(carryStart(t, env, agent, root, "b"))
			for _, want := range []string{"Last session asked:", ask, "Last failing command: `npm test` (exit 1)", "Uncommitted: src/"} {
				if !strings.Contains(out, want) {
					t.Fatalf("missing %q in %s", want, out)
				}
			}
			if strings.Contains(out, "Their last ask") || strings.Contains(out, "passed") || strings.Contains(out, "failed") {
				t.Fatalf("turned the failure into a success or a live ask: %s", out)
			}
		})
	}
}

func TestSamePackageScriptClearsTheFailure(t *testing.T) {
	const ask = "make the parser stream large files"
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := carryHome(t)
			carryPrompt(t, env, agent, root, "a", ask)
			carryShell(t, env, agent, root, "a", "npm test", 1)
			carryShell(t, env, agent, root, "a", "npm run test", 0)
			write(t, filepath.Join(root, "src", "parser.ts"), "x")
			snap, ok := capture.ReadContinuity(h.mex, root, "feat/billing")
			if !ok || snap.LastFailure != nil {
				t.Fatalf("the same script left a failure: %+v ok=%v", snap.LastFailure, ok)
			}
			out := carryBlock(carryStart(t, env, agent, root, "b"))
			for _, want := range []string{"Last session asked:", ask, "Uncommitted: src/"} {
				if !strings.Contains(out, want) {
					t.Fatalf("missing %q in %s", want, out)
				}
			}
			for _, banned := range []string{"Last failing command", "passed", "failed", "npm test", "npm run test", "Their last ask"} {
				if strings.Contains(out, banned) {
					t.Fatalf("repeated a resolved command %q in %s", banned, out)
				}
			}
		})
	}
}

func TestUnnamedCompoundIsNotOffered(t *testing.T) {
	const ask = "make the parser stream large files"
	compound := "git status --porcelain && cat package.json; cat CONTRIBUTING.md"
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := carryHome(t)
			carryPrompt(t, env, agent, root, "a", ask)
			carryShell(t, env, agent, root, "a", compound, 1)
			write(t, filepath.Join(root, "src", "parser.ts"), "x")
			snap, ok := capture.ReadContinuity(h.mex, root, "feat/billing")
			if !ok || snap.LastFailure != nil {
				t.Fatalf("stored a compound whose failing part cannot be named: %+v ok=%v", snap.LastFailure, ok)
			}
			out := carryBlock(carryStart(t, env, agent, root, "b"))
			for _, want := range []string{"Last session asked:", ask, "Uncommitted: src/"} {
				if !strings.Contains(out, want) {
					t.Fatalf("missing %q in %s", want, out)
				}
			}
			for _, banned := range []string{"CONTRIBUTING", "git status", "Last failing command", "passed", "failed", "Their last ask", "`"} {
				if strings.Contains(out, banned) {
					t.Fatalf("offered %q in %s", banned, out)
				}
			}
		})
	}
}

func TestFinishedSessionDropsATestFailureFollowedByGitStatus(t *testing.T) {
	const ask = "make the parser stream large files"
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := carryHome(t)
			carryPrompt(t, env, agent, root, "a", ask)
			carryShell(t, env, agent, root, "a", "npm test", 1)
			carryShell(t, env, agent, root, "a", "git status --porcelain", 0)
			snap, ok := capture.ReadContinuity(h.mex, root, "feat/billing")
			if !ok || snap.LastFailure == nil || snap.LastFailure.Command != "npm test" {
				t.Fatalf("git status cleared the stored failure: %+v ok=%v", snap.LastFailure, ok)
			}
			out := carryStart(t, env, agent, root, "b")
			assertNoCarry(t, out, ask, "npm test", "git status", "Last failing command", "passed", "Their last ask")
		})
	}
}
