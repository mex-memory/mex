package delivery

import (
	"fmt"
	"path"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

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
		rules                 []bump
		kind, reason, outcome string
	}{
		{stopped, "edit_stop", "Edit matched the rule", ""},
		{crossed, "crossing", "Agent repeated an edit against the rule", "deliberate"},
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
		env.SessionActivity(epoch, events, bumpPersonText(change.kind, events))
	}
}

// personTextBudget is the room a person line leaves for its text, with
// "MEX · " in front and the next step after.
var personTextBudget = record.PersonTextBudget

// bumpPersonText names what happened, the rule in quotes and the file:
// `stopped 1 edit in src/a.ts: "Use date-fns"`, or `the agent went ahead
// against "Use date-fns" in src/a.ts`. More rules from the same edit are
// counted.
func bumpPersonText(kind string, events []record.SessionEvent) string {
	file := ""
	if len(events[0].Files) > 0 {
		file = personFile(events[0].Files[0])
	}
	more := ""
	if n := len(events) - 1; n > 0 {
		more = fmt.Sprintf(" and %d more %s", n, pick(n, "rule", "rules"))
	}
	// A path that leaves the rule's title too little room gives way to its
	// file name.
	if file != "" && personTextBudget-len("the agent went ahead against ")-len(more)-len(" in "+file) < minTitleRoom {
		file = path.Base(file)
	}
	if kind == "edit_stop" {
		head := "stopped 1 edit: "
		if file != "" {
			head = "stopped 1 edit in " + file + ": "
		}
		return head + QuotedTitle(events[0].Title, personTextBudget-len(head)-len(more)) + more
	}
	where := ""
	if file != "" {
		where = " in " + file
	}
	head := "the agent went ahead against "
	return head + QuotedTitle(events[0].Title, personTextBudget-len(head)-len(more)-len(where)) + more + where
}

// minTitleRoom is the least room a rule's title keeps on a person line.
const minTitleRoom = 20

// personFile keeps a long path readable on one row: its last two parts.
func personFile(rel string) string {
	if len(rel) <= 48 {
		return rel
	}
	parts := strings.Split(rel, "/")
	if len(parts) > 2 {
		return "…/" + strings.Join(parts[len(parts)-2:], "/")
	}
	return rel
}

// QuotedTitle is a rule's title for a person line: one row, in double
// quotes, without its closing period, and shortened with an ellipsis
// inside the quotes when it would pass room bytes.
func QuotedTitle(title string, room int) string {
	t := strings.TrimSpace(strings.Join(strings.Fields(title), " "))
	t = strings.TrimRight(t, ".")
	if t == "" {
		return `"a rule"`
	}
	room = max(room, 16)
	if len(t)+2 <= room {
		return `"` + t + `"`
	}
	end := room - 2 - len("…")
	for end > 0 && !utf8.RuneStart(t[end]) {
		end--
	}
	return `"` + strings.TrimSpace(t[:end]) + `…"`
}

// SettleSessionActivity observes evidence already captured by hooks. It runs
// even when proof checks are disabled and never executes the requested action.
// A subagent the main agent sent can do the chore too: its commands count.
func SettleSessionActivity(ev contract.Event, h *record.Hooks, events []record.SessionEvent, subagents []SubagentRow, now time.Time) error {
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
	for _, r := range subagents {
		at, err := time.Parse(time.RFC3339Nano, r.TS)
		if err == nil && r.Row.Kind == "command" && at.After(since) && at.Before(now) {
			rows = append(rows, record.JournalEntry{TS: r.TS, JournalRow: r.Row})
		}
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
		// Asked once at Stop, the agent ended its turn without the chore. The
		// send-back lets it skip one the person asked it not to do, so readers
		// call this outcome skipped; the record's word for it stays "missed",
		// which every schema 17 reader accepts.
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
	case "follow":
		return followSatisfied(ev, e, rows)
	}
	// A command counts as done the way Stop counts it: the same command, or a
	// run that settles it for the files it was asked for.
	match := func(segment string) bool {
		return slices.ContainsFunc(e.Proof, func(command string) bool {
			if sameCommand(segment, command) {
				return true
			}
			c := parseObligationCommand(command, ev.Checkout)
			return e.CheckKind == "command" && !c.opaque && slices.ContainsFunc(e.Files, func(rel string) bool { return c.settledBy(segment, rel, nil) })
		})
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

func afterSessionEvent(row record.JournalEntry, since time.Time) bool {
	at, err := time.Parse(time.RFC3339Nano, row.TS)
	return err == nil && at.After(since)
}
