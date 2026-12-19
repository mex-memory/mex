package hook

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/rapid"
)

const slowHookMarkAfter = rapid.SlowHookMarkAfter

// Tests may override slowMarkAfter independently of the production threshold.
var slowMarkAfter = slowHookMarkAfter

const giveUpMargin = rapid.GiveUpMargin
const codexWindowsGiveUpMargin = rapid.CodexWindowsGiveUpMargin
const claudeWindowsGiveUpMargin = rapid.ClaudeWindowsGiveUpMargin

func hostTimeout(a, b string) time.Duration    { return rapid.HostTimeout(a, b) }
func giveUpMarginOn(a, b string) time.Duration { return rapid.GiveUpMarginOn(a, b) }
func giveUpMarginFor(a string) time.Duration   { return rapid.GiveUpMarginOn(a, runtime.GOOS) }
func hookGiveUp(a, b string) time.Duration     { return rapid.GiveUp(a, b) }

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
	if h.guard.claimDeadline() {
		noteHookErrorCode(recordDirectory, agent, event, errBusy, codeDeadline, "the hook gave up so the host would not stop it", now, h.guard.activityLocation())
	}
	return true
}

func hookRunDir(recordDirectory string) string {
	return filepath.Join(recordDirectory, "hook-runs")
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
		if err != nil || len(data) > 8192 {
			continue
		}
		// agent, event, start, and the step it was in (older hooks wrote no step).
		parts := strings.Split(strings.TrimSpace(string(data)), "\t")
		if len(parts) < 3 || len(parts) > 5 {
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
		detail := "the host stopped the hook before it finished"
		if len(parts) >= 4 && parts[3] != "" {
			detail = "the host stopped the hook in " + clipText(parts[3], 32) + " before it finished"
		}
		var activity *activityLocation
		if len(parts) == 5 && json.Unmarshal([]byte(parts[4]), &activity) != nil {
			activity = nil
		}
		noteHookErrorCode(recordDirectory, parts[0], parts[1], errBusy, codeKilled, detail, started, activity)
		_ = os.Remove(path)
	}
}
