package hook

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	localrecord "github.com/mex-memory/mex/native/record"
)

// The terminal `mex what`, `mex pause` and `mex resume` ask the hook binary,
// so a session's answer is worded and written by one program, the same way
// the typed controls are.

type sessionRequest struct {
	Cwd     string `json:"cwd"`
	Session string `json:"session"`
	Paused  *bool  `json:"paused"`
	Exact   *struct {
		Home    string `json:"home"`
		Project string `json:"project"`
		Agent   string `json:"agent"`
	} `json:"exact,omitempty"`
}

func readSessionRequest(stdin io.Reader) (sessionRequest, bool) {
	var req sessionRequest
	if json.NewDecoder(io.LimitReader(stdin, 16384)).Decode(&req) != nil || req.Cwd == "" || len(req.Session) > 512 ||
		strings.ContainsRune(req.Cwd+req.Session, 0) {
		return req, false
	}
	return req, true
}

// A session counts as live for `mex pause` when its hooks ran in the last
// day and the agent hasn't said it ended. A paused session's hooks stop
// running, so `mex resume` looks for the most recent paused one instead.
const liveSessionWindow = 24 * time.Hour

type sessionChoice struct {
	localrecord.Session
	seen   time.Time
	ended  bool
	paused bool
}

// checkoutSessions merges the record's sessions for this checkout with the
// heartbeat files, which every hook call touches, most recent first.
func checkoutSessions(h home, directory string, c hookCheckout, now time.Time) ([]sessionChoice, error) {
	recorded, err := localrecord.CheckoutSessions(filepath.Join(directory, "hooks.db"), c.ProjectID, c.Root, 64)
	if err != nil {
		return nil, err
	}
	var out []sessionChoice
	index := map[string]int{}
	for _, s := range recorded {
		seen, _ := time.Parse(time.RFC3339Nano, s.LastSeenAt)
		index[s.Agent+"\x00"+s.SessionID] = len(out)
		out = append(out, sessionChoice{Session: s, seen: seen})
	}
	for _, beat := range h.heartbeats() {
		i, known := index[beat.Agent+"\x00"+beat.SessionID]
		if !known {
			if beat.Cwd == "" {
				continue
			}
			if where, _ := findCheckout(directory, beat.Cwd, false, now); where.Root != c.Root || where.ProjectID != c.ProjectID {
				continue
			}
			i = len(out)
			index[beat.Agent+"\x00"+beat.SessionID] = i
			out = append(out, sessionChoice{Session: localrecord.Session{SessionID: beat.SessionID, Agent: beat.Agent, ProjectID: c.ProjectID, Checkout: c.Root}})
		}
		if beat.seen.After(out[i].seen) {
			out[i].seen = beat.seen
		}
		out[i].ended = beat.Ended != ""
	}
	for i := range out {
		out[i].paused = out[i].Paused || sessionPaused(directory, out[i].Agent, out[i].SessionID)
	}
	slices.SortStableFunc(out, func(a, b sessionChoice) int { return b.seen.Compare(a.seen) })
	return out, nil
}

type beatSighting struct {
	heartbeatFile
	seen time.Time
}

// heartbeats reads the bounded heartbeat folders. Unreadable files are skipped.
func (h home) heartbeats() []beatSighting {
	var out []beatSighting
	agents, err := os.ReadDir(filepath.Join(h.mex, "heartbeats"))
	if err != nil {
		return nil
	}
	for _, agent := range agents {
		if !agent.IsDir() {
			continue
		}
		dir := h.heartbeatDir(agent.Name())
		files, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, f := range files[:min(len(files), 500)] {
			info, err := f.Info()
			if err != nil || !info.Mode().IsRegular() || info.Size() > 64*1024 {
				continue
			}
			data, err := os.ReadFile(filepath.Join(dir, f.Name()))
			var beat heartbeatFile
			if err != nil || json.Unmarshal(data, &beat) != nil || beat.SessionID == "" || beat.Agent != agent.Name() {
				continue
			}
			out = append(out, beatSighting{heartbeatFile: beat, seen: info.ModTime()})
		}
	}
	return out
}

// findSession looks a session up by id anywhere on this machine.
func findSession(h home, directory, id string, now time.Time) (*sessionChoice, error) {
	s, err := localrecord.FindSession(filepath.Join(directory, "hooks.db"), id)
	if err != nil {
		return nil, err
	}
	var found *sessionChoice
	if s != nil {
		seen, _ := time.Parse(time.RFC3339Nano, s.LastSeenAt)
		found = &sessionChoice{Session: *s, seen: seen}
	}
	for _, beat := range h.heartbeats() {
		if beat.SessionID != id || found != nil && beat.Agent != found.Agent {
			continue
		}
		if found == nil {
			c, where := findCheckout(directory, beat.Cwd, false, now)
			if where == unregistered {
				continue
			}
			found = &sessionChoice{Session: localrecord.Session{SessionID: id, Agent: beat.Agent, ProjectID: c.ProjectID, Checkout: c.Root}}
		}
		if beat.seen.After(found.seen) {
			found.seen = beat.seen
		}
		found.ended = beat.Ended != ""
	}
	if found != nil {
		found.paused = found.Paused || sessionPaused(directory, found.Agent, found.SessionID)
	}
	return found, nil
}

