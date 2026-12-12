CREATE TABLE session_profiles (
 session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
 agent TEXT NOT NULL,
 branch TEXT NOT NULL,
 agent_home TEXT NOT NULL
);
CREATE INDEX session_profiles_home ON session_profiles(agent,agent_home);

CREATE TABLE hook_speed (
 project_id TEXT NOT NULL, day_slot INTEGER NOT NULL, day TEXT NOT NULL, upper_ms INTEGER NOT NULL,
 calls INTEGER NOT NULL CHECK(calls>0),
 PRIMARY KEY(project_id,day_slot,upper_ms)
) WITHOUT ROWID;
CREATE INDEX hook_speed_day ON hook_speed(day,project_id,upper_ms);

CREATE INDEX sessions_agent_seen ON sessions(agent,last_seen_at,session_id);
CREATE INDEX sessions_project_agent_seen ON sessions(project_id,agent,last_seen_at,session_id);
CREATE INDEX sessions_project_activity ON sessions(project_id,last_seen_at,session_id);
CREATE INDEX deliveries_session_activity ON deliveries(session_id,project_id,checkout,rtrim(ts,'Z') DESC);
CREATE INDEX session_events_activity ON session_events(session_id,project_id,checkout,rtrim(created,'Z') DESC);

-- The terminal report and Sessions use the same knowledge-delivery classification.
CREATE VIEW session_delivery_counts AS
 SELECT d.rowid AS receipt_order,d.*,action IN ('given','replaced') AS gave,
  action='withheld' AND detail='' AS held_back
 FROM deliveries d WHERE moment<>'correction' AND entry_id NOT LIKE 'mex:%';
