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

func TestRecentDecisionsComeAtTheFirstTouchNotAtStart(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent, f.project = agent, "g-0123456789abcdef01234567"
			root, err := place.RealPath(f.root)
			if err != nil {
				t.Fatal(err)
			}
			f.root = root
			db, err := sql.Open("sqlite", filepath.Join(f.dir, "record.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if _, err = db.Exec("CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key))"); err != nil {
				t.Fatal(err)
			}
			set := func(scope, key, value string) {
				t.Helper()
				if _, err := db.Exec("INSERT OR REPLACE INTO settings VALUES(?,?,?)", scope, key, value); err != nil {
					t.Fatal(err)
				}
			}
			f.file("policy.json", "{\"lane\":\"stable\"}")
			checks := []string{"    - kind: key\n      role: complete\n      target: {file: policy.json, pointer: /lane}\n      saw: {value: stable}\n      files: {}\n"}
			const older, olderLine = "mx_deep0123456789abcdef0123456789abcdef", "Use the stable lane."
			f.entry(spec{id: older, kind: "rule", source: "docs", ref: "policy.json", evidence: "docs", oneLine: olderLine, checks: checks})
			set("checkout:"+f.root, "native.learned-start.v1", fmt.Sprintf("[{\"id\":%q,\"level\":\"team\",\"claim\":\"%x\"}]", older, sha256.Sum256([]byte(olderLine+"\x00**"))))
			set(f.project, "learning.alwaysOn", "true")

			var targets []entries.RecentTarget
			paths := map[string]string{}
			for i := 0; i < 8; i++ {
				id := fmt.Sprintf("mx_deep%032x", i+1)
				file := fmt.Sprintf("src/filter%d.ts", i+1)
				paths[id] = f.file(file, "export const filter = true")
				line := fmt.Sprintf("Keep policy %d in the display adapter because the renderer uses separate configuration for preview, reporting, and versioned output.", i+1)
				scope := "**"
				if i == 7 {
					scope = file
				}
				f.entry(spec{id: id, kind: "decision", source: "review", ref: "https://github.com/example/renderer/pull/47", evidence: "review",
					label: "Learned, trial. Recent decision. Display adapter policy", producer: "learn-deeper", level: "personal", scope: scope, oneLine: line, checks: checks})
				raw, err := os.ReadFile(filepath.Join(f.home, "projects", f.project, "notes", id+".md"))
				if err != nil {
					t.Fatal(err)
				}
				targets = append(targets, entries.RecentTarget{ID: id, Hash: fmt.Sprintf("sha256:%x", sha256.Sum256(raw))})
			}
			plan := func(targets []entries.RecentTarget, expires time.Time) {
				payload, err := json.Marshal(map[string]any{"targets": targets, "expires": expires})
				if err != nil {
					t.Fatal(err)
				}
				set(f.project, "learning.deep.recent.v1", string(payload))
			}
			future := time.Now().Add(time.Hour)
			action := func(tool contract.Tool) string {
				if agent == "codex" {
					return f.send(f.event(contract.PostTool, tool))
				}
				return f.send(f.event(contract.PostToolBatch, tool))
			}
			// A plan an older build saved for the brief, and the setting that
			// turned it on, no longer put learned text at session start.
			plan(targets, future)
			start := f.start("startup")
			if strings.Contains(start, "Display adapter policy") || strings.Contains(start, olderLine) {
				t.Fatalf("learned text at session start: %s", start)
			}
			prepared := prepareStart(f.event(contract.SessionStart), f.env())
			for _, item := range prepared.Items {
				if item.AlwaysOn || item.Recent {
					t.Fatalf("learned item in the start brief: %+v", item)
				}
			}
			// A repo-wide decision reaches the first read of any file, with the
			// older repo-wide rule; a file-scoped one waits for its file.
			first := action(read(f.file("src/unrelated.ts", "export {}"), "export {}"))
			mustHave(t, first, "Keep policy 1", "https://github.com/example/renderer/pull/47", olderLine)
			if strings.Contains(first, "Keep policy 8") {
				t.Fatalf("a file-scoped decision came with an unrelated read: %s", first)
			}
			if repeated := action(read(paths[targets[0].ID], "export const filter = true")); strings.Contains(repeated, "Keep policy 1") || strings.Contains(repeated, olderLine) {
				t.Fatalf("a rule was given twice in one session: %s", repeated)
			}
			last := targets[7].ID
			lastRead := read(paths[last], "export const filter = true")
			if agent == "codex" {
				lastRead = shell(fmt.Sprintf("Get-Content -LiteralPath '%s'", paths[last]), "export const filter = true", true)
			}
			mustHave(t, action(lastRead), "Keep policy 8", "https://github.com/example/renderer/pull/47")
			if repeated := action(edit(paths[last], "export const filter = false")); strings.Contains(repeated, "Keep policy 8") {
				t.Fatalf("read decision repeated on edit: %s", repeated)
			}

			f.session = "superseded"
			plan(targets, time.Now().Add(-time.Hour))
			if expired := f.start("startup") + action(lastRead); strings.Contains(expired, "Display adapter policy") {
				t.Fatalf("expired decision was delivered: %s", expired)
			}
			f.session = "unproven"
			plan(targets, future)
			f.file("policy.json", "{\"lane\":\"other\"}")
			if stale := f.start("startup") + action(lastRead); strings.Contains(stale, "Display adapter policy") || strings.Contains(stale, olderLine) {
				t.Fatalf("unproven decision was delivered: %s", stale)
			}
		})
	}
}

