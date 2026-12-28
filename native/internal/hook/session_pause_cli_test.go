package hook

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	localrecord "github.com/mex-memory/mex/native/record"
)

func terminalPause(t *testing.T, env Env, cwd, session string, paused bool) (pauseResponse, int) {
	t.Helper()
	req, _ := json.Marshal(map[string]any{"cwd": cwd, "session": session, "paused": paused})
	var out bytes.Buffer
	code := Run([]string{"--session-pause"}, bytes.NewReader(req), &out, &bytes.Buffer{}, env)
	var res pauseResponse
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("%d %q", code, out.String())
	}
	if (code == 0) != res.OK {
		t.Fatalf("exit %d for %+v", code, res)
	}
	return res, code
}

func recordedPause(t *testing.T, h home, session string) bool {
	t.Helper()
	s, err := localrecord.FindSession(filepath.Join(h.recordDirectory(), "hooks.db"), session)
	if err != nil {
		t.Fatal(err)
	}
	return s != nil && s.Paused
}

func TestTerminalPauseActsOnThisCheckoutsMostRecentLiveSession(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			elsewhere := repo(t, t.TempDir())
			register(t, h, elsewhere, "g-fedcba9876543210fedcba98", "on", "")
			now := time.Now()
			h.beat(agent, "stale", root, true, now.Add(-30*time.Hour))
			h.beat(agent, "live", filepath.Join(root, "src"), true, now.Add(-10*time.Minute))
			h.beat(agent, "other-repo", elsewhere, true, now.Add(-2*time.Minute))
			h.beat(agent, "ended", root, true, now.Add(-time.Minute))
			h.endBeat(agent, "ended", now.Add(-time.Minute))
			res, _ := terminalPause(t, env, root, "", true)
			name := localrecord.AgentName(agent)
			if !res.OK || !res.Changed || res.Session != "live" || res.Agent != agent ||
				!strings.HasPrefix(res.Message, "Paused MEX for the "+name+" session live (last active ") ||
				!strings.HasSuffix(res.Message, "Run mex resume here, or type it in that session, to turn it back on.") {
				t.Fatalf("%+v", res)
			}
			for session, want := range map[string]bool{"live": true, "stale": false, "other-repo": false, "ended": false} {
				if sessionPaused(h.recordDirectory(), agent, session) != want {
					t.Fatalf("%s paused=%v", session, !want)
				}
			}
			if !recordedPause(t, h, "live") {
				t.Fatal("the record does not hold the pause")
			}
			// The session's own hooks now hold MEX back, as after a typed pause.
			payload, _ := json.Marshal(map[string]string{"session_id": "live", "cwd": root, "prompt": "fix the bug"})
			if _, out := run(t, []string{agent, "UserPromptSubmit"}, strings.NewReader(string(payload)), env); out != "{}\n" {
				t.Fatalf("paused session still served: %s", out)
			}
			if again, _ := terminalPause(t, env, root, "", true); !again.OK || again.Changed || !strings.Contains(again.Message, "is already paused") {
				t.Fatalf("%+v", again)
			}
			res, _ = terminalPause(t, env, root, "", false)
			if !res.OK || !res.Changed || res.Session != "live" || res.Paused || !strings.HasPrefix(res.Message, "Resumed MEX for the "+name+" session live") ||
				sessionPaused(h.recordDirectory(), agent, "live") || recordedPause(t, h, "live") {
				t.Fatalf("%+v", res)
			}
			if res, code := terminalPause(t, env, root, "", false); res.OK || code != 1 || res.Message != "No session in this checkout is paused. Nothing to resume." {
				t.Fatalf("%+v", res)
			}
		})
	}
}

func TestTerminalResumeFindsTheTypedPauseAfterItsHooksWentQuiet(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	now := time.Now()
	h.beat("codex", "quiet", root, true, now.Add(-3*time.Hour))
	payload, _ := json.Marshal(map[string]string{"session_id": "quiet", "cwd": root, "prompt": "mex pause"})
	run(t, []string{"codex", "UserPromptSubmit"}, strings.NewReader(string(payload)), env)
	// A newer session that is not paused must not hide the paused one.
	h.beat("claude-code", "busy", root, true, now)
	res, _ := terminalPause(t, env, root, "", false)
	if !res.OK || res.Session != "quiet" || res.Agent != "codex" || sessionPaused(h.recordDirectory(), "codex", "quiet") {
		t.Fatalf("%+v", res)
	}
}

func TestTerminalPauseSaysWhenThereIsNothingToActOn(t *testing.T) {
	h, env := fakeHome(t, true)
	if res, code := terminalPause(t, env, t.TempDir(), "", true); res.OK || code != 1 || !strings.Contains(res.Message, "MEX isn't on in this folder") {
		t.Fatalf("%+v", res)
	}
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	h.beat("claude-code", "stale", root, true, time.Now().Add(-30*time.Hour))
	if res, _ := terminalPause(t, env, root, "", true); res.OK || !strings.HasPrefix(res.Message, "No Claude Code or Codex session is running in this checkout.") {
		t.Fatalf("%+v", res)
	}
	if sessionPaused(h.recordDirectory(), "claude-code", "stale") {
		t.Fatal("paused a session that wasn't live")
	}
	if res, _ := terminalPause(t, env, root, "missing", true); res.OK || res.Message != "No MEX session missing on this machine. Nothing changed." {
		t.Fatalf("%+v", res)
	}
	// Named by id, an older session is paused on purpose.
	if res, _ := terminalPause(t, env, root, "stale", true); !res.OK || !res.Changed || !sessionPaused(h.recordDirectory(), "claude-code", "stale") {
		t.Fatalf("%+v", res)
	}
}

