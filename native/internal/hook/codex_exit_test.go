package hook

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	localrecord "github.com/mex-memory/mex/native/record"
)

// Codex hooks carry a command's output but not its exit code; the rollout
// does. A live session ran the required tests, they exited 1, and Stop took
// the run as done. The code is now read from the rollout at Stop.
func TestCodexStopReadsAFailedCheckFromTheRollout(t *testing.T) {
	const session = "01a2604d-1594-79c0-bbc4-28ec551acc90"
	const call = "exec-78834f14-ee7f-4994-97df-bcc3d2aa1e15"
	completed := func(id, status string, code int) string {
		return fmt.Sprintf(`{"timestamp":"2026-12-10T14:14:07.336Z","ordinal":37,"type":"event_msg","payload":{"type":"item_completed","thread_id":%q,"turn_id":"t1","item":{"type":"CommandExecution","id":%q,"process_id":"9993","command":["powershell.exe","-Command",%q],"status":%q,"aggregated_output":"npm : File npm.ps1 cannot be loaded","exit_code":%d,"duration":{"secs":0,"nanos":293640600}}}}`,
			session, id, stopProofCommand, status, code)
	}
	meta := `{"timestamp":"2026-12-10T14:13:25.597Z","ordinal":0,"type":"session_meta","payload":{"session_id":"` + session + `","originator":"codex-tui","source":"cli"}}`
	// The model's own view of the call names the code too; only the host's item counts.
	output := `{"timestamp":"2026-12-10T14:14:08.089Z","ordinal":38,"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call_a5","output":[{"type":"input_text","text":"` + call + ` exit_code=0"}]}}`
	for _, c := range []struct {
		name     string
		rollout  []string
		place    string
		sendBack bool
	}{
		{"failed", []string{meta, completed(call, "failed", 1), output}, "sessions", true},
		{"missing package manager", []string{meta, completed(call, "failed", 127), output}, "sessions", false},
		{"passed", []string{meta, completed(call, "completed", 0), output}, "sessions", false},
		{"another call failed", []string{meta, completed("exec-other", "failed", 1), output}, "sessions", false},
		{"still running", []string{meta, completed(call, "in_progress", 1)}, "sessions", false},
		{"no rollout", nil, "sessions", false},
		{"outside the Codex folder", []string{meta, completed(call, "failed", 1)}, "elsewhere", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			h, env, root := subagentRepo(t, "codex")
			base := filepath.Join(h.codex, "sessions", "2026", "12", "10")
			if c.place == "elsewhere" {
				base = t.TempDir()
			}
			transcript := filepath.Join(base, "rollout-2026-12-10T19-43-14-"+session+".jsonl")
			if c.rollout != nil {
				write(t, transcript, strings.Join(c.rollout, "\n")+"\n")
			}
			payload := func(extra map[string]any) map[string]any {
				extra["transcript_path"] = transcript
				extra["permission_mode"] = "default"
				return extra
			}
			subagentEdit(t, env, "codex", session, root, "")
			personHook(t, env, "codex", "PostToolUse", session, root, payload(map[string]any{"tool_name": "Bash", "tool_use_id": call,
				"tool_input": map[string]any{"command": stopProofCommand}, "tool_response": "npm : File npm.ps1 cannot be loaded because running scripts is disabled on this system.\r\n"}))
			if c.name == "missing package manager" {
				t.Setenv("PATH", t.TempDir())
			}
			line, out := personHook(t, env, "codex", "Stop", session, root, payload(map[string]any{"turn_id": "t1", "stop_hook_active": false}))
			if c.name == "missing package manager" && (!strings.Contains(line, "npm") || !strings.Contains(line, "unverified")) {
				t.Fatalf("missing nonblocking notice: %s", out)
			}
			if got := strings.Contains(out, "sending you back once"); got != c.sendBack {
				t.Fatalf("send-back %v, want %v: %s", got, c.sendBack, out)
			}
		})
	}
}

