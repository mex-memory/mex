package judgement_test

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/check"
	"github.com/mex-memory/mex/native/internal/judgement"
	"github.com/mex-memory/mex/native/record/place"
)

func TestDetachedConfirmationIsBoundToCheckoutPosition(t *testing.T) {
	root, directory := t.TempDir(), t.TempDir()
	write := func(name, text string) {
		t.Helper()
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	hash := func(text string) string { return fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(text))) }
	const id, file, evidence = "mx_detached0", "api.ts", "current text\n"
	head := strings.Repeat("a", 40)
	write(".git/HEAD", head+"\n")
	write(".git/refs/heads/main", head+"\n")
	write(file, evidence)
	old := hash("previous text")
	write(".mex/learned/"+id+".md", "---\nmex:\n  id: "+id+"\n  kind: fact\n  status: active\n"+
		"  source: {type: docs, ref: api.ts}\n  checks:\n  - kind: source\n    role: supporting\n"+
		"    target: {file: api.ts}\n    saw: {hash: "+old+"}\n    files: {api.ts: "+old+"}\n---\nAn API fact.\n")
	db, err := sql.Open("sqlite", filepath.Join(directory, "record.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key)); CREATE TABLE judgements(project_id TEXT,entry_id TEXT,inputs_hash TEXT,result TEXT,at TEXT,PRIMARY KEY(project_id,entry_id,inputs_hash)); PRAGMA user_version=5")
	stage := func(verdict, label string) check.StageReport {
		t.Helper()
		report, err := check.RunStage(check.StageOptions{Checkout: root, ProjectID: "p1", RecordDirectory: directory, Explicit: true})
		if err != nil || len(report.Items) != 1 || report.Items[0].Verdict != verdict || report.Items[0].Label != label {
			t.Fatalf("expected %s %q: %+v, %v", verdict, label, report, err)
		}
		return report
	}
	initial := stage(check.Changed, "")
	entry, evaluation := initial.Items[0].EntryHash, initial.Results[0].EvaluationHash
	// The TS judge encodes a detached branch as JSON null, and seals it as
	// an empty string in the length-prefixed evidence identity.
	var identity strings.Builder
	for _, field := range []string{"model-judgement-v1", root, id, entry, evaluation, hash("checks"), "fixture", "", head, file, hash(evidence)} {
		fmt.Fprintf(&identity, "%d:%s", len(field), field)
	}
	input := hash(identity.String())
	raw, err := json.Marshal(map[string]any{
		"version": 1, "id": id, "checkout": root, "position": map[string]any{"branch": nil, "head": head},
		"entry_hash": entry, "evaluation_hash": evaluation, "inputs_hash": input, "checks_hash": hash("checks"),
		"result": "still-true", "label": "checked by model", "model": "fixture", "at": "2026-12-19T00:00:00Z",
		"files": []map[string]string{{"path": file, "hash": hash(evidence)}},
	})
	if err != nil {
		t.Fatal(err)
	}
	exec("INSERT INTO judgements VALUES('p1',?,?,'still-true','now')", id, input)
	exec("INSERT INTO settings VALUES('p1',?,?)", "judge."+place.ShortHash(root)+"."+id, string(raw))
	stage(check.Held, "checked by model")
	reader := judgement.Open(directory, "p1", root)
	defer reader.Close()
	key, held := reader.CacheKey(id, entry, evaluation)
	if base, valid := reader.HeldInputs(id, entry, key); !held || !valid || base != evaluation {
		t.Fatal("delivery could not validate the exact detached confirmation")
	}
	for _, next := range []string{"ref: refs/heads/main", strings.Repeat("b", 40), head[:16], head + "\nextra"} {
		write(".git/HEAD", next+"\n")
		stage(check.Changed, "")
		if _, ok := reader.HeldInputs(id, entry, key); ok {
			t.Fatalf("delivery reused detached confirmation at %q", next)
		}
	}
	write(".git/HEAD", head+"\n")
	stage(check.Held, "checked by model")
	write(file, "different evidence\n")
	stage(check.Changed, "")
}
