package hook

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"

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

// The send-back names who made the edit: "Your subagent edited" when only a
// subagent edited the file this turn, "You edited" when the main agent did
// too, in either order. The person's line is the same either way.
func TestStopReasonNamesTheSubagentWhenOnlyItEdited(t *testing.T) {
	const sub = "a92f9967819918727"
	for _, agent := range []string{"claude-code", "codex"} {
		for _, c := range []struct {
			name    string
			editors []string
			want    string
		}{
			{"subagent only", []string{sub}, "Your subagent edited `packages/api/src/routes.ts`"},
			{"main then subagent", []string{"", sub}, "You edited `packages/api/src/routes.ts`"},
			{"subagent then main", []string{sub, ""}, "You edited `packages/api/src/routes.ts`"},
			{"main only", []string{""}, "You edited `packages/api/src/routes.ts`"},
		} {
			t.Run(agent+"/"+c.name, func(t *testing.T) {
				_, env, root := subagentRepo(t, agent)
				const session = "who"
				for _, id := range c.editors {
					subagentEdit(t, env, agent, session, root, id)
				}
				line, out := personHook(t, env, agent, "Stop", session, root, nil)
				if !strings.Contains(out, c.want) {
					t.Fatalf("reason does not say %q: %s", c.want, out)
				}
				if strings.Contains(out, "Your subagent") != (c.name == "subagent only") {
					t.Fatalf("wrong editor named: %s", out)
				}
				if c.name == "subagent only" && (strings.Contains(out, "You edited") || !strings.Contains(out, "since the subagent's last edit")) {
					t.Fatalf("subagent's edit read as the main agent's: %s", out)
				}
				if want := "MEX · asked the agent to run " + stopProofCommand; !strings.HasPrefix(line, want) {
					t.Fatalf("person line changed: %q", line)
				}
			})
		}
	}
}

// A long session can have run many subagents. Their edit files stay, but a
// file not written since the last Stop holds nothing new: the Stop checks
// keep working past 64 such files. More than 64 files written since the last
// Stop are still too many to read, and that Stop stays quiet.
func TestStopKeepsCheckingAfterManyFinishedSubagents(t *testing.T) {
	for _, c := range []struct {
		name     string
		age      time.Duration
		sendBack bool
	}{
		{"70 finished before the last stop", -time.Hour, true},
		{"65 written since the last stop", 0, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			h, env, root := subagentRepo(t, "claude-code")
			const session = "many"
			personHook(t, env, "claude-code", "UserPromptSubmit", session, root, map[string]any{"prompt": "tidy the routes"})
			if _, out := personHook(t, env, "claude-code", "Stop", session, root, nil); strings.Contains(out, "sending you back") {
				t.Fatalf("nothing was edited yet: %s", out)
			}
			n := 70
			if c.age == 0 {
				n = 65
			}
			dir := filepath.Dir(changedPath(h.mex, contract.Event{Agent: "claude-code", SessionID: session}))
			at := time.Now().Add(c.age)
			for i := range n {
				file := filepath.Join(dir, session+".a"+strconv.Itoa(1000+i)+".json")
				write(t, file, "{}")
				if err := os.Chtimes(file, at, at); err != nil {
					t.Fatal(err)
				}
			}
			subagentEdit(t, env, "claude-code", session, root, "a92f9967819918727")
			_, out := personHook(t, env, "claude-code", "Stop", session, root, nil)
			if got := strings.Contains(out, "sending you back once"); got != c.sendBack {
				t.Fatalf("send-back %v, want %v: %s", got, c.sendBack, out)
			}
		})
	}
}
