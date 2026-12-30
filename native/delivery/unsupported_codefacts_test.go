package delivery

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestStopWithholdsOldDocsFollowUpAndKeepsChangeset(t *testing.T) {
	docsID := entries.CodeFactID("follow\n.github/pull_request_template.md\nCHANGELOG.md")
	personID := docsID
	changesetID := entries.CodeFactID("follow\nchangeset")
	unrelatedID := "mx_keepchangelog01"

	t.Run("real docs follow-up stays quiet", func(t *testing.T) {
		f := newFixture(t)
		const path = ".github/pull_request_template.md"
		const body = "- [ ] Update CHANGELOG.md\n"
		f.file(path, body)
		f.file("src/app.py", "print(1)\n")
		f.entry(spec{
			id: docsID, kind: "procedure", scope: "**", evidence: "mined",
			source: "docs", ref: path, producer: "code-facts",
			oneLine: "This pull request must update the changelog",
			when:    []string{"file:CHANGELOG.md"},
			checks:  []string{sourceCheck(path, body)},
		})
		f.verdict(docsID, held)
		f.start("startup")
		f.journal(editRow("src/app.py"))
		if r := stopNow(f); r.Decision != "" {
			t.Fatalf("held docs follow-up sent the agent back: %+v", r)
		}
		if _, err := os.Stat(filepath.Join(filepath.FromSlash(f.root), ".mex", "learned", docsID+".md")); err != nil {
			t.Fatal("stop withholding erased the entry", err)
		}
	})

	t.Run("legacy shared missing producer stays quiet", func(t *testing.T) {
		f := newFixture(t)
		const path = ".github/pull_request_template.md"
		const body = "- [ ] Update CHANGELOG.md\n"
		f.file(path, body)
		f.file("src/app.py", "print(1)\n")
		f.entry(spec{
			id: docsID, kind: "procedure", scope: "**", evidence: "mined",
			source: "docs", ref: path,
			oneLine: "This pull request must update the changelog",
			when:    []string{"file:CHANGELOG.md"},
			checks:  []string{sourceCheck(path, body)},
		})
		f.verdict(docsID, held)
		f.start("startup")
		f.journal(editRow("src/app.py"))
		if r := stopNow(f); r.Decision != "" {
			t.Fatalf("legacy docs follow-up sent the agent back: %+v", r)
		}
	})

	t.Run("changeset positive control", func(t *testing.T) {
		f := newFixture(t)
		const body = "{\"ignore\":[]}\n"
		f.file(".changeset/config.json", body)
		f.file("packages/api/src/x.ts", "export {}\n")
		f.entry(spec{
			id: changesetID, kind: "procedure", scope: "packages/api/**", evidence: "mined",
			source: "config", ref: ".changeset/config.json", producer: "code-facts",
			oneLine: "This repo adds a changeset for changes there",
			when:    []string{"file:.changeset/*.md"},
			checks:  []string{sourceCheck(".changeset/config.json", body)},
		})
		f.verdict(changesetID, held)
		f.start("startup")
		f.journal(editRow("packages/api/src/x.ts"))
		r := stopNow(f)
		if r.Decision != contract.Deny || !strings.Contains(r.Reason, changesetID) {
			t.Fatalf("changeset follow-up was withheld: %+v", r)
		}
	})

	t.Run("person rewrite keeps the id", func(t *testing.T) {
		f := newFixture(t)
		f.file("src/app.py", "print(1)\n")
		f.entry(spec{
			id: personID, kind: "procedure", scope: "**", evidence: "person",
			source: "person", ref: "typed note",
			oneLine: "Update CHANGELOG.md before finishing",
			when:    []string{"file:CHANGELOG.md"},
		})
		f.start("startup")
		f.journal(editRow("src/app.py"))
		r := stopNow(f)
		if r.Decision != contract.Deny || !strings.Contains(r.Reason, personID) {
			t.Fatalf("person rewrite was withheld: %+v", r)
		}
	})

	t.Run("unrelated procedure same target", func(t *testing.T) {
		f := newFixture(t)
		f.file("src/app.py", "print(1)\n")
		f.entry(spec{
			id: unrelatedID, kind: "procedure", scope: "**", evidence: "mined",
			source: "docs", ref: ".github/pull_request_template.md", producer: "code-facts",
			oneLine: "This pull request must update the changelog",
			when:    []string{"file:CHANGELOG.md"},
		})
		f.verdict(unrelatedID, held)
		f.start("startup")
		f.journal(editRow("src/app.py"))
		r := stopNow(f)
		if r.Decision != contract.Deny || !strings.Contains(r.Reason, unrelatedID) {
			t.Fatalf("unrelated procedure was withheld: %+v", r)
		}
	})
}

