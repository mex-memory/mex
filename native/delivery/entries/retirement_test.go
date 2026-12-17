package entries

import (
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/mex-memory/mex/native/record/place"
	_ "modernc.org/sqlite"
)

// An agent's report holds one learned revision in one checkout, nothing wider.
func TestReportHoldsOnlyTheReportedRevisionInItsCheckout(t *testing.T) {
	dir := t.TempDir()
	db, err := sql.Open("sqlite", filepath.Join(dir, "record.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const project, checkout, reported = "project", "/repo", "sha256:reported"
	if _, err = db.Exec(`CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key));
 INSERT INTO settings VALUES(?,?,?)`, project, "learning.report.mx_held."+place.ShortHash(checkout), `{"entryHash":"`+reported+`","review":"r","at":"2026-12-01T00:00:00.000Z"}`); err != nil {
		t.Fatal(err)
	}
	learned := func(level, hash string) *Item {
		return &Item{Entry: &Entry{ID: "mx_held", Source: Source{Producer: "learn-deeper"}}, Level: level, Hash: hash}
	}
	for _, c := range []struct {
		name, checkout string
		item           *Item
		allowed        bool
	}{
		{"reported team revision", checkout, learned("team", reported), false},
		{"reported personal revision", checkout, learned("personal", reported), false},
		{"edited revision", checkout, learned("team", "sha256:edited"), true},
		{"other checkout", "/other", learned("team", reported), true},
		{"written note with the same id", checkout, &Item{Entry: &Entry{ID: "note"}, Level: "team", Hash: reported}, true},
	} {
		r := Retirements{Directory: dir}
		if got := r.Allows(project, c.checkout, c.item); got != c.allowed {
			t.Errorf("%s: allowed = %t", c.name, got)
		}
		r.Close()
	}
}

// A shared rule and a personal copy can have the same identity and content.
// Only the local copy consults a personal tombstone. Order must not matter.
func TestLearnedRetirementBoundToLevel(t *testing.T) {
	dir := t.TempDir()
	db, err := sql.Open("sqlite", filepath.Join(dir, "record.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec("CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key)); INSERT INTO settings VALUES('p','knowledge.retired.mx_same','bad')"); err != nil {
		t.Fatal(err)
	}
	for _, order := range [][]string{{"personal", "team", "hint"}, {"team", "hint", "personal"}} {
		r := Retirements{Directory: dir}
		for _, level := range order {
			it := &Item{Entry: &Entry{ID: "mx_same", Source: Source{Producer: "learn-deeper"}}, Level: level, Hash: "same"}
			if got := r.Allows("p", "/repo", it); got != (level == "team") {
				t.Errorf("order %v level %s allowed = %v", order, level, got)
			}
		}
		r.Close()
	}
	if _, err = db.Exec("INSERT INTO settings VALUES('p','learning.deep.refused.mx_same','')"); err != nil {
		t.Fatal(err)
	}
	r := Retirements{Directory: dir}
	defer r.Close()
	for _, level := range []string{"personal", "team", "hint"} {
		for _, hash := range []string{"same", ""} {
			if r.Allows("p", "/repo", &Item{Entry: &Entry{ID: "mx_same", Source: Source{Producer: "learn-deeper"}}, Level: level, Hash: hash}) {
				t.Fatalf("accepted a refused learned %s rule", level)
			}
		}
	}
}
