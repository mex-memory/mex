package record

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// testBudget is for tests that check what the record stores, not how fast it
// stores it. On a loaded machine, creating hooks.db or getting a contended lock
// can take longer than a hook may wait; the hook then fails open by design.
// TestBusyHookWriteFailsOpen checks the hook budget itself.
var testBudget = budget{5 * time.Second, 10 * time.Second, 10 * time.Second}

func testLocation(t *testing.T) Location {
	t.Helper()
	home := t.TempDir()
	t.Setenv("MEX_HOME", home)
	location, err := ResolveLocation(LocationOptions{Home: home, Cache: t.TempDir(), IsNetwork: func(string) (bool, error) { return false, nil }})
	if err != nil {
		t.Fatal(err)
	}
	return location
}

func TestHooksSchema(t *testing.T) {
	location := testLocation(t)
	hooks, err := openHooks(location, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer hooks.Close()
	ctx := context.Background()
	version, err := schemaVersion(ctx, hooks.db)
	if err != nil || version != SchemaVersion {
		t.Fatalf("version %d: %v", version, err)
	}
	var mode string
	if err := hooks.db.QueryRow("PRAGMA journal_mode").Scan(&mode); err != nil || mode != "wal" {
		t.Fatalf("WAL: %s %v", mode, err)
	}
	var busy int
	if err := hooks.db.QueryRow("PRAGMA busy_timeout").Scan(&busy); err != nil || busy != WriterBusyTimeoutMS {
		t.Fatalf("writer timeout %d: %v", busy, err)
	}
	rows, err := hooks.db.Query("SELECT name FROM sqlite_schema WHERE type='table' AND name!='sqlite_sequence' ORDER BY name")
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		names = append(names, name)
	}
	rows.Close()
	if strings.Join(names, ",") != "aliases,compact_nudge_state,counters_go,deliveries,delivery_conflicts,delivery_touches,epoch_files,epoch_offers,epochs,followups,hook_speed,journal,journal_size,lane_offers,ledger,ledger_context,ledger_session_metrics,ledger_settlements,ledger_trials,lever_state,notices_shown,outline_guard,outline_originals,outputs,rule_use_ends,session_events,session_outbox,session_profiles,sessions,surface_cost_checks,surface_firings,surface_gates,surface_session_first,surface_stats,surface_windows,verdicts" {
		t.Fatal(names)
	}
	session := Session{"s", "test", "f-012345678901234567890123", "/fixture", "now", "later", false}
	if err := hooks.PutSession(session); err != nil {
		t.Fatal(err)
	}
	found, err := hooks.Session("s")
	if err != nil || found == nil || *found != session {
		t.Fatalf("session: %+v %v", found, err)
	}
	if err := hooks.db.QueryRow("PRAGMA busy_timeout").Scan(&busy); err != nil || busy != WriterBusyTimeoutMS {
		t.Fatalf("writer timeout not restored: %d %v", busy, err)
	}
	if _, err := hooks.db.Exec("INSERT INTO verdicts VALUES('p','c','e','invalid','h','now')"); err == nil {
		t.Fatal("invalid verdict accepted")
	}
	if _, err := hooks.db.Exec("INSERT INTO epochs(session_id,agent_id,epoch,started_at,tokens_sent) VALUES('s','',0,'now',0)"); err != nil {
		t.Fatal(err)
	}
	if _, err := hooks.db.Exec("INSERT INTO deliveries(id,session_id,agent_id,epoch,ts,moment,entry_id,form,tokens,action) VALUES('d','s','',0,'now','read','e','invalid',0,'given')"); err == nil {
		t.Fatal("invalid form accepted")
	}
}

