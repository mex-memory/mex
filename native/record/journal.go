package record

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

// Journal retention: a row goes when it is older than JournalMaxAge or while
// the journal is over JournalCapBytes, oldest first. Rows are kept after the
// filter reads them (journal.consumed is only its cursor), so a later import
// can read past sessions. Session start enforces both limits in bounded steps,
// and an append only checks the running byte total in journal_size; neither
// sums or scans the whole table.
const (
	JournalMaxAge   = 90 * 24 * time.Hour
	JournalCapBytes = 200 << 20
	// journalTrimStep is the most rows one session-start step reads and
	// deletes; journalTrimSteps bounds the steps in one session start. A long
	// backlog is cleared over several session starts.
	journalTrimStep  = 1000
	journalTrimSteps = 4
	// journalTrimEvery is how often, in inserted rows, an append checks the
	// byte total; over the cap it deletes at most journalAppendStep rows.
	journalTrimEvery  = 32
	journalAppendStep = 256
)

// journalCap is JournalCapBytes; tests lower it.
var journalCap int64 = JournalCapBytes

// journalRowBytes is a row's size as journal_size counts it (migration 15).
const journalRowBytes = `length(CAST(text AS BLOB))+length(CAST(session_id AS BLOB))+length(CAST(ts AS BLOB))+coalesce(length(CAST(call_id AS BLOB)),0)+length(runner_parts)+length(edit_key)+16`

// MaxCallID bounds the host call id a command row keeps.
const MaxCallID = 128

// JournalRow is one capture row: what a person typed, a command and its exit
// code, or the repo-relative path a main-agent edit changed. Never agent text,
// file contents or tool output.
type JournalRow struct {
	Kind     string // "typed", "command" or "edit"
	Text     string
	ExitCode *int   // commands only
	Marks    string // "", "pasted", "scripted" or "pasted,scripted"
	// CallID is the host's id for a command whose exit code the hook payload
	// doesn't carry (Codex), so a reader can match it in the host transcript.
	CallID string
	// EditKey joins an edit to a receipt observation without saving its input.
	EditKey string
	// RuleRootCommand identifies a command run from the checkout root.
	RuleRootCommand bool
	// ShellPart identifies a named shell write by one-based part index.
	// A discovered write is -1, a tool edit is -2, and zero is a legacy row.
	ShellPart   int
	ShellOutput bool // a named write that captures shell output
	// RunnerPart is a one-based part index: positive for a passing runner
	// summary, negative for a failing one. The summary text isn't saved.
	RunnerPart int
	// RunnerParts keeps one sign per part when more than one runner can be
	// identified. Dots represent unknown verdicts.
	RunnerParts     string
	ShellExit       *int // host status before the pipeline correction
	ShellIncomplete bool // the host says the shell was interrupted (older hooks also marked a run moved to the background)
	ShellObserved   bool // the host status was recorded separately from the continuity status
}

func (r JournalRow) RunnerVerdicts() []int {
	if r.RunnerParts == "" {
		if r.RunnerPart == 0 {
			return nil
		}
		return []int{r.RunnerPart}
	}
	var verdicts []int
	for i, sign := range r.RunnerParts {
		switch sign {
		case '+':
			verdicts = append(verdicts, i+1)
		case '-':
			verdicts = append(verdicts, -(i + 1))
		}
	}
	return verdicts
}

// JournalEntry is a stored row.
type JournalEntry struct {
	ID        int64
	SessionID string
	TS        string
	JournalRow
}

var journalMarks = map[string]bool{"": true, "pasted": true, "scripted": true, "pasted,scripted": true}

func validJournalRow(r JournalRow) bool {
	if r.EditKey != "" && (r.Kind != "edit" || !ruleEditKey(r.EditKey)) || r.RuleRootCommand && r.Kind != "command" {
		return false
	}
	if !journalMarks[r.Marks] || strings.ContainsRune(r.Text, 0) || strings.ContainsRune(r.CallID, 0) || len(r.CallID) > MaxCallID {
		return false
	}
	if r.CallID != "" && (r.Kind != "command" || r.ExitCode != nil) {
		return false
	}
	if r.ShellPart < -2 || r.ShellPart != 0 && r.Kind != "edit" || r.ShellOutput && r.ShellPart <= 0 ||
		(r.RunnerPart != 0 || r.RunnerParts != "" || r.ShellExit != nil || r.ShellIncomplete || r.ShellObserved) && r.Kind != "command" {
		return false
	}
	if len(r.RunnerParts) > 8192 || strings.Trim(r.RunnerParts, ".+-") != "" || r.RunnerPart != 0 && r.RunnerParts != "" {
		return false
	}
	switch r.Kind {
	case "typed", "command":
		return true
	case "edit":
		return r.Text != "" && r.ExitCode == nil
	}
	return false
}

