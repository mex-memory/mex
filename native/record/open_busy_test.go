package record

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"os"
	"testing"
	"time"
)

// Model a rollback journal arriving between the filesystem check and the
// SQLite read. Its original page count of zero belongs to a new database.
// A writable probe could apply it to the damaged database being archived.
func TestCurrentProbeDoesNotReplayReplacementJournal(t *testing.T) {
	location := testLocation(t)
	junk := bytes.Repeat([]byte("junk "), 2000)
	journal := make([]byte, 4096)
	copy(journal, []byte{0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7})
	binary.BigEndian.PutUint32(journal[20:], 4096) // sector size
	binary.BigEndian.PutUint32(journal[24:], 4096) // page size
	files := map[string][]byte{location.Hooks: junk, location.Hooks + "-journal": journal}
	for path, data := range files {
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if h, err := openHookDatabaseOnce(t.Context(), location, testBudget, false, 0, true); err == nil {
		_ = h.Close()
		t.Fatal("damaged database opened without recovery")
	}
	for path, want := range files {
		if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, want) {
			t.Fatalf("probe changed %s, got %d bytes, want %d: %v", path, len(got), len(want), err)
		}
	}
}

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
		version, err := readHookHeader(ctx, db, true)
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

// Without the recovery lock an open may only read a store that is already
// whole. A file it would have to create or convert may be the one recovery
// is setting aside, so the lock-free open leaves both untouched.
func TestLockFreeOpenNeverCreatesOrConvertsTheStore(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), testBudget.writer)
	defer cancel()
	missing := testLocation(t)
	if hooks, err := openHookDatabaseOnce(ctx, missing, testBudget, false, 0, true); err == nil {
		_ = hooks.Close()
		t.Fatal("lock-free open of a missing store succeeded")
	}
	if _, err := os.Stat(missing.Hooks); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("lock-free open created the store: %v", err)
	}

	location := testLocation(t)
	ready, err := openHooks(location, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	if err := ready.Close(); err != nil {
		t.Fatal(err)
	}
	current, err := openCurrentHooks(ctx, location, testBudget, false, 0)
	if err != nil {
		t.Fatalf("a whole WAL store should open without the lock: %v", err)
	}
	if err := current.Close(); err != nil {
		t.Fatal(err)
	}
	journal := location.Hooks + "-journal"
	if err := os.WriteFile(journal, []byte("preserve for recovery"), 0o600); err != nil {
		t.Fatal(err)
	}
	if h, err := openCurrentHooks(ctx, location, testBudget, false, 0); !errors.Is(err, errNotCurrent) {
		if h != nil {
			_ = h.Close()
		}
		t.Fatalf("rollback journal bypassed the recovery lock: %v", err)
	}
	if got, err := os.ReadFile(journal); err != nil || string(got) != "preserve for recovery" {
		t.Fatalf("lock-free open changed the journal: %v", err)
	}
	if err := os.Remove(journal); err != nil {
		t.Fatal(err)
	}
	deleteJournal(t, location)
	if h, err := openCurrentHooks(ctx, location, testBudget, false, 0); err == nil {
		_ = h.Close()
		t.Fatal("a store outside WAL mode should take the lock")
	}
	if hooks, err := openHookDatabaseOnce(ctx, location, testBudget, false, 0, true); !errors.Is(err, errNotCurrent) {
		if hooks != nil {
			_ = hooks.Close()
		}
		t.Fatalf("lock-free open of a store outside WAL mode: %v", err)
	}
	db, err := openDatabaseWithBusyTimeout(location.Hooks, true, 0)
	if err != nil {
		t.Fatal(err)
	}
	var mode string
	if err := db.QueryRow("PRAGMA journal_mode").Scan(&mode); err != nil || mode != "delete" {
		t.Fatalf("lock-free open changed the journal mode to %q: %v", mode, err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	for _, junk := range [][]byte{bytes.Repeat([]byte("junk "), 200), append([]byte("SQLite format 3\x00"), bytes.Repeat([]byte{0xA5}, 4080)...)} {
		if err := os.WriteFile(location.Hooks, junk, 0o600); err != nil {
			t.Fatal(err)
		}
		if h, err := openCurrentHooks(ctx, location, testBudget, false, 0); err == nil {
			_ = h.Close()
			t.Fatalf("damaged store would open without the lock: %q", junk[:16])
		}
		if got, err := os.ReadFile(location.Hooks); err != nil || !bytes.Equal(got, junk) {
			t.Fatalf("lock-free open changed the damaged database: %v", err)
		}
	}
}
