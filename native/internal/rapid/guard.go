// Package rapid shares the hook deadline, heartbeat, and reply ownership
// between command preparation and the complete hook handler.
package rapid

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

// Note records where the hook exceeded its deadline.
type Note func(directory, agent, event, step string, activity *Activity)

// Activity links a slow hook or a failure to its session without storing inputs.
type Activity struct {
	Session  string    `json:"session"`
	Project  string    `json:"project"`
	StepAt   time.Time `json:"step_at"`
	Subagent bool      `json:"subagent,omitempty"`
}

// Config describes one invocation. Exit is set only by the executable.
// Slow, when supplied, is closed once to unblock normal initialization.
type Config struct {
	Exit     func(int)
	Note     Note
	Budget   time.Duration
	SlowMark time.Duration
	Slow     chan struct{}
}

const (
	// forcedGiveUpGrace lets a step that is already giving up on its own
	// finish its record write before the forced reply takes over.
	forcedGiveUpGrace = 100 * time.Millisecond
	// forcedErrorWait bounds the error write of a forced give-up.
	forcedErrorWait = 150 * time.Millisecond
)

// runGuard is one hook call's clock and step.
type runGuard struct {
	cfg          Config
	agent, event string
	started      time.Time
	// directory resolves the record directory; it runs only once the call is
	// slow, so a fast call never pays for it.
	directory func() string
	out       io.Writer
	empty     []byte
	trace     func(string, time.Duration)

	mu        sync.Mutex
	activity  *Activity
	step      string
	dir       string
	mark      string // the mark's path, once written
	finished  bool
	replied   bool
	deadline  bool // the give-up error is recorded, or being recorded
	slowTimer *time.Timer
	hardTimer *time.Timer
}

// Arm starts the clock of a Claude Code or Codex hook call. Other
// agents have no installed timeout MEX knows, so they get no guard.
func Arm(cfg Config, agent, event string, started time.Time, out io.Writer, empty []byte, directory func() string, trace func(string, time.Duration)) *runGuard {
	if agent != "claude-code" && agent != "codex" {
		return nil
	}
	g := &runGuard{cfg: cfg, agent: agent, event: event, started: started, directory: directory, out: out, empty: empty, trace: trace, step: "start"}
	g.slowTimer = time.AfterFunc(max(0, cfg.SlowMark-time.Since(started)), g.writeMark)
	if cfg.Exit != nil {
		budget := cfg.Budget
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
func (g *runGuard) setDirectory(dir string) {
	if g == nil {
		return
	}
	g.mu.Lock()
	if g.dir == "" {
		g.dir = dir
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

// SetActivity attaches session details after the full handler decodes the event.
func (g *runGuard) SetActivity(activity *Activity) {
	if g == nil || activity == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.activity = activity
	if g.mark != "" && !g.finished {
		g.saveMark()
	}
}

// Activity returns the session details, if known, for a failure report.
func (g *runGuard) Activity() *Activity {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.activity
}

func (g *runGuard) markBody() []byte {
	body := g.agent + "\t" + g.event + "\t" + g.started.UTC().Format(time.RFC3339Nano) + "\t" + g.step
	if g.activity != nil {
		if data, err := json.Marshal(g.activity); err == nil {
			body += "\t" + string(data)
		}
	}
	return []byte(body + "\n")
}

// saveMark rewrites the mark with the current step. Callers hold mu.
func (g *runGuard) saveMark() {
	_ = os.WriteFile(g.mark, g.markBody(), 0o600)
}

func (g *runGuard) writeMark() {
	if g.cfg.Slow != nil {
		close(g.cfg.Slow)
	}
	dir := g.recordDirectory()
	if dir == "" {
		return
	}
	path := filepath.Join(filepath.Join(dir, "hook-runs"), strconv.Itoa(os.Getpid()))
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
				g.cfg.Note(dir, g.agent, g.event, step, g.Activity())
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
	if exit := g.cfg.Exit; exit != nil {
		exit(0)
	}
}

// Guard is shared until the one owner of the reply finishes the call.
type Guard = runGuard

// Elapsed measures this invocation from the original process start.
func (g *runGuard) Elapsed() time.Duration { return time.Since(g.started) }

// At names the active step in the slow-hook mark.
func (g *runGuard) At(s string) { g.at(s) }

// SetDirectory supplies a known record location to the deadline reporter.
func (g *runGuard) SetDirectory(s string) { g.setDirectory(s) }

// ClaimDeadline returns true only for the first error reporter.
func (g *runGuard) ClaimDeadline() bool { return g.claimDeadline() }

// Reply writes at most once and reports whether the complete body was written.
func (g *runGuard) Reply(w io.Writer, b []byte) bool { return g.reply(w, b) }

// Finish disarms the timers and removes any slow-hook mark.
func (g *runGuard) Finish() { g.finish() }

// ForcedGiveUpGrace allows cooperative termination before a forced reply.
const ForcedGiveUpGrace = forcedGiveUpGrace

// ForcedErrorWait bounds the time left for recording a forced reply.
const ForcedErrorWait = forcedErrorWait