// AppendJournal adds rows for a session in one transaction. The session row is
// created when missing and otherwise left as it is (a pause stays a pause).
func (hooks *Hooks) AppendJournal(session Session, ts string, rows []JournalRow) error {
	if hooks.counterOnly || len(rows) == 0 {
		return nil
	}
	if session.SessionID == "" || len(session.SessionID) > 512 {
		return errors.New("invalid journal session")
	}
	for _, r := range rows {
		if !validJournalRow(r) {
			return errors.New("invalid journal row")
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), hooks.budget.writer)
	defer cancel()
	conn, err := hooks.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if err = hooks.retryStatement(ctx, conn, "BEGIN IMMEDIATE"); err != nil {
		return err
	}
	defer func() { _, _ = conn.ExecContext(context.Background(), "ROLLBACK") }()
	if _, err = conn.ExecContext(ctx, `INSERT OR IGNORE INTO sessions(session_id,agent,project_id,checkout,started_at,last_seen_at,paused) VALUES(?,?,?,?,?,?,0)`,
		session.SessionID, session.Agent, session.ProjectID, session.Checkout, ts, ts); err != nil {
		return err
	}
	var last int64
	for _, r := range rows {
		var code any
		if r.ExitCode != nil {
			code = *r.ExitCode
		}
		var callID any
		if r.CallID != "" {
			callID = r.CallID
		}
		res, err := conn.ExecContext(ctx, `INSERT INTO journal(session_id,ts,kind,text,exit_code,marks,call_id,shell_part,shell_output,runner_part,shell_exit,shell_incomplete,shell_observed,runner_parts,edit_key,rule_root_command) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			session.SessionID, ts, r.Kind, r.Text, code, r.Marks, callID, r.ShellPart, r.ShellOutput, r.RunnerPart, r.ShellExit, r.ShellIncomplete, r.ShellObserved, r.RunnerParts, r.EditKey, r.RuleRootCommand)
		if err != nil {
			return err
		}
		if last, err = res.LastInsertId(); err != nil {
			return err
		}
	}
	if last/journalTrimEvery != (last-int64(len(rows)))/journalTrimEvery {
		if _, _, err = trimJournalStep(ctx, conn, time.Time{}, journalCap, journalAppendStep); err != nil {
			return err
		}
	}
	// Bookkeeping sessions are not refreshed by a delivery, so an edit keeps
	// them current. A person's session is refreshed by the delivery itself.
	if strings.HasPrefix(session.SessionID, "mex:") {
		if _, err = conn.ExecContext(ctx, `UPDATE sessions SET last_seen_at=? WHERE session_id=?`, ts, session.SessionID); err != nil {
			return err
		}
	}
	_, err = conn.ExecContext(ctx, "COMMIT")
	return err
}

// trimJournalStep deletes the oldest rows that are older than cutoff (zero:
// no age limit) or that keep the journal over capBytes, reading at most limit
// rows. Ids grow with time, so expired rows are a prefix. more reports a full
// step that may have left more to delete.
func trimJournalStep(ctx context.Context, conn *sql.Conn, cutoff time.Time, capBytes int64, limit int) (deleted int, more bool, err error) {
	var total int64
	if err = conn.QueryRowContext(ctx, `SELECT bytes FROM journal_size WHERE id=1`).Scan(&total); err != nil {
		return 0, false, err
	}
	if cutoff.IsZero() && total <= capBytes {
		return 0, false, nil
	}
	rows, err := conn.QueryContext(ctx, `SELECT id,ts,`+journalRowBytes+` FROM journal ORDER BY id LIMIT ?`, limit)
	if err != nil {
		return 0, false, err
	}
	var cut int64
	kept := false
	for rows.Next() {
		var id, size int64
		var ts string
		if err = rows.Scan(&id, &ts, &size); err != nil {
			rows.Close()
			return 0, false, err
		}
		if total <= capBytes && !expired(ts, cutoff) {
			kept = true
			break
		}
		cut, total = id, total-size
		deleted++
	}
	rows.Close()
	if err = rows.Err(); err != nil || cut == 0 {
		return 0, false, err
	}
	if _, err = conn.ExecContext(ctx, `DELETE FROM journal WHERE id <= ?`, cut); err != nil {
		return 0, false, err
	}
	return deleted, !kept && deleted == limit, nil
}

// expired reports a row timestamp before cutoff. An unreadable one is kept.
func expired(ts string, cutoff time.Time) bool {
	if cutoff.IsZero() {
		return false
	}
	at, err := time.Parse(time.RFC3339Nano, ts)
	return err == nil && at.Before(cutoff)
}

// TrimJournal enforces retention at session start: at most journalTrimSteps
// steps, each its own short transaction so other hooks wait at most one step.
// It reports whether rows may be left for the next session start.
func (hooks *Hooks) TrimJournal(now time.Time) (bool, error) {
	if hooks.counterOnly {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), hooks.budget.writer)
	defer cancel()
	conn, err := hooks.db.Conn(ctx)
	if err != nil {
		return false, err
	}
	defer conn.Close()
	cutoff := now.Add(-JournalMaxAge)
	for step := 0; step < journalTrimSteps; step++ {
		more, err := hooks.trimJournalOnce(ctx, conn, cutoff)
		if err != nil || !more {
			return more, err
		}
	}
	return true, nil
}

func (hooks *Hooks) trimJournalOnce(ctx context.Context, conn *sql.Conn, cutoff time.Time) (bool, error) {
	if err := hooks.retryStatement(ctx, conn, "BEGIN IMMEDIATE"); err != nil {
		return false, err
	}
	defer func() { _, _ = conn.ExecContext(context.Background(), "ROLLBACK") }()
	_, more, err := trimJournalStep(ctx, conn, cutoff, journalCap, journalTrimStep)
	if err != nil {
		return false, err
	}
	for _, query := range []string{
		"DELETE FROM session_events WHERE id IN (SELECT id FROM session_events WHERE created<? ORDER BY created LIMIT ?)",
		"DELETE FROM session_outbox WHERE id IN (SELECT id FROM session_outbox WHERE created<? ORDER BY created LIMIT ?)",
	} {
		result, err := conn.ExecContext(ctx, query, cutoff.UTC().Format(time.RFC3339Nano), journalTrimStep)
		if err != nil {
			return false, err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return false, err
		}
		more = more || n == journalTrimStep
	}
	_, err = conn.ExecContext(ctx, "COMMIT")
	return more, err
}

// JournalCommands reads a session's newest command rows in chronological
// order, at most limit of them (capped at 64). Exit codes are whatever
// capture stored, including none.
func (hooks *Hooks) JournalCommands(sessionID string, limit int) ([]JournalEntry, error) {
	if limit <= 0 || limit > 64 {
		limit = 64
	}
	ctx, cancel := context.WithTimeout(context.Background(), hooks.budget.reader)
	defer cancel()
	rows, err := hooks.db.QueryContext(ctx, `SELECT id,session_id,ts,kind,text,exit_code,marks,coalesce(call_id,'') FROM (
		SELECT id,session_id,ts,kind,text,exit_code,marks,call_id FROM journal
		WHERE session_id=? AND kind='command' ORDER BY id DESC LIMIT ?
	) AS recent ORDER BY id`, sessionID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []JournalEntry
	for rows.Next() {
		var e JournalEntry
		var code sql.NullInt64
		if err := rows.Scan(&e.ID, &e.SessionID, &e.TS, &e.Kind, &e.Text, &code, &e.Marks, &e.CallID); err != nil {
			return nil, err
		}
		if code.Valid {
			c := int(code.Int64)
			e.ExitCode = &c
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// JournalRows reads a session's rows in order, at most limit of them.
func (hooks *Hooks) JournalRows(sessionID string, limit int) ([]JournalEntry, error) {
	ctx, cancel := context.WithTimeout(context.Background(), hooks.budget.reader)
	defer cancel()
	rows, err := hooks.db.QueryContext(ctx, `SELECT id,session_id,ts,kind,text,exit_code,marks,coalesce(call_id,'') FROM journal WHERE session_id=? ORDER BY id LIMIT ?`, sessionID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []JournalEntry
	for rows.Next() {
		var e JournalEntry
		var code sql.NullInt64
		if err := rows.Scan(&e.ID, &e.SessionID, &e.TS, &e.Kind, &e.Text, &code, &e.Marks, &e.CallID); err != nil {
			return nil, err
		}
		if code.Valid {
			c := int(code.Int64)
			e.ExitCode = &c
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// JournalAfter reads a session's rows after the row id after, in order, at
// most limit of them. Text is cut to 8 KiB: readers on the hook path match
// commands and paths, never whole prompts.
func (hooks *Hooks) JournalAfter(sessionID string, after int64, limit int) ([]JournalEntry, error) {
	return hooks.journalAfter(sessionID, after, limit, false)
}

// StopJournalAfter reads the newest limit+1 rows, latest first. Even if the
// turn exceeds the limit, the cursor can consume it in the same snapshot.
func (hooks *Hooks) StopJournalAfter(sessionID string, after int64, limit int) ([]JournalEntry, error) {
	return hooks.journalAfter(sessionID, after, limit+1, true)
}

func (hooks *Hooks) journalAfter(sessionID string, after int64, limit int, newest bool) ([]JournalEntry, error) {
	ctx, cancel := context.WithTimeout(context.Background(), hooks.budget.reader)
	defer cancel()
	query := `SELECT id,ts,kind,substr(text,1,8192),exit_code,marks,shell_part,shell_output,runner_part,shell_exit,shell_incomplete,shell_observed,runner_parts,coalesce(call_id,'') FROM journal WHERE session_id=? AND id>? ORDER BY id LIMIT ?`
	if newest {
		query = `SELECT id,ts,kind,CASE WHEN kind!='typed' THEN substr(text,1,8192) ELSE '' END,exit_code,marks,shell_part,shell_output,runner_part,shell_exit,shell_incomplete,shell_observed,runner_parts,coalesce(call_id,'')
			FROM journal WHERE session_id=? AND id>? ORDER BY id DESC LIMIT ?`
	}
	rows, err := hooks.db.QueryContext(ctx, query, sessionID, after, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []JournalEntry
	for rows.Next() {
		e := JournalEntry{SessionID: sessionID}
		var code, shellCode sql.NullInt64
		if err := rows.Scan(&e.ID, &e.TS, &e.Kind, &e.Text, &code, &e.Marks, &e.ShellPart, &e.ShellOutput, &e.RunnerPart, &shellCode, &e.ShellIncomplete, &e.ShellObserved, &e.RunnerParts, &e.CallID); err != nil {
			return nil, err
		}
		if code.Valid {
			c := int(code.Int64)
			e.ExitCode = &c
		}
		if shellCode.Valid {
			c := int(shellCode.Int64)
			e.ShellExit = &c
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// ShowOnce claims a notice for a session. It reports true only for the first
// claim of that notice ID, across sessions and agents.
func (hooks *Hooks) ShowOnce(session Session, noticeID, ts string) (bool, error) {
	if hooks.counterOnly || noticeID == "" || len(noticeID) > 256 {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), hooks.budget.writer)
	defer cancel()
	conn, err := hooks.db.Conn(ctx)
	if err != nil {
		return false, err
	}
	defer conn.Close()
	if err = hooks.retryStatement(ctx, conn, "BEGIN IMMEDIATE"); err != nil {
		return false, err
	}
	defer func() { _, _ = conn.ExecContext(context.Background(), "ROLLBACK") }()
	if _, err = conn.ExecContext(ctx, `INSERT OR IGNORE INTO sessions(session_id,agent,project_id,checkout,started_at,last_seen_at,paused) VALUES(?,?,?,?,?,?,0)`,
		session.SessionID, session.Agent, session.ProjectID, session.Checkout, ts, ts); err != nil {
		return false, err
	}
	res, err := conn.ExecContext(ctx, `INSERT OR IGNORE INTO notices_shown(notice_id,session_id,ts) VALUES(?,?,?)`, noticeID, session.SessionID, ts)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	if _, err = conn.ExecContext(ctx, "COMMIT"); err != nil {
		return false, err
	}
	return n == 1, nil
}

// Delivered reports whether an entry was given in a session.
func (hooks *Hooks) Delivered(sessionID, entryID string) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), hooks.budget.reader)
	defer cancel()
	var one int
	err := hooks.db.QueryRowContext(ctx, `SELECT 1 FROM deliveries WHERE session_id=? AND entry_id=? AND action='given' LIMIT 1`, sessionID, entryID).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}
