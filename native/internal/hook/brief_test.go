package hook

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

	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
	"github.com/mex-memory/mex/native/workset"
)

// prepareBriefStore installs the real migrations outside a hook deadline, so
// tests exercise delivery from an installed store, not cold DDL latency.
func prepareBriefStore(t *testing.T, location localrecord.Location) {
	t.Helper()
	if err := localrecord.PrepareHooks(location); err != nil {
		t.Fatal(err)
	}
}

// useStartBudget pins the start brief's budget for its optional part, so the
// test checks what the brief holds, not how loaded the machine is.
func useStartBudget(t *testing.T, budget time.Duration) {
	t.Helper()
	testStartBudget = budget
	t.Cleanup(func() { testStartBudget = 0 })
}

func TestSessionStartDeliversCheckedBriefAndResumeDoesNotResend(t *testing.T) {
	useStartBudget(t, 10*time.Second)
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			prepareStore(t, h)
			write(t, filepath.Join(root, ".mex/learned/mx_rule01.md"), "---\nmex:\n  id: mx_rule01\n  kind: rule\n  scope: ['**']\n  source: {type: docs, ref: README.md}\n  evidence: docs\n  one_line: Small commits review faster.\n  checks: []\n  status: active\n  created: 2026-11-15\n---\nSmall commits review faster.\n")
			invoke := func(source string) string {
				payload, _ := json.Marshal(map[string]any{"session_id": "brief-session", "hook_event_name": "SessionStart", "source": source, "cwd": root})
				code, out := run(t, []string{agent, "SessionStart"}, strings.NewReader(string(payload)), env)
				if code != 0 {
					t.Fatal(code)
				}
				return out
			}
			out := invoke("startup")
			if !strings.Contains(out, "[mex ") || !strings.Contains(out, "Small commits review faster.") {
				t.Fatal(out)
			}
			if out := invoke("resume"); strings.Contains(out, "Priority:") || strings.Contains(out, "Correction:") || strings.Contains(out, "Updated:") {
				t.Fatal("an unchanged brief was resent or treated as changed", out)
			}
			// A new note doesn't change the already delivered start block on resume.
			write(t, filepath.Join(root, ".mex/learned/mx_rule01.md"), "bad entry")
			if out := invoke("resume"); strings.Contains(out, "Priority:") || !strings.Contains(out, "Correction:") {
				t.Fatal(out)
			}
		})
	}
}

// A start brief past its budget leaves team entries to later moments, and
// still gives the person's own notes. This is the drop a loaded machine sees.
func TestSessionStartPastItsBudgetKeepsThePersonsNotes(t *testing.T) {
	useStartBudget(t, -time.Millisecond)
	team := "---\nmex:\n  id: mx_rule01\n  kind: rule\n  scope: ['**']\n  source: {type: docs, ref: README.md}\n  evidence: docs\n  one_line: Small commits review faster.\n  checks: []\n  status: active\n  created: 2026-11-15\n---\nSmall commits review faster.\n"
	note := "---\nmex:\n  id: mx_note01\n  kind: rule\n  scope:\n    - \"**\"\n  source:\n    type: person\n    ref: mex note 2026-11-18\n    quote: Deploys go from the release branch.\n  evidence: person\n  one_line: Deploys go from the release branch.\n  checks: []\n  status: active\n  created: 2026-11-18\n---\nDeploys go from the release branch.\n"
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			prepareStore(t, h)
			write(t, filepath.Join(root, ".mex/learned/mx_rule01.md"), team)
			write(t, filepath.Join(h.mex, "projects", projectID, "notes", "mx_note01.md"), note)
			payload, _ := json.Marshal(map[string]any{"session_id": "late-session", "hook_event_name": "SessionStart", "source": "startup", "cwd": root})
			code, out := run(t, []string{agent, "SessionStart"}, strings.NewReader(string(payload)), env)
			if code != 0 || !strings.Contains(out, "Deploys go from the release branch.") || strings.Contains(out, "Small commits review faster.") {
				t.Fatal(code, out)
			}
		})
	}
}

