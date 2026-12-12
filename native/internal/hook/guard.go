package hook

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"
)

// A host kills a hook at its installed timeout and keeps nothing from it: no
// reply, no error. So from its first instruction a Claude Code or Codex hook
//   - knows when it has to give up (home.giveUp, checked between steps);
//   - names the step it is in, and once it is slow leaves a mark with that
//     step, so the next session start records a kill and where it stalled;
//   - if the reply is still not out a moment after it should have given up,
//     writes the empty reply itself, records why within a bound, and exits.

// ExitAtGiveUp ends the process when a hook overruns its give-up time. Only
// the hook binary sets it; a caller of Run inside another process (a test)
// keeps the old behaviour: no forced reply and no exit.
var ExitAtGiveUp func(code int)

const (
	// forcedGiveUpGrace lets a step that is already giving up on its own
	// finish its record write before the forced reply takes over.
	forcedGiveUpGrace = 100 * time.Millisecond
	// forcedErrorWait bounds the error write of a forced give-up.
	forcedErrorWait = 150 * time.Millisecond
)

// runGuard is one hook call's clock and step.
type runGuard struct {
	agent, event string
	started      time.Time
	// directory resolves the record directory; it runs only once the call is
	// slow, so a fast call never pays for it.
	directory func() string
	out       io.Writer
	empty     []byte
	trace     func(string, time.Duration)

	mu        sync.Mutex
	activity  *activityLocation
	step      string
	dir       string
	mark      string // the mark's path, once written
	finished  bool
	replied   bool
	deadline  bool // the give-up error is recorded, or being recorded
	slowTimer *time.Timer
	hardTimer *time.Timer
}

// armRunGuard starts the clock of a Claude Code or Codex hook call. Other
// agents have no installed timeout MEX knows, so they get no guard.
func armRunGuard(agent, event string, started time.Time, out io.Writer, empty []byte, directory func() string, trace func(string, time.Duration)) *runGuard {
	if agent != "claude-code" && agent != "codex" {
		return nil
	}
	g := &runGuard{agent: agent, event: event, started: started, directory: directory, out: out, empty: empty, trace: trace, step: "start"}
	g.slowTimer = time.AfterFunc(max(0, slowMarkAfter-time.Since(started)), g.writeMark)
	if ExitAtGiveUp != nil {
		budget := hookGiveUp(agent, event)
		if testHookGiveUp != nil {
			budget = testHookGiveUp(agent, event)
		}
		g.hardTimer = time.AfterFunc(max(0, budget+forcedGiveUpGrace-time.Since(started)), g.forceGiveUp)
	}
	return g
}

// at names the step the call is in. A slow call's mark follows it.
func (g *runGuard) at(step string) {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.finished || g.step == step {
		return
	}
	g.step = step
	if g.trace != nil {
		g.trace("hook-"+step, time.Since(g.started))
	}
	if g.mark != "" {
		g.saveMark()
	}
}

// setDirectory hands over the record directory once the call has resolved it.
func (g *runGuard) setDirectory(dir string, activity ...*activityLocation) {
	if g == nil {
		return
	}
	g.mu.Lock()
	if g.dir == "" {
		g.dir = dir
	}
	if len(activity) > 0 {
		g.activity = activity[0]
	}
	g.mu.Unlock()
}

func (g *runGuard) recordDirectory() string {
	g.mu.Lock()
	dir := g.dir
	g.mu.Unlock()
	if dir == "" && g.directory != nil {
		dir = g.directory()
		g.setDirectory(dir)
	}
	return dir
}

func (g *runGuard) markBody() []byte {
	body := g.agent + "\t" + g.event + "\t" + g.started.UTC().Format(time.RFC3339Nano) + "\t" + g.step
	if g.activity != nil {
		data, _ := json.Marshal(g.activity)
		body += "\t" + string(data)
	}
	return []byte(body + "\n")
}

func (g *runGuard) activityLocation() *activityLocation {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.activity
}

// saveMark rewrites the mark with the current step. Callers hold mu.
func (g *runGuard) saveMark() {
	_ = os.WriteFile(g.mark, g.markBody(), 0o600)
}

func (g *runGuard) writeMark() {
	dir := g.recordDirectory()
	if dir == "" {
		return
	}
	path := filepath.Join(hookRunDir(dir), strconv.Itoa(os.Getpid()))
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.finished || os.MkdirAll(filepath.Dir(path), 0o700) != nil {
		return
	}
	g.mark = path
	g.saveMark()
}

// reply writes the call's reply unless the guard already wrote one. It holds
// the lock while writing, so a forced give-up never cuts a reply in half.
func (g *runGuard) reply(out io.Writer, body []byte) bool {
	if g == nil {
		n, err := out.Write(body)
		return err == nil && n == len(body)
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.replied {
		return false
	}
	g.replied = true
	n, err := out.Write(body)
	return err == nil && n == len(body)
}

// claimDeadline reports whether this caller records the give-up error: the
// step that gives up on its own and the forced give-up never both do.
func (g *runGuard) claimDeadline() bool {
	if g == nil {
		return true
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.deadline {
		return false
	}
	g.deadline = true
	return true
}

// finish ends the guard when the call returns: the mark goes, the timers stop.
func (g *runGuard) finish() {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.finished = true
	g.slowTimer.Stop()
	if g.hardTimer != nil {
		g.hardTimer.Stop()
	}
	if g.mark != "" {
		_ = os.Remove(g.mark)
		g.mark = ""
	}
}

// forceGiveUp runs when the call is still going after its give-up time: the
// host is about to kill it. The empty reply goes out (unless the reply is
// already out), the error is recorded within forcedErrorWait, and the
// process exits so the host keeps the reply.
func (g *runGuard) forceGiveUp() {
	g.mu.Lock()
	if g.finished {
		g.mu.Unlock()
		return
	}
	g.finished = true
	g.slowTimer.Stop()
	if !g.replied {
		g.replied = true
		_, _ = g.out.Write(g.empty)
	}
	step, mark, record := g.step, g.mark, !g.deadline
	g.deadline = true
	g.mu.Unlock()
	recorded := !record
	if record {
		done := make(chan struct{})
		go func() {
			if dir := g.recordDirectory(); dir != "" {
				noteHookErrorCode(dir, g.agent, g.event, errBusy, codeDeadline, "the hook gave up in "+step+" so the host would not stop it", time.Now(), g.activityLocation())
			}
			close(done)
		}()
		select {
		case <-done:
			recorded = true
		case <-time.After(forcedErrorWait):
		}
	}
	// Without the error on record, the mark stays: the next session start
	// records the call as stopped, with its step.
	if recorded && mark != "" {
		_ = os.Remove(mark)
	}
	if exit := ExitAtGiveUp; exit != nil {
		exit(0)
	}
}