func TestSyntheticStopSnapshotWithholdsUnsupportedFollowUp(t *testing.T) {
	docsID := entries.CodeFactID("follow\n.github/pull_request_template.md\nCHANGELOG.md")
	e := &entries.Entry{
		ID: docsID, Kind: "procedure", Scope: []string{"**"}, Status: "active", Evidence: "mined",
		Source:  entries.Source{Type: "docs", Ref: ".github/pull_request_template.md", Producer: "code-facts"},
		When:    []entries.Trigger{{Type: "file", Match: "literal", Pattern: "CHANGELOG.md"}},
		OneLine: "This pull request must update the changelog",
	}
	if entries.Usable(e, nil) != nil {
		t.Fatal("Usable delivered a synthetic unsupported snapshot entry")
	}
	snap := &entries.Snapshot{Items: []entries.Item{{Entry: e, Level: "team"}}}
	found := followFindings(contract.Event{Checkout: t.TempDir()}, snap, stopTurn{
		proofEdits: map[string]int64{"src/app.py": 1}, lastEdit: map[string]int64{"src/app.py": 1},
	}, &bumpState{Stopped: map[string]bool{}}, func(*entries.Entry) bool { return false }, func(*entries.Item, string) bool { return true }, nil)
	if len(found) != 0 {
		t.Fatalf("synthetic snapshot delivered unsupported follow-up: %+v", found)
	}
}

func TestHeldVerdictDoesNotReactivateUnsupportedAdvice(t *testing.T) {
	historyID := entries.CodeFactID("generated\nhistory\nsrc/gen/api.ts")
	markerID := entries.CodeFactID("generated\nmarker\nsrc/gen/**")
	f := newFixture(t)
	f.file("src/gen/api.ts", "x\n")
	f.entry(spec{
		id: historyID, kind: "pitfall", scope: "src/gen/api.ts", evidence: "mined",
		source: "mined", ref: "src/gen/api.ts", producer: "code-facts",
		oneLine: "src/gen/api.ts is generated; edit the generator and regenerate.",
	})
	f.verdict(historyID, held)
	f.entry(spec{
		id: markerID, kind: "pitfall", scope: "src/gen/**", evidence: "mined",
		source: "mined", ref: "src/gen/**", producer: "code-facts",
		oneLine: "Files under `src/gen/` are generated; don't edit them by hand.",
	})
	f.verdict(markerID, held)
	p := f.file("src/gen/api.ts", "y\n")
	ctx := f.send(f.event(contract.PostToolBatch, edit(p, "z")))
	if strings.Contains(ctx, historyID) || strings.Contains(ctx, "edit the generator") {
		t.Fatalf("held history pitfall was delivered:\n%s", ctx)
	}
	if !strings.Contains(ctx, "Files under `src/gen/` are generated") {
		t.Fatalf("marker pitfall positive control missing:\n%s", ctx)
	}

	it := &entries.Item{Entry: &entries.Entry{
		ID: historyID, Kind: "pitfall", Status: "active", Evidence: "mined",
		Source:  entries.Source{Type: "mined", Ref: "src/gen/api.ts", Producer: "code-facts"},
		OneLine: "src/gen/api.ts is generated; edit the generator and regenerate.",
		Text:    "src/gen/api.ts is generated; edit the generator and regenerate.",
	}, Full: "src/gen/api.ts is generated", OneLine: "src/gen/api.ts is generated"}
	if got := shape(candidate{item: it, moment: momentEdit, tier: tierFile}, held, nil); got.action != "withheld" {
		t.Fatalf("held verdict reactivated unsupported advice: %+v", got)
	}
}

func TestLightCacheDoesNotRedeliverUnsupportedFollowUp(t *testing.T) {
	docsID := entries.CodeFactID("follow\n.github/pull_request_template.md\nCHANGELOG.md")
	f := newFixture(t)
	const path = ".github/pull_request_template.md"
	const body = "- [ ] Update CHANGELOG.md\n"
	f.file(path, body)
	f.file("src/app.py", "print(1)\n")
	f.entry(spec{
		id: docsID, kind: "procedure", scope: "**", evidence: "mined",
		source: "docs", ref: path, producer: "code-facts",
		oneLine: "This pull request must update the changelog",
		when:    []string{"file:CHANGELOG.md"},
		checks:  []string{sourceCheck(path, body)},
	})
	f.verdict(docsID, held)
	if _, err := entries.LoadLight(f.dir, f.home, f.project, f.root); err != nil {
		t.Fatal(err)
	}
	f.start("startup")
	f.journal(editRow("src/app.py"))
	if r := stopNow(f); r.Decision != "" {
		t.Fatalf("cached light path sent the agent back: %+v", r)
	}
	if r := stopNow(f); r.Decision != "" {
		t.Fatalf("second cached stop sent the agent back: %+v", r)
	}
}