// Notes no rule file carries (just saved, or Codex where AGENTS.md is the
// person's own) all reach a new session: the start lane, shared with the
// carry block, used to let one through.
func TestSessionStartDeliversEveryNoteNoRuleFileCarries(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			prepareStore(t, h)
			for i := 0; i < 5; i++ {
				id := fmt.Sprintf("mx_note%02d", i)
				write(t, filepath.Join(h.mex, "projects", projectID, "notes", id+".md"), "---\nmex:\n  id: "+id+"\n  kind: rule\n  scope:\n    - \"**\"\n  source:\n    type: person\n    ref: mex note 2026-11-18\n    quote: Note "+id+" says deploys go from the release branch, after QA.\n  evidence: person\n  one_line: Note "+id+" says deploys go from the release branch, after QA.\n  checks: []\n  status: active\n  created: 2026-11-18\n---\nNote "+id+" says deploys go from the release branch, after QA.\n")
			}
			payload, _ := json.Marshal(map[string]any{"session_id": "notes-session", "hook_event_name": "SessionStart", "source": "startup", "cwd": root})
			code, out := run(t, []string{agent, "SessionStart"}, strings.NewReader(string(payload)), env)
			if code != 0 {
				t.Fatal(code)
			}
			for i := 0; i < 5; i++ {
				if !strings.Contains(out, fmt.Sprintf("mx_note%02d", i)) {
					t.Fatal(out)
				}
			}
		})
	}
}

// readWhat is `mex what` for a session in the checkout as the record stores
// it. Its read deadline is the hook's; a loaded machine gets a few tries.
func readWhat(t *testing.T, file, session, root string) (localrecord.WhatSummary, error) {
	t.Helper()
	real, err := place.RealPath(root)
	if err != nil {
		t.Fatal(err)
	}
	var summary localrecord.WhatSummary
	for try := 0; try < 20; try++ {
		if summary, err = localrecord.ReadWhat(file, session, projectID, real); err == nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	return summary, err
}

func writeNotes(t *testing.T, h home, count int) {
	t.Helper()
	for i := 0; i < count; i++ {
		id := fmt.Sprintf("mx_note%02d", i)
		write(t, filepath.Join(h.mex, "projects", projectID, "notes", id+".md"), "---\nmex:\n  id: "+id+"\n  kind: rule\n  scope:\n    - \"**\"\n  source:\n    type: person\n    ref: mex note 2026-11-18\n    quote: Note "+id+" says deploys go from the release branch.\n  evidence: person\n  one_line: Note "+id+" says deploys go from the release branch.\n  checks: []\n  status: active\n  created: 2026-11-18\n---\nNote "+id+" says deploys go from the release branch.\n")
	}
}

// Another process holds the record's write lock (a background job, another
// session) for the whole SessionStart. The person's notes still reach the
// agent; since nothing could be recorded, `mex what` doesn't claim them.
func TestSessionStartDeliversNotesWhileTheRecordIsBusy(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			prepareStore(t, h)
			writeNotes(t, h, 6)
			file := filepath.Join(h.recordDirectory(), "hooks.db")
			db, err := sql.Open("sqlite", file)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			conn, err := db.Conn(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			if _, err := conn.ExecContext(t.Context(), "BEGIN IMMEDIATE"); err != nil {
				t.Fatal(err)
			}
			payload, _ := json.Marshal(map[string]any{"session_id": "busy-session", "hook_event_name": "SessionStart", "source": "startup", "cwd": root})
			started := time.Now()
			code, out := run(t, []string{agent, "SessionStart"}, strings.NewReader(string(payload)), env)
			if code != 0 {
				t.Fatal(code)
			}
			if took := time.Since(started); took > 3*time.Second {
				t.Fatalf("a busy record held the session start for %s", took)
			}
			for i := 0; i < 6; i++ {
				if !strings.Contains(out, fmt.Sprintf("mx_note%02d", i)) {
					t.Fatalf("note %d lost while the record was busy: %s", i, out)
				}
			}
			if _, err := conn.ExecContext(t.Context(), "ROLLBACK"); err != nil {
				t.Fatal(err)
			}
			summary, err := readWhat(t, file, "busy-session", root)
			if err != nil || summary.Gave != 0 {
				t.Fatalf("notes that were never recorded are claimed as given: %+v %v", summary, err)
			}
			// Once the record is free, the next session is recorded as usual.
			payload, _ = json.Marshal(map[string]any{"session_id": "free-session", "hook_event_name": "SessionStart", "source": "startup", "cwd": root})
			if _, out = run(t, []string{agent, "SessionStart"}, strings.NewReader(string(payload)), env); !strings.Contains(out, "mx_note00") {
				t.Fatal(out)
			}
			if summary, err = readWhat(t, file, "free-session", root); err != nil || summary.Gave == 0 {
				t.Fatalf("a free record did not record the brief: %+v %v", summary, err)
			}
		})
	}
}

