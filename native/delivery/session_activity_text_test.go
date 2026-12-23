package delivery

import (
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
)

func TestBumpPersonTextNamesTheRuleAndFile(t *testing.T) {
	event := func(title, file string) record.SessionEvent {
		return record.SessionEvent{Title: title, Files: []string{file}}
	}
	long := strings.Repeat("Keep the dependency one-way ", 6) + "."
	cases := []struct {
		kind   string
		events []record.SessionEvent
		want   string
	}{
		{"edit_stop", []record.SessionEvent{event("Use date-fns, not moment.", "src/a.ts")}, `stopped 1 edit in src/a.ts: "Use date-fns, not moment"`},
		{"edit_stop", []record.SessionEvent{event("Use date-fns.", "src/a.ts"), event("No default exports.", "src/a.ts")},
			`stopped 1 edit in src/a.ts: "Use date-fns" and 1 more rule`},
		{"crossing", []record.SessionEvent{event("Use date-fns.", "src/a.ts")}, `the agent went ahead against "Use date-fns" in src/a.ts`},
		{"crossing", []record.SessionEvent{event("Use date-fns.", "packages/core/src/deeply/nested/folders/format.js")},
			`the agent went ahead against "Use date-fns" in …/folders/format.js`},
		{"edit_stop", []record.SessionEvent{event("", "src/a.ts")}, `stopped 1 edit in src/a.ts: "a rule"`},
	}
	for _, c := range cases {
		if got := bumpPersonText(c.kind, c.events); got != c.want {
			t.Errorf("got %q, want %q", got, c.want)
		}
	}
	for _, kind := range []string{"edit_stop", "crossing"} {
		got := bumpPersonText(kind, []record.SessionEvent{event(long, "packages/core/src/format.js"), event("x", "y")})
		if len(got) > personTextBudget || !strings.HasSuffix(strings.TrimSuffix(strings.TrimSuffix(strings.TrimSuffix(got, " in packages/core/src/format.js"), " in format.js"), " and 1 more rule"), `…"`) {
			t.Errorf("%s: %q (%d bytes)", kind, got, len(got))
		}
	}
}

// `mex what` says a send-back was done when Stop would count it as run.
func TestFollowedStopCountsAnEquivalentRun(t *testing.T) {
	asked := time.Now().Add(-time.Minute)
	e := record.SessionEvent{Kind: "stop_send_back", CheckKind: "command", Proof: []string{"node --test scripts/release/*.test.mjs"},
		Files: []string{"scripts/release/policy.test.mjs"}, Created: asked}
	row := func(text string) []record.JournalEntry {
		code := 0
		return []record.JournalEntry{{TS: time.Now().UTC().Format(time.RFC3339Nano), JournalRow: record.JournalRow{Kind: "command", Text: text, ExitCode: &code}}}
	}
	ev := contract.Event{Checkout: t.TempDir()}
	if !followedStop(ev, e, row("node --test scripts/release/policy.test.mjs")) {
		t.Fatal("one file of the glob is the run Stop asked for")
	}
	if followedStop(ev, e, row("node --test scripts/ci/policy.test.mjs")) {
		t.Fatal("another glob's file is not")
	}
}