func TestRecentAPITrialWaitsForRelatedRead(t *testing.T) {
	const id = "mx_deep0123456789abcdef0123456789abcdef"
	const line = "Preserve invoice totals through settleInvoiceBatch when retrying payments."
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent, f.project = agent, "g-0123456789abcdef01234567"
			root, err := place.RealPath(f.root)
			if err != nil {
				t.Fatal(err)
			}
			f.root = root
			f.heldLearned(spec{id: id, kind: "decision", level: "personal", scope: "**",
				source: "review", evidence: "review", ref: "https://github.com/example/ledger/pull/73",
				label: "Learned, trial. Recent decision. PR #73", producer: "learn-deeper", oneLine: line})
			raw, err := os.ReadFile(filepath.Join(f.home, "projects", f.project, "notes", id+".md"))
			if err != nil {
				t.Fatal(err)
			}
			db, err := sql.Open("sqlite", filepath.Join(f.dir, "record.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if _, err = db.Exec("CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key))"); err != nil {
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
			visit := func(session, rel, text string) string {
				t.Helper()
				f.session = session
				path := f.file(rel, text)
				tool := read(path, text)
				if agent == "codex" {
					tool = shell("cat "+rel, text, true)
				}
				return f.send(f.event(postKind(agent), tool))
			}
			const rel, use = "billing/worker.go", "return settleInvoiceBatch(input)"
			mustBeEmpty(t, visit("payment", "docs/history.md", use))
			mustBeEmpty(t, visit("payment", "other.go", "invoice(totals)"))
			mustBeEmpty(t, visit("payment", rel, "settleInvoiceBatchOther(input)"))
			mustHave(t, visit("payment", rel, use), line, "PR #73")
			mustBeEmpty(t, visit("payment", rel, use))
			mustHave(t, visit("subject", "ledger.py", "invoice_totals = batch.sum()"), line)
			f.session = "edit"
			mustHave(t, f.send(f.event(postKind(agent), edit(f.file("other.go", "package example"), "package main"))), line)
			lease(time.Now().Add(-time.Hour))
			mustBeEmpty(t, visit("expired", rel, use))
			lease(time.Now().Add(time.Hour))
			f.file("policy.json", "{\"active\":false}")
			mustBeEmpty(t, visit("stale", rel, use))
		})
	}
}

func TestRecentReadKeepsPoliciesAndSpecificScopes(t *testing.T) {
	const label = "Learned, trial. Recent decision. PR #32"
	const claim = "Use build_index only from the scheduler."
	base := entries.Entry{Kind: "decision", Scope: []string{"**"}, OneLine: claim,
		Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: label}}
	applies := func(e entries.Entry, level, rel, text string) bool {
		t.Helper()
		it := entries.Item{Entry: &e, Level: level}
		return recentReadApplies(&it, toolView{rel: rel, name: contract.ToolRead}, text, &trialContext{})
	}
	for _, line := range []string{
		"Keep releases compatible across every supported platform.",
		"Run TypeScript checks in GitHub Actions before merging.",
		"Retain macOS and iOS support in all changes.",
	} {
		e := base
		e.OneLine = line
		if !applies(e, "personal", "lib/example.ex", "") {
			t.Errorf("narrowed project policy: %s", line)
		}
	}
	for _, scope := range [][]string{{"lib/example.ex"}, {"lib/**"}, {"**", "lib/**"}} {
		e := base
		e.Scope = scope
		if !applies(e, "personal", "lib/example.ex", "") {
			t.Errorf("narrowed explicit scope: %v", scope)
		}
	}
	confirmed := base
	confirmed.Source.Label = "Recent decision. PR #32"
	person := base
	person.Source.Type = "person"
	if !applies(base, "team", "other.txt", "") || !applies(confirmed, "personal", "other.txt", "") ||
		!applies(person, "personal", "other.txt", "") {
		t.Fatal("narrowed team or accepted advice")
	}
	for _, tc := range []struct {
		line, file, text string
		want             bool
	}{
		{claim, "tools/worker.py", "def build_index(ctx):", true},
		{claim, "tools/build_index.py", "", true},
		{claim, "tools/worker.py", "def rebuild_index(ctx):", false},
		{claim, "tools/worker.py", "δbuild_index(ctx)", false},
		{claim, "docs/usage.md", "build_index(ctx)", false},
		{"Use `StartQueue()` to initialize.", "main.go", "StartQueue()", true},
		{"Use `StartQueue()` to initialize.", "main.go", "StopQueue()", false},
		{"Use `nextOffset` for pagination.", "lib.r", "nextOffset()", true},
		{"Use `nextOffset` for pagination.", "lib.r", "nextOffset$old", false},
	} {
		e := base
		e.OneLine = tc.line
		if got := applies(e, "personal", tc.file, tc.text); got != tc.want {
			t.Errorf("claim %q on %s %q: got %t, want %t", tc.line, tc.file, tc.text, got, tc.want)
		}
	}
}
