package record

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

type WhatItem struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Kind   string `json:"kind"`
	Level  string `json:"level"`
	Action string `json:"action"`
	Detail string `json:"detail"`
	// At is when MEX gave or held it; Moment is where in the session.
	At     string `json:"at"`
	Moment string `json:"moment"`
	// After is what the agent did next: wrong, followed, missed, opened or "".
	After string `json:"after"`
}

// WhatEvent is one time MEX changed the agent's course: an edit it stopped,
// a rule the agent went ahead against, a send-back at Stop or a follow-up.
type WhatEvent struct {
	Kind      string   `json:"kind"`
	Rule      string   `json:"rule"`
	CheckKind string   `json:"check"`
	Title     string   `json:"title"`
	Files     []string `json:"files"`
	Proof     []string `json:"proof"`
	Epoch     int      `json:"epoch"`
	Subagent  string   `json:"subagent,omitempty"`
	At        string   `json:"at"`
	// Outcome is followed, skipped or deliberate once a later hook has seen
	// what the agent did, and "" until then.
	Outcome string `json:"outcome"`
}

type WhatSummary struct {
	Session  string `json:"session"`
	Agent    string `json:"agent"`
	LastSeen string `json:"lastSeen"`
	Paused   bool   `json:"paused"`
	Gave     int    `json:"gave"`
	Withheld int    `json:"withheld"`
	// Replaced counts long file reads MEX shortened to an outline.
	Replaced         int         `json:"replaced"`
	Items            []WhatItem  `json:"items"`
	Events           []WhatEvent `json:"events"`
	EstimatedFalse   int         `json:"estimatedFalse"`
	ClosedDeliveries int         `json:"closedDeliveries"`
	Partial          bool        `json:"partial"`
}

// WhatState is what is switched off around the session.
type WhatState struct {
	RepoOff   bool `json:"repoOff"`
	GlobalOff bool `json:"globalOff"`
	// RuleUpdate is a proposed rule update whose diff the person hasn't seen.
	// Some hosts show no session lines at all, so `mex what` says it too.
	RuleUpdate bool `json:"ruleUpdate"`
}

const ruleUpdateRow = "A rule update is waiting for you · "

// whatRow keeps each row on one line of a narrow terminal.
const whatRow = 119

// Overview is the shared wording of what MEX did in a session: one short row
// per kind of thing, titles only, zero parts left out. The typed `mex what`
// answer and the terminal `mex what` print exactly these rows.
func (s WhatSummary) Overview() []string {
	qualifier := ""
	if s.Partial {
		qualifier = "at least "
	}
	var rows []string
	var given, withheld []WhatItem
	for _, it := range s.Items {
		switch {
		case it.Action == "given" || it.Action == "replaced":
			given = append(given, it)
		case it.Action == "withheld" && it.Detail == "":
			withheld = append(withheld, it)
		}
	}
	if len(given) > 0 {
		rows = append(rows, titledRow(fmt.Sprintf("Gave %s%d%s", qualifier, len(given), kindCounts(given)), itemTitles(given)))
	}
	if len(withheld) > 0 {
		rows = append(rows, titledRow(fmt.Sprintf("Withheld %s%d as out of date", qualifier, len(withheld)), itemTitles(withheld)))
	}
	if s.Replaced > 0 {
		rows = append(rows, fmt.Sprintf("Shortened %d long file %s to an outline", s.Replaced, plural(s.Replaced, "read", "reads")))
	}
	stopped, crossed, sent, asked := s.eventGroups()
	if len(stopped) > 0 {
		rows = append(rows, titledRow(fmt.Sprintf("Stopped %d %s", len(stopped), plural(len(stopped), "edit", "edits")), eventTitles(stopped)))
	}
	if len(crossed) > 0 {
		rows = append(rows, titledRow(fmt.Sprintf("The agent went ahead against %d %s", len(crossed), plural(len(crossed), "rule", "rules")), eventTitles(crossed)))
	}
	if len(sent) > 0 {
		rows = append(rows, askRow(fmt.Sprintf("Sent the agent back %d %s at Stop", len(sent), plural(len(sent), "time", "times")), sent))
	}
	if len(asked) > 0 {
		rows = append(rows, askRow(fmt.Sprintf("Asked for %d %s", len(asked), plural(len(asked), "follow-up", "follow-ups")), asked))
	}
	return rows
}

