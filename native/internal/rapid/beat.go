package rapid

import (
	"encoding/json"
	"os"
	"path/filepath"
	"time"
)

// SafeName converts a session identifier to a single filename.
func SafeName(s string) string {
	b := []byte(s)
	for i, c := range b {
		ok := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '_' || c == '-'
		if !ok {
			b[i] = '_'
		}
	}
	if len(b) == 0 || string(b) == "." || string(b) == ".." {
		return "_"
	}
	return string(b)
}

// HeartbeatFile stores the identity of an observed session.
type HeartbeatFile struct {
	Agent     string `json:"agent"`
	SessionID string `json:"session_id"`
	Cwd       string `json:"cwd"`
	Started   string `json:"started"`
	// Ended is set by SessionEnd: MEX's rule files may be rebuilt now. The
	// file stays, so a resumed session keeps its once-per-session state.
	Ended string `json:"ended,omitempty"`
	// Surface is the Codex surface the rollout named, once a hook read it.
	Surface string `json:"surface,omitempty"`
}

// Beat touches a session heartbeat or creates one on first observation.
// Only a session start rewrites the old identity and runs prune.
func Beat(dir, agent, sessionID, cwd string, sessionStart bool, now time.Time, prune func(string, time.Time)) {
	if sessionID == "" {
		return
	}

	file := filepath.Join(dir, SafeName(sessionID))
	// A (re)starting session rewrites its file, clearing an earlier end.
	if !sessionStart && os.Chtimes(file, now, now) == nil {
		return
	}
	if os.MkdirAll(dir, 0o700) != nil {
		return
	}
	body, _ := json.Marshal(HeartbeatFile{Agent: agent, SessionID: sessionID, Cwd: cwd, Started: now.UTC().Format(time.RFC3339)})
	_ = os.WriteFile(file, body, 0o600)
	_ = os.Chtimes(file, now, now)
	if sessionStart {
		prune(dir, now)
	}
}