func hooksRecordSafe(directory string) bool {
	for _, name := range []string{"hooks.db", "hooks.db-wal", "hooks.db-shm"} {
		if !safeTelemetryFile(filepath.Join(directory, name)) {
			return false
		}
	}
	return true
}

func writeJSON(stdout io.Writer, value any) {
	_ = json.NewEncoder(stdout).Encode(value)
}

type whatResponse struct {
	OK         bool `json:"ok"`
	Registered bool `json:"registered"`
	localrecord.WhatSummary
	localrecord.WhatState
	Lines []string `json:"lines"`
	Error string   `json:"error,omitempty"`
}

// whatReport answers the terminal `mex what`: the full list for the latest
// session in this checkout, or the one asked for.
func whatReport(stdin io.Reader, stdout io.Writer, getenv Env) int {
	req, ok := readSessionRequest(stdin)
	if !ok {
		return 2
	}
	h, now := homeFrom(getenv), time.Now()
	directory := h.recordDirectory()
	out := whatResponse{OK: true, WhatSummary: localrecord.WhatSummary{Items: []localrecord.WhatItem{}, Events: []localrecord.WhatEvent{}}}
	c, where := findCheckout(directory, req.Cwd, false, now)
	if where == unregistered {
		out.Lines = []string{"MEX isn't on in this folder, so it has no sessions here. Run mex here to turn it on."}
		writeJSON(stdout, out)
		return 0
	}
	out.Registered = true
	out.WhatState = localrecord.WhatState{RepoOff: where == switchedOff, GlobalOff: h.controls().Off}
	fail := func(err error) int {
		out.OK, out.Error = false, "MEX couldn't read its session record: "+err.Error()
		out.Lines = []string{out.Error}
		writeJSON(stdout, out)
		return 1
	}
	if !hooksRecordSafe(directory) {
		return fail(fmt.Errorf("the record file was replaced by a link"))
	}
	session := req.Session
	if session == "" {
		sessions, err := checkoutSessions(h, directory, c, now)
		if err != nil {
			return fail(err)
		}
		if len(sessions) > 0 {
			session = sessions[0].SessionID
		}
	}
	summary, err := localrecord.ReadWhatForCommand(filepath.Join(directory, "hooks.db"), session, c.ProjectID, c.Root)
	if err != nil {
		return fail(err)
	}
	if summary.Session != "" {
		summary.Paused = summary.Paused || summary.Agent != "" && sessionPaused(directory, summary.Agent, summary.Session)
	}
	out.WhatSummary = summary
	// A failed preview read never hides the session summary.
	previews, _ := pendingPreviews(h, directory, req.Cwd, now)
	out.RuleUpdate = len(previews) > 0
	out.Lines = summary.Report(out.WhatState, now)
	writeJSON(stdout, out)
	return 0
}

type pauseResponse struct {
	OK        bool   `json:"ok"`
	Action    string `json:"action"`
	Session   string `json:"session,omitempty"`
	Agent     string `json:"agent,omitempty"`
	LastSeen  string `json:"lastSeen,omitempty"`
	Changed   bool   `json:"changed"`
	Paused    bool   `json:"paused"`
	RepoOff   bool   `json:"repoOff"`
	GlobalOff bool   `json:"globalOff"`
	Message   string `json:"message"`
}

