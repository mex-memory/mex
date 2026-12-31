package hook

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/rapid"
	"github.com/mex-memory/mex/native/internal/startup"
	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

type controls = startup.Controls

func readControl(file string, value any) error { return startup.ReadControl(file, value) }
func (h home) controls() controls {
	var global controls
	if h.prepared != nil && h.prepared.HasControls {
		global = h.prepared.Global
	} else {
		global = startup.LoadControls(h.mex)
	}
	if !localrecord.ValidLedgerTrial(global.LedgerHoldout) {
		global.LedgerHoldout = ""
	}
	return global
}

func captureEnabled(d, id string, global controls) bool { return startup.CaptureEnabled(d, id, global) }
func pausePath(directory, agent, session string) string {
	return startup.PausePath(directory, agent, session)
}

func sessionPaused(directory, agent, session string) bool {
	return startup.SessionPaused(directory, agent, session)
}

func (h home) isPaused(d, agent, session string) bool {
	if h.prepared != nil && h.prepared.Consent {
		return h.prepared.Paused
	}
	return sessionPaused(d, agent, session)
}

func (h home) captureOn(d, id string, global controls) bool {
	if h.prepared != nil && h.prepared.Consent {
		return h.prepared.Capture
	}
	return captureEnabled(d, id, global)
}

func publishPause(file string, paused bool) error {
	directory := filepath.Dir(file)
	if err := os.MkdirAll(directory, 0700); err != nil {
		return err
	}
	info, err := os.Lstat(directory)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("pause directory redirected")
	}
	if !paused {
		err := os.Remove(file)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	f, err := os.OpenFile(file, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if errors.Is(err, os.ErrExist) {
		if !safeTelemetryFile(file) {
			return errors.New("invalid pause marker")
		}
		return nil
	}
	if err != nil {
		return err
	}
	err = f.Sync()
	return errors.Join(err, f.Close())
}

// Recognize only a whole main-session control. Never search prose for commands.
func sessionControl(ev contract.Event) (paused bool, recognized bool) {
	switch {
	case typedControl(ev, "mex pause"):
		return true, true
	case typedControl(ev, "mex resume"):
		return false, true
	}
	return false, false
}

func changeSessionPause(ev contract.Event, directory string, paused bool, open func(place.Location) (*localrecord.Hooks, error), exact ...bool) bool {
	file := pausePath(directory, ev.Agent, ev.SessionID)
	for _, path := range []string{filepath.Join(directory, "hooks.db"), filepath.Join(directory, "hooks.db-wal"), filepath.Join(directory, "hooks.db-shm")} {
		if !safeTelemetryFile(path) {
			return false
		}
	}
	hooks, err := open(place.Location{Directory: directory, Hooks: filepath.Join(directory, "hooks.db")})
	if err != nil {
		return false
	}
	defer hooks.Close()
	session := localrecord.Session{SessionID: ev.SessionID, Agent: ev.Agent, ProjectID: ev.ProjectID, Checkout: ev.Checkout, Paused: paused}
	publish := func(value bool) error { return publishPause(file, value) }
	if len(exact) > 0 && exact[0] {
		err = hooks.SetExistingSessionPaused(session, publish)
	} else {
		err = hooks.SetSessionPaused(session, publish)
	}
	return err == nil
}

func whatPrompt(ev contract.Event) bool {
	return typedControl(ev, "mex what")
}

// typedControl reports a main-session prompt that is the whole control and
// nothing else. Every control matches the same way: some hosts end the typed
// line with a newline, and case doesn't change what the person meant.
func typedControl(ev contract.Event, control string) bool {
	if ev.Kind != contract.Prompt || ev.AgentID != "" || ev.Prompt == nil || !ev.Prompt.Typed || ev.SessionID == "" || len(ev.SessionID) > 512 {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(ev.Prompt.Text), control)
}

func (h home) outputLevers() bool {
	if h.levers.enabled != nil {
		return *h.levers.enabled
	}
	if h.getenv != nil {
		switch h.env("MEX_LEVERS") {
		case "on":
			return true
		case "off":
			return false
		}
	}
	return h.controls().Levers == "on"
}

func (h *home) cacheOutputLevers(global controls) {
	enabled := rapid.Enabled(global, h.env)
	h.levers.enabled = &enabled
}