func TestTerminalResumeNamesABroaderOffThatStillHolds(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	h.beat("claude-code", "s", root, true, time.Now())
	terminalPause(t, env, root, "", true)
	register(t, h, root, projectID, "off", "")
	if res, _ := terminalPause(t, env, root, "", false); !res.OK || !res.RepoOff || !strings.HasSuffix(res.Message, "MEX is still off for this repo; mex on turns it back on.") {
		t.Fatalf("%+v", res)
	}
	terminalPause(t, env, root, "s", true)
	write(t, filepath.Join(h.mex, "controls.json"), `{"version":1,"off":true,"capture":true}`)
	if res, _ := terminalPause(t, env, root, "s", false); !res.OK || !res.GlobalOff || !strings.HasSuffix(res.Message, "MEX is still off everywhere; mex on --all turns it back on.") {
		t.Fatalf("%+v", res)
	}
}

func TestTerminalPauseThatCannotBeSavedChangesNothing(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	h.beat("claude-code", "s", root, true, time.Now())
	write(t, filepath.Join(h.recordDirectory(), "hook-paused"), "not a directory")
	res, code := terminalPause(t, env, root, "", true)
	if res.OK || code != 1 || res.Changed || !strings.Contains(res.Message, "Nothing changed") || recordedPause(t, h, "s") {
		t.Fatalf("%+v", res)
	}
}

// A person's pause waits out a store that other writers keep busy for longer
// than a hook may wait. The typed pause runs inside a hook and still gives up.
func TestTerminalPauseOutwaitsABusyStore(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	prepareStore(t, h)
	h.beat("claude-code", "s", root, true, time.Now())
	db, err := sql.Open("sqlite", filepath.Join(h.recordDirectory(), "hooks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec("BEGIN IMMEDIATE"); err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(map[string]string{"session_id": "s", "cwd": root, "prompt": "mex pause"})
	run(t, []string{"claude-code", "UserPromptSubmit"}, strings.NewReader(string(payload)), env)
	if recordedPause(t, h, "s") || sessionPaused(h.recordDirectory(), "claude-code", "s") {
		t.Fatal("a typed pause was saved while the store was locked")
	}
	released := make(chan error, 1)
	go func() {
		time.Sleep(2 * localrecord.WriterBusyTimeoutMS * time.Millisecond)
		_, err := db.Exec("COMMIT")
		released <- err
	}()
	res, _ := terminalPause(t, env, root, "", true)
	if err := <-released; err != nil {
		t.Fatal(err)
	}
	if !res.OK || !res.Changed || !recordedPause(t, h, "s") {
		t.Fatalf("%+v", res)
	}
}

func TestTypedPauseLinesSayOnlyWhatIsTrue(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			send := func(prompt string) string {
				t.Helper()
				payload, _ := json.Marshal(map[string]string{"session_id": "s", "cwd": root, "prompt": prompt})
				_, out := run(t, []string{agent, "UserPromptSubmit"}, strings.NewReader(string(payload)), env)
				var reply struct{ Reason string }
				if err := json.Unmarshal([]byte(out), &reply); err != nil || len(reply.Reason) >= 120 || strings.Contains(reply.Reason, "\n") {
					t.Fatalf("%q: %s", prompt, out)
				}
				return reply.Reason
			}
			for _, step := range []struct{ prompt, want string }{
				{"mex pause", "MEX · Paused for this session · type mex resume to turn MEX back on"},
				{"mex resume", "MEX · Resumed for this session · type mex what to see more"},
			} {
				if got := send(step.prompt); got != step.want {
					t.Fatalf("%q: %q", step.prompt, got)
				}
			}
			register(t, h, root, projectID, "off", "")
			if got := send("mex pause"); got != "MEX · Paused for this session; MEX is also off for this repo · type mex resume to turn MEX back on" {
				t.Fatal(got)
			}
			if got := send("mex resume"); got != "MEX · Resumed for this session, but MEX is off for this repo · run mex on in a terminal" {
				t.Fatal(got)
			}
			register(t, h, root, projectID, "on", "")
			write(t, filepath.Join(h.mex, "controls.json"), `{"version":1,"off":true,"capture":true}`)
			if got := send("mex pause"); got != "MEX · Paused for this session; MEX is also off everywhere · type mex resume to turn MEX back on" {
				t.Fatal(got)
			}
			if got := send("mex resume"); got != "MEX · Resumed for this session, but MEX is off everywhere · run mex on --all in a terminal" {
				t.Fatal(got)
			}
		})
	}
}
