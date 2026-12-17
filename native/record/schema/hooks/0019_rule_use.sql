ALTER TABLE journal ADD COLUMN edit_key TEXT NOT NULL DEFAULT '';
ALTER TABLE journal ADD COLUMN rule_root_command INTEGER NOT NULL DEFAULT 0 CHECK(rule_root_command IN (0,1));
CREATE TABLE rule_use_ends (
 session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
 ended_at TEXT NOT NULL
);
CREATE INDEX journal_edit_path ON journal(session_id,text,id) WHERE kind='edit';
CREATE INDEX deliveries_rule_use ON deliveries(project_id,checkout,entry_id);
CREATE TRIGGER journal_edit_key_insert AFTER INSERT ON journal WHEN NEW.edit_key <> '' BEGIN
 UPDATE journal_size SET bytes=bytes+length(NEW.edit_key) WHERE id=1;
END;
CREATE TRIGGER journal_edit_key_update AFTER UPDATE OF edit_key ON journal BEGIN
 UPDATE journal_size SET bytes=bytes-length(OLD.edit_key)+length(NEW.edit_key) WHERE id=1;
END;
CREATE TRIGGER journal_edit_key_delete AFTER DELETE ON journal WHEN OLD.edit_key <> '' BEGIN
 UPDATE journal_size SET bytes=max(0,bytes-length(OLD.edit_key)) WHERE id=1;
END;
