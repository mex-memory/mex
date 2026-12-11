package delivery

// Subagent work at the main agent's Stop. A subagent's commands and edits
// never enter the journal: its failures are not the person's. The hook keeps
// them per subagent, and the main agent's Stop reads the ones it has not
// read yet as part of its own turn. The main agent owns its subagents' work,
// so the send-back goes to it, once per rule like any other. A background
// subagent's rows are read at the first main Stop after they were written.

import (
	"slices"
	"sort"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
)

// SubagentRow is one journal-shaped row a subagent's hook kept. Seq orders a
// subagent's rows; TS is the hook's time, as the journal stamps it.
type SubagentRow struct {
	Agent string            `json:"agent"`
	Seq   int64             `json:"seq"`
	TS    string            `json:"ts"`
	Row   record.JournalRow `json:"row"`
}

// newSubagentRows are the rows no Stop has read, and the cursor after them.
func newSubagentRows(all []SubagentRow, seen map[string]int64) ([]SubagentRow, map[string]int64) {
	next := make(map[string]int64, len(seen))
	for agent, seq := range seen {
		next[agent] = seq
	}
	var out []SubagentRow
	for _, r := range all {
		if r.Seq <= seen[r.Agent] {
			continue
		}
		out = append(out, r)
		next[r.Agent] = max(next[r.Agent], r.Seq)
	}
	if len(next) == 0 {
		next = nil
	}
	return out, next
}

// withSubagentRows merges subagent rows into the turn's journal rows by time.
// Each agent's rows keep their own order, so a write and the command that
// made it stay adjacent; on equal times the main agent's rows come first.
// The merged rows get new ids in that order: a turn compares ids only with
// each other. bySubagent holds the new ids of the subagents' rows.
func withSubagentRows(rows []record.JournalEntry, sub []SubagentRow) (merged []record.JournalEntry, bySubagent map[int64]bool) {
	if len(sub) == 0 {
		return rows, nil
	}
	type stream struct {
		at      []time.Time
		entries []record.JournalEntry
	}
	streams := []*stream{{}}
	for _, r := range rows {
		at, _ := time.Parse(time.RFC3339Nano, r.TS)
		streams[0].at = append(streams[0].at, at)
		streams[0].entries = append(streams[0].entries, r)
	}
	byAgent := map[string]*stream{}
	sorted := slices.Clone(sub)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].Seq < sorted[j].Seq })
	for _, r := range sorted {
		at, err := time.Parse(time.RFC3339Nano, r.TS)
		if err != nil {
			continue
		}
		s := byAgent[r.Agent]
		if s == nil {
			s = &stream{}
			byAgent[r.Agent] = s
			streams = append(streams, s)
		}
		s.at = append(s.at, at)
		s.entries = append(s.entries, record.JournalEntry{TS: r.TS, JournalRow: r.Row})
	}
	out := make([]record.JournalEntry, 0, len(rows)+len(sub))
	bySubagent = map[int64]bool{}
	for {
		pick := -1
		for i, s := range streams {
			if len(s.entries) > 0 && (pick < 0 || s.at[0].Before(streams[pick].at[0])) {
				pick = i
			}
		}
		if pick < 0 {
			break
		}
		s := streams[pick]
		e := s.entries[0]
		e.ID = int64(len(out) + 1)
		out = append(out, e)
		if pick > 0 {
			bySubagent[e.ID] = true
		}
		s.at, s.entries = s.at[1:], s.entries[1:]
	}
	return out, bySubagent
}

// editor is who made a finding's edits, as its reason names them: the main
// agent, or its subagents when every edit to those files this turn was
// theirs. A mix stays the main agent's: it owns its subagents' work.
type editor struct {
	subagent bool
}

func (t stopTurn) editorOf(files []string) editor {
	if len(t.subagentOnly) == 0 || len(files) == 0 {
		return editor{}
	}
	for _, f := range files {
		if !t.subagentOnly[f] {
			return editor{}
		}
	}
	return editor{subagent: true}
}

// edited is the reason's opening: "You edited" or "Your subagent edited".
func (e editor) edited(verb string) string {
	if e.subagent {
		return "Your subagent " + verb
	}
	return "You " + verb
}

// lastEdit is the edit a command has to follow, as the reason names it.
func (e editor) lastEdit() string {
	if e.subagent {
		return "the subagent's last edit"
	}
	return "your last edit"
}

// LastStopAt is when the main agent's last checked Stop read its turn, or
// zero. An edit file not written since then holds nothing that Stop did not
// read.
func LastStopAt(recordDirectory string, ev contract.Event) time.Time {
	at, err := time.Parse(time.RFC3339Nano, loadStopCursor(stopCursorPath(recordDirectory, ev)).At)
	if err != nil {
		return time.Time{}
	}
	return at
}
