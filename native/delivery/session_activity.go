package delivery

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
	"github.com/mex-memory/mex/native/record"
)

func recordStopActivity(ev contract.Event, env Environment, epoch int, findings []stopFinding) {
	if env.SessionActivity == nil {
		return
	}
	events := make([]record.SessionEvent, 0, 2*len(findings))
	for _, f := range findings {
		e := record.SessionEvent{AgentID: ev.AgentID, Kind: "stop_send_back", RuleID: f.rule, CheckKind: f.checkKind,
			Title: f.title, Files: f.files, Proof: f.proof, Reason: "Required follow-up before finishing"}
		events = append(events, e)
		e.Kind = "followup_asked"
		events = append(events, e)
	}
	env.SessionActivity(epoch, events, stopPersonLine(findings))
}

func recordBumpActivity(ev contract.Event, env Environment, epoch int, stopped, crossed []bump) {
	if env.SessionActivity == nil {
		return
	}
	for _, change := range []struct {
		rules                       []bump
		kind, verb, reason, outcome string
	}{
		{stopped, "edit_stop", "stopped an edit", "Edit matched the rule", ""},
		{crossed, "crossing", "the agent went ahead against", "Agent repeated an edit against the rule", "deliberate"},
	} {
		if len(change.rules) == 0 {
			continue
		}
		events := make([]record.SessionEvent, 0, len(change.rules))
		for _, b := range change.rules {
			e := b.item.Entry
			events = append(events, record.SessionEvent{AgentID: ev.AgentID, Kind: change.kind,
				RuleID: e.ID, CheckKind: b.trigger.Type, Title: e.OneLine, Files: []string{b.rel}, Reason: change.reason, Outcome: change.outcome})
		}
		text := change.verb
		if len(events) == 1 {
			if change.kind == "edit_stop" {
				text += " over"
			}
			text += " " + events[0].Title
		} else {
			if change.kind == "edit_stop" {
				text += " over"
			}
			text += fmt.Sprintf(" %d rules", len(events))
		}
		env.SessionActivity(epoch, events, text)
	}
}

// SettleSessionActivity observes evidence already captured by hooks. It runs
// even when proof checks are disabled and never executes the requested action.
func SettleSessionActivity(ev contract.Event, h *record.Hooks, events []record.SessionEvent, now time.Time) error {
	if len(events) == 0 {
		return nil
	}
	since := now
	for _, e := range events {
		if e.Created.Before(since) {
			since = e.Created
		}
	}
	session := record.Session{SessionID: ev.SessionID, Agent: ev.Agent, Checkout: ev.Checkout}
	rows, err := h.SessionActivityEvidence(session, since, now)
	if err != nil {
		return err
	}
	changes, err := h.SessionCrossings(session, since, now)
	if err != nil {
		return err
	}
	outcomes := make(map[int64]string)
	for _, e := range events {
		if !e.Created.Before(now) {
			continue
		}
		outcome := "missed"
		if e.Kind == "edit_stop" {
			outcome = "followed"
			for _, c := range changes {
				if c.AgentID == e.AgentID && c.RuleID == e.RuleID && c.Epoch == e.Epoch && !c.Created.Before(e.Created) &&
					slices.ContainsFunc(c.Files, func(file string) bool { return slices.Contains(e.Files, file) }) {
					outcome = "deliberate"
					break
				}
			}
		} else if followedStop(ev, e, rows) {
			outcome = "followed"
		}
		outcomes[e.ID] = outcome
	}
	return h.SettleSessionEvents(outcomes)
}

func followedStop(ev contract.Event, e record.SessionEvent, rows []record.JournalEntry) bool {
	switch e.CheckKind {
	case "lockfile":
		return len(e.Files) > 0 && !slices.ContainsFunc(e.Files, func(file string) bool {
			_, err := os.Stat(filepath.Join(ev.Checkout, filepath.FromSlash(file)))
			return !os.IsNotExist(err)
		})
	case "generated":
		return hasLaterCommand(rows, e.Created) && len(e.Files) > 0 && !slices.ContainsFunc(e.Files, func(file string) bool {
			info, err := os.Stat(filepath.Join(ev.Checkout, filepath.FromSlash(file)))
			return !os.IsNotExist(err) && (err != nil || !info.ModTime().After(e.Created))
		})
	case "follow":
		return followSatisfied(ev, e, rows)
	}
	match := func(segment string) bool {
		return slices.ContainsFunc(e.Proof, func(command string) bool { return sameCommand(segment, command) })
	}
	if e.CheckKind == "tests" {
		cover := newScriptCover(ev.Checkout)
		match = func(segment string) bool {
			return commandCoversTests(segment, cover) || (!cover.notTests[segment] && testCommand(segment) && namesAny(segment, e.Proof))
		}
	}
	for _, row := range rows {
		if !afterSessionEvent(row, e.Created) {
			continue
		}
		parts := shellparse.CommandParts(row.Text)
		for i, part := range parts {
			// A lone failed command ran. In a failed chain a later
			// command might have been skipped.
			if i > 0 && row.ExitCode != nil && *row.ExitCode != 0 {
				break
			}
			if match(part) {
				return true
			}
		}
	}
	return false
}

func hasLaterCommand(rows []record.JournalEntry, since time.Time) bool {
	return slices.ContainsFunc(rows, func(row record.JournalEntry) bool { return afterSessionEvent(row, since) })
}

func afterSessionEvent(row record.JournalEntry, since time.Time) bool {
	at, err := time.Parse(time.RFC3339Nano, row.TS)
	return err == nil && at.After(since)
}