// sessionPauseCommand is the terminal `mex pause` and `mex resume`. It
// writes through the same record call as the typed controls.
func sessionPauseCommand(stdin io.Reader, stdout io.Writer, getenv Env, exactMode ...bool) int {
	req, ok := readSessionRequest(stdin)
	if !ok || req.Paused == nil {
		return 2
	}
	paused := *req.Paused
	h, now := homeFrom(getenv), time.Now()
	exact := len(exactMode) > 0 && exactMode[0]
	if exact {
		if req.Exact == nil || req.Session == "" || req.Exact.Project == "" || req.Exact.Agent == "" ||
			!filepath.IsAbs(req.Exact.Home) || strings.ContainsRune(req.Exact.Home, 0) {
			return 2
		}
		h.mex = req.Exact.Home
	}
	directory := h.recordDirectory()
	out := pauseResponse{Action: "resume", GlobalOff: h.controls().Off}
	if paused {
		out.Action = "pause"
	}
	finish := func(ok bool, message string) int {
		out.OK, out.Message = ok, message
		writeJSON(stdout, out)
		if ok {
			return 0
		}
		return 1
	}
	c, where := findCheckout(directory, req.Cwd, false, now)
	if req.Session == "" && where == unregistered {
		return finish(false, "MEX isn't on in this folder, so there is no session here to "+out.Action+". Run mex here to turn it on.")
	}
	if !hooksRecordSafe(directory) {
		return finish(false, "MEX couldn't read its session record: the record file was replaced by a link. Nothing changed.")
	}
	var target *sessionChoice
	if exact {
		if where != switchedOn || c.ProjectID != req.Exact.Project || out.GlobalOff || getenv("MEX_OFF") == "1" {
			return finish(false, "MEX is off here.")
		}
		s, err := localrecord.FindSession(filepath.Join(directory, "hooks.db"), req.Session)
		if err != nil || s == nil || s.Agent != req.Exact.Agent || s.ProjectID != c.ProjectID || s.Checkout != c.Root {
			return finish(false, "That session is unavailable.")
		}
		seen, _ := time.Parse(time.RFC3339Nano, s.LastSeenAt)
		file := filepath.Join(h.heartbeatDir(s.Agent), safeName(s.SessionID))
		var beat heartbeatFile
		if info, err := os.Lstat(file); err == nil && info.Mode().IsRegular() && info.Size() <= 64*1024 {
			if data, err := os.ReadFile(file); err == nil && json.Unmarshal(data, &beat) == nil &&
				beat.SessionID == s.SessionID && beat.Agent == s.Agent {
				if beat.Ended != "" {
					return finish(false, "This session has ended.")
				}
				if info.ModTime().After(seen) {
					seen = info.ModTime()
				}
			}
		}
		pausedHere := s.Paused || sessionPaused(directory, s.Agent, s.SessionID)
		if !pausedHere && now.Sub(seen) > 10*time.Minute {
			return finish(false, "This session is no longer active.")
		}
		target = &sessionChoice{Session: *s, seen: seen, paused: pausedHere}
	} else if req.Session != "" {
		found, err := findSession(h, directory, req.Session, now)
		if err != nil {
			return finish(false, "MEX couldn't read its session record: "+err.Error()+". Nothing changed.")
		}
		if found == nil {
			return finish(false, "No MEX session "+req.Session+" on this machine. Nothing changed.")
		}
		target = found
		if found.Checkout != c.Root {
			c, where = findCheckout(directory, found.Checkout, false, now)
		}
	} else {
		sessions, err := checkoutSessions(h, directory, c, now)
		if err != nil {
			return finish(false, "MEX couldn't read its session record: "+err.Error()+". Nothing changed.")
		}
		for i := range sessions {
			s := &sessions[i]
			if paused && !s.ended && now.Sub(s.seen) <= liveSessionWindow || !paused && s.paused {
				target = s
				break
			}
		}
		if target == nil && paused {
			return finish(false, "No Claude Code or Codex session is running in this checkout. Start one here, or name one with --session <id>.")
		}
		if target == nil {
			return finish(false, "No session in this checkout is paused. Nothing to resume.")
		}
	}
	out.Session, out.Agent, out.Paused = target.SessionID, target.Agent, target.paused
	out.RepoOff = where == switchedOff
	if !target.seen.IsZero() {
		out.LastSeen = target.seen.UTC().Format(time.RFC3339Nano)
	}
	name := "the " + localrecord.AgentName(target.Agent) + " session " + localrecord.ShortSession(target.SessionID)
	if at := localrecord.Clock(target.seen, now); at != "" {
		name += " (last active " + at + ")"
	}
	if target.paused == paused {
		if paused {
			return finish(true, capital(name)+" is already paused. mex resume turns MEX back on for it.")
		}
		return finish(true, capital(name)+" isn't paused. Nothing to resume.")
	}
	ev := contract.Event{Agent: target.Agent, SessionID: target.SessionID, ProjectID: target.ProjectID, Checkout: target.Checkout}
	if !changeSessionPause(ev, directory, paused, localrecord.OpenHooksForCommand, exact) {
		return finish(false, "MEX couldn't save the change for "+name+". Nothing changed; try again.")
	}
	out.Changed, out.Paused = true, paused
	if paused {
		return finish(true, "Paused MEX for "+name+". Run mex resume here, or type it in that session, to turn it back on.")
	}
	message := "Resumed MEX for " + name + "."
	if out.GlobalOff {
		message += " MEX is still off everywhere; mex on --all turns it back on."
	} else if out.RepoOff {
		message += " MEX is still off for this repo; mex on turns it back on."
	}
	return finish(true, message)
}

func capital(s string) string {
	if s == "" {
		return s
	}
	return strings.ToUpper(s[:1]) + s[1:]
}
