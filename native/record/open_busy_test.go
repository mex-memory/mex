package record

import (
	"context"
	"testing"
	"time"
)

// lockExclusiveFor holds an exclusive lock, which blocks readers when the
// database is not in WAL mode, except for one short window. SQLite's own
// busy wait backs off to long sleeps and misses that window; the open path
// must not. The caller puts the database in DELETE journal mode first: in
// WAL mode an exclusive transaction does not block a reader, so this would
// not be the failure openHooks hits.
func lockExclusiveFor(t *testing.T, location Location, after, window time.Duration) (wait func()) {
	t.Helper()
	db, err := openDatabaseWithBusyTimeout(location.Hooks, false, 0)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.ExecContext(context.Background(), "BEGIN EXCLUSIVE"); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	done := make(chan error, 1)
	go func() {
		time.Sleep(time.Until(start.Add(after)))
		if _, err := conn.ExecContext(context.Background(), "COMMIT"); err != nil {
			done <- err
			return
		}
		time.Sleep(window)
		for {
			_, err := conn.ExecContext(context.Background(), "BEGIN EXCLUSIVE")
			if err == nil {
				break
			}
			if !Unavailable(err) || time.Since(start) > 5*time.Second {
				done <- err
				return
			}
			time.Sleep(time.Millisecond)
		}
		time.Sleep(time.Until(start.Add(WriterOperationTimeout + 50*time.Millisecond)))
		_, err := conn.ExecContext(context.Background(), "COMMIT")
		done <- err
	}()
	return func() {
		t.Helper()
		if err := <-done; err != nil {
			t.Error(err)
		}
		_ = conn.Close()
		_ = db.Close()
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

// Hooks that open together used to fail at the first read: user_version and
// journal_mode sat on SQLite's own backoff and slept through a free lock.
func TestOpenHooksReadsWhenTheLockFreesUp(t *testing.T) {
	location := testLocation(t)
	ready, err := openHooks(location, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	if err := ready.Close(); err != nil {
		t.Fatal(err)
	}
	for round := 0; round < 3; round++ {
		deleteJournal(t, location)
		// 170ms is inside the long sleep of SQLite's own 200ms handler.
		// A 30ms gap there is missed by that handler and caught by the 25ms waits.
		wait := lockExclusiveFor(t, location, 170*time.Millisecond, 30*time.Millisecond)
		start := time.Now()
		opened, err := openHooks(location, hookBudget)
		elapsed := time.Since(start)
		wait()
		if err != nil {
			t.Fatalf("round %d after %s: %v", round, elapsed, err)
		}
		if err := opened.Close(); err != nil {
			t.Fatal(err)
		}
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
	held := WriterOperationTimeout + 100*time.Millisecond
	wait := lockExclusiveFor(t, location, held, 0)
	start := time.Now()
	opened, err := openHooks(location, hookBudget)
	elapsed := time.Since(start)
	wait()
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
