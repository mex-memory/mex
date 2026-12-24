package rapid

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/adapter/claude"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/meters"
	"github.com/mex-memory/mex/native/internal/startup"
)

func TestHandoffGuard(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	signal := make(chan struct{})
	var reply bytes.Buffer
	noted := make(chan string, 2)
	exited := make(chan int, 2)
	g := Arm(Config{Exit: func(code int) { exited <- code }, Note: func(d, a, e, s string, _ *Activity) { noted <- s }, Budget: 150 * time.Millisecond, SlowMark: 5 * time.Millisecond, Slow: signal}, "claude-code", "PreToolUse", now, &reply, []byte("{}\n"), func() string { return dir }, nil)
	defer g.Finish()
	g.At("capture")
	select {
	case <-signal:
	case <-time.After(2 * time.Second):
		t.Fatal("guard failed to unblock init")
	}
	g.At("flush")
	select {
	case x := <-exited:
		if x != 0 {
			t.Fatal(x)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("guard failed to settle")
	}
	if g.Reply(&reply, []byte("unexpected")) || g.ClaimDeadline() || reply.String() != "{}\n" {
		t.Fatal("late reply", reply.String())
	}
	if len(noted) != 1 || <-noted != "flush" {
		t.Fatal("deadline not recorded exactly once")
	}
}
func earlyFixture(t *testing.T) (*Context, startup.Snapshot) {
	t.Helper()
	argv := os.Args
	os.Args = []string{"mex-hook", "claude-code", "PreToolUse"}
	t.Cleanup(func() { os.Args = argv })
	dir := t.TempDir()
	t.Setenv("MEX_HOME", dir)
	t.Setenv("MEX_HOOK_RECORD", "")
	t.Setenv("MEX_LEVERS", "off")
	mex := filepath.Join(dir, ".mex")
	if err := os.Mkdir(mex, 0700); err != nil {
		t.Fatal(err)
	}
	ev := contract.Event{Agent: "claude-code", Kind: contract.PreTool, SessionID: "fixture", Cwd: dir, Tool: &contract.Tool{Name: contract.ToolRead, Input: contract.ToolInput{Path: filepath.Join(dir, "source.go")}}}
	g := Arm(Config{Budget: 9 * time.Second, SlowMark: time.Hour}, ev.Agent, "PreToolUse", time.Now(), io.Discard, nil, nil, nil)
	t.Cleanup(g.Finish)
	return &Context{Guard: g, Slow: make(chan struct{}), Delegate: make(chan struct{})}, startup.Snapshot{Parsed: ev, OK: true, Ready: true, HasControls: true, Capture: true, Consent: true, Track: true, Directory: mex, Checkout: startup.Checkout{State: "on", ProjectID: "g-0123456789abcdef01234567", Root: dir}, Usage: meters.Location{Directory: mex, Hooks: filepath.Join(mex, "hooks.db")}}
}
func TestRejectComplexEvent(t *testing.T) {
	a, p := earlyFixture(t)
	ev := p.Parsed
	if !a.Eligible(ev) {
		t.Fatal("inert pre-read rejected")
	}
	ev.Tool.Name = contract.ToolEdit
	a.Parsed(ev)
	select {
	case <-a.Delegate:
	default:
		t.Fatal("edit held up engine initialization")
	}
	ev.Tool.Name = contract.ToolRead
	ev.AgentID = "child"
	if a.Eligible(ev) {
		t.Fatal("subagent routed early")
	}
	ev.AgentID = ""
	t.Setenv("MEX_HOOK_RECORD", "here")
	if a.Eligible(ev) {
		t.Fatal("raw capture routed early")
	}
}
func TestEligibilityBeforeEffects(t *testing.T) {
	for _, which := range []string{"paused", "optout", "off", "holdout", "levers", "incomplete", "receipt", "slow"} {
		t.Run(which, func(t *testing.T) {
			a, p := earlyFixture(t)
			switch which {
			case "paused":
				p.Paused = true
			case "optout":
				p.Capture = false
			case "off":
				p.Checkout.State = "off"
			case "holdout":
				p.Global.LedgerHoldout = "some-trial"
			case "levers":
				t.Setenv("MEX_LEVERS", "on")
			case "incomplete":
				p.OK = false
			case "receipt":
				p.Consent = false
			case "slow":
				close(a.Slow)
			}
			a.Process(claude.Profile{}, p, time.Now(), time.Now)
			ls, err := os.ReadDir(p.Directory)
			if err != nil || len(ls) > 0 || a.Handled || a.Failure != nil {
				t.Fatal(which, ls, err, a.Failure)
			}
		})
	}
}
func TestSinglePendingReceipt(t *testing.T) {
	for _, direct := range []bool{false, true} {
		a, p := earlyFixture(t)
		path := filepath.Join(p.Directory, "counters-pending")
		if direct {
			if err := os.Mkdir(path, 0700); err != nil {
				t.Fatal(err)
			}
		} else {
			if err := os.WriteFile(path, bytes.Repeat([]byte("\n"), meters.Flush-1), 0600); err != nil {
				t.Fatal(err)
			}
		}
		a.Process(claude.Profile{}, p, time.Now(), time.Now)
		if a.Failure != nil || !a.Handled || a.Flush == nil {
			t.Fatal(a.Handled, a.Failure, a.Flush)
		}
		if direct {
			if len(a.Flush) != 2 {
				t.Fatal("missing direct counters", a.Flush)
			}
		} else {
			b, err := os.ReadFile(path)
			if err != nil || len(a.Flush) != 0 || strings.Count(string(b), "agent:claude-code:hook.calls\t1\n") != 1 {
				t.Fatal("flush must transfer existing count exactly once")
			}
		}
		if _, err := os.Stat(filepath.Join(p.Directory, "heartbeats", "claude-code", "fixture")); err != nil {
			t.Fatal(err)
		}
	}
}