// Answer is the reply to `mex what` typed in a session. The person asked, so
// it may take a few rows; it ends with the one next step that works today.
func (s WhatSummary) Answer(state WhatState) []string {
	rows := s.Overview()
	status := s.statusRow(state)
	update := ""
	if state.RuleUpdate {
		update = "MEX · " + ruleUpdateRow + RunInTerminal("mex review")
	}
	if len(rows) == 0 {
		if status != "" && update != "" {
			return []string{status, strings.TrimPrefix(update, "MEX · ")}
		}
		if status != "" || update != "" {
			return []string{status + update}
		}
		return []string{"MEX · Nothing from MEX in this session yet · " + NextStep("mex brief") + " to see what a new session gets"}
	}
	// One answer carries the MEX prefix once, on its first row.
	out := append([]string{"MEX · This session so far:"}, rows...)
	for _, row := range []string{status, update} {
		if row != "" {
			out = append(out, strings.TrimPrefix(row, "MEX · "))
		}
	}
	return append(out, "Times, files and what came next · "+RunInTerminal("mex what"))
}

func (s WhatSummary) statusRow(state WhatState) string {
	switch {
	case s.Paused:
		return "MEX · Paused for this session · " + NextStep("mex resume")
	case state.GlobalOff:
		return "MEX · Off everywhere · " + NextStep("mex on --all")
	case state.RepoOff:
		return "MEX · Off in this repo · " + NextStep("mex on")
	}
	return ""
}

// Report is the full list `mex what` prints in a terminal: the shared
// overview, then every item with its time, rule, files and what came next.
func (s WhatSummary) Report(state WhatState, now time.Time) []string {
	if s.Session == "" {
		return []string{"No MEX sessions in this checkout yet. Start Claude Code or Codex here and MEX joins in."}
	}
	head := "Session " + ShortSession(s.Session)
	if name := AgentName(s.Agent); name != "" {
		head += " in " + name
	}
	if at := clock(s.LastSeen, now); at != "" {
		head += ", last active " + at
	}
	rows := []string{head}
	overview := s.Overview()
	if len(overview) == 0 {
		rows = append(rows, "Nothing from MEX in this session yet.")
	}
	rows = append(rows, overview...)
	if status := s.statusRow(state); status != "" {
		rows = append(rows, strings.TrimPrefix(status, "MEX · "))
	}
	if state.RuleUpdate {
		rows = append(rows, ruleUpdateRow+"run mex review to see its diff and let it go ahead")
	}
	section := func(title string, lines []string) {
		if len(lines) > 0 {
			rows = append(rows, "", title)
			for _, l := range lines {
				rows = append(rows, "  "+l)
			}
		}
	}
	var given, withheld, other []string
	for _, it := range s.Items {
		line := strings.TrimSpace(clock(it.At, now) + "  " + strings.TrimSpace(itemKind(it)+"  "+itemName(it)))
		if where := momentName(it.Moment); where != "" {
			line += ", " + where
		}
		switch {
		case it.Action == "given" || it.Action == "replaced":
			if after := afterName(it.After); after != "" {
				line += " · " + after
			}
			given = append(given, line)
		case it.Action == "withheld" && it.Detail == "":
			withheld = append(withheld, line)
		default:
			other = append(other, line+" · "+strings.ReplaceAll(it.Action, "-", " "))
		}
	}
	section("Given", given)
	section("Withheld as out of date", withheld)
	section("Held back for other reasons", other)
	stopped, crossed, sent, asked := s.eventGroups()
	eventLines := func(events []WhatEvent, ask bool) []string {
		var lines []string
		for _, e := range events {
			text := e.Title
			if ask {
				text = e.Ask()
				if e.Title != "" && !strings.Contains(text, e.Title) {
					text += " (" + e.Title + ")"
				}
			}
			line := strings.TrimSpace(clock(e.At, now) + "  " + text)
			if e.Rule != "" && !strings.HasPrefix(e.Rule, "mex:") {
				line += " · rule " + e.Rule
			}
			if len(e.Files) > 0 && (!ask || e.CheckKind == "command" || e.CheckKind == "tests") {
				line += " · " + strings.Join(e.Files, ", ")
			}
			if e.Subagent != "" {
				line += " · in a subagent"
			}
			if after := eventAfter(e); after != "" {
				line += " · " + after
			}
			lines = append(lines, line)
		}
		return lines
	}
	section("Edits stopped", eventLines(stopped, false))
	section("Rules the agent went ahead against", eventLines(crossed, false))
	section("Sent back at Stop", eventLines(sent, true))
	section("Follow-ups asked for", eventLines(asked, true))
	if s.Partial {
		rows = append(rows, "", "More happened than this list holds; it shows the first 400.")
	}
	return rows
}

