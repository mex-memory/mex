package record

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

// An explicit CLI action may annotate only an unambiguous active context.
// Missing/ambiguous sessions produce no observation, never a guessed receipt.
func (h *Hooks) ExplicitProbe(entry, kind, session, project, checkout string) (bool, error) {
	if kind != "opened" && kind != "wrong" {
		return false, errors.New("invalid explicit probe")
	}
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.reader)
	defer cancel()
	var count int
	var id, s, agent, sub string
	err := h.db.QueryRowContext(ctx, `SELECT count(*),coalesce(min(id),''),coalesce(min(session_id),''),coalesce(min(agent),''),coalesce(min(agent_id),'')
 FROM (SELECT d.id,d.session_id,s.agent,d.agent_id FROM deliveries d JOIN epochs e ON e.session_id=d.session_id AND e.agent_id=d.agent_id AND e.epoch=d.epoch
 JOIN sessions s ON s.session_id=d.session_id WHERE d.entry_id=? AND d.project_id=? AND d.checkout=? AND d.action IN ('given','replaced')
 AND d.moment<>'correction' AND e.closed=0 AND s.paused=0 AND s.last_seen_at>=? AND (?='' OR d.session_id=?) LIMIT 2)`,
		entry, project, checkout, time.Now().Add(-24*time.Hour).UTC().Format(time.RFC3339Nano), session, session).Scan(&count, &id, &s, &agent, &sub)
	if err != nil {
		return false, err
	}
	if count != 1 {
		return false, nil
	}
	_, err = h.CheckAndMark(DeliveryRequest{Session: Session{SessionID: s, Agent: agent, ProjectID: project, Checkout: checkout},
		AgentID: sub, Probes: []FollowupObservation{{ReceiptID: id, EntryID: entry, Kind: kind}}})
	return err == nil, err
}

// SaveAgentRuleReport shares one database deadline across opening, attribution
// and writing. The CLI allows ten seconds, including process startup.
func SaveAgentRuleReport(location Location, entry, session, project, checkout, invocation, detail string, now time.Time) error {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	const busyMS = 1500
	h, err := openHookDatabaseWithin(ctx, location, budget{writerBusy: busyMS * time.Millisecond}, false, busyMS)
	if err != nil {
		return err
	}
	defer h.Close()
	conn, err := h.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if err = h.retryStatement(ctx, conn, "BEGIN IMMEDIATE"); err != nil {
		return err
	}
	defer conn.ExecContext(context.Background(), "ROLLBACK")

	var receipt string
	// Prefer a firing over a prose receipt. If the caller supplies no
	// session, multiple possible sessions stay unattributed.
	q := `WITH matches AS (
 SELECT d.id,d.session_id,d.rowid,d.moment FROM deliveries d JOIN sessions s ON s.session_id=d.session_id
 WHERE d.entry_id=? AND d.project_id=? AND d.checkout=? AND d.agent_id='' AND d.action='given'
 AND d.moment<>'correction' AND s.paused=0 AND s.last_seen_at>=?
 AND (?<>'' AND d.session_id=? OR ?='' AND NOT EXISTS(SELECT 1 FROM rule_use_ends r WHERE r.session_id=d.session_id))
 AND (coalesce(json_extract(CASE WHEN json_valid(d.detail) THEN d.detail END,'$.entry_hash'),'')='' OR
      json_extract(CASE WHEN json_valid(d.detail) THEN d.detail END,'$.entry_hash')=json_extract(CASE WHEN json_valid(?) THEN ? END,'$.entry_hash'))
 )
 SELECT CASE WHEN count(DISTINCT session_id)=1 THEN
   (SELECT id FROM matches ORDER BY (moment IN ('bump','rejected','edit')) DESC,rowid DESC LIMIT 1)
 ELSE '' END FROM matches`
	if err = conn.QueryRowContext(ctx, q, entry, project, checkout, now.Add(-24*time.Hour).UTC().Format(time.RFC3339Nano), session, session, session, detail, detail).Scan(&receipt); err != nil {
		return err
	}
	if receipt == "" {
		// No single firing to attach to. Repeats in one named chat share a
		// bookkeeping session, so the ignore ratio counts the chat once.
		// With no chat id, each report is its own session.
		sessionID := reportSessionID(session, invocation)
		if sessionID == "" {
			return errors.New("invalid report session")
		}
		stamp := now.UTC().Format(time.RFC3339)
		err = conn.QueryRowContext(ctx, `SELECT id FROM deliveries WHERE session_id=? AND entry_id=? AND moment='agent-report' LIMIT 1`, sessionID, entry).Scan(&receipt)
		if errors.Is(err, sql.ErrNoRows) {
			if receipt, err = receiptID(); err != nil {
				return err
			}
			if _, err = conn.ExecContext(ctx, `INSERT OR IGNORE INTO sessions(session_id,agent,project_id,checkout,started_at,last_seen_at)
 VALUES(?,'cli',?,?,?,?)`, sessionID, project, checkout, stamp, stamp); err != nil {
				return err
			}
			if _, err = conn.ExecContext(ctx, "INSERT OR IGNORE INTO epochs(session_id,epoch,started_at,closed) VALUES(?,1,?,1)", sessionID, stamp); err != nil {
				return err
			}
			if _, err = conn.ExecContext(ctx, `INSERT INTO deliveries(id,session_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout)
 VALUES(?, ?, 1, ?, 'agent-report', ?, 'pointer', 0, 'control', ?, ?)`, receipt, sessionID, stamp, entry, project, checkout); err != nil {
				return err
			}
		} else if err != nil {
			return err
		}
	}
	if _, err = conn.ExecContext(ctx, `INSERT INTO followups(delivery_id,ts,kind,detail)
 SELECT ?,?,'wrong',? WHERE NOT EXISTS(SELECT 1 FROM followups WHERE delivery_id=? AND kind='wrong' AND detail=?)`,
		receipt, now.UTC().Format(time.RFC3339Nano), detail, receipt, detail); err != nil {
		return err
	}
	_, err = conn.ExecContext(ctx, "COMMIT")
	return err
}

func reportSessionID(session, invocation string) string {
	if session != "" && !strings.ContainsRune(session, '\n') && len(session)+len("mex:wrong:") <= 512 {
		return "mex:wrong:" + session
	}
	if invocation == "" || strings.ContainsRune(invocation, '\n') || len(invocation)+len("mex:wrong:") > 512 {
		return ""
	}
	return "mex:wrong:" + invocation
}
