package record

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"time"
)

const sessionActivityLimit = 400

type SessionEvent struct {
	ID                                              int64
	AgentID, Kind, RuleID, CheckKind, Title, Reason string
	Epoch                                           int
	Files, Proof                                    []string
	Created                                         time.Time
	Outcome                                         string
}

type SessionLine struct {
	ID                                  int64
	Key, Kind, Text, Receipt            string
	Priority                            int
	Prompted, Transferable              bool
	Created, ShownAt, Moment, ShownText string
}

func (h *Hooks) SaveSessionActivity(session Session, now time.Time, events []SessionEvent, lines []SessionLine) error {
	if h.counterOnly || session.SessionID == "" || len(session.SessionID) > 512 || len(events)+len(lines) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.writer)
	defer cancel()
	conn, err := h.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if err = h.retryStatement(ctx, conn, "BEGIN IMMEDIATE"); err != nil {
		return err
	}
	defer func() { _, _ = conn.ExecContext(context.Background(), "ROLLBACK") }()
	at := now.UTC().Format(time.RFC3339Nano)
	for _, e := range events {
		files, _ := json.Marshal(e.Files)
		proof, _ := json.Marshal(e.Proof)
		// One row per rule, kind and epoch. A rule crossed again in another
		// file adds that file to its crossing, so every file is named.
		_, err = conn.ExecContext(ctx, `INSERT INTO session_events
			(session_id,agent,agent_id,project_id,checkout,epoch,created,kind,rule_id,check_kind,title,files,reason,proof,outcome)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,nullif(?,''))
			ON CONFLICT(agent,session_id,agent_id,checkout,epoch,kind,rule_id) DO UPDATE SET
			files=(SELECT json_group_array(value) FROM (SELECT value FROM json_each(session_events.files)
				UNION SELECT value FROM json_each(excluded.files) LIMIT 16))
			WHERE session_events.kind='crossing' AND json_valid(session_events.files) AND json_valid(excluded.files)`, session.SessionID, session.Agent, e.AgentID,
			session.ProjectID, session.Checkout, e.Epoch, at, e.Kind, e.RuleID, e.CheckKind, e.Title, string(files), e.Reason, string(proof), e.Outcome)
		if err != nil {
			return err
		}
	}
	for _, l := range lines {
		if l.Key == "" || l.Text == "" {
			continue
		}
		if l.Kind == "compact" || l.Kind == "ledger" {
			var ids []string
			if json.Unmarshal([]byte(l.Receipt), &ids) == nil && len(ids) == 1 {
				var shown bool
				err = conn.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM notices_shown WHERE notice_id=?)", ids[0]).Scan(&shown)
				if err != nil {
					return err
				}
				if shown {
					continue
				}
			}
		}
		_, err = conn.ExecContext(ctx, `INSERT OR IGNORE INTO session_outbox
			(session_id,agent,checkout,source_key,kind,priority,prompted,transferable,text,created,receipt)
			VALUES (?,?,?,?,?,?,?,?,?,?,?)`, session.SessionID, session.Agent, session.Checkout,
			l.Key, l.Kind, l.Priority, l.Prompted, l.Transferable, l.Text, at, l.Receipt)
		if err != nil {
			return err
		}
	}
	_, err = conn.ExecContext(ctx, "COMMIT")
	return err
}

func (h *Hooks) PendingSessionLines(session Session, includeTransfer bool) ([]SessionLine, error) {
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.reader)
	defer cancel()
	rows, err := h.db.QueryContext(ctx, `SELECT id,source_key,kind,text,receipt,priority,prompted,transferable,created,
		'','','' FROM session_outbox WHERE shown_at IS NULL AND dismissed=0 AND
		((agent=? AND session_id=? AND checkout=?) OR
		(? AND transferable=1 AND checkout=? AND (agent=? OR kind IN ('errors','busy','off','advice','surface','personal'))))
		ORDER BY priority,id LIMIT ?`, session.Agent, session.SessionID, session.Checkout, includeTransfer, session.Checkout, session.Agent, sessionActivityLimit)
	return scanSessionLines(rows, err)
}

