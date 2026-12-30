package entries

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func factMarkdown(id, kind, sourceType, ref, producer, pattern, line string) string {
	producerLine := ""
	if producer != "" {
		producerLine = "    producer: " + producer + "\n"
	}
	when := ""
	if pattern != "" {
		when = "  when:\n    - type: file\n      match: literal\n      pattern: \"" + pattern + "\"\n"
	}
	quote := ""
	if sourceType == "person" {
		quote = "    quote: \"" + line + "\"\n"
	}
	return "---\nmex:\n  id: " + id + "\n  kind: " + kind + "\n  scope: [\"**\"]\n  source:\n    type: " + sourceType + "\n    ref: \"" + ref + "\"\n" + quote + producerLine + "  evidence: mined\n  one_line: \"" + line + "\"\n" + when + "  checks: []\n  status: active\n  created: 2026-11-19\n---\n" + line + "\n"
}

func putFact(t *testing.T, dir, id, body string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, id+".md")
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-5 * time.Second)
	if err := os.Chtimes(path, past, past); err != nil {
		t.Fatal(err)
	}
}

func TestUnsupportedCodeFactExactIDsAndNearMisses(t *testing.T) {
	docsID := CodeFactID("follow\n.github/pull_request_template.md\nCHANGELOG.md")
	historyID := CodeFactID("generated\nhistory\nsrc/gen/api.ts")
	changesetID := CodeFactID("follow\nchangeset")
	markerID := CodeFactID("generated\nmarker\nsrc/gen/**")
	docs := Source{Type: "docs", Ref: ".github/pull_request_template.md", Producer: "code-facts"}
	mined := Source{Type: "mined", Ref: "src/gen/api.ts", Producer: "code-facts"}
	fileWhen := []Trigger{{Type: "file", Match: "literal", Pattern: "CHANGELOG.md"}}

	if !UnsupportedCodeFact(docsID, "procedure", "mined", docs, fileWhen) {
		t.Fatal("exact docs follow-up was kept")
	}
	if !UnsupportedCodeFact(docsID, "procedure", "mined", Source{Type: "docs", Ref: docs.Ref}, fileWhen) {
		t.Fatal("legacy shared docs follow-up with no producer was kept")
	}
	if !UnsupportedCodeFact(docsID, "procedure", "mined", docs, []Trigger{
		{Type: "file", Match: "literal", Pattern: "docs/**"},
		{Type: "file", Match: "literal", Pattern: "CHANGELOG.md"},
	}) {
		t.Fatal("docs follow-up with a prepended unrelated file trigger was kept")
	}
	if !UnsupportedCodeFact(historyID, "pitfall", "mined", mined, nil) {
		t.Fatal("exact history generated pitfall was kept")
	}
	if !UnsupportedCodeFact(historyID, "pitfall", "mined", Source{Type: "mined", Ref: mined.Ref}, nil) {
		t.Fatal("legacy shared history pitfall with no producer was kept")
	}

	near := []struct {
		name     string
		id       string
		kind     string
		evidence string
		src      Source
		when     []Trigger
	}{
		{"person rewrite", docsID, "procedure", "person", Source{Type: "person", Ref: docs.Ref, Producer: "code-facts"}, fileWhen},
		{"person evidence same id", docsID, "procedure", "person", docs, fileWhen},
		{"docs evidence same id", docsID, "procedure", "docs", docs, fileWhen},
		{"follow id as pitfall", docsID, "pitfall", "mined", docs, fileWhen},
		{"history id as procedure", historyID, "procedure", "mined", mined, nil},
		{"changeset config", changesetID, "procedure", "mined", Source{Type: "config", Ref: ".changeset/config.json", Producer: "code-facts"}, []Trigger{{Type: "file", Match: "literal", Pattern: ".changeset/*.md"}}},
		{"marker generated", markerID, "pitfall", "mined", Source{Type: "mined", Ref: "src/gen/**", Producer: "code-facts"}, nil},
		{"unrelated procedure same target", "mx_fact" + "ab" + docsID[9:], "procedure", "mined", docs, fileWhen},
		{"docs key with wrong pattern", docsID, "procedure", "mined", docs, []Trigger{{Type: "file", Match: "literal", Pattern: "docs/**"}}},
		{"docs without file trigger", docsID, "procedure", "mined", docs, nil},
		{"history wrong ref", historyID, "pitfall", "mined", Source{Type: "mined", Ref: "src/gen/other.ts", Producer: "code-facts"}, nil},
		{"gitattributes generated", CodeFactID("generated\ngitattributes\n*.snap"), "pitfall", "mined", Source{Type: "mined", Ref: ".gitattributes", Producer: "code-facts"}, nil},
		{"other producer", docsID, "procedure", "mined", Source{Type: "docs", Ref: docs.Ref, Producer: "learn-deeper"}, fileWhen},
		{"short fixture id", "mx_factlog01", "procedure", "mined", docs, fileWhen},
		{"uppercase hex", "mx_fact" + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "procedure", "mined", docs, fileWhen},
	}
	for _, tc := range near {
		if UnsupportedCodeFact(tc.id, tc.kind, tc.evidence, tc.src, tc.when) {
			t.Fatalf("%s was withheld", tc.name)
		}
	}

	parsed, err := Parse([]byte(factMarkdown(docsID, "procedure", "docs", docs.Ref, "code-facts", "CHANGELOG.md", "Update the changelog.")))
	if err != nil || parsed.ID != docsID {
		t.Fatalf("codec refused an old entry: %v %+v", err, parsed)
	}
	if Usable(parsed, nil) != nil {
		t.Fatal("Usable delivered an unsupported docs follow-up")
	}
	kept, err := Parse([]byte(factMarkdown(docsID, "procedure", "person", docs.Ref, "", "CHANGELOG.md", "Update the changelog.")))
	if err != nil || Usable(kept, nil) == nil {
		t.Fatalf("person rewrite was withheld: %v", err)
	}
	marker, err := Parse([]byte(factMarkdown(markerID, "pitfall", "mined", "src/gen/**", "code-facts", "", "Generated files stay generated.")))
	if err != nil || Usable(marker, nil) == nil {
		t.Fatalf("marker generated pitfall was withheld: %v", err)
	}
}

