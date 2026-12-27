package hook

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/record/place"
)

// stalledStdin never ends until released: the host has started the hook and
// the hook is stuck before it has even read the payload.
type stalledStdin struct{ release chan struct{} }

func (s stalledStdin) Read([]byte) (int, error) {
	<-s.release
	return 0, io.EOF
}

// lockedBuffer is stdout shared by the call and its forced give-up.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// A hook stuck from its very start, here before the payload is read, still
// leaves a mark naming that step while it runs. When it is still stuck at its
// give-up time it replies empty itself, records why with the step, removes
// the mark and exits: the host never kills it and the next session start has
// nothing to guess.
func TestStalledHookRepliesEmptyAndExitsAtItsGiveUpTime(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			slowMarkAfter = 0
			testHookGiveUp = func(string, string) time.Duration { return 300 * time.Millisecond }
			stdin := stalledStdin{release: make(chan struct{})}
			exited := make(chan int, 1)
			// The process would end here; only this goroutine does.
			ExitAtGiveUp = func(code int) { exited <- code; runtime.Goexit() }
			t.Cleanup(func() { slowMarkAfter, testHookGiveUp, ExitAtGiveUp = slowHookMarkAfter, nil, nil })

			var out lockedBuffer
			finished := make(chan struct{})
			go func() {
				Run([]string{agent, "SessionStart"}, stdin, &out, io.Discard, env)
				close(finished)
			}()
			mark := filepath.Join(h.mex, "hook-runs", strconv.Itoa(os.Getpid()))
			deadline := time.Now().Add(5 * time.Second)
			for {
				data, _ := os.ReadFile(mark)
				if strings.HasSuffix(strings.TrimSpace(string(data)), "\tread") {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("no mark naming the step while the hook was stuck: %q", data)
				}
				time.Sleep(10 * time.Millisecond)
			}
			select {
			case code := <-exited:
				if code != 0 {
					t.Fatalf("exit code %d", code)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("the stuck hook never gave up")
			}
			<-finished
			var reply map[string]any
			if err := json.Unmarshal([]byte(out.String()), &reply); err != nil {
				t.Fatalf("not one valid reply: %q", out.String())
			}
			e := loadHookErrors(hookErrorsPath(h.mex))
			if e.Codes[codeDeadline] != 1 || len(e.Recent) != 1 || !strings.Contains(e.Recent[0].Detail, "gave up in read") {
				t.Fatalf("recorded %+v %+v", e.Codes, e.Recent)
			}
			if _, err := os.Stat(mark); !os.IsNotExist(err) {
				t.Fatal("the mark stayed although the give-up was recorded")
			}
		})
	}
}

// What must not happen: a call that finishes in time is never cut short, and
// a call that gives up on its own records the deadline once, not twice.
func TestFinishedHookIsNotForcedAndAGiveUpIsRecordedOnce(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	var mu sync.Mutex
	exits := 0
	ExitAtGiveUp = func(int) { mu.Lock(); exits++; mu.Unlock() }
	testHookGiveUp = func(string, string) time.Duration { return time.Second }
	t.Cleanup(func() { testHookGiveUp, ExitAtGiveUp = nil, nil })
	started := time.Now()
	code, out := run(t, []string{"claude-code", "SessionStart"}, bytes.NewReader(personPayload(t, "SessionStart", "s", root, nil)), env)
	if code != 0 || !json.Valid([]byte(out)) {
		t.Fatalf("reply %d %s", code, out)
	}
	// Past the time a forced give-up would have run.
	time.Sleep(time.Until(started.Add(time.Second + 2*forcedGiveUpGrace)))
	mu.Lock()
	forced := exits
	mu.Unlock()
	if forced != 0 {
		t.Fatal("a finished call was forced to exit")
	}

	before := loadHookErrors(hookErrorsPath(h.mex)).Codes[codeDeadline]
	testHookGiveUp = func(string, string) time.Duration { return -time.Millisecond }
	code, out = run(t, []string{"claude-code", "SessionStart"}, bytes.NewReader(personPayload(t, "SessionStart", "s2", root, nil)), env)
	if code != 0 || !json.Valid([]byte(out)) || strings.Count(out, "{") == 0 {
		t.Fatalf("reply %d %s", code, out)
	}
	time.Sleep(2 * forcedGiveUpGrace)
	if e := loadHookErrors(hookErrorsPath(h.mex)); e.Codes[codeDeadline]-before != 1 {
		t.Fatalf("deadline recorded %d times", e.Codes[codeDeadline]-before)
	}
}

