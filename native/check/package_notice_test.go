package check

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
)

func TestPackageDocumentEndings(t *testing.T) {
	const doc = "# Guide\n\n> Migrating.\n\nKeep this paragraph."
	for _, original := range []string{doc, doc + "\n", strings.ReplaceAll(doc+"\n", "\n", "\r\n")} {
		want := hashBytes([]byte(original))
		for _, suffix := range []string{"", "\n", "\n\n", "\r\n\r\n"} {
			for _, body := range []string{doc, strings.ReplaceAll(doc, "\n", "\r\n")} {
				b := []byte(body + suffix)
				r := fileRead{data: b, hash: hashBytes(b)}
				if !r.samePackageDocument(want) || string(r.data) != body+suffix {
					t.Fatal("line ending conversion lost the original document")
				}
			}
		}
		for _, changed := range []string{"\n" + doc, doc + "\nCancelled.\n", strings.Replace(doc, ">", "    >", 1), doc + "\n\x00"} {
			b := []byte(changed)
			if (fileRead{data: b, hash: hashBytes(b)}).samePackageDocument(want) {
				t.Fatal("changed material must invalidate the proof")
			}
		}
	}
}

func TestPackageNoticeBindings(t *testing.T) {
	root := t.TempDir()
	doc, manifest := "pkg/README.md", "pkg/pyproject.toml"
	body, config := "# Library\n\n> Migrating.\n", "[project]\nname='library'\nreadme='README.md'\n"
	code := "pkg/src/part/mod.py"
	write(t, root, doc, body)
	write(t, root, manifest, config)
	write(t, root, code, "pass\n")
	e := &entries.Entry{ID: "mx_deepabc123", Kind: "rule", Status: "active",
		Source: entries.Source{Type: "docs", Ref: doc, Producer: "learn-deeper", Label: "Package migration notice"}}
	e.Checks = append(e.Checks, entries.Check(record(t, root, "source", Complete, map[string]any{"file": doc})))
	for _, key := range []string{"/project/name", "/project/readme"} {
		c := record(t, root, "key", Complete, map[string]any{"file": manifest, "pointer": key})
		e.Checks = append(e.Checks, entries.Check(c))
	}
	current := func(path string) bool { return evaluator(t, root).currentPackage(e, path) }
	if !current(code) || current("pkg/src/part/absent.py") || current("pkg/src/../part.py") || current("other/src/mod.py") {
		t.Fatal("accepted an invalid read or rejected the owning package")
	}
	write(t, root, doc, strings.ReplaceAll(body, "\n", "\r\n"))
	if !current(code) || evaluator(t, root).EvaluateItem(e).Verdict != Held {
		t.Fatal("checkout line endings changed the location")
	}
	for _, unchanged := range []string{body + "\n\n", strings.TrimSuffix(body, "\n"), strings.ReplaceAll(body+"\n", "\n", "\r\n")} {
		write(t, root, doc, unchanged)
		if !current(code) || evaluator(t, root).EvaluateItem(e).Verdict != Held {
			t.Fatal("only the final newline or trailing blank lines changed")
		}
	}
	for _, stale := range []string{body + "\nMigration cancelled.\n", "\n" + body + "\n", strings.Replace(body, "\n\n", "\n", 1)} {
		write(t, root, doc, stale)
		if current(code) || evaluator(t, root).EvaluateItem(e).Verdict != Broken {
			t.Fatal("accepted changed content or a moved notice")
		}
	}
	write(t, root, doc, "\n"+body)
	if current(code) || evaluator(t, root).EvaluateItem(e).Verdict != Broken {
		t.Fatal("stale line number accepted")
	}
	e.Source.Label = "Ordinary document rule"
	// With identical bytes and entry hash the ordinary path reproduces
	// the fingerprint before the package-specific proof was versioned.
	loaded := Loaded{Hash: "unchanged", Entry: &Entry{ID: e.ID, Kind: e.Kind, Source: e.Source}}
	ev := evaluator(t, root)
	prior := ev.inputsHash(loaded, "")
	if evaluator(t, root).EvaluateItem(e).Verdict != Held {
		t.Fatal("changed ordinary source semantics")
	}
	e.Source.Label = "Learned, trial. Package migration notice"
	loaded.Entry.Source = e.Source
	if ev.inputsHash(loaded, "") == prior {
		t.Fatal("a cached rejection from the old document proof survived the upgrade")
	}
	write(t, root, doc, body)
	write(t, root, manifest, config+"\n[tool.changelog]\nfolder='changes'\n")
	if !current(code) || evaluator(t, root).EvaluateItem(e).Verdict != Held {
		t.Fatal("unrelated tooling invalidated the package identity")
	}
	for _, changed := range []string{config + "[project]\n", strings.ReplaceAll(config, "library", "renamed"), strings.ReplaceAll(config, "README", "OTHER")} {
		write(t, root, manifest, changed)
		if current(code) {
			t.Fatal("accepted an invalid package binding")
		}
	}
	write(t, root, manifest, config)
	write(t, root, "pkg/src/part/pyproject.toml", config)
	if current(code) {
		t.Fatal("crossed a nested package")
	}
	if err := os.Remove(filepath.Join(root, "pkg/src/part/pyproject.toml")); err != nil {
		t.Fatal(err)
	}
	e.Checks = e.Checks[:1]
	if current(code) {
		t.Fatal("allowed an unbound manifest")
	}
}
