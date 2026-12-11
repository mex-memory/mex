package record

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRecordReadCoordinatesWithRestore(t *testing.T) {
	dir := t.TempDir()
	location := Location{Record: filepath.Join(dir, "record.db")}
	db, err := openDatabase(location.Record, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("PRAGMA user_version=1"); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	reader, err := OpenRecord(location)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()

	exclusive, err := openDatabaseWithBusyTimeout(filepath.Join(dir, ".record-access"), false, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer exclusive.Close()
	if _, err := exclusive.Exec("BEGIN EXCLUSIVE"); err == nil {
		t.Fatal("restore acquired exclusive access while a native reader was open")
	}
	if err := reader.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := exclusive.Exec("BEGIN EXCLUSIVE"); err != nil {
		t.Fatal(err)
	}
	if blocked, err := OpenRecord(location); err == nil {
		blocked.Close()
		t.Fatal("native reader opened during exclusive access")
	}
	if _, err := exclusive.Exec("ROLLBACK"); err != nil {
		t.Fatal(err)
	}

	marker := filepath.Join(dir, ".record-restore.pending")
	if err := os.WriteFile(marker, []byte("interrupted"), 0o600); err != nil {
		t.Fatal(err)
	}
	if blocked, err := OpenRecord(location); err == nil {
		blocked.Close()
		t.Fatal("native reader opened during interrupted recovery")
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	resumed, err := OpenRecord(location)
	if err != nil {
		t.Fatal(err)
	}
	resumed.Close()
}
