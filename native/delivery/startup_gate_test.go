package delivery

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/workset"
)

// The process that switched off the working set may have exited after
// committing the gate, before publishing its filesystem marker.
func TestStartupRecoversFolderBriefWhenGateMarkerIsMissing(t *testing.T) {
	f := startupFixture(t)
	const id = "mx_folder01"
	f.entry(spec{id: id, kind: "rule", level: "personal", oneLine: "Preserve the folder defaults."})
	f.file("src/main.go", "package main")
	p, err := workset.Path(f.dir, f.project, f.root)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(workset.Set{Version: workset.Version, Seeds: []string{"src/main.go"}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, data, 0o600); err != nil {
		t.Fatal(err)
	}

	db := fixtureHooksDB(t, f.dir)
	defer db.Close()
	if _, err := db.Exec("INSERT INTO surface_gates(project_id,surface,state,failures) VALUES(?,?,'off',2)", f.project, workingSetSurface); err != nil {
		t.Fatal(err)
	}
	if record.SurfaceOff(f.dir, f.project, workingSetSurface) {
		t.Fatal("expected a missing gate marker")
	}
	ev := f.event(contract.SessionStart)
	env := f.env()
	env.Surfaces, env.Notices = "on", true
	got, err := Handle(ev, env)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(got.Context, id) || !strings.Contains(got.PersonLine, workingSetSurface) {
		t.Fatalf("missing folder brief or gate notice: %+v", got)
	}
	if !record.SurfaceOff(f.dir, f.project, workingSetSurface) {
		t.Fatal("gate marker was not restored")
	}
	var count int
	if err := db.QueryRow("SELECT count(*) FROM deliveries WHERE session_id=? AND entry_id=? AND action='given' AND surface='start-brief'", ev.SessionID, id).Scan(&count); err != nil || count != 1 {
		t.Fatalf("folder receipts %d: %v", count, err)
	}
	if again, err := Handle(ev, env); err != nil || again.Context != "" || again.PersonLine != "" {
		t.Fatalf("duplicate startup repeated a brief or notice: %+v, %v", again, err)
	}
}
