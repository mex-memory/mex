package record

import (
	"errors"
	"testing"
	"time"
)

func TestSessionPauseRollsBackAndKeepsAgentOwnership(t *testing.T) {
	hooks, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer hooks.Close()
	s := Session{SessionID: "s", Agent: "claude-code", ProjectID: "p", Checkout: "/repo", Paused: true}
	if err := hooks.SetSessionPaused(s, nil); err == nil {
		t.Fatal("nil publisher was accepted")
	}
	var mirrored bool
	if err := hooks.SetSessionPaused(s, func(value bool) error { mirrored = value; return nil }); err != nil {
		t.Fatal(err)
	}
	s.Paused = false
	if err := hooks.SetSessionPaused(s, func(value bool) error {
		mirrored = value
		if !value {
			return errors.New("mirror unavailable")
		}
		return nil
	}); err == nil {
		t.Fatal("failed mirror committed")
	}
	stored, err := hooks.Session("s")
	if err != nil || stored == nil || !stored.Paused || !mirrored {
		t.Fatalf("rollback: %+v mirrored=%t err=%v", stored, mirrored, err)
	}
	s.Agent = "codex"
	if err := hooks.SetSessionPaused(s, func(bool) error { t.Fatal("other agent changed the mirror"); return nil }); err == nil {
		t.Fatal("other agent changed the session")
	}
}

// A pause or resume sent while other hooks are writing waits for its turn
// instead of sleeping past it.
func TestSessionPauseTakesTheLockWhenItFreesUp(t *testing.T) {
	location := testLocation(t)
	h := hookWriter(t, location, testBudget)
	for round, paused := range []bool{true, false, true} {
		s := Session{SessionID: "s", Agent: "claude-code", ProjectID: "p", Checkout: "/repo", Paused: paused}
		mirrored := !paused
		wait := lockFreeFor(t, location, 150*time.Millisecond, 28*time.Millisecond)
		err := h.SetSessionPaused(s, func(value bool) error { mirrored = value; return nil })
		wait()
		if err != nil {
			t.Fatalf("round %d: %v", round, err)
		}
		stored, err := h.Session("s")
		if err != nil || stored == nil || stored.Paused != paused || mirrored != paused {
			t.Fatalf("round %d: %+v mirrored=%t err=%v", round, stored, mirrored, err)
		}
	}
}

// A lock that never frees up fails open without touching the session or the
// mirror.
func TestSessionPauseFailsOpenWhenTheLockStaysTaken(t *testing.T) {
	location := testLocation(t)
	h := hookWriter(t, location, hookBudget)
	held := WriterOperationTimeout + 100*time.Millisecond
	wait := lockFreeFor(t, location, held, 0)
	published := false
	start := time.Now()
	err := h.SetSessionPaused(Session{SessionID: "s", Agent: "codex", ProjectID: "p", Checkout: "/repo", Paused: true}, func(bool) error { published = true; return nil })
	elapsed := time.Since(start)
	wait()
	if elapsed > WriterOperationTimeout+100*time.Millisecond {
		t.Fatalf("blocked pause took %s", elapsed)
	}
	if !Unavailable(err) || published {
		t.Fatalf("got %v, mirror published: %t", err, published)
	}
	if stored, err := h.Session("s"); err != nil || stored != nil {
		t.Fatalf("blocked pause stored %+v, %v", stored, err)
	}
}