func (h *Hooks) SessionLineBudget(session Session, turn string) (infos, events int, eventThisTurn bool, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.reader)
	defer cancel()
	err = h.db.QueryRowContext(ctx, `SELECT
		count(DISTINCT CASE WHEN kind NOT IN ('event','event-limit','prompted','lever') THEN shown_at END),
		count(DISTINCT CASE WHEN kind IN ('event','event-limit') THEN shown_at END),
		coalesce(max(kind IN ('event','event-limit') AND shown_at>=?),0)
		FROM session_outbox WHERE shown_agent=? AND shown_session=? AND shown_at IS NOT NULL`,
		turn, session.Agent, session.SessionID).Scan(&infos, &events, &eventThisTurn)
	return
}

// CompleteSessionLines runs only after the rendered reply reached stdout.
// The caller serializes selection and completion across shim processes.
func (h *Hooks) CompleteSessionLines(session Session, lines []SessionLine, text, moment string, now time.Time) error {
	ids := make([]int64, 0, len(lines))
	for _, line := range lines {
		ids = append(ids, line.ID)
	}
	data, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.writer)
	defer cancel()
	const eligible = " WHERE id IN (SELECT value FROM json_each(?)) AND shown_at IS NULL AND dismissed=0"
	if text == "" {
		return h.write(ctx, "UPDATE session_outbox SET dismissed=1"+eligible, string(data))
	}
	return h.write(ctx, "UPDATE session_outbox SET shown_at=?,shown_session=?,shown_agent=?,shown_text=?,moment=?"+eligible,
		now.UTC().Format(time.RFC3339Nano), session.SessionID, session.Agent, text, moment, string(data))
}

// AlreadyShowedLine reports a line this checkout already showed. A ledger
// line is not compared by text: each one is a new trial's result, and the
// receipt it carries already keeps the same trial from being told twice.
func (h *Hooks) AlreadyShowedLine(session Session, kind, text string) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.reader)
	defer cancel()
	var one int
	err := h.db.QueryRowContext(ctx, `SELECT 1 FROM session_outbox WHERE shown_text=? AND
		shown_at IS NOT NULL AND ((kind='event' AND ?='event' AND shown_agent=? AND shown_session=?) OR
		(kind NOT IN ('event','prompted','errors','lever','ledger') AND ? NOT IN ('event','errors','lever','ledger') AND checkout=?)) LIMIT 1`,
		text, kind, session.Agent, session.SessionID, kind, session.Checkout).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func (h *Hooks) RecordPromptedLine(session Session, text, moment string, now time.Time) error {
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.writer)
	defer cancel()
	at := now.UTC().Format(time.RFC3339Nano)
	return h.write(ctx, `INSERT OR IGNORE INTO session_outbox
		(session_id,agent,checkout,source_key,kind,priority,prompted,transferable,text,created,receipt,shown_at,shown_session,shown_agent,shown_text,moment)
		VALUES (?,?,?,?,'prompted',0,1,0,?,?,'',?,?,?,?,?)`,
		session.SessionID, session.Agent, session.Checkout, "prompted:"+session.Agent+":"+session.SessionID+":"+at,
		text, at, at, session.SessionID, session.Agent, text, moment)
}

const sessionEventColumns = `id,agent_id,kind,rule_id,check_kind,title,reason,epoch,files,proof,created,coalesce(outcome,'')`

func (h *Hooks) UnsettledSessionEvents(session Session) ([]SessionEvent, error) {
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.reader)
	defer cancel()
	rows, err := h.db.QueryContext(ctx, "SELECT "+sessionEventColumns+` FROM session_events
		WHERE agent=? AND session_id=? AND checkout=? AND outcome IS NULL ORDER BY id LIMIT ?`,
		session.Agent, session.SessionID, session.Checkout, sessionActivityLimit)
	return scanSessionEvents(rows, err)
}

func (h *Hooks) SessionCrossings(session Session, since, until time.Time) ([]SessionEvent, error) {
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.reader)
	defer cancel()
	return scanSessionEvents(h.db.QueryContext(ctx, "SELECT "+sessionEventColumns+` FROM session_events
		WHERE agent=? AND session_id=? AND checkout=? AND kind='crossing' AND created>=? AND created<? ORDER BY id LIMIT ?`,
		session.Agent, session.SessionID, session.Checkout, since.UTC().Format(time.RFC3339Nano), until.UTC().Format(time.RFC3339Nano), sessionActivityLimit))
}