// The rollout is read backward in 64 KiB chunks, newest first, up to 8 MiB.
// The call's item may be in the last chunk, cut by a chunk edge, a few MiB
// back, or past the cap (unknown).
func TestCodexRolloutExitReadsBackward(t *testing.T) {
	const session = "s-size"
	h, _ := fakeHome(t, true)
	h.codex = filepath.Join(t.TempDir(), ".codex")
	path := filepath.Join(h.codex, "sessions", "rollout-x-"+session+".jsonl")
	item := func(id string, code int) string {
		return fmt.Sprintf(`{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","id":%q,"status":"failed","aggregated_output":"%s","exit_code":%d}}}`+"\n", id, strings.Repeat("o", 3000), code)
	}
	// filler is whole lines of the given size; each names the call in other kinds of lines.
	filler := func(n int, id string) string {
		var b strings.Builder
		line := `{"type":"response_item","payload":{"type":"function_call_output","call_id":"` + id + `","output":"`
		for b.Len() < n {
			b.WriteString(line + strings.Repeat("z", 9000) + `"}}` + "\n")
		}
		return b.String()
	}
	meta := `{"type":"session_meta","payload":{"originator":"codex-tui"}}` + "\n"
	lookup := func(body, id string) (int, bool, time.Duration) {
		t.Helper()
		write(t, path, body)
		start := time.Now()
		code, ok := codexHostExit(h, contract.Event{Agent: "codex", SessionID: session, Transcript: path})(id, "")
		return code, ok, time.Since(start)
	}
	// In the last chunk.
	if code, ok, _ := lookup(meta+filler(1<<20, "exec-a")+item("exec-a", 1)+filler(2000, "exec-a"), "exec-a"); !ok || code != 1 {
		t.Fatalf("last chunk: %d %v", code, ok)
	}
	// Cut by the edge between the last chunk and the one before it.
	head := `{"type":"response_item","payload":{"type":"function_call_output","output":"`
	tailText := head + strings.Repeat("z", codexExitChunk-1500-len(head)-4) + `"}}` + "\n"
	if code, ok, _ := lookup(meta+filler(1<<20, "exec-b")+item("exec-b", 3)+tailText, "exec-b"); !ok || code != 3 {
		t.Fatalf("split: %d %v", code, ok)
	}
	if n := len(tailText); n >= codexExitChunk || n+len(item("exec-b", 3)) <= codexExitChunk {
		t.Fatalf("the item does not cross the edge: %d", n)
	}
	// 3 MiB back.
	code, ok, took := lookup(meta+item("exec-c", 2)+filler(3<<20, "exec-c"), "exec-c")
	if !ok || code != 2 {
		t.Fatalf("3 MiB back: %d %v", code, ok)
	}
	t.Logf("3 MiB back: %v", took)
	// Past the cap: unknown.
	if _, ok, _ := lookup(meta+item("exec-d", 2)+filler(codexExitCap+4096, "exec-d"), "exec-d"); ok {
		t.Fatal("read past the cap")
	}
	// An unfinished line at the end, and a rollout of one line without a newline.
	if code, ok, _ := lookup(meta+item("exec-e", 5)+`{"type":"event_msg","payload":{"ty`, "exec-e"); !ok || code != 5 {
		t.Fatalf("partial end: %d %v", code, ok)
	}
	if code, ok, _ := lookup(strings.TrimSuffix(item("exec-f", 6), "\n"), "exec-f"); !ok || code != 6 {
		t.Fatalf("one line: %d %v", code, ok)
	}
	if info, _ := os.Stat(path); info == nil {
		t.Fatal("no rollout")
	}
}

