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

CREATE INDEX sessions_activity_seen ON sessions(rtrim(last_seen_at,'Z'));
CREATE INDEX sessions_agent_seen ON sessions(agent,rtrim(last_seen_at,'Z'));
CREATE INDEX sessions_project_agent_seen ON sessions(project_id,agent,rtrim(last_seen_at,'Z'));
CREATE INDEX sessions_project_activity ON sessions(project_id,rtrim(last_seen_at,'Z'));
CREATE INDEX deliveries_session_record ON deliveries(session_id,project_id,checkout);
CREATE INDEX journal_activity ON journal(session_id,rtrim(ts,'Z') DESC);
CREATE INDEX epochs_activity ON epochs(session_id,agent_id,rtrim(started_at,'Z') DESC) WHERE reason='compact';
CREATE INDEX deliveries_session_activity ON deliveries(session_id,project_id,checkout,rtrim(ts,'Z') DESC);
CREATE INDEX session_events_activity ON session_events(session_id,project_id,checkout,agent,rtrim(created,'Z') DESC);

-- The terminal report and Sessions use the same knowledge-delivery classification.
CREATE VIEW session_delivery_counts AS
 SELECT d.rowid AS receipt_order,d.*,action IN ('given','replaced') AS gave,
  action='withheld' AND detail='' AS held_back
 FROM deliveries d WHERE moment<>'correction' AND substr(entry_id,1,4)<>'mex:';