// A hooks.db overwritten with junk used to keep MEX silently off until it
// was deleted by hand. The next session sets it aside, keeps it, and works.
func TestSessionStartReplacesADamagedHookDatabase(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			writeNotes(t, h, 2)
			file := filepath.Join(h.recordDirectory(), "hooks.db")
			junk := strings.Repeat("junk, not a database. ", 8)
			write(t, file, junk)
			payload, _ := json.Marshal(map[string]any{"session_id": "after-damage", "hook_event_name": "SessionStart", "source": "startup", "cwd": root})
			code, out := run(t, []string{agent, "SessionStart"}, strings.NewReader(string(payload)), env)
			if code != 0 || !strings.Contains(out, "mx_note01") {
				t.Fatal(code, out)
			}
			summary, err := readWhat(t, file, "after-damage", root)
			if err != nil || summary.Gave == 0 {
				t.Fatalf("the fresh record did not take the brief: %+v %v", summary, err)
			}
			kept, _ := filepath.Glob(file + localrecord.DamagedSuffix + "*")
			if len(kept) != 1 {
				t.Fatal("the damaged file was not kept", kept)
			}
			if data, _ := os.ReadFile(kept[0]); string(data) != junk {
				t.Fatal("the kept file is not the damaged one")
			}
		})
	}
}

func TestBriefPreviewDoesNotCreateTheMexHome(t *testing.T) {
	root := repo(t, t.TempDir())
	data, _ := json.Marshal(map[string]string{"checkout": root, "mex_home": filepath.Join(root, "absent"), "project_id": projectID, "agent": "codex"})
	code, out := run(t, []string{"--brief-run"}, strings.NewReader(string(data)), noEnv)
	if code != 0 || !strings.Contains(out, `"ok":true`) || !strings.Contains(out, "Priority:") {
		t.Fatal(code, out)
	}
	if _, err := os.Stat(filepath.Join(root, "absent")); !os.IsNotExist(err) {
		t.Fatal("preview created storage")
	}
}