func (s WhatSummary) eventGroups() (stopped, crossed, sent, asked []WhatEvent) {
	type key struct {
		rule, subagent string
		epoch          int
	}
	sentBack := map[key]bool{}
	for _, e := range s.Events {
		if e.Kind == "stop_send_back" {
			sentBack[key{e.Rule, e.Subagent, e.Epoch}] = true
		}
	}
	for _, e := range s.Events {
		switch e.Kind {
		case "edit_stop":
			stopped = append(stopped, e)
		case "crossing":
			crossed = append(crossed, e)
		case "stop_send_back":
			sent = append(sent, e)
		case "followup_asked":
			// A send-back at Stop records its follow-up too; say it once.
			if !sentBack[key{e.Rule, e.Subagent, e.Epoch}] {
				asked = append(asked, e)
			}
		}
	}
	return
}

// Ask is what MEX asked the agent to do, in the Stop line's words.
func (e WhatEvent) Ask() string {
	switch {
	case (e.CheckKind == "command" || e.CheckKind == "tests") && len(e.Proof) > 0:
		return "run " + e.Proof[0]
	case e.CheckKind == "follow" && len(e.Proof) > 0:
		return "add " + strings.Join(e.Proof, " and ")
	case e.Title != "":
		return "follow up on " + e.Title
	}
	return "follow up on a check"
}

// askRow lists each ask with whether the agent did it, while that fits one
// row. Otherwise the head counts how many were done, so a request not done
// is never hidden behind "+N more".
func askRow(head string, events []WhatEvent) string {
	asks := eventAsks(events)
	if row := titledRow(head, asks); !strings.Contains(row, " more") && !strings.Contains(row, " not named)") && !strings.HasSuffix(row, "…") && len(row) <= whatRow {
		return row
	}
	done, known := 0, 0
	plain := make([]string, 0, len(events))
	for _, e := range events {
		switch {
		case e.Outcome == "followed":
			done++
			known++
		case e.Outcome == "skipped":
			known++
		}
		plain = append(plain, e.Ask())
	}
	n := len(events)
	switch {
	case known < n:
		head += fmt.Sprintf(" (%d done, %d skipped, %d not checked yet)", done, known-done, n-known)
	case done == n && n == 2:
		head += " (both done)"
	case done == n:
		head += fmt.Sprintf(" (all %d done)", n)
	case done == 0 && n == 1:
		head += " (skipped)"
	case done == 0 && n == 2:
		head += " (both skipped)"
	case done == 0:
		head += fmt.Sprintf(" (all %d skipped)", n)
	default:
		head += fmt.Sprintf(" (%d done, %d skipped)", done, n-done)
	}
	return titledRow(head, plain)
}

