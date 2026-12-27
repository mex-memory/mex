package record

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func recordForRead(t *testing.T) Location {
	t.Helper()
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
	return location
}

func TestRecordReadWithoutAccessLock(t *testing.T) {
	location := recordForRead(t)
	dir := filepath.Dir(location.Record)
	reader, err := OpenRecord(location)
	if err != nil {
		t.Fatal(err)
	}
	if err := reader.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".record-restore.pending"), []byte("interrupted"), 0o600); err != nil {
		t.Fatal(err)
	}
	if blocked, err := OpenRecord(location); err == nil {
		blocked.Close()
		t.Fatal("native reader opened during interrupted recovery")
	} else if !strings.Contains(err.Error(), "restore is unfinished") {
		t.Fatalf("unexpected error: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(dir, ".record-access")); !os.IsNotExist(err) {
		t.Fatalf("expected access lock to remain absent, got %v", err)
	}
}

func TestRecordReadCoordinatesWithRestore(t *testing.T) {
	location := recordForRead(t)
	dir := filepath.Dir(location.Record)
	access := filepath.Join(dir, ".record-access")
	if err := os.WriteFile(access, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	reader, err := OpenRecord(location)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()

	exclusive, err := openDatabaseMode(access, "rw", 0)
	if err != nil {
		t.Fatal(err)
	}
	defer exclusive.Close()
	if _, err := exclusive.Exec("PRAGMA journal_mode=MEMORY"); err != nil {
		t.Fatal(err)
	}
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

func TestRecordReadKeepsWALBesideTruncatedDatabase(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "record.db")
	wal := path + "-wal"
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(wal, []byte("original WAL"), 0o600); err != nil {
		t.Fatal(err)
	}
	if reader, err := OpenRecord(Location{Record: path}); err == nil {
		reader.Close()
		t.Fatal("opened a truncated record with a WAL")
	}
	if got, err := os.ReadFile(wal); err != nil || string(got) != "original WAL" {
		t.Fatalf("original WAL changed: %q, %v", got, err)
	}
}

func TestRecordReadRefusesHardLinkedAccessLock(t *testing.T) {
	dir := t.TempDir()
	record := filepath.Join(dir, "record.db")
	external := filepath.Join(dir, "external")
	for _, path := range []string{record, external} {
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Link(external, filepath.Join(dir, ".record-access")); err != nil {
		t.Skipf("hard links unavailable: %v", err)
	}
	if reader, err := OpenRecord(Location{Record: record}); err == nil {
		reader.Close()
		t.Fatal("accepted a hard-linked access lock")
	}
}
