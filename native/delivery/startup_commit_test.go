package delivery

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record/place"
)

func startupFixture(t *testing.T) *fixture {
	t.Helper()
	f := newFixture(t)
	root, err := place.RealPath(f.root)
	if err != nil {
		t.Fatal(err)
	}
	f.root, f.project = root, "g-0123456789abcdef01234567"
	return f
}

func TestStartupBriefSingleCommit(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := startupFixture(t)
			f.agent = agent
			db := fixtureHooksDB(t, f.dir)
			defer db.Close()
			ev := f.event(contract.SessionStart)
			ev.Source, ev.Model = "startup", "example[1m]"
			env := f.env()
			var commits int
			env.Trace = func(name string, _ time.Duration) {
				if name == "record-commit" {
					commits++
				}
			}
			got, err := Handle(ev, env)
			if err != nil {
				t.Fatal(err)
			}
			var block, reason string
			var budget, tokens, sent int
			err = db.QueryRow(`SELECT d.block_id,e.reason,e.budget,d.tokens,e.tokens_sent
 FROM deliveries d JOIN epochs e USING(session_id, agent_id, epoch)
 WHERE d.session_id=? AND d.entry_id=? AND d.action='given'`, ev.SessionID, startMarker).Scan(&block, &reason, &budget, &tokens, &sent)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.HasPrefix(got.Context, "[mex "+block+"]") || reason != "startup" || budget != 3000 || sent != tokens || tokens == 0 {
				t.Fatalf("startup %q, reason %s budget %d sent %d marker %d", got.Context, reason, budget, sent, tokens)
			}
			if commits != 1 {
				t.Errorf("startup took %d delivery commits, want one", commits)
			}
			ev.Source = ""
			if again, err := Handle(ev, env); err != nil || again.Context != "" {
				t.Fatalf("duplicate start: %+v, %v", again, err)
			}
			var rows int
			if err := db.QueryRow("SELECT count(*) FROM deliveries WHERE session_id=? AND entry_id=?", ev.SessionID, startMarker).Scan(&rows); err != nil || rows != 1 {
				t.Fatalf("start receipts %d: %v", rows, err)
			}
		})
	}
}

func TestStartupBriefUnavailableRollsBackEpoch(t *testing.T) {
	f := startupFixture(t)
	db := fixtureHooksDB(t, f.dir)
	defer db.Close()
	// Fail on the marker, after epoch creation. A retry should start fresh.
	if _, err := db.Exec(`CREATE TRIGGER reject_start BEFORE INSERT ON deliveries
 WHEN NEW.entry_id='mex:start-brief' BEGIN SELECT RAISE(ABORT,'database is locked'); END`); err != nil {
		t.Fatal(err)
	}
	ev := f.event(contract.SessionStart)
	got, err := Handle(ev, f.env())
	var partial *PartialError
	if !errors.As(err, &partial) || !strings.HasPrefix(got.Context, "[mex start-unrecorded]") {
		t.Fatalf("unavailable: %+v, %v", got, err)
	}
	var rows int
	if err := db.QueryRow(`SELECT (SELECT count(*) FROM epochs)+(SELECT count(*) FROM deliveries)`).Scan(&rows); err != nil || rows != 0 {
		t.Errorf("failed startup left %d rows: %v", rows, err)
	}
	if _, err := db.Exec("DROP TRIGGER reject_start"); err != nil {
		t.Fatal(err)
	}
	if retry := f.send(ev); !strings.HasPrefix(retry, "[mex ") || strings.Contains(retry, unrecordedBlock) {
		t.Fatalf("retry: %q", retry)
	}
}
