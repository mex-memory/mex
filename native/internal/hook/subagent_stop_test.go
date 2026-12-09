package hook

import (
	"path/filepath"
	"strings"
	"testing"

	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

// subagentEdit is the PostToolUse a subagent's edit of the API file sends:
// the main session's id plus the subagent's agent_id.
func subagentEdit(t *testing.T, env Env, agent, session, root, agentID string) {
	t.Helper()
	file := filepath.Join(root, "packages", "api", "src", "routes.ts")
	write(t, file, "export const route = '/orders'\n")
	payload := map[string]any{"tool_name": "Edit", "tool_use_id": "toolu_sub1", "agent_type": "general-purpose",
		"tool_input":    map[string]any{"file_path": file, "old_string": "export {}", "new_string": "export const route = '/orders'"},
		"tool_response": map[string]any{"filePath": file}}
	if agent == "codex" {
		payload = map[string]any{"tool_name": "apply_patch", "turn_id": "t1", "tool_response": "Success. Updated the following files:\nM packages/api/src/routes.ts\n",
			"tool_input": map[string]any{"command": "*** Begin Patch\n*** Update File: packages/api/src/routes.ts\n@@\n-export {}\n+export const route = '/orders'\n*** End Patch"}}
	}
	if agentID != "" {
		payload["agent_id"] = agentID
	}
	personHook(t, env, agent, "PostToolUse", session, root, payload)
}

func subagentRepo(t *testing.T, agent string) (home, Env, string) {
	t.Helper()
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	// The CI entry, with its one edit in a session that is not under test.
	seedStopProof(t, h, root, agent, "seed")
	return h, env, root
}

// M2: a subagent's edit was never checked, because the main Stop read only
// the main agent's record. A foreground subagent edits the API without
// running its tests; the main Stop sends the main agent back once, naming
// the file, and never again.
func TestStopChecksAForegroundSubagentsEdits(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			_, env, root := subagentRepo(t, agent)
			const session = "fg"
			subagentEdit(t, env, agent, session, root, "a92f9967819918727")
			line, out := personHook(t, env, agent, "Stop", session, root, nil)
			if !strings.Contains(out, "sending you back once") || !strings.Contains(out, "packages/api/src/routes.ts") || !strings.Contains(line, stopProofCommand) {
				t.Fatalf("the subagent's edit was not checked: %q %s", line, out)
			}
			if _, out := personHook(t, env, agent, "Stop", session, root, map[string]any{"stop_hook_active": true}); strings.Contains(out, "sending you back") {
				t.Fatalf("sent back twice: %s", out)
			}
			subagentEdit(t, env, agent, session, root, "a92f9967819918727")
			if _, out := personHook(t, env, agent, "Stop", session, root, nil); strings.Contains(out, "sending you back") {
				t.Fatalf("sent back again in a later turn: %s", out)
			}
		})
	}
}

// A background subagent edits after the main agent's first Stop. The Stop
// after its result comes back checks the edit.
func TestStopChecksABackgroundSubagentAfterItsResult(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			_, env, root := subagentRepo(t, agent)
			const session = "bg"
			if _, out := personHook(t, env, agent, "Stop", session, root, nil); strings.Contains(out, "sending you back") {
				t.Fatalf("nothing was edited yet: %s", out)
			}
			subagentEdit(t, env, agent, session, root, "a5b0c1d2e3f405162")
			if _, out := personHook(t, env, agent, "Stop", session, root, nil); !strings.Contains(out, "packages/api/src/routes.ts") {
				t.Fatalf("the background subagent's edit was not checked: %s", out)
			}
		})
	}
}

// What must not happen: a subagent that ran the tests after its edit, or a
// main agent that ran them after the subagent's edit, is not sent back.
func TestStopTakesTheSubagentsOwnTestRun(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		for _, runner := range []string{"subagent", "main"} {
			t.Run(agent+"/"+runner, func(t *testing.T) {
				_, env, root := subagentRepo(t, agent)
				const session, agentID = "ran", "a92f9967819918727"
				subagentEdit(t, env, agent, session, root, agentID)
				tool := "Bash"
				if agent == "codex" {
					tool = "command_execution"
				}
				run := env
				if runner == "subagent" {
					postSubagentShell(t, run, agent, tool, root, session, agentID, stopProofCommand)
				} else if code, _, stderr := postShell(t, run, agent, tool, root, session, stopProofCommand, 0); code != 0 || stderr != "" {
					t.Fatal(code, stderr)
				}
				if _, out := personHook(t, env, agent, "Stop", session, root, nil); strings.Contains(out, "sending you back") {
					t.Fatalf("sent back although the tests ran: %s", out)
				}
			})
		}
	}
}

func postSubagentShell(t *testing.T, env Env, agent, tool, root, session, agentID, command string) {
	t.Helper()
	payload := map[string]any{"tool_name": tool, "agent_id": agentID, "duration_ms": 1000, "tool_input": map[string]any{"command": command}}
	if agent == "codex" {
		payload["turn_id"] = "t1"
		payload["tool_response"] = "Exit code: 0\nWall time: 1 seconds\nOutput:\ndone\n"
	} else {
		payload["tool_response"] = map[string]any{"stdout": "done", "stderr": "", "interrupted": false}
	}
	personHook(t, env, agent, "PostToolUse", session, root, payload)
}

// After the send-back the main agent can hand the chore to a subagent. Its
// run settles the send-back as done.
func TestStopCountsASubagentsRunAfterTheSendBack(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := subagentRepo(t, agent)
			const session = "handed"
			subagentEdit(t, env, agent, session, root, "a92f9967819918727")
			if _, out := personHook(t, env, agent, "Stop", session, root, nil); !strings.Contains(out, "sending you back once") {
				t.Fatal(out)
			}
			tool := "Bash"
			if agent == "codex" {
				tool = "command_execution"
			}
			postSubagentShell(t, env, agent, tool, root, session, "a0000000000000002", stopProofCommand)
			personHook(t, env, agent, "Stop", session, root, map[string]any{"stop_hook_active": true})
			events, _, err := localrecord.ReadSessionActivity(hooksLocation(h, h.mex).Hooks, agent, session, root)
			if err != nil || len(events) != 2 || events[0].Outcome != "followed" || events[1].Outcome != "followed" {
				t.Fatalf("%+v %v", events, err)
			}
		})
	}
}
