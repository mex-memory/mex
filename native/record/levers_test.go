package record

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestLeverTransactionsAndPrune(t *testing.T) {
	loc := testLocation(t)
	h, err := openHooks(loc, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	now := time.Date(2026, 11, 20, 0, 0, 0, 0, time.UTC)
	var wg sync.WaitGroup
	errs := make(chan error, 16)
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			// Sixteen writers at once can outlast the hook's 200 ms busy wait on a slow disk; this test is about lost updates.
			c, e := openHookDatabaseWithin(context.Background(), loc, testBudget, false, 5000)
			if e != nil {
				errs <- e
				return
			}
			defer c.Close()
			errs <- c.UpdateLeverState("a", "s", "", now, false, false, func(data []byte, g *OutlineGuard) ([]byte, error) {
				n, _ := strconv.Atoi(string(data))
				g.Outlines++
				return []byte(strconv.Itoa(n + 1)), nil
			})
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		if e != nil {
			t.Fatal(e)
		}
	}
	err = h.UpdateLeverState("a", "s", "", now, false, false, func(data []byte, g *OutlineGuard) ([]byte, error) {
		if string(data) != "16" || g.Outlines != 16 {
			return nil, fmt.Errorf("lost update: %s %+v", data, g)
		}
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, nudge := range []bool{false, true} {
		err = h.UpdateLeverState("a", "old", "", now.Add(-8*24*time.Hour), false, nudge, func([]byte, *OutlineGuard) ([]byte, error) { return []byte("old"), nil })
		if err != nil {
			t.Fatal(err)
		}
		err = h.UpdateLeverState("a", "old", "", now, true, nudge, func(data []byte, _ *OutlineGuard) ([]byte, error) {
			if len(data) != 0 {
				return nil, fmt.Errorf("not pruned")
			}
			return nil, nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}

func TestLeverStateRollbackAndIsolation(t *testing.T) {
	h, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	now := time.Now()
	for _, key := range [][3]string{{"a", "s", ""}, {"a", "s", "child"}, {"b", "s", ""}} {
		err = h.UpdateLeverState(key[0], key[1], key[2], now, false, false, func([]byte, *OutlineGuard) ([]byte, error) { return []byte(strings.Join(key[:], "/")), nil })
		if err != nil {
			t.Fatal(err)
		}
	}
	err = h.UpdateLeverState("a", "s", "", now, false, false, func(_ []byte, g *OutlineGuard) ([]byte, error) { g.Outlines = 99; return nil, errors.New("rollback") })
	if err == nil {
		t.Fatal("accepted failed callback")
	}
	for _, key := range [][3]string{{"a", "s", ""}, {"a", "s", "child"}, {"b", "s", ""}} {
		data, e := h.LeverState(key[0], key[1], key[2])
		if e != nil || string(data) != strings.Join(key[:], "/") {
			t.Fatal("state collision", string(data), e)
		}
	}
	err = h.UpdateLeverState("a", "s", "", now, false, false, func(_ []byte, g *OutlineGuard) ([]byte, error) {
		if g.Outlines != 0 {
			t.Fatal("guard survived rollback")
		}
		return []byte(strings.Repeat("x", (4<<20)+1)), nil
	})
	if err == nil {
		t.Fatal("unbounded state")
	}
	data, err := h.LeverState("a", "s", "")
	if err != nil || string(data) != "a/s/" {
		t.Fatal("overlarge update survived")
	}
}

func TestOriginalScanStorageBoundsAndLifecycle(t *testing.T) {
	h, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	now := time.Now()
	for i := 0; i < 8; i++ {
		err = h.UpdateLeverState("a", "s", fmt.Sprint(i), now.Add(-8*24*time.Hour), false, false, func(_ []byte, g *OutlineGuard) ([]byte, error) {
			if err := g.StoreOriginal("p", 0, strings.Repeat("x", (1<<20)+10)); err != nil {
				return nil, err
			}
			return []byte(`{"context":0}`), nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	err = h.UpdateLeverState("a", "s", "overflow", now, false, false, func(_ []byte, g *OutlineGuard) ([]byte, error) { return nil, g.StoreOriginal("p", 0, "x") })
	if err == nil {
		t.Fatal("session cap ignored across subagents")
	}
	text, err := h.OutlineOriginal("a", "s", "0", "p", 0)
	if err != nil || len(text) != 1<<20 {
		t.Fatal("read bound", len(text), err)
	}
	err = h.UpdateLeverState("a", "fresh", "", now, true, false, func([]byte, *OutlineGuard) ([]byte, error) { return []byte(`{}`), nil })
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err := h.db.QueryRow("SELECT count(*) FROM outline_originals").Scan(&count); err != nil || count != 0 {
		t.Fatal("orphaned originals", count, err)
	}
	for _, sub := range []string{"", "child"} {
		err = h.UpdateLeverState("a", "s", sub, now, false, false, func(_ []byte, g *OutlineGuard) ([]byte, error) {
			if err := g.StoreOriginal("p", 0, "original"); err != nil {
				return nil, err
			}
			return []byte(`{}`), nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	err = h.UpdateLeverState("a", "s", "", now, false, false, func(_ []byte, g *OutlineGuard) ([]byte, error) {
		g.ClearOriginals = true
		return []byte(`{"context":1}`), nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.db.QueryRow("SELECT count(*) FROM outline_originals").Scan(&count); err != nil || count != 0 {
		t.Fatal("clear retained originals", count, err)
	}
}

func TestOriginalWritesAreOnceAndTransactional(t *testing.T) {
	h, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	now := time.Now()
	for _, text := range []string{"first", "second"} {
		err = h.UpdateLeverState("a", "s", "", now, false, false, func(_ []byte, g *OutlineGuard) ([]byte, error) {
			if err := g.StoreOriginal("p", 1, text); err != nil {
				return nil, err
			}
			return []byte(`{}`), nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	got, err := h.OutlineOriginal("a", "s", "", "p", 1)
	if err != nil || got != "first" {
		t.Fatal("overwritten", got, err)
	}
	for _, key := range [][3]string{{"b", "s", ""}, {"a", "s", "child"}, {"a", "other", ""}} {
		got, err = h.OutlineOriginal(key[0], key[1], key[2], "p", 1)
		if err != nil || got != "" {
			t.Fatal("leaked across identity", err)
		}
	}
	err = h.UpdateLeverState("a", "s", "", now, false, false, func(_ []byte, g *OutlineGuard) ([]byte, error) {
		if err := g.StoreOriginal("rolled-back", 1, "text"); err != nil {
			return nil, err
		}
		return nil, errors.New("abort")
	})
	if err == nil {
		t.Fatal("accepted aborted callback")
	}
	got, err = h.OutlineOriginal("a", "s", "", "rolled-back", 1)
	if err != nil || got != "" {
		t.Fatal("original survived rollback", err)
	}
}

// lockFreeFor holds hooks.db's write lock the way a run of other hook writers
// does, except for one short window: it lets go `after` its return and takes
// the lock back `window` later. SQLite's own busy wait backs off to 50 and
// 100 ms sleeps after its first 100 ms and sleeps straight through a window
// like this; a hook writer must not. The window is timed from the release
// itself, so a stalled test goroutine can't shrink it.
func lockFreeFor(t *testing.T, location Location, after, window time.Duration) (wait func()) {
	t.Helper()
	db, err := openDatabaseWithBusyTimeout(location.Hooks, false, 0)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.ExecContext(context.Background(), "BEGIN IMMEDIATE"); err != nil {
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
		// The writer under test may hold the lock now; take it back after it.
		for {
			_, err := conn.ExecContext(context.Background(), "BEGIN IMMEDIATE")
			if err == nil {
				break
			}
			if !Unavailable(err) || time.Since(start) > 5*time.Second {
				done <- err
				return
			}
			time.Sleep(time.Millisecond)
		}
		// Past the writer's whole budget, so a later check can't slip in.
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

// takesFreedLock runs write while other writers hold the lock except for one
// short window, which write must catch. SQLite's own wait looks at about 128
// and 178 ms, so the window sits between them.
//
// A control connection waits beside write the way a hook does. When it misses
// the window too, the machine stalled and the round says nothing about write.
// A busy machine can also stall write alone, so one miss runs the round again
// and the second fails.
func takesFreedLock(t *testing.T, location Location, write func() error) {
	t.Helper()
	db, err := openDatabaseWithBusyTimeout(location.Hooks, false, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	missed := 0
	for range 10 {
		wait := lockFreeFor(t, location, 140*time.Millisecond, 28*time.Millisecond)
		control := make(chan error, 1)
		go func() {
			err := retryConn(context.Background(), conn, hookBudget.writerBusy, 0, func() error {
				_, err := conn.ExecContext(context.Background(), "BEGIN IMMEDIATE")
				return err
			})
			if err == nil {
				_, err = conn.ExecContext(context.Background(), "ROLLBACK")
			}
			control <- err
		}()
		err := write()
		controlErr := <-control
		wait()
		if err == nil {
			return
		}
		if !Unavailable(err) || controlErr != nil && !Unavailable(controlErr) {
			t.Fatalf("write: %v, control: %v", err, controlErr)
		}
		if controlErr == nil {
			missed++
		}
		if missed == 2 {
			t.Fatal("slept through a free lock twice", err)
		}
		t.Logf("missed the window (control: %v); running the round again", controlErr)
	}
	t.Fatal("the machine stalled in every round")
}

// hookWriter has the lock wait of a real hook call. Its open is not what is
// being tested, so it uses the wide budget. Tests that check what gets stored
// keep a wide deadline too: the work after the lock is taken late in the
// window would otherwise measure how busy the machine is.
func hookWriter(t *testing.T, location Location, deadline budget) *Hooks {
	t.Helper()
	h, err := openHookDatabaseWithin(context.Background(), location, testBudget, false, WriterBusyTimeoutMS)
	if err != nil {
		t.Fatal(err)
	}
	h.budget = budget{hookBudget.writerBusy, deadline.writer, deadline.reader}
	t.Cleanup(func() { _ = h.Close() })
	return h
}

// Hooks that fire together (parallel tool calls, subagents) used to lose lever
// updates: SQLite's wait backed off to long sleeps and slept past the moment
// the lock came free. Three rounds, because the old wait sometimes woke inside
// the window by luck.
func TestLeverUpdateTakesTheLockWhenItFreesUp(t *testing.T) {
	location := testLocation(t)
	h := hookWriter(t, location, testBudget)
	for round := 0; round < 3; round++ {
		value := fmt.Sprint("saved ", round)
		takesFreedLock(t, location, func() error {
			return h.UpdateLeverState("a", "s", "", time.Now(), false, false, func([]byte, *OutlineGuard) ([]byte, error) { return []byte(value), nil })
		})
		if data, err := h.LeverState("a", "s", ""); err != nil || string(data) != value {
			t.Fatal("lever state not stored", string(data), err)
		}
	}
}

// A lock that never frees up still fails open inside the hook's budget, and
// writes nothing.
func TestLeverUpdateFailsOpenWhenTheLockStaysTaken(t *testing.T) {
	location := testLocation(t)
	h := hookWriter(t, location, hookBudget)
	held := WriterOperationTimeout + 100*time.Millisecond
	wait := lockFreeFor(t, location, held, 0)
	called := false
	start := time.Now()
	err := h.UpdateLeverState("a", "s", "", time.Now(), false, false, func([]byte, *OutlineGuard) ([]byte, error) { called = true; return []byte("saved"), nil })
	elapsed := time.Since(start)
	wait()
	if elapsed > WriterOperationTimeout+100*time.Millisecond {
		t.Fatalf("blocked update took %s", elapsed)
	}
	if !Unavailable(err) || called {
		t.Fatalf("got %v, callback ran: %t", err, called)
	}
	if data, err := h.LeverState("a", "s", ""); err != nil || data != nil {
		t.Fatal("blocked update stored state", string(data), err)
	}
}