// The next session start names the step a killed hook was in. A mark from an
// older hook, without a step, still counts.
func TestKilledHookNamesTheStepItWasIn(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	runs := filepath.Join(h.mex, "hook-runs")
	if err := os.MkdirAll(runs, 0o700); err != nil {
		t.Fatal(err)
	}
	stale := time.Now().Add(-11 * time.Second).UTC().Format(time.RFC3339Nano)
	write(t, filepath.Join(runs, "111"), "claude-code\tSessionStart\t"+stale+"\tdelivery\n")
	write(t, filepath.Join(runs, "112"), "codex\tStop\t"+stale+"\n")
	if code, out := run(t, []string{"claude-code", "SessionStart"}, bytes.NewReader(personPayload(t, "SessionStart", "s", root, nil)), env); code != 0 || !json.Valid([]byte(out)) {
		t.Fatalf("reply %d %s", code, out)
	}
	e := loadHookErrors(hookErrorsPath(h.mex))
	if e.Codes[codeKilled] != 2 {
		t.Fatalf("killed %+v %+v", e.Codes, e.Recent)
	}
	details := e.Recent[0].Detail + " | " + e.Recent[1].Detail
	if !strings.Contains(details, "stopped the hook in delivery before it finished") || !strings.Contains(details, "stopped the hook before it finished") {
		t.Fatalf("details %q", details)
	}
}

// The margin covers the forced give-up (grace, bounded error write) plus,
// on Windows, the time before the hook's own clock starts: a newly
// installed binary's first start (measured 215–263 ms) for Claude Code, and
// PowerShell (about 500 ms) for Codex.
func TestGiveUpMarginCoversTheForcedReplyAndTheStart(t *testing.T) {
	forced := forcedGiveUpGrace + forcedErrorWait
	for _, c := range []struct {
		agent, goos string
		start       time.Duration
	}{
		{"claude-code", "windows", 263 * time.Millisecond},
		{"codex", "windows", 500 * time.Millisecond},
		{"claude-code", "linux", 50 * time.Millisecond},
		{"codex", "darwin", 50 * time.Millisecond},
	} {
		if got := giveUpMarginOn(c.agent, c.goos); got < forced+c.start {
			t.Errorf("%s on %s: margin %s < %s", c.agent, c.goos, got, forced+c.start)
		}
	}
}