func TestMigrations(t *testing.T) {
	for _, older := range []bool{false, true} {
		t.Run(fmt.Sprint(older), func(t *testing.T) {
			location := testLocation(t)
			db, err := openDatabase(location.Hooks, false)
			if err != nil {
				t.Fatal(err)
			}
			if older {
				_, err = db.Exec("CREATE TABLE counters_go(day TEXT NOT NULL,name TEXT NOT NULL,value INTEGER NOT NULL CHECK(value>=0),PRIMARY KEY(day,name)); INSERT INTO counters_go VALUES('day','kept',2)")
				if err != nil {
					t.Fatal(err)
				}
			}
			db.Close()
			hooks, err := openHooks(location, testBudget)
			if err != nil {
				t.Fatal(err)
			}
			defer hooks.Close()
			if older {
				var n int
				if err := hooks.db.QueryRow("SELECT value FROM counters_go WHERE name='kept'").Scan(&n); err != nil || n != 2 {
					t.Fatalf("preserve: %d %v", n, err)
				}
			}
		})
	}
}

func TestMigrationRollbackAndNewer(t *testing.T) {
	location := testLocation(t)
	db, err := openDatabase(location.Hooks, false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := context.Background()
	err = migrate(ctx, db, []migration{{1, "CREATE TABLE partial(n); INSERT INTO missing VALUES(1)"}})
	if err == nil {
		t.Fatal("migration succeeded")
	}
	version, _ := schemaVersion(ctx, db)
	if version != 0 {
		t.Fatal(version)
	}
	var n int
	if err := db.QueryRow("SELECT count(*) FROM sqlite_schema WHERE name='partial'").Scan(&n); err != nil || n != 0 {
		t.Fatalf("partial: %d %v", n, err)
	}
	if _, err := db.Exec("PRAGMA user_version=99"); err != nil {
		t.Fatal(err)
	}
	if _, err := openHooks(location, testBudget); err == nil || !strings.Contains(err.Error(), "newer") {
		t.Fatalf("newer schema: %v", err)
	}
}

func TestReaderOlderMissingBusyNewer(t *testing.T) {
	location := testLocation(t)
	start := time.Now()
	if _, err := OpenRecord(location); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing: %v", err)
	}
	if time.Since(start) > time.Second {
		t.Fatal("missing reader waited")
	}
	db, err := openDatabase(location.Record, false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec("CREATE TABLE settings(scope,key,value); INSERT INTO settings VALUES('g','k','v')"); err != nil {
		t.Fatal(err)
	}
	reader, err := openRecord(location, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	var busy int
	if err := reader.db.QueryRow("PRAGMA busy_timeout").Scan(&busy); err != nil || busy != ReaderBusyTimeoutMS {
		t.Fatalf("reader timeout %d: %v", busy, err)
	}
	value, found, err := reader.Setting("g", "k")
	if err != nil || !found || value != "v" || reader.Version != 0 {
		t.Fatalf("older: %s %v %v", value, found, err)
	}
	if _, err := reader.db.Exec("INSERT INTO settings VALUES('g','write','no')"); err == nil {
		t.Fatal("reader wrote")
	}
	reader.Close()
	if _, err := db.Exec(fmt.Sprintf("PRAGMA user_version=%d", RecordSchemaVersion)); err != nil {
		t.Fatal(err)
	}
	reader, err = openRecord(location, testBudget)
	if err != nil {
		t.Fatalf("current record version: %v", err)
	}
	reader.Close()
	if _, err := db.Exec("BEGIN EXCLUSIVE"); err != nil {
		t.Fatal(err)
	}
	start = time.Now()
	_, err = OpenRecord(location)
	if err == nil {
		t.Fatal("exclusive busy file read")
	}
	if time.Since(start) > time.Second {
		t.Fatal("busy reader waited")
	}
	if _, err := db.Exec("ROLLBACK; PRAGMA user_version=99"); err != nil {
		t.Fatal(err)
	}
	if _, err := openRecord(location, testBudget); err == nil || !strings.Contains(err.Error(), "newer") {
		t.Fatalf("newer: %v", err)
	}
}

func TestLocation(t *testing.T) {
	home := t.TempDir()
	t.Setenv("MEX_HOME", home)
	cache := t.TempDir()
	calls := 0
	options := LocationOptions{Home: home, Cache: cache, IsNetwork: func(string) (bool, error) { calls++; return true, nil }}
	first, err := ResolveLocation(options)
	if err != nil {
		t.Fatal(err)
	}
	if first.Directory == first.Home {
		t.Fatal("network database left at home")
	}
	pointer, err := os.ReadFile(filepath.Join(home, "location"))
	if err != nil || string(pointer) != first.Directory+"\n" {
		t.Fatalf("pointer: %q %v", pointer, err)
	}
	options.IsNetwork = func(string) (bool, error) { t.Fatal("cached detector called"); return false, nil }
	second, err := ResolveLocation(options)
	if err != nil || first != second || calls != 1 {
		t.Fatalf("cached: %+v %v", second, err)
	}
	if err := os.Remove(first.Directory); err != nil {
		t.Fatal(err)
	}
	if _, err := ResolveLocation(options); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(first.Directory); err != nil {
		t.Fatal(err)
	}
	failed, err := ResolveLocation(LocationOptions{Home: t.TempDir(), Cache: cache, IsNetwork: func(string) (bool, error) { return false, errors.New("unavailable") }})
	if err != nil || failed.Home != failed.Directory {
		t.Fatalf("detection fallback: %+v %v", failed, err)
	}
}

func TestFolderFallback(t *testing.T) {
	directory := t.TempDir()
	t.Setenv("MEX_HOME", t.TempDir())
	project, err := resolveProject(directory, func(string, ...string) (string, error) { return "", errors.New("git missing") })
	if err != nil || project.Kind != "folder" || project.ID != "f-"+shortHash(project.RootPath) {
		t.Fatalf("folder: %+v %v", project, err)
	}
}

func TestHomeUsesMexHomeAsBase(t *testing.T) {
	base := t.TempDir()
	t.Setenv("MEX_HOME", base)
	home, err := homeDir()
	want, _ := absolutePath(filepath.Join(base, ".mex"))
	if err != nil || home != want {
		t.Fatalf("home %s want %s: %v", home, want, err)
	}
}

func TestCheckoutLookupWithoutGit(t *testing.T) {
	location := testLocation(t)
	checkout := t.TempDir()
	path, err := realPath(checkout)
	if err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(checkout, "child")
	if err := os.Mkdir(child, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(checkout, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	db, err := openDatabase(location.Record, false)
	if err != nil {
		t.Fatal(err)
	}
	id := "g-012345678901234567890123"
	if _, err := db.Exec("CREATE TABLE checkouts(path TEXT UNIQUE,project_id TEXT,provisional TEXT); PRAGMA user_version=1"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("INSERT INTO checkouts VALUES(?,?,NULL)", path, id); err != nil {
		t.Fatal(err)
	}
	db.Close()
	reader, err := openRecord(location, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	t.Setenv("PATH", "")
	for _, candidate := range []string{checkout, child} {
		got, found, err := reader.CheckoutProjectID(candidate)
		if err != nil || !found || got != id {
			t.Fatalf("lookup %s/%v: %v", got, found, err)
		}
	}
	if err := os.Mkdir(filepath.Join(child, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, found, err := reader.CheckoutProjectID(child); err != nil || found {
		t.Fatalf("unregistered nested repository: %v/%v", found, err)
	}
}

func TestBusyHookWriteFailsOpen(t *testing.T) {
	location := testLocation(t)
	hooks, err := openHooks(location, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer hooks.Close()
	lock, err := openDatabase(location.Hooks, false)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if _, err := lock.Exec("BEGIN IMMEDIATE"); err != nil {
		t.Fatal(err)
	}
	defer lock.Exec("ROLLBACK")
	// The file was created with the wide budget; the call under test uses the hook's.
	hook := &Hooks{db: hooks.db, budget: hookBudget}
	start := time.Now()
	err = hook.PutSession(Session{SessionID: "blocked", Agent: "test", ProjectID: "p", Checkout: "/fixture", StartedAt: "now", LastSeenAt: "now"})
	if err == nil {
		t.Fatal("busy writer unexpectedly wrote")
	}
	elapsed := time.Since(start)
	// A loaded machine can deschedule the test after the call gives up, so the
	// ceiling allows one more operation's worth of delay. It still fails if the
	// write waits on SQLite's own timeout or never gives up.
	if elapsed > 2*WriterOperationTimeout {
		t.Fatalf("busy hook waited %s", elapsed)
	}
	if elapsed < time.Duration(WriterBusyTimeoutMS)*time.Millisecond/2 {
		t.Fatal("writer did not get its configured contention window")
	}
	t.Logf("locked writer returns an ignorable error after %.3f ms (bound %s)", float64(elapsed.Nanoseconds())/1e6, WriterOperationTimeout)
}

// A hooks.db overwritten with junk used to keep MEX off in every later
// session. The next open sets it aside and starts a fresh one.
func TestDamagedHooksDatabaseIsSetAsideAndReplaced(t *testing.T) {
	location := testLocation(t)
	junk := []byte("not a database, just text that is long enough to look like a header......")
	if err := os.WriteFile(location.Hooks, junk, 0o600); err != nil {
		t.Fatal(err)
	}
	hooks, err := openHooks(location, testBudget)
	if err != nil {
		t.Fatal("a damaged hooks.db was not replaced:", err)
	}
	if err := hooks.PutSession(Session{SessionID: "after", Agent: "codex", ProjectID: "p", Checkout: "/fixture", StartedAt: "now", LastSeenAt: "now"}); err != nil {
		t.Fatal(err)
	}
	hooks.Close()
	kept, _ := filepath.Glob(location.Hooks + DamagedSuffix + "*")
	var main []string
	for _, k := range kept {
		if !strings.HasSuffix(k, "-wal") && !strings.HasSuffix(k, "-shm") {
			main = append(main, k)
		}
	}
	if len(main) != 1 {
		t.Fatal("the damaged file was not kept", kept)
	}
	if data, _ := os.ReadFile(main[0]); string(data) != string(junk) {
		t.Fatal("the kept file is not the damaged one")
	}
	// A healthy database is never moved, even when asked.
	if moved, err := SetAsideDamagedHooks(context.Background(), location.Hooks, time.Now()); moved != "" || err != nil {
		t.Fatal("a healthy hooks.db was set aside", moved, err)
	}
	// A file left by a previous process does not imply an active lock.
	lock, err := lockHooksOpen(context.Background(), location.Hooks)
	if err != nil {
		t.Fatal(err)
	}
	// Each open gets its own deadline. The lock is held throughout, so an open
	// that waits for it fails however long that deadline is.
	open := func(limit time.Duration) (*Hooks, error) {
		ctx, cancel := context.WithTimeout(t.Context(), limit)
		defer cancel()
		return openHookDatabaseWithin(ctx, location, testBudget, false, WriterBusyTimeoutMS)
	}
	// A whole, current store opens without waiting for the recovery lock:
	// hooks started together used to queue on it and run out of time.
	healthy, err := open(5 * time.Second)
	if err != nil {
		unlockHooksOpen(lock)
		t.Fatal("a healthy store waited for the recovery lock", err)
	}
	healthy.Close()
	// A damaged one still needs the lock to be set aside, and fails open.
	if err := os.WriteFile(location.Hooks, junk, 0o600); err != nil {
		unlockHooksOpen(lock)
		t.Fatal(err)
	}
	_, err = open(time.Second)
	unlockHooksOpen(lock)
	if !errors.Is(err, ErrRecoveryBusy) || !errors.Is(err, context.DeadlineExceeded) || !Unavailable(err) {
		t.Fatal("an active open lock did not fail open at the deadline", err)
	}
	if data, _ := os.ReadFile(location.Hooks); string(data) != string(junk) {
		t.Fatal("a damaged store was set aside without the lock")
	}
	if _, err := SetAsideDamagedHooks(t.Context(), location.Hooks, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := PrepareHooks(location); err != nil {
		t.Fatal(err)
	}
	if moved, err := SetAsideDamagedHooks(t.Context(), location.Hooks, time.Now()); moved != "" || err != nil {
		t.Fatal("a released lock prevented reopening the healthy database", moved, err)
	}
}

func TestHooksOpenFailsOpenWhenDirectoryIsUnavailable(t *testing.T) {
	parent := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(parent, []byte("keep this file"), 0o600); err != nil {
		t.Fatal(err)
	}
	if hooks, err := OpenHooks(Location{Hooks: filepath.Join(parent, "hooks.db")}); hooks != nil || !Unavailable(err) {
		t.Fatalf("unusable directory did not fail open: %v", err)
	}
	if data, err := os.ReadFile(parent); err != nil || string(data) != "keep this file" {
		t.Fatalf("the existing file changed: %q, %v", data, err)
	}
}

// Several hooks find the same damaged file at once. One sets it aside; none
// moves the fresh database another made, so every write that succeeded stays.
func TestDamagedHooksDatabaseRecoversOnceUnderParallelOpens(t *testing.T) {
	location := testLocation(t)
	if err := os.WriteFile(location.Hooks, []byte("junk junk junk junk junk junk junk junk junk junk junk junk junk junk junk junk"), 0o600); err != nil {
		t.Fatal(err)
	}
	const callers = 8
	written := make(chan string, callers)
	done := make(chan struct{})
	for i := 0; i < callers; i++ {
		go func(i int) {
			defer func() { done <- struct{}{} }()
			hooks, err := openHooks(location, testBudget)
			if err != nil {
				return // fails open: the next call gets the fresh file
			}
			defer hooks.Close()
			id := fmt.Sprintf("caller-%d", i)
			if hooks.PutSession(Session{SessionID: id, Agent: "codex", ProjectID: "p", Checkout: "/fixture", StartedAt: "now", LastSeenAt: "now"}) == nil {
				written <- id
			}
		}(i)
	}
	for i := 0; i < callers; i++ {
		<-done
	}
	close(written)
	hooks, err := openHooks(location, testBudget)
	if err != nil {
		t.Fatal("still damaged after parallel opens:", err)
	}
	defer hooks.Close()
	for id := range written {
		if s, err := hooks.Session(id); err != nil || s == nil {
			t.Fatal("a fresh database was moved aside: lost", id, err)
		}
	}
	kept, _ := filepath.Glob(location.Hooks + DamagedSuffix + "*")
	if len(kept) != 1 {
		t.Fatal("expected one kept file", kept)
	}
}

// TestPeer is a test-only process bridge, never shipped as a CLI or shim.
func TestPeer(t *testing.T) {
	mode := os.Getenv("MEX_RECORD_TEST_PEER")
	if mode == "" {
		return
	}
	home := os.Getenv("MEX_HOME")
	cache := os.Getenv("MEX_RECORD_TEST_CACHE")
	options := LocationOptions{Home: home, Cache: cache, IsNetwork: func(string) (bool, error) { return true, nil }}
	if mode == "location-env" {
		options.Home = ""
	}
	if mode == "identity" {
		data, err := os.ReadFile(os.Getenv("MEX_RECORD_TEST_FIXTURES"))
		if err != nil {
			t.Fatal(err)
		}
		var expected []ProjectIdentity
		if err := json.Unmarshal(data, &expected); err != nil {
			t.Fatal(err)
		}
		for _, want := range expected {
			got, err := ResolveProject(want.RootPath)
			if err != nil || got != want {
				t.Fatalf("identity: got %+v want %+v: %v", got, want, err)
			}
		}
		return
	}
	location, err := ResolveLocation(options)
	if err != nil {
		t.Fatal(err)
	}
	// The writer creates hooks.db before saying it is ready, so the Node side
	// reads a WAL database rather than one still being created.
	var hooks *Hooks
	if mode == "hooks-write" {
		if hooks, err = openHooks(location, testBudget); err != nil {
			t.Fatal(err)
		}
		defer hooks.Close()
	}
	// Rename, so the Node side never reads a half-written ready file.
	ready := os.Getenv("MEX_RECORD_TEST_READY")
	writeReady := func() {
		encoded, _ := json.Marshal(location)
		if err := os.WriteFile(ready+".tmp", encoded, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(ready+".tmp", ready); err != nil {
			t.Fatal(err)
		}
	}
	// record-read signals ready only after the reader holds the shared lease.
	if mode != "record-read" {
		writeReady()
	}
	switch mode {
	case "location-env":
		return
	case "checkout-read":
		reader, err := openRecord(location, testBudget)
		if err != nil {
			t.Fatal(err)
		}
		defer reader.Close()
		data, err := os.ReadFile(os.Getenv("MEX_RECORD_TEST_FIXTURES"))
		if err != nil {
			t.Fatal(err)
		}
		var fixtures []struct {
			Path string `json:"path"`
			ID   string `json:"id"`
		}
		if err := json.Unmarshal(data, &fixtures); err != nil {
			t.Fatal(err)
		}
		for _, fixture := range fixtures {
			id, found, err := reader.CheckoutProjectID(fixture.Path)
			if err != nil || id != fixture.ID || found != (fixture.ID != "") {
				t.Fatalf("checkout: got %s/%v want %s: %v", id, found, fixture.ID, err)
			}
		}
	case "hooks-write":
		for index := 0; index < 150; index++ {
			err := hooks.PutSession(Session{SessionID: fmt.Sprint(index), Agent: "test", ProjectID: "fixture", Checkout: "/fixture", StartedAt: "now", LastSeenAt: "now"})
			if err != nil {
				t.Fatal(err)
			}
			time.Sleep(2 * time.Millisecond)
		}
	case "record-read":
		reader, err := openRecord(location, testBudget)
		if err != nil {
			t.Fatal(err)
		}
		defer reader.Close()
		project, err := reader.Project(os.Getenv("MEX_RECORD_TEST_PROJECT"))
		if err != nil || project == nil {
			t.Fatalf("project: %+v %v", project, err)
		}
		deadline := recordReadDeadline(t)
		seen := map[string]bool{}
		last := ""
		readProgress := func() {
			value, found, err := reader.Setting("interop", "progress")
			// A bounded read may time out while the Node writer is active.
			// Retry only that transient failure within this same polling bound.
			if err != nil && !errors.Is(err, context.DeadlineExceeded) {
				t.Fatal(err)
			}
			if found {
				seen[value] = true
				last = value
			}
		}
		for last != "starting" {
			readProgress()
			if last == "starting" {
				break
			}
			if !time.Now().Before(deadline) {
				t.Fatalf("did not observe starting before ready: last %q, %d distinct values", last, len(seen))
			}
			time.Sleep(2 * time.Millisecond)
		}
		writeReady()
		numbered := false
		for last != "done" {
			readProgress()
			if n, convErr := strconv.Atoi(last); convErr == nil && n >= 0 {
				numbered = true
			}
			if last == "done" {
				break
			}
			if !time.Now().Before(deadline) {
				t.Fatalf("did not observe live Node writes: last %q, %d distinct values", last, len(seen))
			}
			time.Sleep(2 * time.Millisecond)
		}
		if !numbered {
			t.Fatalf("did not observe intermediate numbered write: last %q, %d distinct values", last, len(seen))
		}
		if _, err := reader.db.Exec("INSERT INTO settings VALUES('interop','reader','no')"); err == nil {
			t.Fatal("reader wrote")
		}
	default:
		t.Fatalf("unknown peer mode %s", mode)
	}
}

// recordReadDeadline uses the child -test.timeout=20s with a small margin so a
// timeout can still print the last value. Manual go test keeps a bounded wait.
func recordReadDeadline(t *testing.T) time.Time {
	t.Helper()
	const margin = time.Second
	const fallback = 19 * time.Second
	until := time.Now().Add(fallback)
	if deadline, ok := t.Deadline(); ok {
		if diagnostic := deadline.Add(-margin); diagnostic.Before(until) {
			until = diagnostic
		}
	}
	return until
}
