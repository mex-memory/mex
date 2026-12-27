package record

import (
	"context"
	"database/sql"
	"time"
)

type SessionProfile struct{ Branch, AgentHome string }

// Use the delivery transaction's writer. These optional measurements never
// open their own connection, wait for a lock, or change an admission result.
func recordActivity(ctx context.Context, conn *sql.Conn, req DeliveryRequest, stamp string) {
	if req.Offline || req.Session.ProjectID == "" || ctx.Err() != nil {
		return
	}
	if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) < 5*time.Millisecond {
		return
	}
	if p := req.Profile; p != nil && len(p.Branch) <= 255 && len(p.AgentHome) <= 4096 {
		// The capture trial can have inserted the row at this same hook
		// timestamp. Never apply today's branch or home to an older session.
		_, _ = conn.ExecContext(ctx, `INSERT OR IGNORE INTO session_profiles(session_id,agent,branch,agent_home)
			SELECT session_id,agent,?,? FROM sessions WHERE session_id=? AND started_at=?`,
			p.Branch, p.AgentHome, req.Session.SessionID, stamp)
	}
	if req.MeasureActivity == nil {
		return
	}
	elapsed := req.MeasureActivity()
	if elapsed <= 0 {
		return
	}
	upper := 10_000
	for _, ms := range [...]int{1, 2, 3, 4, 5, 8, 12, 16, 24, 32, 40, 60, 100, 200, 500, 1000, 2000, 5000} {
		if elapsed < time.Duration(ms)*time.Millisecond {
			upper = ms
			break
		}
	}
	// Reuse the same 35 slots per bucket, without a separate retention write.
	_, _ = conn.ExecContext(ctx, `INSERT INTO hook_speed(project_id,day_slot,day,upper_ms,calls) VALUES(?,?,?,?,1)
		ON CONFLICT(project_id,day_slot,upper_ms) DO UPDATE SET day=excluded.day,
		calls=CASE WHEN excluded.day=hook_speed.day THEN calls+1 ELSE 1 END
		WHERE excluded.day>=hook_speed.day`, req.Session.ProjectID, req.Now.Unix()/86400%35, stamp[:10], upper)
}
