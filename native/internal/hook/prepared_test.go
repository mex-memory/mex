package hook

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/startup"
	"github.com/mex-memory/mex/native/record/place"
)

// The pre-reader owns exactly one payload. The ordinary handler still decides
// whether to capture, observe and touch the session.
func TestPreparedReadHonorsControls(t *testing.T) {
	for _, test := range []struct {
		name             string
		heartbeat, count bool
	}{
		{"on", true, true}, {"paused", false, false}, {"repo-off", false, false},
		{"global-off", false, false}, {"opt-out", true, false}, {"capture-off", true, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			state := "on"
			if test.name == "repo-off" {
				state = "off"
			}
			register(t, h, root, projectID, state, "")
			mex, err := place.RealPath(h.mex)
			if err != nil {
				t.Fatal(err)
			}
			write(t, filepath.Join(h.mex, "location"), mex)
			if test.name == "paused" {
				write(t, pausePath(h.mex, "claude-code", "r"), "")
			}
			if test.name == "global-off" {
				write(t, filepath.Join(h.mex, "controls.json"), `{"version":1,"off":true,"capture":true}`)
			}
			if test.name == "capture-off" {
				write(t, filepath.Join(h.mex, "hook-capture", projectID+".json"), `{"version":1,"enabled":false}`)
			}
			if test.name == "opt-out" {
				env = withEnv(env, map[string]string{"DO_NOT_TRACK": "1"})
			}
			body, err := json.Marshal(map[string]any{"session_id": "r", "hook_event_name": "PreToolUse", "cwd": root, "tool_name": "Read", "tool_input": map[string]string{"file_path": filepath.Join(root, "a.ts")}})
			if err != nil {
				t.Fatal(err)
			}
			when := time.Now()
			snapshot := startup.Prepare(body, true, "claude-code", "PreToolUse", env)
			beat := filepath.Join(h.heartbeatDir("claude-code"), "r")
			pending := filepath.Join(h.mex, "counters-pending")
			if exists(beat) || exists(pending) {
				t.Fatal("preparation wrote to disk")
			}
			if test.name == "on" && (!snapshot.Ready || !snapshot.Consent || !snapshot.Capture) {
				t.Fatal("missing read preflight")
			}
			if test.name == "capture-off" && (!snapshot.Consent || snapshot.Capture) {
				t.Fatal("lost project capture preference")
			}
			ch := make(chan startup.Snapshot, 1)
			ch <- snapshot
			untouched := strings.NewReader("unchanged")
			var out, errs bytes.Buffer
			code := RunPrepared([]string{"claude-code", "PreToolUse"}, untouched, &out, &errs, env, when, ch)
			if code != 0 || out.String() != "{}\n" || errs.Len() != 0 || untouched.Len() != len("unchanged") {
				t.Fatalf("reply %d %q %q", code, out.String(), errs.String())
			}
			if exists(beat) != test.heartbeat {
				t.Fatalf("heartbeat exists = %v", exists(beat))
			}
			data, _ := os.ReadFile(pending)
			if strings.Count(string(data), "agent:claude-code:hook.calls\t1\n") != map[bool]int{false: 0, true: 1}[test.count] {
				t.Fatalf("counter data = %q", data)
			}
		})
	}
}
