package delivery

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
)

func TestStartupDuplicateDuringWriterContention(t *testing.T) {
	f := startupFixture(t)
	ev := f.event(contract.SessionStart)
	if got := f.send(ev); !strings.HasPrefix(got, "[mex ") {
		t.Fatal(got)
	}
	db := fixtureHooksDB(t, f.dir)
	defer db.Close()
	writer, err := db.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	if _, err := writer.ExecContext(t.Context(), "BEGIN IMMEDIATE"); err != nil {
		t.Fatal(err)
	}
	defer writer.ExecContext(context.Background(), "ROLLBACK")

	for _, tc := range []struct {
		name, session, source string
		duplicate             bool
	}{
		{"duplicate", ev.SessionID, "startup", true},
		{"new session", "another", "startup", false},
		{"new context", ev.SessionID, "clear", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			test := ev
			test.SessionID, test.Source = tc.session, tc.source
			reply, err := Handle(test, f.env())
			if !record.Unavailable(err) {
				t.Fatalf("expected writer contention, got %v", err)
			}
			var partial *PartialError
			if tc.duplicate {
				if reply.Context != "" || errors.As(err, &partial) {
					t.Fatalf("duplicate fallback: %+v, %v", reply, err)
				}
			} else if !strings.HasPrefix(reply.Context, "[mex start-unrecorded]") || !errors.As(err, &partial) {
				t.Fatalf("missing first fallback: %+v, %v", reply, err)
			}
		})
	}
}

// A failure after admission must neither repeat the prior brief nor consume
// the notice. Its next successful claim must still reach the person.
func TestStartupDuplicateWithFailedNotice(t *testing.T) {
	f := startupFixture(t)
	ev := f.event(contract.SessionStart)
	if got := f.send(ev); !strings.HasPrefix(got, "[mex ") {
		t.Fatal(got)
	}
	db := fixtureHooksDB(t, f.dir)
	defer db.Close()
	if _, err := db.Exec("INSERT INTO surface_gates(project_id,surface,state,failures) VALUES(?,?,'off',2)", f.project, workingSetSurface); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("CREATE TRIGGER reject_notice BEFORE UPDATE OF announced ON surface_gates BEGIN SELECT RAISE(ABORT,'database is locked'); END"); err != nil {
		t.Fatal(err)
	}
	env := f.env()
	env.Notices = true
	if got, err := Handle(ev, env); !record.Unavailable(err) || got.Context != "" || got.PersonLine != "" {
		t.Errorf("failed claim repeated startup: %+v, %v", got, err)
	}
	if _, err := db.Exec("DROP TRIGGER reject_notice"); err != nil {
		t.Fatal(err)
	}
	if got, err := Handle(ev, env); err != nil || got.Context != "" || !strings.Contains(got.PersonLine, workingSetSurface) {
		t.Fatalf("claim retry: %+v, %v", got, err)
	}
	if got, err := Handle(ev, env); err != nil || got.Context != "" || got.PersonLine != "" {
		t.Fatalf("second retry: %+v, %v", got, err)
	}
}