func TestReadsWithholdUnsupportedCodeFacts(t *testing.T) {
	root, home, dir := t.TempDir(), t.TempDir(), t.TempDir()
	team := filepath.Join(root, ".mex", "learned")
	hints := filepath.Join(home, "projects", "project", "hints")
	docsID := CodeFactID("follow\n.github/pull_request_template.md\nCHANGELOG.md")
	historyID := CodeFactID("generated\nhistory\nsrc/gen/api.ts")
	keepID := CodeFactID("follow\nchangeset")
	personID := docsID
	docsBody := factMarkdown(docsID, "procedure", "docs", ".github/pull_request_template.md", "code-facts", "CHANGELOG.md", "Update the changelog.")
	historyBody := factMarkdown(historyID, "pitfall", "mined", "src/gen/api.ts", "", "", "api.ts is generated.")
	keepBody := factMarkdown(keepID, "procedure", "config", ".changeset/config.json", "code-facts", ".changeset/*.md", "Add a changeset.")
	personBody := factMarkdown(personID, "procedure", "person", ".github/pull_request_template.md", "", "CHANGELOG.md", "Please update the changelog.")

	putFact(t, team, docsID, docsBody)
	putFact(t, hints, historyID, historyBody)
	putFact(t, team, keepID, keepBody)
	notes := filepath.Join(home, "projects", "project", "notes")
	putFact(t, notes, personID, personBody)

	full, err := Load(dir, home, "project", root)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, it := range full.Items {
		got[it.Level+"/"+it.Entry.ID] = it.Entry.Source.Type
	}
	if _, ok := got["team/"+docsID]; ok {
		t.Fatal("full read delivered the docs follow-up")
	}
	if _, ok := got["hint/"+historyID]; ok {
		t.Fatal("full read delivered the history pitfall hint")
	}
	if got["team/"+keepID] != "config" || got["personal/"+personID] != "person" {
		t.Fatalf("kept entries missing: %v", got)
	}
	if _, err := os.Stat(filepath.Join(team, docsID+".md")); err != nil {
		t.Fatal("withholding erased the docs entry", err)
	}
	if _, err := os.Stat(filepath.Join(hints, historyID+".md")); err != nil {
		t.Fatal("withholding erased the history hint", err)
	}

	light, err := LoadLight(dir, home, "project", root)
	if err != nil {
		t.Fatal(err)
	}
	gotLight := map[string]string{}
	for _, it := range light.Items {
		gotLight[it.Level+"/"+it.Entry.ID] = it.Entry.Source.Type
	}
	if _, ok := gotLight["team/"+docsID]; ok {
		t.Fatal("light read delivered the docs follow-up")
	}
	if _, ok := gotLight["hint/"+historyID]; ok {
		t.Fatal("light read delivered the history pitfall hint")
	}
	if len(light.Items) != 2 || gotLight["team/"+keepID] != "config" || gotLight["personal/"+personID] != "person" {
		t.Fatalf("light kept entries missing: %v", gotLight)
	}

	stamp, newest, err := listingStamp(home, "project", root)
	if err != nil {
		t.Fatal(err)
	}
	stale := lightFile{Version: lightVersion, Written: time.Now().UnixNano(), Stamp: stamp, Items: []Item{
		{Entry: &Entry{ID: docsID, Kind: "procedure", Scope: []string{"**"}, Status: "active", Evidence: "mined", Source: Source{Type: "docs", Ref: ".github/pull_request_template.md", Producer: "code-facts"}, When: []Trigger{{Type: "file", Match: "literal", Pattern: "CHANGELOG.md"}}}, Level: "team", Path: filepath.Join(team, docsID+".md")},
		{Entry: &Entry{ID: keepID, Kind: "procedure", Scope: []string{"**"}, Status: "active", Evidence: "mined", Source: Source{Type: "config", Ref: ".changeset/config.json", Producer: "code-facts"}, When: []Trigger{{Type: "file", Match: "literal", Pattern: ".changeset/*.md"}}}, Level: "team", Path: filepath.Join(team, keepID+".md")},
	}}
	if newest >= stale.Written-int64(2*time.Second) {
		t.Fatal("fixture times are inside the racy window")
	}
	if err := os.WriteFile(lightPath(dir, "project", root), encodeLight(stale), 0600); err != nil {
		t.Fatal(err)
	}
	hit, err := LoadLight(dir, home, "project", root)
	if err != nil || !hit.Light {
		t.Fatalf("expected a light cache hit: light=%v err=%v", hit.Light, err)
	}
	ids := map[string]bool{}
	for _, it := range hit.Items {
		ids[it.Entry.ID] = true
	}
	if ids[docsID] || !ids[keepID] {
		t.Fatalf("stale light cache hit: %v", ids)
	}

	old := stale
	old.Version = lightVersion - 1
	if err := os.WriteFile(lightPath(dir, "project", root), encodeLight(old), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := decodeLight(encodeLight(old)); err == nil {
		t.Fatal("previous light cache version was accepted")
	}
	again, err := LoadLight(dir, home, "project", root)
	if err != nil {
		t.Fatal(err)
	}
	gotAgain := map[string]string{}
	for _, it := range again.Items {
		gotAgain[it.Level+"/"+it.Entry.ID] = it.Entry.Source.Type
	}
	if _, ok := gotAgain["team/"+docsID]; ok {
		t.Fatal("old light cache reactivated the docs follow-up")
	}
	if _, ok := gotAgain["hint/"+historyID]; ok {
		t.Fatal("old light cache reactivated the history pitfall hint")
	}
	if len(again.Items) != 2 || gotAgain["team/"+keepID] != "config" || gotAgain["personal/"+personID] != "person" {
		t.Fatalf("old light cache kept entries missing: %v", gotAgain)
	}

	selected, err := Selected(home, "project", root, full, map[string]bool{keepID: true, personID: true})
	if err != nil || len(selected.Items) != 2 {
		t.Fatalf("selected kept entries: %v %+v", err, selected.Items)
	}
	rewritten, err := Selected(home, "project", root, full, map[string]bool{docsID: true})
	if err != nil || len(rewritten.Items) != 1 || rewritten.Items[0].Level != "personal" || rewritten.Items[0].Entry.Source.Type != "person" {
		t.Fatalf("selected person rewrite: %v %+v", err, rewritten.Items)
	}
	withheld, err := Selected(home, "project", root, full, map[string]bool{historyID: true})
	if err != nil || len(withheld.Items) != 0 {
		t.Fatalf("selected withheld history hint: %v %+v", err, withheld.Items)
	}
}
