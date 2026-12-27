package record

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"sync/atomic"
	"testing"

	"modernc.org/sqlite"
)

// Return one deadline in place of a successful statement, as a driver may do
// when its cancellation watcher wins the race with returning the result.
type lateStatementConnection struct {
	driver.Conn
	sqlite.HookRegisterer
	hook *deadlineConnection
}

func (c lateStatementConnection) IsValid() bool {
	return c.Conn.(driver.Validator).IsValid()
}

func (c lateStatementConnection) ResetSession(ctx context.Context) error {
	return c.Conn.(driver.SessionResetter).ResetSession(ctx)
}

func (c lateStatementConnection) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	result, err := c.Conn.(driver.ExecerContext).ExecContext(ctx, query, args)
	if (err == nil || c.hook.vetoed.Load()) && query == c.hook.statement && c.hook.fired.CompareAndSwap(false, true) {
		return nil, context.DeadlineExceeded
	}
	return result, err
}

// A veto makes SQLite roll back after the commit callback has run. The
// deadline above can mask that failure just as it can mask a success.
func (c lateStatementConnection) RegisterCommitHook(fn sqlite.CommitHookFn) {
	if fn != nil && c.hook.veto {
		c.HookRegisterer.RegisterCommitHook(func() int32 {
			fn()
			c.hook.vetoed.Store(true)
			return 1
		})
		return
	}
	c.HookRegisterer.RegisterCommitHook(fn)
}

type deadlineConnection struct {
	source    driver.Driver
	dsn       string
	statement string
	fired     atomic.Bool
	veto      bool
	vetoed    atomic.Bool
}

func (c *deadlineConnection) Driver() driver.Driver { return c.source }
func (c *deadlineConnection) Connect(context.Context) (driver.Conn, error) {
	conn, err := c.source.Open(c.dsn)
	if err != nil {
		return nil, err
	}
	return lateStatementConnection{conn, conn.(sqlite.HookRegisterer), c}, nil
}

func hooksWithLateDeadline(t *testing.T, statement string) (*Hooks, *sql.DB) {
	t.Helper()
	return hooksWithDeadline(t, statement, false)
}

func hooksWithDeadline(t *testing.T, statement string, veto bool) (*Hooks, *sql.DB) {
	t.Helper()
	location := testLocation(t)
	h, err := openHooks(location, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { h.Close() })
	uri, err := databaseURI(location.Hooks)
	if err != nil {
		t.Fatal(err)
	}
	original := h.db
	hook := &deadlineConnection{source: original.Driver(), dsn: uri.String(), statement: statement, veto: veto}
	h.db = sql.OpenDB(hook)
	h.db.SetMaxOpenConns(1)
	t.Cleanup(func() {
		h.db.Close()
		h.db = original
		if !hook.fired.Load() {
			t.Errorf("expected a late deadline for %s", statement)
		}
		if hook.vetoed.Load() != veto {
			t.Errorf("SQLite commit veto = %v, want %v", hook.vetoed.Load(), veto)
		}
	})
	return h, original
}

func TestDeliveryBeginTimeoutReleasesWriter(t *testing.T) {
	h, independent := hooksWithLateDeadline(t, "BEGIN IMMEDIATE")
	result, err := h.CheckAndMark(deliveryRequest())
	if !errors.Is(err, context.DeadlineExceeded) || len(result.Receipts) != 0 {
		t.Fatalf("unexpected delivery after deadline: %v, %d receipts", err, len(result.Receipts))
	}
	c, err := independent.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	for _, stmt := range []string{"PRAGMA busy_timeout=1", "BEGIN IMMEDIATE", "ROLLBACK"} {
		if _, err := c.ExecContext(t.Context(), stmt); err != nil {
			t.Fatalf("independent writer %s: %v", stmt, err)
		}
	}
	if retry, err := h.CheckAndMark(deliveryRequest()); err != nil || len(retry.Receipts) == 0 {
		t.Fatalf("pooled writer could not deliver: %v, %d receipts", err, len(retry.Receipts))
	}
}

func TestDeliveryCommitTimeoutAfterSuccessReturnsAllReceipts(t *testing.T) {
	h, original := hooksWithLateDeadline(t, "COMMIT")
	req := deliveryRequest()
	req.Candidates = req.Candidates[:1]
	req.Budget = 3000
	for i := 1; i < 13; i++ {
		c := req.Candidates[0]
		c.EntryID += string(rune('a' + i))
		req.Candidates = append(req.Candidates, c)
	}
	result, err := h.CheckAndMark(req)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Receipts) != len(req.Candidates) {
		t.Fatalf("got %d receipts", len(result.Receipts))
	}
	for _, r := range result.Receipts {
		var action string
		if err := original.QueryRow("SELECT action FROM deliveries WHERE id=?", r.ID).Scan(&action); err != nil || action != "given" {
			t.Fatalf("receipt missing or not given: %s %v", action, err)
		}
	}
}

func TestDeliveryCommitDeadlineRequiresDurableReceipt(t *testing.T) {
	// Simulate both sides of the driver's cancellation race. An open
	// transaction can see its own rows even if the write will roll back.
	for _, tc := range []struct {
		name, finish, block string
		err                 error
		want                bool
	}{
		{"late deadline", "COMMIT", "block", context.DeadlineExceeded, true},
		{"still open", "", "block", context.DeadlineExceeded, false},
		{"rolled back", "ROLLBACK", "block", context.DeadlineExceeded, false},
		{"different block", "COMMIT", "different", context.DeadlineExceeded, false},
		{"other error", "COMMIT", "block", errors.New("write failed"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, err := openHooks(testLocation(t), testBudget)
			if err != nil {
				t.Fatal(err)
			}
			defer h.Close()
			ctx := context.Background()
			c, err := h.db.Conn(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			defer c.ExecContext(ctx, "ROLLBACK")
			exec := func(query string) {
				if _, err := c.ExecContext(ctx, query); err != nil {
					t.Fatal(err)
				}
			}
			exec("CREATE TEMP TABLE deliveries(id TEXT PRIMARY KEY, block_id TEXT)")
			exec("BEGIN IMMEDIATE")
			exec("INSERT INTO deliveries VALUES('receipt','block')")
			if tc.finish != "" {
				exec(tc.finish)
			}
			if confirmedDelivery(c, nil, observationCommit{}, tc.err) {
				t.Fatal("empty receipt list confirmed")
			}
			if got := confirmedDelivery(c, []Receipt{{ID: "receipt", BlockID: tc.block}}, observationCommit{}, tc.err); got != tc.want {
				t.Fatalf("confirmed = %v, want %v", got, tc.want)
			}
		})
	}
}