func (h *Hooks) SessionActivityEvidence(session Session, since, until time.Time) ([]JournalEntry, error) {
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.reader)
	defer cancel()
	rows, err := h.db.QueryContext(ctx, `SELECT j.id,j.ts,substr(j.text,1,8192),j.exit_code
		FROM journal j JOIN sessions s USING(session_id) WHERE j.session_id=? AND s.agent=? AND s.checkout=?
		AND j.kind='command' AND j.ts>? AND j.ts<? ORDER BY j.id LIMIT 2049`, session.SessionID, session.Agent,
		session.Checkout, since.UTC().Format(time.RFC3339Nano), until.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var evidence []JournalEntry
	for rows.Next() {
		e := JournalEntry{SessionID: session.SessionID, JournalRow: JournalRow{Kind: "command"}}
		var code sql.NullInt64
		if err = rows.Scan(&e.ID, &e.TS, &e.Text, &code); err != nil {
			return nil, err
		}
		if code.Valid {
			c := int(code.Int64)
			e.ExitCode = &c
		}
		evidence = append(evidence, e)
	}
	if len(evidence) > 2048 {
		return nil, errors.New("session evidence exceeds limit")
	}
	return evidence, rows.Err()
}

func (h *Hooks) SettleSessionEvents(outcomes map[int64]string) error {
	if len(outcomes) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.writer)
	defer cancel()
	data, err := json.Marshal(outcomes)
	if err != nil {
		return err
	}
	return h.write(ctx, `UPDATE session_events SET outcome=(SELECT value FROM json_each(?) WHERE key=CAST(session_events.id AS TEXT))
		WHERE outcome IS NULL AND id IN (SELECT CAST(key AS INTEGER) FROM json_each(?))`, string(data), string(data))
}

func scanSessionEvents(rows *sql.Rows, err error) ([]SessionEvent, error) {
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var events []SessionEvent
	for rows.Next() {
		var e SessionEvent
		var files, proof, at string
		if err = rows.Scan(&e.ID, &e.AgentID, &e.Kind, &e.RuleID, &e.CheckKind, &e.Title, &e.Reason, &e.Epoch, &files, &proof, &at, &e.Outcome); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(files), &e.Files); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(proof), &e.Proof); err != nil {
			return nil, err
		}
		e.Created, err = time.Parse(time.RFC3339Nano, at)
		if err != nil {
			return nil, err
		}
		events = append(events, e)
	}
	return events, rows.Err()
}

func scanSessionLines(rows *sql.Rows, err error) ([]SessionLine, error) {
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var lines []SessionLine
	for rows.Next() {
		var l SessionLine
		if err = rows.Scan(&l.ID, &l.Key, &l.Kind, &l.Text, &l.Receipt, &l.Priority, &l.Prompted, &l.Transferable, &l.Created, &l.ShownAt, &l.Moment, &l.ShownText); err != nil {
			return nil, err
		}
		lines = append(lines, l)
	}
	return lines, rows.Err()
}

// ReadSessionActivity is read-only, including on a beta record or missing file.
// Pending lines and lines actually displayed in this session are distinct.
func ReadSessionActivity(file, agent, session, checkout string) ([]SessionEvent, []SessionLine, error) {
	if _, err := os.Stat(file); errors.Is(err, os.ErrNotExist) {
		return nil, nil, nil
	}
	db, err := openDatabase(file, true)
	if err != nil {
		return nil, nil, err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), ReaderOperationTimeout)
	defer cancel()
	version, err := schemaVersion(ctx, db)
	if err != nil || version < 17 {
		return nil, nil, err
	}
	if version > SchemaVersion {
		return nil, nil, futureSchema("hooks.db", version)
	}
	events, err := scanSessionEvents(db.QueryContext(ctx, "SELECT "+sessionEventColumns+` FROM session_events
		WHERE agent=? AND session_id=? AND checkout=? ORDER BY id DESC LIMIT ?`, agent, session, checkout, sessionActivityLimit))
	if err != nil {
		return nil, nil, err
	}
	lines, err := scanSessionLines(db.QueryContext(ctx, `SELECT id,source_key,kind,text,receipt,priority,prompted,transferable,created,
		coalesce(shown_at,''),coalesce(moment,''),coalesce(shown_text,'') FROM session_outbox
		WHERE (agent=? AND session_id=? AND checkout=? AND shown_at IS NULL AND dismissed=0) OR
		(shown_agent=? AND shown_session=? AND checkout IN ('',?)) ORDER BY id DESC LIMIT ?`,
		agent, session, checkout, agent, session, checkout, sessionActivityLimit))
	return events, lines, err
}
