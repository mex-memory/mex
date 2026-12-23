CREATE TABLE session_events (
 id INTEGER PRIMARY KEY,
 session_id TEXT NOT NULL,
 agent TEXT NOT NULL,
 agent_id TEXT NOT NULL,
 project_id TEXT NOT NULL,
 checkout TEXT NOT NULL,
 epoch INTEGER NOT NULL,
 created TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('stop_send_back','edit_stop','crossing','followup_asked')),
 rule_id TEXT NOT NULL,
 check_kind TEXT NOT NULL,
 title TEXT NOT NULL,
 files TEXT NOT NULL,
 reason TEXT NOT NULL,
 proof TEXT NOT NULL,
 outcome TEXT CHECK(outcome IN ('followed','missed','deliberate')),
 UNIQUE(agent,session_id,agent_id,checkout,epoch,kind,rule_id)
);
CREATE INDEX session_events_age ON session_events(created);
CREATE INDEX session_events_pending ON session_events(agent,session_id,checkout,id) WHERE outcome IS NULL;

CREATE TABLE session_outbox (
 id INTEGER PRIMARY KEY,
 session_id TEXT NOT NULL,
 agent TEXT NOT NULL,
 checkout TEXT NOT NULL,
 source_key TEXT NOT NULL UNIQUE,
 kind TEXT NOT NULL,
 priority INTEGER NOT NULL,
 prompted INTEGER NOT NULL CHECK(prompted IN (0,1)),
 transferable INTEGER NOT NULL CHECK(transferable IN (0,1)),
 text TEXT NOT NULL,
 created TEXT NOT NULL,
 receipt TEXT NOT NULL,
 shown_at TEXT,
 shown_session TEXT,
 shown_agent TEXT,
 shown_text TEXT,
 moment TEXT,
 dismissed INTEGER NOT NULL DEFAULT 0 CHECK(dismissed IN (0,1))
);
CREATE INDEX session_outbox_pending ON session_outbox(agent,session_id,checkout,kind,priority,id)
 WHERE shown_at IS NULL AND dismissed=0;
CREATE INDEX session_outbox_transfer ON session_outbox(checkout,priority,id)
 WHERE transferable=1 AND shown_at IS NULL AND dismissed=0;
CREATE INDEX session_outbox_shown ON session_outbox(shown_agent,shown_session,kind,shown_at);
CREATE INDEX session_outbox_text ON session_outbox(shown_text) WHERE shown_at IS NOT NULL;
CREATE INDEX session_outbox_age ON session_outbox(created);