func TestSessionStartChoosesByWorkingSetAndAsksForAFreshOne(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	prepareStore(t, h)
	rule := func(id, scope, line string) {
		write(t, filepath.Join(root, ".mex/learned/"+id+".md"), "---\nmex:\n  id: "+id+"\n  kind: rule\n  scope: ['"+scope+"']\n  source: {type: docs, ref: README.md}\n  evidence: docs\n  one_line: "+line+"\n  checks: []\n  status: active\n  created: 2026-11-15\n---\n"+line+"\n")
	}
	write(t, filepath.Join(root, "src/pay.ts"), "export {}")
	rule("mx_seedrl", "src/pay.ts", "Retry payments twice.")
	rule("mx_glob01", "**", "Global one.")
	rule("mx_glob02", "**", "Global two.")
	rule("mx_glob03", "**", "Global three.")
	directory := h.recordDirectory()
	cache, err := workset.Path(directory, projectID, root)
	if err != nil {
		t.Fatal(err)
	}
	set := func(made time.Time) {
		body, _ := json.Marshal(workset.Set{Version: 1, Made: made.UTC().Format(time.RFC3339Nano), Seeds: []string{"src/pay.ts"}})
		write(t, cache, string(body))
	}
	set(time.Now())
	choice := "on"
	start := func(session string) string {
		payload, _ := json.Marshal(map[string]any{"session_id": session, "hook_event_name": "SessionStart", "source": "startup", "cwd": root})
		forced := func(k string) string {
			if k == "MEX_DELIVERY_SURFACES" {
				return `{"start-brief-working-set":"` + choice + `"}`
			}
			return env(k)
		}
		code, out := run(t, []string{"claude-code", "SessionStart"}, strings.NewReader(string(payload)), forced)
		if code != 0 {
			t.Fatal(code)
		}
		return out
	}
	out := start("ws-1")
	if !strings.Contains(out, "Retry payments twice.") || !strings.Contains(out, "Global one.") || strings.Contains(out, "Global three.") {
		t.Fatal(out)
	}
	db, err := sql.Open("sqlite", filepath.Join(directory, "hooks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var action, surface string
	if err = db.QueryRow(`SELECT action,surface FROM deliveries WHERE entry_id='mx_glob03'`).Scan(&action, &surface); err != nil || action != "shadow" || surface != "start-brief" {
		t.Fatal("the folder pick was not kept for comparison", action, surface, err)
	}
	// The other arm sends the folder choice and keeps the working-set one.
	choice = "shadow"
	if out := start("ws-folder"); !strings.Contains(out, "Global three.") || strings.Contains(out, "Retry payments twice.") {
		t.Fatal(out)
	}
	if err = db.QueryRow(`SELECT action,surface FROM deliveries WHERE entry_id='mx_seedrl' AND session_id='ws-folder'`).Scan(&action, &surface); err != nil || action != "shadow" || surface != "start-brief-working-set" {
		t.Fatal("the working-set pick was not kept for comparison", action, surface, err)
	}
	choice = "trial"
	if _, err = os.Stat(workset.PendingMarker(directory)); !os.IsNotExist(err) {
		t.Fatal("a fresh working set asked for a refresh")
	}
	set(time.Now().Add(-time.Hour))
	start("ws-2")
	if _, err = os.Stat(workset.PendingMarker(directory)); err != nil {
		t.Fatal("an old working set didn't ask for a refresh")
	}
}

func TestSessionStartRetractsGeneratedCommandsEvenWhenLedgerIsUnavailable(t *testing.T) {
	for _, tc := range []struct{ agent, ruleFile string }{
		{"claude-code", ".claude/rules/mex-local.md"},
		{"codex", "AGENTS.md"},
	} {
		t.Run(tc.agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			const id = "mx_setup0123456789abcdef01234567"
			const old = "Tests: npm run obsolete."
			const note = `---
mex:
  id: ` + id + `
  kind: recipe
  scope: ["**"]
  source: {type: config, ref: package.json}
  evidence: docs
  one_line: "Tests: npm run obsolete."
  checks:
    - kind: command
      role: complete
      target: {file: package.json, pointer: /scripts/obsolete, run: npm run obsolete}
      saw: {exists: true}
      files: {}
  status: active
  created: 2026-11-15
---
` + old + "\n"
			write(t, filepath.Join(h.mex, "projects", projectID, "notes", id+".md"), note)
			const rules = "<!-- mex:generated -->\n- " + old + " <!-- mex:" + id + " -->\n"
			write(t, filepath.Join(root, tc.ruleFile), rules)
			manifest, _ := json.Marshal(map[string]any{"version": 1, "files": map[string]string{
				tc.ruleFile: fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(rules))),
			}})
			write(t, filepath.Join(h.mex, "projects", projectID, "native-local.json"), string(manifest))
			write(t, filepath.Join(root, "package.json"), `{"scripts":{"test:ci":"vitest"}}`)
			write(t, filepath.Join(h.recordDirectory(), "hooks.db"), "unreadable database")
			payload, _ := json.Marshal(map[string]any{"session_id": "stale-rules", "hook_event_name": "SessionStart", "source": "startup", "cwd": root})
			code, out := run(t, []string{tc.agent, "SessionStart"}, strings.NewReader(string(payload)), env)
			// The old line comes back only quoted inside its correction.
			if code != 0 || !strings.Contains(out, `- \"`+old+`\": `+"`package.json` has no `obsolete` script now") || strings.Count(out, old) != 1 {
				t.Fatalf("stale rule left unretracted: %d %s", code, out)
			}
			pending, err := os.ReadDir(filepath.Join(h.recordDirectory(), "native-pending"))
			if err != nil || len(pending) != 1 {
				t.Fatalf("no recorded rebuild request: %v %v", pending, err)
			}
		})
	}
}
