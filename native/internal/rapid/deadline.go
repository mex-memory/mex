package rapid

import (
	"runtime"
	"time"
)

const (
	// giveUpMargin is time to finish one record write and the reply
	// before the host kills the process, and for a forced give-up to write
	// the reply, record why and exit (forcedGiveUpGrace + forcedErrorWait).
	// Codex on Windows starts the hook through PowerShell, about half a
	// second the timeout includes and this process does not, so that margin
	// is longer. Claude Code starts the hook itself (exec form, no shell),
	// but on Windows the first start of a newly installed hook binary took
	// 215–263 ms before main ran, on top of those 250 ms.
	giveUpMargin              = 400 * time.Millisecond
	codexWindowsGiveUpMargin  = time.Second
	claudeWindowsGiveUpMargin = 700 * time.Millisecond
	// SlowHookMarkAfter is when a hook that is still running leaves a
	// mark. Faster calls never write a slow mark. The host's shortest
	// timeout is one second, so a kill still happens after the mark.
	SlowHookMarkAfter = 100 * time.Millisecond
)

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
	return giveUpMarginOn(agent, runtime.GOOS)
}

func giveUpMarginOn(agent, goos string) time.Duration {
	switch {
	case goos != "windows":
		return giveUpMargin
	case agent == "codex":
		return codexWindowsGiveUpMargin
	case agent == "claude-code":
		return claudeWindowsGiveUpMargin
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

// HostTimeout returns the installed hook timeout.
func HostTimeout(agent, event string) time.Duration { return hostTimeout(agent, event) }

// GiveUpMarginOn accounts for the selected host and platform.
func GiveUpMarginOn(agent, goos string) time.Duration { return giveUpMarginOn(agent, goos) }

// GiveUp returns the cooperative budget measured from invocation start.
func GiveUp(agent, event string) time.Duration { return hookGiveUp(agent, event) }

// GiveUpMargin is the default reserve before the host deadline.
const GiveUpMargin = giveUpMargin

// CodexWindowsGiveUpMargin includes the PowerShell launcher.
const CodexWindowsGiveUpMargin = codexWindowsGiveUpMargin

// ClaudeWindowsGiveUpMargin includes Windows executable startup.
const ClaudeWindowsGiveUpMargin = claudeWindowsGiveUpMargin
