package hook

import (
	"io"
	"time"

	"github.com/mex-memory/mex/native/internal/rapid"
)

// ExitAtGiveUp is set by the hook executable to exit on a forced deadline.
var ExitAtGiveUp func(int)

type runGuard struct{ core *rapid.Guard }

func base(g *runGuard) *rapid.Guard {
	if g == nil {
		return nil
	}
	return g.core
}
func (g *runGuard) at(s string) { base(g).At(s) }
func (g *runGuard) setDirectory(s string, activity ...*activityLocation) {
	base(g).SetDirectory(s)
	if len(activity) > 0 {
		base(g).SetActivity(activity[0])
	}
}
func (g *runGuard) activityLocation() *activityLocation { return base(g).Activity() }
func (g *runGuard) claimDeadline() bool                 { return base(g).ClaimDeadline() }
func (g *runGuard) reply(w io.Writer, b []byte) bool    { return base(g).Reply(w, b) }
func (g *runGuard) finish()                             { base(g).Finish() }
func noteForced(dir, agent, event, step string, activity *rapid.Activity) {
	noteHookErrorCode(dir, agent, event, errBusy, codeDeadline, "the hook gave up in "+step+" so the host would not stop it", time.Now(), activity)
}
func armRunGuard(agent, event string, started time.Time, out io.Writer, empty []byte, directory func() string, trace func(string, time.Duration)) *runGuard {
	budget := hookGiveUp(agent, event)
	if testHookGiveUp != nil {
		budget = testHookGiveUp(agent, event)
	}
	g := rapid.Arm(rapid.Config{Exit: ExitAtGiveUp, Note: noteForced, Budget: budget, SlowMark: slowMarkAfter}, agent, event, started, out, empty, directory, trace)
	if g == nil {
		return nil
	}
	return &runGuard{g}
}

const forcedGiveUpGrace = rapid.ForcedGiveUpGrace
const forcedErrorWait = rapid.ForcedErrorWait
