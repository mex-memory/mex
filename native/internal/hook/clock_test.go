package hook

import (
	"slices"
	"testing"
	"time"
)

// Hooks that run back to back must not share a timestamp: Stop orders rows
// from different hooks by it. The clock has to move far more often than a
// timer tick, which is 15.6 ms on an idle Windows machine.
func TestHookClockMovesBetweenCallsInsideOneTimerTick(t *testing.T) {
	var steps []time.Duration
	prev := hookNow().Round(0)
	for len(steps) < 21 {
		next := hookNow().Round(0)
		if next.Before(prev) {
			t.Fatalf("clock went back from %s to %s", prev.Format(time.RFC3339Nano), next.Format(time.RFC3339Nano))
		}
		if next.After(prev) {
			steps = append(steps, next.Sub(prev))
			prev = next
		}
	}
	slices.Sort(steps)
	// The median ignores a call the scheduler delayed.
	if median := steps[len(steps)/2]; median > 100*time.Microsecond {
		t.Fatalf("the clock moves in steps of %s", median)
	}
	if d := hookNow().Round(0).Sub(time.Now().Round(0)); d > time.Second || d < -time.Second {
		t.Fatalf("hook clock is %s off the wall clock", d)
	}
}
