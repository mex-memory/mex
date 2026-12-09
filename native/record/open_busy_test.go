package record

import (
	"context"
	"testing"
	"time"
)

// lockExclusive holds a reader-blocking transaction in DELETE journal mode.
func lockExclusive(t *testing.T, location Location) (release func()) {
	t.Helper()
	db, err := openDatabaseWithBusyTimeout(location.Hooks, false, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if _, err := db.Exec("BEGIN EXCLUSIVE"); err != nil {
		t.Fatal(err)
	}
	return func() {
		t.Helper()
		if _, err := db.Exec("COMMIT"); err != nil {
			t.Fatal(err)
		}
	}
}

// A WAL database lets readers through an exclusive transaction. The open
// failure is the other journal: user_version and journal_mode then return
// SQLITE_BUSY, and SQLite's own handler sleeps past a short free window.
func deleteJournal(t *testing.T, location Location) {
	t.Helper()
	db, err := openDatabaseWithBusyTimeout(location.Hooks, false, 5000)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var mode string
	if err := db.QueryRow("PRAGMA journal_mode=DELETE").Scan(&mode); err != nil || mode != "delete" {
		t.Fatalf("journal mode %q: %v", mode, err)
	}
}

// Release an actual SQLite lock only after observing the first blocked
// header read. A time-based release can happen before that read starts,
// or a short release window can disappear entirely under scheduler load.
func TestOpenHooksReadsWhenTheLockFreesUp(t *testing.T) {
	location := testLocation(t)
	ready, err := openHooks(location, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	if err := ready.Close(); err != nil {
		t.Fatal(err)
	}
	deleteJournal(t, location)
	release := lockExclusive(t, location)

	db, err := openDatabaseWithBusyTimeout(location.Hooks, false, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), testBudget.writer)
	defer cancel()
	attempts := 0
	err = retryHookHeader(ctx, testBudget.writer, func() error {
		attempts++
		version, err := readHookHeader(ctx, db)
		if attempts == 1 {
			if !lockedDatabase(err) {
				t.Fatalf("first header read should hit the lock, got version %d, err %v", version, err)
			}
			release()
		} else if version != SchemaVersion {
			t.Fatalf("header after release: version %d, err %v", version, err)
		}
		return err
	})
	if err != nil || attempts != 2 {
		t.Fatalf("header retry: %d attempts, %v", attempts, err)
	}
}

// A lock that never frees still fails open inside the hook budget.
func TestOpenHooksFailsOpenWhenTheLockStaysTaken(t *testing.T) {
	location := testLocation(t)
	ready, err := openHooks(location, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	if err := ready.Close(); err != nil {
		t.Fatal(err)
	}
	deleteJournal(t, location)
	release := lockExclusive(t, location)
	defer release()
	start := time.Now()
	opened, err := openHooks(location, hookBudget)
	elapsed := time.Since(start)
	if opened != nil {
		_ = opened.Close()
	}
	if elapsed > WriterOperationTimeout+100*time.Millisecond {
		t.Fatalf("blocked open took %s", elapsed)
	}
	if !Unavailable(err) {
		t.Fatalf("got %v", err)
	}
}