func eventAsks(events []WhatEvent) []string {
	asks := make([]string, 0, len(events))
	for _, e := range events {
		ask := e.Ask()
		switch {
		case e.Outcome == "followed":
			ask += " (done)"
		case e.Outcome == "skipped":
			ask += " (skipped)"
		}
		asks = append(asks, ask)
	}
	return asks
}

func eventAfter(e WhatEvent) string {
	switch {
	case e.Kind == "crossing":
		return ""
	case e.Kind == "edit_stop" && e.Outcome == "followed":
		return "the agent kept to it"
	case e.Kind == "edit_stop" && e.Outcome == "deliberate":
		return "the agent went ahead"
	case e.Outcome == "followed":
		return "done"
	case e.Outcome == "skipped":
		return "skipped"
	case e.Outcome == "":
		return "not checked yet"
	}
	return ""
}

func afterName(after string) string {
	switch after {
	case "followed":
		return "the agent used it"
	case "missed":
		return "the agent didn't use it"
	case "opened":
		return "the agent opened it"
	case "wrong":
		return "reported wrong"
	}
	return ""
}

func momentName(moment string) string {
	switch moment {
	case "":
		return ""
	case "start-brief":
		return "at start"
	case "prompt", "prompt-arm":
		return "with a prompt"
	case "read", "anchor-touch":
		return "on a file read"
	case "bump":
		return "before an edit"
	case "carry", "compaction-check":
		return "after compaction"
	case "edit-history":
		return "after an edit"
	case "subagent":
		return "to a subagent"
	}
	return strings.ReplaceAll(moment, "-", " ")
}

func itemKind(it WhatItem) string {
	switch {
	case it.Kind == "rule" && it.Level == "team":
		return "team rule"
	case it.Level == "personal" && (it.Kind == "rule" || it.Kind == ""):
		return "note"
	}
	return it.Kind
}

func itemName(it WhatItem) string {
	if it.Title != "" {
		return it.Title
	}
	return it.ID
}

// AgentName is the name a person knows the agent by.
func AgentName(agent string) string {
	switch agent {
	case "claude-code":
		return "Claude Code"
	case "codex":
		return "Codex"
	}
	return agent
}

// ShortSession is the start of a session id, enough to tell sessions apart.
func ShortSession(id string) string {
	if utf8.RuneCountInString(id) > 12 {
		return string([]rune(id)[:8])
	}
	return id
}

// clock shows a stored time in the person's own time zone.
func clock(stamp string, now time.Time) string {
	at, err := time.Parse(time.RFC3339Nano, stamp)
	if err != nil {
		return ""
	}
	return Clock(at, now)
}

// Clock is a time of day, with the date when it was not today.
func Clock(at, now time.Time) string {
	if at.IsZero() {
		return ""
	}
	at = at.In(now.Location())
	if y, m, d := at.Date(); y == now.Year() && m == now.Month() && d == now.Day() {
		return at.Format("15:04")
	}
	return at.Format("Jan 2 15:04")
}

func kindCounts(items []WhatItem) string {
	counts := map[string]int{}
	for _, it := range items {
		if name := itemKind(it); name != "" {
			counts[name]++
		}
	}
	names := make([]string, 0, len(counts))
	for name := range counts {
		names = append(names, name)
	}
	sort.Strings(names)
	parts := make([]string, 0, len(names))
	for _, name := range names {
		parts = append(parts, fmt.Sprintf("%d %s", counts[name], plural(counts[name], name, name+"s")))
	}
	if len(parts) == 0 {
		return ""
	}
	return " (" + strings.Join(parts, ", ") + ")"
}

func itemTitles(items []WhatItem) []string {
	titles := make([]string, 0, len(items))
	for _, it := range items {
		titles = append(titles, itemName(it))
	}
	return titles
}

func eventTitles(events []WhatEvent) []string {
	titles := make([]string, 0, len(events))
	for _, e := range events {
		titles = append(titles, e.Title)
	}
	return titles
}