// Quitting while the machine is busy is not an error the person hears about.
// A session end that gives up on its own, is cut short by its own guard, or
// is stopped by the host costs only that session's last bookkeeping, as a
// session the host never ends does. Each path leaves no hook error and no
// mark. What must not happen: the same give-up at any other event, or a real
// failure at the end, going unrecorded.
func TestABusySessionEndIsNotAHookError(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			errs := func() hookErrors { return loadHookErrors(hookErrorsPath(h.mex)) }
			t.Cleanup(func() { slowMarkAfter, testHookGiveUp, ExitAtGiveUp = slowHookMarkAfter, nil, nil })

			// Out of time before delivery.
			testHookGiveUp = func(string, string) time.Duration { return -time.Millisecond }
			if code, out := run(t, []string{agent, "SessionEnd"}, bytes.NewReader(personPayload(t, "SessionEnd", "s1", root, nil)), env); code != 0 || !json.Valid([]byte(out)) && out != "" {
				t.Fatalf("reply %d %q", code, out)
			}

			// Stuck past the give-up time: the guard replies, exits, and
			// leaves no mark for the next start to count as stopped.
			slowMarkAfter = 0
			testHookGiveUp = func(string, string) time.Duration { return 300 * time.Millisecond }
			exited := make(chan int, 1)
			ExitAtGiveUp = func(code int) { exited <- code; runtime.Goexit() }
			finished := make(chan struct{})
			go func() {
				Run([]string{agent, "SessionEnd"}, stalledStdin{release: make(chan struct{})}, &lockedBuffer{}, io.Discard, env)
				close(finished)
			}()
			select {
			case <-exited:
			case <-time.After(10 * time.Second):
				t.Fatal("the stuck session end never gave up")
			}
			<-finished
			if entries, _ := os.ReadDir(filepath.Join(h.mex, "hook-runs")); len(entries) != 0 {
				t.Fatalf("a mark stayed after a session end gave up: %d", len(entries))
			}

			// Stopped by the host: found at the next session start.
			ExitAtGiveUp, testHookGiveUp, slowMarkAfter = nil, nil, slowHookMarkAfter
			runs := filepath.Join(h.mex, "hook-runs")
			if err := os.MkdirAll(runs, 0o700); err != nil {
				t.Fatal(err)
			}
			stale := time.Now().Add(-11 * time.Second).UTC().Format(time.RFC3339Nano)
			write(t, filepath.Join(runs, "211"), agent+"\tSessionEnd\t"+stale+"\tdelivery\n")
			if code, out := run(t, []string{agent, "SessionStart"}, bytes.NewReader(personPayload(t, "SessionStart", "s2", root, nil)), env); code != 0 || !json.Valid([]byte(out)) {
				t.Fatalf("reply %d %s", code, out)
			}
			if _, err := os.Stat(filepath.Join(runs, "211")); !os.IsNotExist(err) {
				t.Fatal("the stopped session end's mark stayed")
			}
			// A locked record at the end.
			noteHookError(h.mex, agent, "SessionEnd", errBusy, "database is locked", time.Now())
			if e := errs(); len(e.Recent) != 0 || e.Counts[errBusy] != 0 {
				t.Fatalf("a busy session end was recorded: %+v", e.Recent)
			}
			if line, _ := busyNotice(h.mex, time.Now()); line != "" {
				t.Fatalf("the person would be told: %q", line)
			}

			// Probes: a real failure at the end, and the same give-up at a
			// session start, are still recorded.
			noteHookError(h.mex, agent, "SessionEnd", errDelivery, "record-open: file is not a database", time.Now())
			noteHookErrorCode(h.mex, agent, "SessionStart", errBusy, codeDeadline, "the hook gave up so the host would not stop it", time.Now())
			if e := errs(); e.Counts[errDelivery] != 1 || e.Codes[codeDeadline] != 1 {
				t.Fatalf("recorded %+v %+v", e.Counts, e.Codes)
			}
		})
	}
}

// The one thing a busy session end lost that nothing asks for later is the
// session's ledger request. It is staged before delivery now, so a session
// end out of time still leaves it for the background. What must not happen:
// any other event staging one.
func TestABusySessionEndStillStagesItsLedger(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			if code, out := run(t, []string{agent, "SessionStart"}, bytes.NewReader(personPayload(t, "SessionStart", "s1", root, nil)), env); code != 0 || !json.Valid([]byte(out)) {
				t.Fatalf("reply %d %s", code, out)
			}
			if entries, _ := os.ReadDir(filepath.Join(h.mex, "ledger-pending")); len(entries) != 0 {
				t.Fatalf("a session start staged a ledger request: %d", len(entries))
			}
			testHookGiveUp = func(string, string) time.Duration { return -time.Millisecond }
			t.Cleanup(func() { testHookGiveUp = nil })
			if code, _ := run(t, []string{agent, "SessionEnd"}, bytes.NewReader(personPayload(t, "SessionEnd", "s1", root, nil)), env); code != 0 {
				t.Fatalf("exit %d", code)
			}
			if entries, _ := os.ReadDir(filepath.Join(h.mex, "ledger-pending")); len(entries) != 1 {
				t.Fatalf("ledger requests after a busy session end: %d", len(entries))
			}
			if e := loadHookErrors(hookErrorsPath(h.mex)); len(e.Recent) != 0 {
				t.Fatalf("recorded %+v", e.Recent)
			}
		})
	}
}
