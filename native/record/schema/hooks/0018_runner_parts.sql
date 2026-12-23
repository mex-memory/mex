ALTER TABLE journal ADD COLUMN runner_parts TEXT NOT NULL DEFAULT '';

-- The base row is already counted by the existing journal_size triggers.
CREATE TRIGGER journal_runner_parts_insert AFTER INSERT ON journal WHEN NEW.runner_parts!='' BEGIN
 UPDATE journal_size SET bytes=bytes+length(NEW.runner_parts) WHERE id=1;
END;
CREATE TRIGGER journal_runner_parts_update AFTER UPDATE OF runner_parts ON journal BEGIN
 UPDATE journal_size SET bytes=bytes-length(OLD.runner_parts)+length(NEW.runner_parts) WHERE id=1;
END;
CREATE TRIGGER journal_runner_parts_delete AFTER DELETE ON journal WHEN OLD.runner_parts!='' BEGIN
 UPDATE journal_size SET bytes=bytes-length(OLD.runner_parts) WHERE id=1;
END;
