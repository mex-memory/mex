package record

import (
	"database/sql"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/record/place"
)

// The journal keeps an edit's join key only as a digest on an edit row, so
// no tool input reaches it and a command can't pose as an edit.
func TestJournalRuleFieldsAreBoundToTheirRowKind(t *testing.T) {
	key := strings.Repeat("ab", 32)
	for _, c := range []struct {
		name string
		row  JournalRow
		ok   bool
	}{
		{"edit with a digest", JournalRow{Kind: "edit", Text: "src/a.ts", EditKey: key}, true},
		{"edit with a raw call id", JournalRow{Kind: "edit", Text: "src/a.ts", EditKey: "call:toolu_1"}, false},
		{"command with an edit key", JournalRow{Kind: "command", Text: "npm test", EditKey: key}, false},
		{"command from the checkout root", JournalRow{Kind: "command", Text: "npm test", RuleRootCommand: true}, true},
		{"edit marked as a root command", JournalRow{Kind: "edit", Text: "src/a.ts", RuleRootCommand: true}, false},
	} {
		if got := validJournalRow(c.row); got != c.ok {
			t.Errorf("%s: valid = %t", c.name, got)
		}
	}
}

// A report hold is one checkout and one revision. Another checkout, another
// revision, or a value that is not that revision does not hold the rule.
func TestRuleReportPendingMatchesCheckoutAndRevision(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "record.db")
	db, err := sql.Open("sqlite", file)
	if err != nil {
		t.Fatal(err)
	}
	const project, checkout, reported = "project", "/repo", "sha256:reported"
	if _, err = db.Exec(`CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key));
 INSERT INTO settings VALUES(?,?,?),(?,?,?),(?,?,?)`,
		project, "learning.report.mx_held."+place.ShortHash(checkout), `{"entryHash":"`+reported+`","review":"r","at":"2026-12-01T00:00:00.000Z"}`,
		project, "learning.report.mx_bad."+place.ShortHash(checkout), `not json`,
		project, "learning.report.mx_other."+place.ShortHash("/other"), `{"entryHash":"`+reported+`"}`); err != nil {
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	reader, err := OpenRecord(Location{Record: file})
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	pending := func(checkout, entry, hash string) bool {
		t.Helper()
		got, err := reader.RuleReportPending(project, checkout, entry, hash)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	if !pending(checkout, "mx_held", reported) {
		t.Fatal("the reported revision is not held")
	}
	if pending(checkout, "mx_held", "sha256:edited") || pending("/other", "mx_held", reported) || pending(checkout, "mx_bad", reported) || pending(checkout, "mx_other", reported) {
		t.Fatal("a hold matched a different revision, checkout, or unreadable value")
	}
}

// An edit can answer a receipt from an earlier epoch. A read stays on the
// current epoch and does not parse receipt detail.
func TestProbeEntriesKeepsEarlierRuleReceiptsOnlyForEdits(t *testing.T) {
	location := testLocation(t)
	hooks, err := openHooks(location, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer hooks.Close()
	if err = hooks.PutSession(Session{SessionID: "s", Agent: "claude-code", ProjectID: "p", Checkout: "/repo", StartedAt: "t", LastSeenAt: "t"}); err != nil {
		t.Fatal(err)
	}
	if _, err = hooks.db.Exec(`INSERT INTO epochs(session_id,agent_id,epoch,started_at,tokens_sent) VALUES('s','',1,'t',0),('s','',2,'t',0)`); err != nil {
		t.Fatal(err)
	}
	insert := `INSERT INTO deliveries(id,session_id,agent_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout,detail) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
	rows := [][]any{
		{"old", "s", "", 1, "t1", "bump", "mx_rule", "one-line", 0, "given", "p", "/repo", `{"rule_path":"src/a.ts","entry_hash":"sha256:one"}`},
		{"plain", "s", "", 1, "t1", "bump", "mx_plain", "one-line", 0, "given", "p", "/repo", `{"entry_hash":"sha256:two"}`},
		{"now", "s", "", 2, "t2", "read", "mx_now", "one-line", 0, "given", "p", "/repo", ""},
	}
	for _, row := range rows {
		if _, err = hooks.db.Exec(insert, row...); err != nil {
			t.Fatal(err)
		}
	}
	current, err := hooks.ProbeEntries("s", "", "p", "/repo", false)
	if err != nil {
		t.Fatal(err)
	}
	if len(current) != 1 || current[0].ID != "now" || !current[0].Current || current[0].RulePath != "" {
		t.Fatalf("read saw %+v", current)
	}
	edits, err := hooks.ProbeEntries("s", "", "p", "/repo", true)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]ProbeRow{}
	for _, row := range edits {
		got[row.ID] = row
	}
	if len(got) != 2 || got["plain"].ID != "" {
		t.Fatalf("edit saw %+v", edits)
	}
	if got["old"].RulePath != "src/a.ts" || got["old"].EntryHash != "sha256:one" || got["old"].Current {
		t.Fatalf("earlier receipt: %+v", got["old"])
	}
	if !got["now"].Current || got["now"].RulePath != "" {
		t.Fatalf("current receipt: %+v", got["now"])
	}
}

// One epoch has no earlier receipt to recover. The edit still sees the
// current receipt's file, and a read still does not parse that detail.
func TestProbeEntriesOneEpochStaysOnTheCurrentReceipt(t *testing.T) {
	location := testLocation(t)
	hooks, err := openHooks(location, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer hooks.Close()
	if err = hooks.PutSession(Session{SessionID: "s", Agent: "claude-code", ProjectID: "p", Checkout: "/repo", StartedAt: "t", LastSeenAt: "t"}); err != nil {
		t.Fatal(err)
	}
	if _, err = hooks.db.Exec(`INSERT INTO epochs(session_id,agent_id,epoch,started_at,tokens_sent) VALUES('s','',1,'t',0)`); err != nil {
		t.Fatal(err)
	}
	if _, err = hooks.db.Exec(`INSERT INTO deliveries(id,session_id,agent_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout,detail) VALUES('only','s','',1,'t','bump','mx_rule','one-line',0,'given','p','/repo',?)`, `{"rule_path":"src/a.ts","entry_hash":"sha256:one"}`); err != nil {
		t.Fatal(err)
	}
	edits, err := hooks.ProbeEntries("s", "", "p", "/repo", true)
	if err != nil || len(edits) != 1 || !edits[0].Current || edits[0].RulePath != "src/a.ts" || edits[0].EntryHash != "sha256:one" {
		t.Fatalf("edit: %+v %v", edits, err)
	}
	reads, err := hooks.ProbeEntries("s", "", "p", "/repo", false)
	if err != nil || len(reads) != 1 || !reads[0].Current || reads[0].RulePath != "" || reads[0].EntryHash != "" {
		t.Fatalf("read: %+v %v", reads, err)
	}
}