// titledRow names as many titles as fit one row and counts the rest.
func titledRow(head string, titles []string) string {
	var seen []string
	for _, t := range titles {
		t = strings.Join(strings.Fields(t), " ")
		if t != "" && !contains(seen, t) {
			seen = append(seen, t)
		}
	}
	if len(seen) == 0 {
		return head
	}
	row := head + ": "
	for i, t := range seen {
		rest := ""
		if left := len(seen) - i - 1; left > 0 {
			rest = fmt.Sprintf(", +%d more", left)
		}
		sep := ""
		if i > 0 {
			sep = ", "
		}
		if len(row)+len(sep)+len(t)+len(rest) <= whatRow {
			row += sep + t
			continue
		}
		if i == 0 {
			// The first title is shortened rather than dropped.
			if room := whatRow - len(row) - len(rest) - len("…"); room > 8 {
				return row + cutAt(t, room) + "…" + rest
			}
			return fmt.Sprintf("%s (%d not named)", head, len(seen))
		}
		return row + sep + fmt.Sprintf("+%d more", len(seen)-i)
	}
	return row
}

func cutAt(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	for limit > 0 && !utf8.RuneStart(text[limit]) {
		limit--
	}
	return strings.TrimSpace(text[:limit])
}

func contains(list []string, value string) bool {
	for _, v := range list {
		if v == value {
			return true
		}
	}
	return false
}

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

// ReadWhat never creates or migrates storage. The bounded projection holds
// entry titles, rule ids, file paths and the commands rules ask for, never
// entry bodies or what the person typed.
func ReadWhat(file, session, project, checkout string) (WhatSummary, error) {
	return readWhat(file, session, project, checkout, ReaderOperationTimeout)
}

// ReadWhatForCommand is ReadWhat for the terminal `mex what`.
func ReadWhatForCommand(file, session, project, checkout string) (WhatSummary, error) {
	return readWhat(file, session, project, checkout, commandBudget.reader)
}

