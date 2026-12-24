package hook

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/adapter/claude"
	"github.com/mex-memory/mex/native/internal/meters"
	"github.com/mex-memory/mex/native/internal/rapid"
	"github.com/mex-memory/mex/native/internal/startup"
	"github.com/mex-memory/mex/native/record/place"
)

// A main-session read intent must remain inert apart from its heartbeat,
// ordinary observation, and reply. Disable early completion if this changes.
func TestPlainReadEffectContract(t *testing.T) {
	for _, file := range []string{"src/read.go", ".env", "docs/note with spaces.md", "tests/日本語.ts"} {
		t.Run(file, func(t *testing.T) {
			h, env := fakeHome(t, true)
			t.Setenv("MEX_HOME", h.user)
			t.Setenv("MEX_LEVERS", "off")
			t.Setenv("MEX_HOOK_RECORD", "")
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			mex, err := place.RealPath(h.mex)
			if err != nil {
				t.Fatal(err)
			}
			write(t, filepath.Join(h.mex, "location"), mex)
			// Use WalkDir's spelling even when place.RealPath folds case.
			pending := filepath.Join(h.mex, meters.PendingCountersName)
			// Force a flush handoff, keeping stdout and the database out of this test.
			seed := strings.Repeat("\n", meters.Flush-1)
			write(t, pending, seed)
			filePath := filepath.Join(root, file)
			write(t, filePath, "sample\n")
			body, err := json.Marshal(map[string]any{
				"session_id": "fixture", "hook_event_name": "PreToolUse", "cwd": root,
				"tool_name": "Read", "tool_use_id": "fixture-tool",
				"tool_input": map[string]any{"file_path": filePath, "offset": 1, "limit": 10},
			})
			if err != nil {
				t.Fatal(err)
			}
			p := startup.Prepare(body, true, "claude-code", "PreToolUse", env)
			if !p.Ready || !p.Consent || !p.Capture || p.Paused || !p.Track {
				t.Fatal("fixture is not active")
			}
			h.prepared = &p
			h.usageLocation = func() (place.Location, bool) { return p.Usage, p.Track }
			h.afterOutput = func(func()) { t.Error("new post-reply callback") }
			h.afterRun = func(func()) { t.Error("new after-run callback") }
			h.deliveryError = func(err error) { t.Error(err) }
			inventory := func() map[string][sha256.Size]byte {
				data := map[string][sha256.Size]byte{}
				for _, dir := range []string{h.user, root} {
					err := filepath.WalkDir(dir, func(path string, entry os.DirEntry, err error) error {
						if err != nil || entry.IsDir() {
							return err
						}
						b, err := os.ReadFile(path)
						data[path] = sha256.Sum256(b)
						return err
					})
					if err != nil {
						t.Fatal(err)
					}
				}
				return data
			}
			original := inventory()
			calls := 0
			when := time.Now()
			out := handle("claude-code", "PreToolUse", body, true, h, when, func(agent string, start, failed bool) {
				calls++
				if agent != "claude-code" || start || failed {
					t.Error("unexpected observation", agent, start, failed)
				}
			})
			if calls != 1 || string(out) != "{}\n" {
				t.Fatal(calls, string(out))
			}
			heartbeat := filepath.Join(h.heartbeatDir("claude-code"), "fixture")
			beat, err := os.ReadFile(heartbeat)
			if err != nil {
				t.Fatal(err)
			}
			original[heartbeat] = sha256.Sum256(beat)
			if !reflect.DeepEqual(inventory(), original) {
				t.Fatal("full handler left additional effects")
			}
			if err = os.Remove(heartbeat); err != nil {
				t.Fatal(err)
			}

			g := rapid.Arm(rapid.Config{Budget: 9 * time.Second, SlowMark: time.Hour}, "claude-code", "PreToolUse", when, io.Discard, nil, nil, nil)
			defer g.Finish()
			a := rapid.Context{Guard: g, Slow: make(chan struct{}), Delegate: make(chan struct{})}
			a.Process(claude.Profile{}, p, when, func() time.Time { return when })
			if !a.Handled || a.Late || a.Failure != nil || a.Flush == nil || len(a.Flush) != 0 || !bytes.Equal(a.Reply, out) {
				t.Fatal("unexpected early completion", a.Handled, a.Late, a.Failure, a.Flush, string(a.Reply))
			}
			records, err := os.ReadFile(pending)
			if err != nil {
				t.Fatal(err)
			}
			additions := strings.TrimPrefix(string(records), seed)
			if additions == string(records) || strings.Count(additions, "\n") != 2 ||
				strings.Count(additions, "agent:claude-code:hook.calls\t1\n") != 1 ||
				strings.Count(additions, "agent:claude-code:hook.ms.") != 1 ||
				strings.Count(additions, "\t1\n") != 2 {
				t.Fatal("wrong counter delta")
			}
			original[pending] = sha256.Sum256(records)
			if got := inventory(); !reflect.DeepEqual(got, original) {
				for name, digest := range original {
					if got[name] != digest {
						t.Error("missing or changed file", name)
					}
				}
				t.Fatal("early dispatch changed handler effects")
			}
		})
	}
}

// A slow pre-read may hand back control while the worker is blocked in a
// later stage. A forced deadline must still name that stage and reply once.
func TestSlowHandoffPreservesStep(t *testing.T) {
	h, env := fakeHome(t, true)
	started := time.Now()
	var out, errs bytes.Buffer
	forced := make(chan string, 1)
	exited := make(chan int, 1)
	pending := make(chan startup.Snapshot, 1)
	a := &rapid.Context{Reporter: make(chan rapid.Note, 1), Slow: make(chan struct{}), Handled: true}
	a.Guard = rapid.Arm(rapid.Config{
		Budget:   350 * time.Millisecond,
		SlowMark: time.Millisecond,
		Slow:     a.Slow,
		Note: func(d, agent, event, step string, _ *rapid.Activity) {
			// Consume the callback registered by the full command on handoff.
			if <-a.Reporter != nil && d == h.mex && agent == "claude-code" && event == "PreToolUse" {
				forced <- step
			}
		},
		Exit: func(code int) { exited <- code },
	}, "claude-code", "PreToolUse", started, &out, []byte("{}\n"), func() string { return h.mex }, nil)
	defer a.Guard.Finish()
	a.Guard.At("delivery")
	select {
	case <-a.Slow:
	case <-time.After(3 * time.Second):
		t.Fatal("missing slow handoff")
	}
	done := make(chan int, 1)
	go func() {
		done <- RunCommand(a, []string{"claude-code", "PreToolUse"}, strings.NewReader(""), &out, &errs, env, started, pending)
	}()
	var code int
	select {
	case code = <-exited:
	case <-time.After(3 * time.Second):
		pending <- startup.Snapshot{}
		t.Fatal("no forced exit")
	}
	pending <- startup.Snapshot{}
	select {
	case exit := <-done:
		if exit != 0 || code != 0 || out.String() != "{}\n" || errs.Len() != 0 {
			t.Fatal(exit, code, out.String(), errs.String())
		}
	case <-time.After(3 * time.Second):
		t.Fatal("command did not finish")
	}
	select {
	case step := <-forced:
		if step != "delivery" {
			t.Fatal("lost active step", step)
		}
	default:
		t.Fatal("no forced-error callback")
	}
	if a.Guard.ClaimDeadline() {
		t.Fatal("deadline recorded twice")
	}
}