// A call's item is written just before its PostToolUse journals it, so the
// backward read stops once a chunk is older than a minute before that: a miss
// then costs about what a hit does. Lines without a readable time don't stop
// it, and an item a few MiB back inside the window is still found.
func TestCodexRolloutExitStopsAtTheTimeWindow(t *testing.T) {
	const session = "s-window"
	h, _ := fakeHome(t, true)
	h.codex = filepath.Join(t.TempDir(), ".codex")
	path := filepath.Join(h.codex, "sessions", "rollout-x-"+session+".jsonl")
	ev := contract.Event{Agent: "codex", SessionID: session, Transcript: path}
	journaled := time.Date(2026, 12, 10, 14, 14, 7, 748e6, time.UTC)
	lines := func(n int, at time.Time) string {
		var b strings.Builder
		for b.Len() < n {
			fmt.Fprintf(&b, `{"timestamp":%q,"type":"response_item","payload":{"type":"function_call_output","output":"%s"}}`+"\n", at.Format(time.RFC3339Nano), strings.Repeat("z", 9000))
		}
		return b.String()
	}
	item := func(id string, at time.Time) string {
		return fmt.Sprintf(`{"timestamp":%q,"type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","id":%q,"status":"failed","exit_code":1}}}`+"\n", at.Format(time.RFC3339Nano), id)
	}
	old, recent := journaled.Add(-10*time.Minute), journaled.Add(-time.Second)
	// A miss: 4 MiB of an older turn behind 200 KiB of this one.
	write(t, path, lines(4<<20, old)+lines(200<<10, recent))
	if _, ok, read := rolloutExit(filepath.Join(h.codex, "sessions"), ev, "exec-x", journaled); ok || read > 512<<10 {
		t.Fatalf("miss read %d bytes, found=%v", read, ok)
	}
	// No journal time, or lines with no time: the 8 MiB cap is the only bound.
	if _, _, read := rolloutExit(filepath.Join(h.codex, "sessions"), ev, "exec-x", time.Time{}); read < 4<<20 {
		t.Fatalf("without a time read only %d", read)
	}
	write(t, path, strings.ReplaceAll(lines(4<<20, old), `{"timestamp":`, `{"ts":`)+lines(200<<10, recent))
	if _, _, read := rolloutExit(filepath.Join(h.codex, "sessions"), ev, "exec-x", journaled); read < 4<<20 {
		t.Fatalf("untimed lines stopped the read at %d", read)
	}
	// 3 MiB back, inside the window.
	write(t, path, lines(1<<20, old)+item("exec-y", journaled.Add(-40*time.Second))+lines(3<<20, journaled.Add(-30*time.Second)))
	if code, ok, _ := rolloutExit(filepath.Join(h.codex, "sessions"), ev, "exec-y", journaled); !ok || code != 1 {
		t.Fatalf("3 MiB back: %d %v", code, ok)
	}
	// Through Stop's lookup, with the row's own time.
	write(t, path, lines(4<<20, old)+item("exec-z", recent)+lines(100<<10, recent))
	if code, ok := codexHostExit(h, ev)("exec-z", journaled.Format(time.RFC3339Nano)); !ok || code != 1 {
		t.Fatalf("lookup: %d %v", code, ok)
	}
}

