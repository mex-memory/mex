package delivery

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record/place"
)

const (
	bundleClaim = "Do not add v1 compatibility to the archive reader."
	bundleFact  = "Bundles with duplicate object keys no longer decode as maps."
	bundleQuote = bundleFact + " A v1 archive fails validation in v2."
	bundleGuide = "# Upgrading\n\n`decodeBundle()` checks all keys. " + bundleFact + " A v1 archive fails validation in v2.\n"
	bundleCode  = "def decodeBundle(data):\n    # v1 permitted duplicates\n    return strict(data)\n"
)

func TestHistoricalPassageNeedsUnambiguousCurrentEvidence(t *testing.T) {
	for name, doc := range map[string]string{
		"missing":          "",
		"example":          "~~~\n" + bundleGuide + "~~~\n",
		"disabled":         "<!--\n" + bundleGuide + "-->",
		"temporarily":      strings.ReplaceAll(bundleGuide, "checks all keys", "checks all keys until Friday"),
		"superseded":       strings.ReplaceAll(bundleGuide, "checks all keys", "was superseded"),
		"ambiguous":        bundleGuide + bundleGuide,
		"another version":  strings.ReplaceAll(bundleGuide, "v2", "v3"),
		"prerelease":       strings.ReplaceAll(bundleGuide, "v1", "v1-rc"),
		"unrelated method": strings.ReplaceAll(bundleGuide, "decodeBundle", "encodeBundle"),
		"fragment":         strings.ReplaceAll(bundleGuide, bundleFact, "Bundles with duplicate object keys."),
		"reversed":         strings.ReplaceAll(bundleGuide, "no longer", "now"),
	} {
		t.Run(name, func(t *testing.T) {
			if line, name := compatibilityPassage(doc, bundleCode, bundleQuote, []string{"v1", "v2"}); line != 0 || name != "" {
				t.Fatalf("routed to %q on line %d", name, line)
			}
		})
	}
}

func TestVersionedDecisionLocatesCurrentDocumentation(t *testing.T) {
	const id = "mx_deep0123456789abcdef0123456789abcdef"
	const code, guide = "codec/format.py", "handbook/files.md"
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent, f.project = agent, "g-0123456789abcdef01234567"
			root, err := place.RealPath(f.root)
			if err != nil {
				t.Fatal(err)
			}
			f.root = root
			file := f.file(code, bundleCode)
			doc := f.file(guide, bundleGuide)
			f.heldLearned(spec{id: id, kind: "decision", level: "personal", scope: code, otherScopes: []string{guide},
				source: "review", sourceQuote: bundleQuote, ref: "https://github.com/example/codec/pull/15", evidence: "review",
				label: "Learned, trial. Recent decision. PR #15", producer: "learn-deeper", oneLine: bundleClaim})
			raw, err := os.ReadFile(filepath.Join(f.home, "projects", f.project, "notes", id+".md"))
			if err != nil {
				t.Fatal(err)
			}
			db, err := sql.Open("sqlite", filepath.Join(f.dir, "record.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if _, err := db.Exec("CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key))"); err != nil {
				t.Fatal(err)
			}
			lease := func(expiry time.Time) {
				t.Helper()
				target := entries.RecentTarget{ID: id, Hash: fmt.Sprintf("sha256:%x", sha256.Sum256(raw))}
				data, err := json.Marshal(map[string]any{"targets": []entries.RecentTarget{target}, "expires": expiry})
				if err != nil {
					t.Fatal(err)
				}
				if _, err := db.Exec("INSERT OR REPLACE INTO settings VALUES(?,?,?)", f.project, "learning.deep.recent.v1", string(data)); err != nil {
					t.Fatal(err)
				}
			}
			lease(time.Now().Add(time.Hour))
			visit := func(session string, tools ...contract.Tool) string {
				f.session = session
				if agent == "codex" {
					return f.send(f.event(contract.PostTool, tools...))
				}
				return f.send(f.event(contract.PostToolBatch, tools...))
			}
			mustBeEmpty(t, visit("code", read(file, "return strict(data)")))
			mustBeEmpty(t, visit("unrelated", read(f.file("codec/other.py", bundleCode), bundleCode)))
			mustBeEmpty(t, visit("edited", edit(file, bundleCode)))
			mustBeEmpty(t, visit("stale-read", read(file, bundleCode+"# changed\n")))
			mustBeEmpty(t, visit("guide", read(doc, bundleGuide)))
			if agent == "claude-code" {
				mustBeEmpty(t, visit("batch", read(file, bundleCode), read(doc, bundleGuide)))
			}
			r := read(file, bundleCode)
			if agent == "codex" {
				r = shell(fmt.Sprintf("Get-Content -LiteralPath '%s'", file), bundleCode, true)
			}
			got := visit("code", r)
			mustHave(t, got, "handbook/files.md:3", "decodeBundle", entries.TrialLabel, "PR #15")
			if strings.Contains(got, bundleClaim) || strings.Contains(got, bundleFact) {
				t.Fatalf("the unconfirmed advice or a private quote escaped: %s", got)
			}
			if rows := f.rows("action='replaced'"); len(rows) != 1 || !strings.HasSuffix(rows[0], ":pointer") {
				t.Fatalf("expected a pointer receipt, got %v", rows)
			}
			mustBeEmpty(t, visit("code", r))
			f.file(guide, strings.ReplaceAll(bundleGuide, "no longer", "now"))
			mustBeEmpty(t, visit("reversed", r))
			f.file(guide, "\n"+bundleGuide)
			mustHave(t, visit("moved", r), "handbook/files.md:4")
			lease(time.Now().Add(-time.Hour))
			mustBeEmpty(t, visit("expired", r))
			lease(time.Now().Add(time.Hour))
			f.file("policy.json", `{"active":false}`)
			mustBeEmpty(t, visit("stale", r))
		})
	}
}
