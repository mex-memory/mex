package hook

import (
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// giveUpMargin is time to finish one record write and the reply
	// before the host kills the process. Codex on Windows starts the
	// hook through PowerShell, about half a second the timeout includes
	// and this process does not, so that margin is longer.
	giveUpMargin             = 400 * time.Millisecond
	codexWindowsGiveUpMargin = time.Second
	// slowHookMarkAfter is when a hook that is still running leaves a
	// mark. Faster calls never touch the disk. The host's shortest
	// timeout is one second, so a kill still happens after the mark.
	slowHookMarkAfter = 100 * time.Millisecond
)

// slowMarkAfter is how long a hook runs before it leaves a mark.
// Tests set it; production keeps slowHookMarkAfter.
var slowMarkAfter = slowHookMarkAfter

// hostTimeout is the timeout MEX installs for this hook. Claude Code's own
// default is longer; the installed value is what the host enforces.
// Claude SessionEnd is 1s, Codex SessionEnd is 3s, and every other Claude
// and Codex hook is 10s.
func hostTimeout(agent, event string) time.Duration {
	switch {
	case agent == "claude-code" && event == "SessionEnd":
		return time.Second
	case agent == "codex" && event == "SessionEnd":
		return 3 * time.Second
	default:
		return 10 * time.Second
	}
}

func giveUpMarginFor(agent string) time.Duration {
	if agent == "codex" && runtime.GOOS == "windows" {
		return codexWindowsGiveUpMargin
	}
	return giveUpMargin
}

func hookGiveUp(agent, event string) time.Duration {
	give := hostTimeout(agent, event) - giveUpMarginFor(agent)
	if give < 200*time.Millisecond {
		give = 200 * time.Millisecond
	}
	return give
}

// testHookGiveUp, when set, replaces the give-up budget. Tests use a
// negative duration so the hook is already out of time.
var testHookGiveUp func(agent, event string) time.Duration

// testStartBudget, when set, replaces the start brief's budget for its
// optional part, so a test can pin what a brief holds or what a late one drops.
var testStartBudget time.Duration

func (h *home) armGiveUp(agent, event string, now time.Time) {
	if agent != "claude-code" && agent != "codex" {
		return
	}
	budget := hookGiveUp(agent, event)
	if testHookGiveUp != nil {
		budget = testHookGiveUp(agent, event)
	}
	h.giveUp = now.Add(budget)
}

func (h home) outOfTime() bool {
	return !h.giveUp.IsZero() && !time.Now().Before(h.giveUp)
}

// ranOut records one deadline and reports that the rest of this call should
// stop. A second check in the same call does not record again.
func (h *home) ranOut(recordDirectory, agent, event string, now time.Time) bool {
	if h.gaveUp || !h.outOfTime() {
		return h.gaveUp
	}
	h.gaveUp = true
	noteHookErrorCode(recordDirectory, agent, event, errBusy, codeDeadline, "the hook gave up so the host would not stop it", now)
	return true
}

func hookRunDir(recordDirectory string) string {
	return filepath.Join(recordDirectory, "hook-runs")
}

// armSlowHookMark leaves a mark only if this call is still going after
// slowHookMarkAfter. The returned function removes it. A host kill skips
// the removal; the next session start records the mark.
func armSlowHookMark(recordDirectory, agent, event string, started time.Time) func() {
	if recordDirectory == "" || (agent != "claude-code" && agent != "codex") {
		return func() {}
	}
	path := filepath.Join(hookRunDir(recordDirectory), strconv.Itoa(os.Getpid()))
	var mu sync.Mutex
	done := false
	timer := time.AfterFunc(slowMarkAfter, func() {
		mu.Lock()
		defer mu.Unlock()
		if done {
			return
		}
		if os.MkdirAll(filepath.Dir(path), 0o700) != nil {
			return
		}
		body := agent + "\t" + event + "\t" + started.UTC().Format(time.RFC3339Nano) + "\n"
		_ = os.WriteFile(path, []byte(body), 0o600)
	})
	return func() {
		mu.Lock()
		done = true
		mu.Unlock()
		timer.Stop()
		_ = os.Remove(path)
	}
}

// noteKilledHooks records marks older than the host timeout. A live hook's
// mark is younger than that and is left alone. Bounded so a large directory
// cannot stall the session start.
func noteKilledHooks(recordDirectory string, now time.Time) {
	dir := hookRunDir(recordDirectory)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	self := strconv.Itoa(os.Getpid())
	n := 0
	for _, entry := range entries {
		if n == 32 || !entry.Type().IsRegular() {
			continue
		}
		n++
		path := filepath.Join(dir, entry.Name())
		data, err := os.ReadFile(path)
		if err != nil || len(data) > 512 {
			continue
		}
		parts := strings.Split(strings.TrimSpace(string(data)), "\t")
		if len(parts) != 3 {
			_ = os.Remove(path)
			continue
		}
		started, err := time.Parse(time.RFC3339Nano, parts[2])
		if err != nil {
			_ = os.Remove(path)
			continue
		}
		if entry.Name() == self && now.Sub(started) < hostTimeout(parts[0], parts[1]) {
			continue
		}
		if now.Sub(started) < hostTimeout(parts[0], parts[1]) {
			continue
		}
		noteHookErrorCode(recordDirectory, parts[0], parts[1], errBusy, codeKilled, "the host stopped the hook before it finished", started)
		_ = os.Remove(path)
	}
}
