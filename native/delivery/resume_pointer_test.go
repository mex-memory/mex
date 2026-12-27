package delivery

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

var pointerLineRE = regexp.MustCompile(`(?m)^MEX has a note on .+$`)

func personalNotePath(f *fixture, id string) string {
	return filepath.Join(f.home, "projects", f.project, "notes", id+".md")
}

func deliverChangedObservedPointer(t *testing.T, id string) (*fixture, string) {
	t.Helper()
	f := newFixture(t)
	f.file(observedFile, observedHeldSrc)
	f.entry(observedRule(id, "personal", "observed", "observed", observedClaim, observedValueHeld))
	if got := stageVerdict(t, f, id); got != held {
		t.Fatalf("initial verdict %q, want held", got)
	}
	f.file(observedFile, observedChanged)
	if got := stageVerdict(t, f, id); got != changed {
		t.Fatalf("saved verdict %q, want changed", got)
	}
	f.start("startup")
	f.setIntent("working")
	ctx := touchObserved(f, observedChanged)
	mustHave(t, ctx, "MEX has a note on `PORT`", observedFile)
	if strings.Contains(ctx, observedClaim) {
		t.Fatalf("changed observed rule restated the stale claim: %s", ctx)
	}
	if got := f.rows("entry_id='" + id + "' AND action='replaced'"); len(got) != 1 {
		t.Fatalf("want one replaced pointer receipt, got %v", got)
	}
	return f, ctx
}

func pointerText(t *testing.T, ctx string) string {
	t.Helper()
	line := pointerLineRE.FindString(ctx)
	if line == "" {
		t.Fatalf("no rendered location pointer in %q", ctx)
	}
	text, _, _ := strings.Cut(line, " (")
	return strings.TrimSpace(text)
}

func TestResumeReplacedObservedPointerStaysQuiet(t *testing.T) {
	f, _ := deliverChangedObservedPointer(t, "mx_resptr1")
	mustBeEmpty(t, f.start("resume"))
}

func TestResumeReplacedObservedPointerNoteRevisionStillUpdates(t *testing.T) {
	const id = "mx_resptr2"
	f, ctx := deliverChangedObservedPointer(t, id)
	pointer := pointerText(t, ctx)
	note := observedRule(id, "personal", "observed", "observed", observedClaim, observedValueHeld)
	note.text = observedClaim + " The captured port was rewritten after review."
	f.entry(note)
	if got := stageVerdict(t, f, id); got != changed {
		t.Fatalf("saved verdict %q, want changed", got)
	}
	out := f.start("resume")
	mustHave(t, out, "Updated:", pointer)
	if strings.Contains(out, observedClaim) {
		t.Fatalf("revision update restated the stale claim: %s", out)
	}
}

func TestResumeReplacedObservedPointerLocationChangeStillUpdates(t *testing.T) {
	const id = "mx_resptr3"
	const backupFile = "src/backup.ts"
	backupCheck := "    - kind: value\n      role: supporting\n      target: {file: src/backup.ts, symbol: PORT}\n      saw: {value: 3412}\n      files: {}\n"
	f := newFixture(t)
	f.file(observedFile, observedHeldSrc)
	f.file(backupFile, "export const PORT = 3412\n")
	f.entry(observedRule(id, "personal", "observed", "observed", observedClaim, observedValueHeld+backupCheck))
	if got := stageVerdict(t, f, id); got != held {
		t.Fatalf("initial verdict %q, want held", got)
	}
	f.file(observedFile, observedChanged)
	f.file(backupFile, "export const PORT = 5100\n")
	if got := stageVerdict(t, f, id); got != changed {
		t.Fatalf("saved verdict %q, want changed", got)
	}
	f.start("startup")
	f.setIntent("working")
	ctx := touchObserved(f, observedChanged)
	mustHave(t, ctx, "MEX has a note on `PORT`", observedFile)
	before := pointerText(t, ctx)
	if !strings.Contains(before, observedFile) {
		t.Fatalf("first pointer did not name %s: %q", observedFile, before)
	}
	if err := os.Remove(filepath.Join(filepath.FromSlash(f.root), filepath.FromSlash(observedFile))); err != nil {
		t.Fatal(err)
	}
	if got := stageVerdict(t, f, id); got == broken || got == "" {
		t.Fatalf("saved verdict %q, want a live changed pointer", got)
	}
	out := f.start("resume")
	mustHave(t, out, "Updated:", "MEX has a note on `PORT`", backupFile)
	if strings.Contains(out, before) {
		t.Fatalf("resume kept the previous location pointer: %s", out)
	}
}

func TestResumeReplacedObservedPointerBrokenStillCorrects(t *testing.T) {
	const id = "mx_resptr4"
	f, _ := deliverChangedObservedPointer(t, id)
	f.verdict(id, broken)
	mustHave(t, f.start("resume"), "Correction: the MEX note "+id)
}

func TestResumeReplacedObservedPointerDeletedStillCorrects(t *testing.T) {
	const id = "mx_resptr5"
	f, _ := deliverChangedObservedPointer(t, id)
	if err := os.Remove(personalNotePath(f, id)); err != nil {
		t.Fatal(err)
	}
	mustHave(t, f.start("resume"), "Correction: the MEX note "+id)
}

func TestResumeReplacedObservedPointerRetractedStillCorrects(t *testing.T) {
	const id = "mx_resptr6"
	f, _ := deliverChangedObservedPointer(t, id)
	path := personalNotePath(f, id)
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(strings.Replace(string(body), "status: active", "status: retired", 1)), 0o600); err != nil {
		t.Fatal(err)
	}
	mustHave(t, f.start("resume"), "Correction: the MEX note "+id)
}

func TestResumeReplacedObservedPointerRejectsTextOnlyHash(t *testing.T) {
	const id = "mx_resptr7"
	f, ctx := deliverChangedObservedPointer(t, id)
	pointer := pointerText(t, ctx)
	db, err := sqlOpen(f)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec("UPDATE deliveries SET content_hash=? WHERE entry_id=? AND action='replaced'", contentHash(pointer), id); err != nil {
		t.Fatal(err)
	}
	mustHave(t, f.start("resume"), "Updated:", pointer)
}

func TestResumeUnchangedHeldObservedRuleStaysQuiet(t *testing.T) {
	f := newFixture(t)
	const id = "mx_resptr8"
	f.file(observedFile, observedHeldSrc)
	f.entry(observedRule(id, "personal", "observed", "observed", observedClaim, observedValueHeld))
	if got := stageVerdict(t, f, id); got != held {
		t.Fatalf("verdict %q, want held", got)
	}
	f.start("startup")
	f.setIntent("working")
	mustHave(t, touchObserved(f, observedHeldSrc), observedClaim)
	mustBeEmpty(t, f.start("resume"))
}

func TestResumePointerSkipDoesNotHideOtherUpdates(t *testing.T) {
	const id = "mx_resptr9"
	f, _ := deliverChangedObservedPointer(t, id)
	f.entry(spec{id: "mx_otherpf", kind: "pitfall", scope: "**", oneLine: "Old pitfall wording."})
	mustHave(t, f.send(f.event(contract.PostToolBatch, read(f.file("src/other.ts", "x"), "x"))), "Old pitfall wording.")
	f.entry(spec{id: "mx_otherpf", kind: "pitfall", scope: "**", oneLine: "New pitfall wording."})
	out := f.start("resume")
	mustHave(t, out, "Updated:", "New pitfall wording.")
	if strings.Contains(out, "MEX has a note on `PORT`") {
		t.Fatalf("unchanged pointer was repeated beside a real update: %s", out)
	}
}
