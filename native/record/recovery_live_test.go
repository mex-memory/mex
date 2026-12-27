package record

import (
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"modernc.org/sqlite"
)

// A process creating hooks.db holds BEGIN EXCLUSIVE while the file is still
// empty. Opening it must fail without moving the file, and the creator's
// commit must stay in hooks.db.
func TestOpenHooksLeavesALockedEmptyDatabaseInPlace(t *testing.T) {
	location := testLocation(t)
	holder, err := sql.Open("sqlite", location.Hooks)
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close()
	holder.SetMaxOpenConns(1)
	if _, err = holder.Exec("BEGIN EXCLUSIVE"); err != nil {
		t.Fatal(err)
	}
	_, err = openHooks(location, testBudget)
	var linkErr *os.LinkError
	var sqliteErr *sqlite.Error
	if errors.As(err, &linkErr) || !errors.As(err, &sqliteErr) || !lockedDatabase(err) || !Unavailable(err) {
		t.Fatalf("a locked empty database was not left in place: %v", err)
	}
	kept, globErr := filepath.Glob(location.Hooks + DamagedSuffix + "*")
	if globErr != nil {
		t.Fatal(globErr)
	}
	if len(kept) != 0 {
		t.Fatalf("archived a database another process is creating: %v", kept)
	}
	info, err := os.Stat(location.Hooks)
	if err != nil || info.Size() != 0 {
		t.Fatalf("the locked file was changed: %v, %v", info, err)
	}
	if _, err = holder.Exec("CREATE TABLE kept (n INTEGER)"); err != nil {
		t.Fatal(err)
	}
	if _, err = holder.Exec("INSERT INTO kept (n) VALUES (1)"); err != nil {
		t.Fatal(err)
	}
	if _, err = holder.Exec("COMMIT"); err != nil {
		t.Fatal(err)
	}
	if err = holder.Close(); err != nil {
		t.Fatal(err)
	}
	kept, _ = filepath.Glob(location.Hooks + DamagedSuffix + "*")
	if len(kept) != 0 {
		t.Fatalf("the creator's commit was archived: %v", kept)
	}
	opened, err := sql.Open("sqlite", location.Hooks)
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	var n int
	if err = opened.QueryRow("SELECT n FROM kept").Scan(&n); err != nil || n != 1 {
		t.Fatalf("the creator's row is not in hooks.db: %d, %v", n, err)
	}
}

// An empty file nobody holds is still damaged: the next open keeps those
// exact bytes and starts a fresh database. A lock is the only reason to stop.
func TestOpenHooksStillArchivesAnUnlockedEmptyDatabase(t *testing.T) {
	location := testLocation(t)
	if err := os.WriteFile(location.Hooks, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	hooks, err := openHooks(location, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	if err = hooks.Close(); err != nil {
		t.Fatal(err)
	}
	kept, err := filepath.Glob(location.Hooks + DamagedSuffix + "*")
	if err != nil {
		t.Fatal(err)
	}
	var main []string
	for _, path := range kept {
		if !strings.HasSuffix(path, "-wal") && !strings.HasSuffix(path, "-shm") && !strings.HasSuffix(path, "-journal") {
			main = append(main, path)
		}
	}
	if len(main) != 1 {
		t.Fatalf("an unlocked empty database was not kept: %v", kept)
	}
	archived, err := os.ReadFile(main[0])
	if err != nil || len(archived) != 0 {
		t.Fatalf("archived bytes changed: %d, %v", len(archived), err)
	}
	info, err := os.Stat(location.Hooks)
	if err != nil || info.Size() < 512 {
		t.Fatalf("the replacement database was not created: %v, %v", info, err)
	}
}