// The app's hidden suggestions thread gets an empty reply at every event and
// leaves nothing behind: no session, no journal, no brief, no send-back. The
// same events with a rollout are a person's session.
func TestCodexHiddenThreadLeavesNoRecord(t *testing.T) {
	for _, hidden := range []bool{true, false} {
		t.Run(fmt.Sprint("hidden=", hidden), func(t *testing.T) {
			h, env, root := subagentRepo(t, "codex")
			const session = "01a26075-ed67-7000-8000-000000000000"
			extra := func(m map[string]any) map[string]any {
				m["permission_mode"] = "bypassPermissions"
				m["transcript_path"] = nil
				if !hidden {
					m["transcript_path"] = filepath.Join(h.codex, "sessions", "rollout-x-"+session+".jsonl")
				}
				return m
			}
			var replies []string
			for _, step := range []struct {
				event string
				extra map[string]any
			}{
				{"SessionStart", map[string]any{}},
				{"UserPromptSubmit", map[string]any{"prompt": "# Overview\n\nGenerate 0 to 3 hyperpersonalized suggestions for what this user can do"}},
				{"PostToolUse", map[string]any{"tool_name": "apply_patch", "tool_response": "Success. Updated the following files:\nM packages/api/src/routes.ts\n",
					"tool_input": map[string]any{"command": "*** Begin Patch\n*** Update File: packages/api/src/routes.ts\n@@\n-export {}\n+export const route = '/orders'\n*** End Patch"}}},
				{"Stop", map[string]any{"stop_hook_active": false}},
			} {
				if step.event == "PostToolUse" {
					write(t, filepath.Join(root, "packages", "api", "src", "routes.ts"), "export const route = '/orders'\n")
				}
				_, out := personHook(t, env, "codex", step.event, session, root, extra(step.extra))
				replies = append(replies, out)
			}
			hooks, err := localrecord.OpenHooks(localrecord.Location{Hooks: filepath.Join(h.mex, "hooks.db")})
			if err != nil {
				t.Fatal(err)
			}
			defer hooks.Close()
			s, _ := hooks.Session(session)
			rows, _ := hooks.JournalRows(session, 100)
			if hidden {
				for _, out := range replies {
					if out != "{}\n" {
						t.Fatalf("hidden thread got a reply: %q", replies)
					}
				}
				if s != nil || len(rows) != 0 {
					t.Fatalf("hidden thread recorded: %+v %+v", s, rows)
				}
				return
			}
			// A person's session that skips approvals is still served.
			if s == nil || len(rows) == 0 || !strings.Contains(replies[3], "sending you back once") {
				t.Fatalf("person's session lost: %+v %d %q", s, len(rows), replies)
			}
		})
	}
}

// A session end MEX never saw writes nothing. The Codex app's hidden thread
// ends with a payload that has no permission mode, so the adapter cannot skip
// it; before, its end alone left a heartbeat that started as it ended. A real
// session still closes, also when its heartbeat was pruned.
func TestSessionEndOfAnUnseenSessionWritesNothing(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		for _, seen := range []string{"never", "heartbeat", "row only"} {
			t.Run(agent+"/"+seen, func(t *testing.T) {
				h, env, root := subagentRepo(t, agent)
				const session = "01a260b5-0000-7000-8000-000000000000"
				beat := filepath.Join(h.heartbeatDir(agent), session)
				if seen != "never" {
					personHook(t, env, agent, "SessionStart", session, root, nil)
					personHook(t, env, agent, "UserPromptSubmit", session, root, map[string]any{"prompt": "fix the build"})
				}
				if seen == "row only" {
					if err := os.Remove(beat); err != nil {
						t.Fatal(err)
					}
				}
				// Codex's real end payload: no permission mode, and here no rollout.
				_, out := personHook(t, env, agent, "SessionEnd", session, root, map[string]any{"transcript_path": nil, "reason": "other"})
				data, err := os.ReadFile(beat)
				if seen == "never" {
					if out != "{}\n" || !errors.Is(err, os.ErrNotExist) {
						t.Fatalf("unseen end recorded: %q %v %s", out, err, data)
					}
					hooks, err := localrecord.OpenHooks(localrecord.Location{Hooks: filepath.Join(h.mex, "hooks.db")})
					if err != nil {
						t.Fatal(err)
					}
					defer hooks.Close()
					s, _ := hooks.Session(session)
					rows, _ := hooks.JournalRows(session, 100)
					if s != nil || len(rows) != 0 {
						t.Fatalf("unseen end recorded: %+v %+v", s, rows)
					}
					return
				}
				var file heartbeatFile
				if err != nil || json.Unmarshal(data, &file) != nil || file.Ended == "" {
					t.Fatalf("seen session did not close: %v %s", err, data)
				}
			})
		}
	}
}
