package record

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"time"
)

// SetSessionPaused serializes the durable session choice and its small hook
// mirror. Only Go writes either. publish must be bounded and idempotent; it is
// called with the previous choice on failure before releasing the writer lock.
func (hooks *Hooks) SetSessionPaused(session Session, publish func(bool) error) error {
	return hooks.setSessionPaused(session, publish, false)
}

// SetExistingSessionPaused applies the same pause without creating a row or
// advancing last-seen. The dashboard action is bound to a saved session.
func (hooks *Hooks) SetExistingSessionPaused(session Session, publish func(bool) error) error {
	return hooks.setSessionPaused(session, publish, true)
}

func (hooks *Hooks) setSessionPaused(session Session, publish func(bool) error, exact bool) error {
	if publish == nil {
		return fmt.Errorf("pause publisher is required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), hooks.budget.writer)
	defer cancel()
	conn, err := hooks.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if err := hooks.retryStatement(ctx, conn, "BEGIN IMMEDIATE"); err != nil {
		return err
	}
	defer func() { _, _ = conn.ExecContext(context.Background(), "ROLLBACK") }()
	var oldAgent, oldProject, oldCheckout string
	var previous bool
	err = conn.QueryRowContext(ctx, "SELECT agent,project_id,checkout,paused FROM sessions WHERE session_id=?", session.SessionID).
		Scan(&oldAgent, &oldProject, &oldCheckout, &previous)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err == nil && oldAgent != session.Agent {
		return fmt.Errorf("session belongs to another agent")
	}
	if exact {
		if err != nil || oldProject != session.ProjectID || oldCheckout != session.Checkout {
			return errors.New("session is unavailable")
		}
		_, err = conn.ExecContext(ctx, "UPDATE sessions SET paused=? WHERE session_id=?", session.Paused, session.SessionID)
	} else {
		stamp := time.Now().UTC().Format(time.RFC3339Nano)
		_, err = conn.ExecContext(ctx, `INSERT INTO sessions(session_id,agent,project_id,checkout,started_at,last_seen_at,paused)
VALUES(?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET last_seen_at=excluded.last_seen_at,paused=excluded.paused`,
			session.SessionID, session.Agent, session.ProjectID, session.Checkout, stamp, stamp, session.Paused)
	}
	if err != nil {
		return err
	}
	if err = publish(session.Paused); err == nil {
		_, err = conn.ExecContext(ctx, "COMMIT")
	}
	if err != nil {
		_ = publish(previous)
	}
	return err
}

// CheckoutSessions lists the sessions recorded for one checkout, most recently
// seen first, for the terminal session commands. It never creates or
// migrates storage.
func CheckoutSessions(file, project, checkout string, limit int) ([]Session, error) {
	if _, err := os.Stat(file); errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	db, err := openDatabase(file, true)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), commandBudget.reader)
	defer cancel()
	version, err := schemaVersion(ctx, db)
	if err != nil {
		return nil, err
	}
	if version > SchemaVersion {
		return nil, futureSchema("hooks.db", version)
	}
	rows, err := db.QueryContext(ctx, `SELECT session_id,agent,project_id,checkout,started_at,last_seen_at,paused FROM sessions
		WHERE project_id=? AND checkout=? AND session_id NOT LIKE 'mex:%' ORDER BY last_seen_at DESC,session_id LIMIT ?`, project, checkout, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var sessions []Session
	for rows.Next() {
		var s Session
		if err = rows.Scan(&s.SessionID, &s.Agent, &s.ProjectID, &s.Checkout, &s.StartedAt, &s.LastSeenAt, &s.Paused); err != nil {
			return nil, err
		}
		sessions = append(sessions, s)
	}
	return sessions, rows.Err()
}

// FindSession reads one session by id, for the terminal session commands,
// without creating storage.
func FindSession(file, id string) (*Session, error) {
	if _, err := os.Stat(file); errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	db, err := openDatabase(file, true)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), commandBudget.reader)
	defer cancel()
	var s Session
	err = db.QueryRowContext(ctx, "SELECT session_id,agent,project_id,checkout,started_at,last_seen_at,paused FROM sessions WHERE session_id=?", id).
		Scan(&s.SessionID, &s.Agent, &s.ProjectID, &s.Checkout, &s.StartedAt, &s.LastSeenAt, &s.Paused)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &s, nil
}