func readWhat(file, session, project, checkout string, timeout time.Duration) (WhatSummary, error) {
	out := WhatSummary{Session: session, Items: []WhatItem{}, Events: []WhatEvent{}}
	if _, err := os.Stat(file); os.IsNotExist(err) {
		return out, nil
	}
	db, err := openDatabase(file, true)
	if err != nil {
		return out, err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	version, err := schemaVersion(ctx, db)
	if err != nil {
		return out, err
	}
	if version > SchemaVersion {
		return out, futureSchema("hooks.db", version)
	}
	if session == "" {
		err = db.QueryRowContext(ctx, `SELECT session_id FROM sessions WHERE project_id=? AND checkout=? AND session_id NOT LIKE 'mex:%' ORDER BY last_seen_at DESC,session_id LIMIT 1`, project, checkout).Scan(&out.Session)
		if err != nil {
			return out, nil
		}
	}
	err = db.QueryRowContext(ctx, `SELECT agent,last_seen_at,paused FROM sessions WHERE session_id=?`, out.Session).Scan(&out.Agent, &out.LastSeen, &out.Paused)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return out, err
	}
	columns := `d.entry_id,'','','',d.action,'',d.ts,d.moment,'',0,0`
	if version >= 5 {
		// An edit or command seen in an advice's scope, with its detail, is
		// evidence for that advice, not use of the delivery.
		columns = `d.entry_id,d.title,d.kind,d.level,d.action,d.detail,d.ts,d.moment,
 coalesce((SELECT CASE WHEN max(f.kind='wrong') THEN 'wrong' WHEN max(f.kind='followed') THEN 'followed'
  WHEN max(f.kind='missed') THEN 'missed' WHEN max(f.kind='opened') THEN 'opened' ELSE '' END FROM followups f WHERE f.delivery_id=d.id),''),
 CASE WHEN e.closed=1 AND d.action IN ('given','replaced') AND NOT EXISTS(SELECT 1 FROM followups f WHERE f.delivery_id=d.id AND (f.kind NOT IN ('edit','command') OR f.detail IS NULL)) AND NOT EXISTS(SELECT 1 FROM delivery_touches t WHERE t.delivery_id=d.id) THEN 1 ELSE 0 END,
 CASE WHEN e.closed=1 AND d.action IN ('given','replaced') THEN 1 ELSE 0 END`
	}
	// Internal markers (the start brief's slot) are bookkeeping, not knowledge given.
	source, ordering := "deliveries", "d.rowid"
	classification := "d.action IN ('given','replaced'),d.action='withheld'"
	if version >= 5 {
		classification = "d.action IN ('given','replaced'),d.action='withheld' AND d.detail=''"
	}
	if version >= 20 {
		source, ordering, classification = "session_delivery_counts", "d.receipt_order", "d.gave,d.held_back"
	}
	rows, err := db.QueryContext(ctx, `SELECT `+columns+`,`+classification+` FROM `+source+` d JOIN epochs e ON e.session_id=d.session_id AND e.agent_id=d.agent_id AND e.epoch=d.epoch WHERE d.session_id=? AND d.project_id=? AND d.checkout=? AND d.moment<>'correction' AND d.entry_id NOT LIKE 'mex:%' ORDER BY `+ordering+` LIMIT 401`, out.Session, project, checkout)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var it WhatItem
		var empty, closed, gave, withheld int
		if err = rows.Scan(&it.ID, &it.Title, &it.Kind, &it.Level, &it.Action, &it.Detail, &it.At, &it.Moment, &it.After, &empty, &closed, &gave, &withheld); err != nil {
			return out, err
		}
		if len(out.Items) == 400 {
			out.Partial = true
			break
		}
		it.Title = strings.Join(strings.Fields(it.Title), " ")
		if len(it.Title) > 1024 {
			it.Title = it.Title[:1024]
		}
		out.Items = append(out.Items, it)
		out.EstimatedFalse += empty
		out.ClosedDeliveries += closed
		out.Gave += gave
		out.Withheld += withheld
	}
	if err = rows.Err(); err != nil {
		return out, err
	}
	_ = rows.Close()
	if version >= 14 && out.Agent != "" {
		err = db.QueryRowContext(ctx, `SELECT count(*) FROM (SELECT 1 FROM outline_originals WHERE agent=? AND session_id=? LIMIT 10000)`, out.Agent, out.Session).Scan(&out.Replaced)
		if err != nil {
			return out, err
		}
	}
	if version < 17 {
		return out, nil
	}
	events, err := db.QueryContext(ctx, `SELECT kind,rule_id,check_kind,title,files,proof,epoch,agent_id,created,coalesce(outcome,'')
		FROM session_events WHERE session_id=? AND checkout=? AND (?='' OR agent=?) ORDER BY id LIMIT 401`, out.Session, checkout, out.Agent, out.Agent)
	if err != nil {
		return out, err
	}
	defer events.Close()
	for events.Next() {
		var e WhatEvent
		var files, proof string
		if err = events.Scan(&e.Kind, &e.Rule, &e.CheckKind, &e.Title, &files, &proof, &e.Epoch, &e.Subagent, &e.At, &e.Outcome); err != nil {
			return out, err
		}
		if len(out.Events) == 400 {
			out.Partial = true
			break
		}
		if json.Unmarshal([]byte(files), &e.Files) != nil || json.Unmarshal([]byte(proof), &e.Proof) != nil {
			e.Files, e.Proof = nil, nil
		}
		e.Title = strings.Join(strings.Fields(e.Title), " ")
		if e.Outcome == "missed" {
			// The agent was sent back and ended its turn without the chore.
			// It may have been asked not to: that is a skip, not a miss.
			e.Outcome = "skipped"
		}
		out.Events = append(out.Events, e)
	}
	return out, events.Err()
}
