package check

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	localrecord "github.com/mex-memory/mex/native/record"
)

func unsupportedFactFile(id, kind, sourceType, ref, producer, pattern string) string {
	producerLine := ""
	if producer != "" {
		producerLine = "    producer: " + producer + "\n"
	}
	when := ""
	if pattern != "" {
		when = "  when:\n    - type: file\n      match: literal\n      pattern: \"" + pattern + "\"\n"
	}
	return "---\nmex:\n  id: " + id + "\n  kind: " + kind + "\n  scope: [\"**\"]\n  source:\n    type: " + sourceType + "\n    ref: \"" + ref + "\"\n" + producerLine + "  evidence: mined\n  one_line: \"claim\"\n" + when + "  checks: []\n  status: active\n  created: 2026-11-14\n---\nclaim\n"
}

func TestLoadAndStageWithholdUnsupportedCodeFacts(t *testing.T) {
	root, home := t.TempDir(), t.TempDir()
	docsID := entries.CodeFactID("follow\n.github/pull_request_template.md\nCHANGELOG.md")
	historyID := entries.CodeFactID("generated\nhistory\nsrc/gen/api.ts")
	keepID := entries.CodeFactID("follow\nchangeset")
	write(t, root, ".mex/learned/"+docsID+".md", unsupportedFactFile(docsID, "procedure", "docs", ".github/pull_request_template.md", "code-facts", "CHANGELOG.md"))
	write(t, home, "projects/p1/hints/"+historyID+".md", unsupportedFactFile(historyID, "pitfall", "mined", "src/gen/api.ts", "", ""))
	write(t, root, ".mex/learned/"+keepID+".md", unsupportedFactFile(keepID, "procedure", "config", ".changeset/config.json", "code-facts", ".changeset/*.md"))
	write(t, root, ".mex/learned/mx_7f3k2a.md", entryFile)

	all, err := LoadAll(root, home, "p1")
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, l := range all {
		if l.Entry != nil {
			got[l.Entry.ID] = true
		}
	}
	if got[docsID] || got[historyID] || !got[keepID] || !got["mx_7f3k2a"] {
		t.Fatalf("LoadAll: %v", got)
	}
	if _, err := os.Stat(filepath.Join(root, ".mex/learned", docsID+".md")); err != nil {
		t.Fatal("check withholding erased the entry", err)
	}

	store := &memoryStore{rows: map[string]localrecord.Verdict{
		docsID:    {EntryID: docsID, Verdict: Held},
		historyID: {EntryID: historyID, Verdict: Held},
	}}
	opts := StageOptions{Checkout: root, ProjectID: "p1", MexHome: home, RecordDirectory: t.TempDir(), Store: store}
	first, err := RunStage(opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range first.Items {
		if item.ID == docsID || item.ID == historyID {
			t.Fatalf("stage reported unsupported entry %+v", item)
		}
	}
	if _, held := store.rows[docsID]; held {
		t.Fatal("cached held verdict survived a full stage")
	}
	second, err := RunStage(opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range second.Items {
		if item.ID == docsID || item.ID == historyID {
			t.Fatalf("cached stage shortcut reactivated %+v", item)
		}
	}

	parsed, err := ParseEntry([]byte(unsupportedFactFile(docsID, "procedure", "docs", ".github/pull_request_template.md", "code-facts", "CHANGELOG.md")))
	if err != nil || parsed.ID != docsID || parsed.Kind != "procedure" || parsed.Evidence != "mined" {
		t.Fatalf("check codec refused an old entry: %v %+v", err, parsed)
	}
}

func TestLoadKeepsExactIDsWithOtherEvidenceAndPrependedTriggers(t *testing.T) {
	root, home := t.TempDir(), t.TempDir()
	docsID := entries.CodeFactID("follow\n.github/pull_request_template.md\nCHANGELOG.md")
	historyID := entries.CodeFactID("generated\nhistory\nsrc/gen/api.ts")
	markerID := entries.CodeFactID("generated\nmarker\nsrc/gen/api.ts")
	docsEvidence := "---\nmex:\n  id: " + docsID + "\n  kind: procedure\n  scope: [\"**\"]\n  source:\n    type: docs\n    ref: \".github/pull_request_template.md\"\n    producer: code-facts\n  evidence: docs\n  one_line: \"claim\"\n  when:\n    - type: file\n      match: literal\n      pattern: \"CHANGELOG.md\"\n  checks: []\n  status: active\n  created: 2026-11-14\n---\nclaim\n"
	prepended := "---\nmex:\n  id: " + docsID + "\n  kind: procedure\n  scope: [\"**\"]\n  source:\n    type: docs\n    ref: \".github/pull_request_template.md\"\n    producer: code-facts\n  evidence: mined\n  one_line: \"claim\"\n  when:\n    - type: file\n      match: literal\n      pattern: \"docs/**\"\n    - type: file\n      match: literal\n      pattern: \"CHANGELOG.md\"\n  checks: []\n  status: active\n  created: 2026-11-14\n---\nclaim\n"
	person := "---\nmex:\n  id: " + docsID + "\n  kind: procedure\n  scope: [\"**\"]\n  source:\n    type: person\n    ref: \"mex edit 2026-12-01T00:00:00.000Z\"\n    quote: \"Please update the changelog.\"\n  evidence: person\n  one_line: \"Please update the changelog.\"\n  checks: []\n  status: active\n  created: 2026-11-14\n---\nPlease update the changelog.\n"
	write(t, root, ".mex/learned/"+docsID+".md", prepended)
	write(t, home, "projects/p1/hints/"+historyID+".md", unsupportedFactFile(historyID, "pitfall", "mined", "src/gen/api.ts", "", ""))
	write(t, root, ".mex/learned/"+markerID+".md", unsupportedFactFile(markerID, "pitfall", "mined", "src/gen/api.ts", "code-facts", ""))

	all, err := LoadAll(root, home, "p1")
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, l := range all {
		if l.Entry != nil {
			got[l.Entry.ID] = true
		}
	}
	if got[docsID] || got[historyID] || !got[markerID] {
		t.Fatalf("prepended trigger or marker: %v", got)
	}

	write(t, root, ".mex/learned/"+docsID+".md", docsEvidence)
	kept, err := LoadAll(root, home, "p1")
	if err != nil {
		t.Fatal(err)
	}
	got = map[string]bool{}
	for _, l := range kept {
		if l.Entry != nil {
			got[l.Entry.ID] = true
		}
	}
	if !got[docsID] {
		t.Fatal("exact follow id with docs evidence was withheld")
	}

	write(t, home, "projects/p1/notes/"+docsID+".md", person)
	withPerson, err := LoadAll(root, home, "p1")
	if err != nil {
		t.Fatal(err)
	}
	personKept := false
	for _, l := range withPerson {
		if l.Entry != nil && l.Entry.ID == docsID && l.Level == Personal && l.Entry.Source.Type == "person" {
			personKept = true
		}
	}
	if !personKept {
		t.Fatal("person edit of the same id was withheld")
	}
}

func TestOldEntryCacheDoesNotRedeliverUnsupported(t *testing.T) {
	root, home, records := t.TempDir(), t.TempDir(), t.TempDir()
	docsID := entries.CodeFactID("follow\n.github/pull_request_template.md\nCHANGELOG.md")
	keepID := entries.CodeFactID("follow\nchangeset")
	write(t, root, ".mex/learned/"+docsID+".md", unsupportedFactFile(docsID, "procedure", "docs", ".github/pull_request_template.md", "code-facts", "CHANGELOG.md"))
	write(t, root, ".mex/learned/"+keepID+".md", unsupportedFactFile(keepID, "procedure", "config", ".changeset/config.json", "code-facts", ".changeset/*.md"))
	docsPath := filepath.Join(root, ".mex", "learned", docsID+".md")
	keepPath := filepath.Join(root, ".mex", "learned", keepID+".md")
	settled := time.Now().Add(-time.Hour)
	for _, path := range []string{docsPath, keepPath} {
		if err := os.Chtimes(path, settled, settled); err != nil {
			t.Fatal(err)
		}
	}
	docsInfo, err := os.Stat(docsPath)
	if err != nil {
		t.Fatal(err)
	}
	keepInfo, err := os.Stat(keepPath)
	if err != nil {
		t.Fatal(err)
	}
	cachePath := EntryCachePath(records, root)
	if err := os.MkdirAll(filepath.Dir(cachePath), 0o700); err != nil {
		t.Fatal(err)
	}
	old := entryCacheFile{
		Version: 4,
		Written: time.Now().UnixNano(),
		Files: map[string]cachedEntry{
			docsPath: {Size: docsInfo.Size(), MTime: docsInfo.ModTime().UnixNano(), Hash: "old", Entry: &Entry{
				ID: docsID, Kind: "procedure", Scope: []string{"**"}, Status: "active",
				Source: entries.Source{Type: "docs", Ref: ".github/pull_request_template.md", Producer: "code-facts"},
				When:   []entries.Trigger{{Type: "file", Match: "literal", Pattern: "CHANGELOG.md"}},
			}},
			keepPath: {Size: keepInfo.Size(), MTime: keepInfo.ModTime().UnixNano(), Hash: "old", Entry: &Entry{
				ID: keepID, Kind: "procedure", Scope: []string{"**"}, Status: "active", Evidence: "mined",
				Source: entries.Source{Type: "config", Ref: ".changeset/config.json", Producer: "code-facts"},
				When:   []entries.Trigger{{Type: "file", Match: "literal", Pattern: ".changeset/*.md"}},
			}},
		},
	}
	data, err := json.Marshal(old)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cachePath, data, 0o600); err != nil {
		t.Fatal(err)
	}

	raw, err := LoadAll(root, home, "p1")
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, l := range raw {
		if l.Entry != nil {
			got[l.Entry.ID] = true
		}
	}
	if got[docsID] || !got[keepID] {
		t.Fatalf("active raw read: %v", got)
	}

	store := &memoryStore{rows: map[string]localrecord.Verdict{
		docsID: {EntryID: docsID, Verdict: Held},
		keepID: {EntryID: keepID, Verdict: Held},
	}}
	report, err := RunStage(StageOptions{Checkout: root, ProjectID: "p1", MexHome: home, RecordDirectory: records, Store: store})
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]bool{}
	for _, item := range report.Items {
		ids[item.ID] = true
	}
	if ids[docsID] || !ids[keepID] {
		t.Fatalf("old entry cache reactivated unsupported facts: %v", ids)
	}
}
