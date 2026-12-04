package delivery

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record/place"
)

func (f *fixture) start(source string) string {
	f.t.Helper()
	ev := f.event(contract.SessionStart)
	ev.Source = source
	return f.send(ev)
}

func sqlOpen(f *fixture) (*sql.DB, error) {
	return sql.Open("sqlite", filepath.Join(f.dir, "hooks.db"))
}

func TestRecoveryAfterCompaction(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		for _, order := range []string{"start-first", "post-first"} {
			t.Run(agent+"/"+order, func(t *testing.T) {
				f := newFixture(t)
				f.agent = agent
				f.entry(spec{id: "mx_editpf", kind: "pitfall", scope: "src/edited.ts", oneLine: "Edited file pitfall.", text: "Edited file pitfall, full text with its long reason."})
				f.entry(spec{id: "mx_readpf", kind: "pitfall", scope: "src/read.ts", oneLine: "Read-only file pitfall."})
				f.entry(spec{id: "mx_brokpf", kind: "pitfall", scope: "src/edited.ts", oneLine: "Will break."})
				kind := contract.PostToolBatch
				if agent == "codex" {
					kind = contract.PostTool
				}
				f.start("startup")
				edited := f.file("src/edited.ts", "e")
				for _, tool := range []contract.Tool{read(edited, "e"), read(f.file("src/read.ts", "r"), "r"), edit(edited, "e2")} {
					f.send(f.event(kind, tool))
				}
				f.verdict("mx_brokpf", broken)
				if order == "post-first" && agent == "claude-code" {
					mustBeEmpty(t, f.send(f.event(contract.PostCompact)))
				}
				ctx := f.start("compact")
				mustHave(t, ctx, "MEX notes for the files you were editing:", "Edited file pitfall. (mx_editpf)", "mx_readpf")
				if strings.Contains(ctx, "long reason") || strings.Contains(ctx, "Will break") || strings.Contains(ctx, "Read-only file pitfall") {
					t.Fatalf("recovery carries more than one-liners of edited files: %s", ctx)
				}
				if toks := len(ctx) / 4; toks > 400 {
					t.Fatalf("recovery over budget: %d", toks)
				}
				if order == "start-first" && agent == "claude-code" {
					mustBeEmpty(t, f.send(f.event(contract.PostCompact)))
				}
				// The recovered entry is present in the new epoch; the other
				// comes back at its next moment.
				mustBeEmpty(t, f.send(f.event(kind, read(edited, "e"))))
				mustHave(t, f.send(f.event(kind, read(f.file("src/read.ts", "r"), "r"))), "Read-only file pitfall.")
			})
		}
	}
}

func TestSecondCompactionRecoversAgain(t *testing.T) {
	f := newFixture(t)
	f.entry(spec{id: "mx_editpf", kind: "pitfall", scope: "src/e.ts", oneLine: "Edited file pitfall."})
	f.start("startup")
	p := f.file("src/e.ts", "e")
	f.send(f.event(contract.PostToolBatch, read(p, "e"), edit(p, "x")))
	// Each compaction on Claude Code: PostCompact, then SessionStart compact.
	f.send(f.event(contract.PostCompact))
	mustHave(t, f.start("compact"), "Edited file pitfall.")
	// No edit in the next epoch: the next compaction recovers nothing.
	f.send(f.event(contract.PostCompact))
	mustBeEmpty(t, f.start("compact"))
	// A recovered entry whose file is edited again is recovered again.
	f.send(f.event(contract.PostToolBatch, read(p, "e")))
	f.send(f.event(contract.PostCompact))
	f.start("compact")
	f.send(f.event(contract.PostToolBatch, read(p, "e"), edit(p, "y")))
	f.send(f.event(contract.PostCompact))
	mustHave(t, f.start("compact"), "Edited file pitfall.")
}

func TestResumeCorrections(t *testing.T) {
	f := newFixture(t)
	f.entry(spec{id: "mx_stable", kind: "pitfall", scope: "**", oneLine: "Stable."})
	f.entry(spec{id: "mx_change", kind: "pitfall", scope: "**", oneLine: "Old wording."})
	f.entry(spec{id: "mx_breaks", kind: "pitfall", scope: "**", oneLine: "Breaks later."})
	f.entry(spec{id: "mx_delete", kind: "pitfall", scope: "**", oneLine: "Deleted later."})
	f.start("startup")
	mustHave(t, f.send(f.event(contract.PostToolBatch, read(f.file("a.ts", "a"), "a"))), "Stable.", "Old wording.", "Breaks later.", "Deleted later.")
	mustBeEmpty(t, f.start("resume"))
	f.entry(spec{id: "mx_change", kind: "pitfall", scope: "**", oneLine: "New wording."})
	f.verdict("mx_breaks", broken)
	os.Remove(filepath.Join(filepath.FromSlash(f.root), ".mex", "learned", "mx_delete.md"))
	ctx := f.start("resume")
	mustHave(t, ctx, "Updated: [team, from a person] New wording. (mx_change)", "Correction: the MEX note mx_breaks", "Correction: the MEX note mx_delete")
	if strings.Contains(ctx, "Stable") {
		t.Fatalf("unchanged entry resent on resume: %s", ctx)
	}
	mustBeEmpty(t, f.start("resume"))
}

// transcript writes a Claude Code-shaped JSONL transcript.
func transcript(t *testing.T, path string, lines []map[string]any) {
	t.Helper()
	var b strings.Builder
	for _, l := range lines {
		raw, _ := json.Marshal(l)
		b.Write(raw)
		b.WriteByte('\n')
	}
	if err := os.WriteFile(path, []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}
}

func blockOf(t *testing.T, f *fixture, id string) string {
	t.Helper()
	db, _ := sqlOpen(f)
	defer db.Close()
	var block string
	if err := db.QueryRow("SELECT block_id FROM deliveries WHERE entry_id=? AND action='given' ORDER BY rowid DESC LIMIT 1", id).Scan(&block); err != nil {
		t.Fatal(err)
	}
	return block
}

func TestRewindResendsOnlyWhenDropped(t *testing.T) {
	f := newFixture(t)
	f.entry(spec{id: "mx_pitfal", kind: "pitfall", scope: "**", oneLine: "Pitfall."})
	tr := filepath.Join(t.TempDir(), "session.jsonl")
	f.start("startup")
	ev := f.event(contract.PostToolBatch, read(f.file("a.ts", "a"), "a"))
	ev.Transcript = tr
	mustHave(t, f.send(ev), "Pitfall.")
	block := blockOf(t, f, "mx_pitfal")
	marker := "[mex " + block + "]\nPitfall."
	// On the active branch: no resend.
	transcript(t, tr, []map[string]any{
		{"uuid": "u1", "parentUuid": nil, "type": "user"},
		{"uuid": "u2", "parentUuid": "u1", "type": "attachment", "content": marker},
		{"uuid": "u3", "parentUuid": "u2", "type": "assistant"},
	})
	mustBeEmpty(t, f.send(ev))
	// A transcript that never mentions the block: doubt, no resend.
	tr2 := filepath.Join(t.TempDir(), "other.jsonl")
	transcript(t, tr2, []map[string]any{{"uuid": "u1", "parentUuid": nil}})
	ev2 := ev
	ev2.Transcript = tr2
	mustBeEmpty(t, f.send(ev2))
	// Rewind to u1 and continue: the block is now on an abandoned branch.
	w, _ := os.OpenFile(tr, os.O_APPEND|os.O_WRONLY, 0o600)
	fmt.Fprintln(w, `{"uuid":"u4","parentUuid":"u1","type":"user"}`)
	fmt.Fprintln(w, `{"uuid":"u5","parentUuid":"u4","type":"assistant"}`)
	fmt.Fprint(w, `{"uuid":"u6","parentUuid":"u5","type":"assist`) // a line still being written
	w.Close()
	later := time.Now().Add(time.Second)
	os.Chtimes(tr, later, later)
	mustHave(t, f.send(ev), "Pitfall.")
	// Given again; the new block isn't in the transcript yet: doubt.
	mustBeEmpty(t, f.send(ev))
	if got := f.rows("entry_id='mx_pitfal' AND action='given'"); len(got) != 2 {
		t.Fatal(got)
	}
}

func TestSubagentBrief(t *testing.T) {
	f := newFixture(t)
	f.entry(spec{id: "mx_pitfal", kind: "pitfall", scope: "**", oneLine: "Main pitfall.", text: "Main pitfall, with a long reason."})
	f.entry(spec{id: "mx_brokpf", kind: "pitfall", scope: "**", oneLine: "Broken later."})
	f.start("startup")
	f.send(f.event(contract.PostToolBatch, read(f.file("a.ts", "a"), "a")))
	f.verdict("mx_brokpf", broken)
	sub := f.event(contract.SubagentStart)
	sub.AgentID, sub.AgentType = "agent-1", "general-purpose"
	ctx := f.send(sub)
	mustHave(t, ctx, "MEX notes the main session has for this work:", "Main pitfall. (mx_pitfal)")
	if strings.Contains(ctx, "long reason") || strings.Contains(ctx, "Broken later") {
		t.Fatal(ctx)
	}
	// The subagent's own ledger has it: its read stays silent.
	f.agentID = "agent-1"
	mustBeEmpty(t, f.send(f.event(contract.PostToolBatch, read(f.file("a.ts", "a"), "a"))))
	// A read-only explorer gets moment items only.
	f.agentID = ""
	sub.AgentID, sub.AgentType = "agent-2", "Explore"
	mustBeEmpty(t, f.send(sub))
	f.agentID = "agent-2"
	mustHave(t, f.send(f.event(contract.PostToolBatch, read(f.file("a.ts", "a"), "a"))), "with a long reason")
	db, _ := sqlOpen(f)
	defer db.Close()
	var budget int
	db.QueryRow("SELECT budget FROM epochs WHERE agent_id='agent-2'").Scan(&budget)
	if budget != 600 {
		t.Fatal(budget)
	}
}

// "Where you left off" runs git several times; on a busy machine that took
// seconds and held the whole session start. Now what isn't ready in time
// waits, unshown, for the next new session.
func TestSlowCarryDoesNotHoldTheSessionStart(t *testing.T) {
	f := newFixture(t)
	var calls atomic.Int32
	gather, wait := gatherCarries, carryWait
	defer func() { gatherCarries, carryWait = gather, wait }()
	carryWait = 300 * time.Millisecond
	gatherCarries = func(contract.Event, Environment) []capture.Carry {
		if calls.Add(1) == 1 {
			time.Sleep(3 * time.Second)
		}
		text := "Where the person left off on main: the failing login test."
		return []capture.Carry{{EntryID: "mex:continuity", NoticeID: "continuity:fixture", Text: text, Tokens: 12}}
	}
	started := time.Now()
	if out := f.start("startup"); strings.Contains(out, "left off") {
		t.Fatalf("a late carry was sent: %s", out)
	}
	if took := time.Since(started); took > 2*time.Second {
		t.Fatalf("a slow carry held the session start for %s", took)
	}
	f.session = "s2"
	mustHave(t, f.start("startup"), "Where the person left off on main")
}

// The first session after a commit that removes the scripts three loaded
// lines name: the start names all three, each quoted with what holds now,
// and asks for the rule files to be rebuilt.
func TestSessionStartNamesEveryStaleRuleFileLine(t *testing.T) {
	f := newFixture(t)
	f.project, f.agent = "g-0123456789abcdef01234567", "codex"
	real, err := place.RealPath(f.root)
	if err != nil {
		t.Fatal(err)
	}
	f.root = real
	f.file("package.json", `{"scripts":{"test":"vitest","test:unit":"vitest --dir src","lint":"eslint ."}}`)
	key := func(script string) string {
		return fmt.Sprintf("    - kind: key\n      role: supporting\n      target: {file: package.json, pointer: \"/scripts/%s\"}\n      saw: {value: %q}\n      files: {}\n", script, map[string]string{"test": "vitest", "test:unit": "vitest --dir src"}[script])
	}
	lines := map[string]spec{
		"mx_quick0001": {kind: "recipe", oneLine: "Run npm run test:unit before pushing; npm test needs Docker.", checks: []string{key("test:unit"), key("test")}},
		"mx_lint00001": {kind: "recipe", oneLine: "Lint with npm run lint.", checks: []string{commandCheck("npm run lint", "lint")}},
		"mx_full00001": {kind: "recipe", oneLine: "The full suite: npm run test.", checks: []string{commandCheck("npm run test", "test")}},
	}
	rules := "<!-- mex:generated -->\n"
	for _, id := range []string{"mx_full00001", "mx_lint00001", "mx_quick0001"} {
		s := lines[id]
		s.id, s.level, s.text = id, "personal", s.oneLine
		f.entry(s)
		rules += "- " + s.oneLine + " <!-- mex:" + id + " -->\n"
	}
	f.file("AGENTS.md", rules)
	manifest, _ := json.Marshal(map[string]any{"version": 1, "files": map[string]string{"AGENTS.md": fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(rules)))}})
	if err := os.WriteFile(filepath.Join(f.home, "projects", f.project, "native-local.json"), manifest, 0o600); err != nil {
		t.Fatal(err)
	}
	f.file("package.json", `{"scripts":{"test:ci":"vitest","test:quick":"vitest --dir src"}}`)
	ctx := f.start("startup")
	mustHave(t, ctx, "Correction: these lines in MEX's rule files no longer match the code.",
		"- \"Run npm run test:unit before pushing; npm test needs Docker.\": `package.json` has no `test:unit` or `test` scripts now",
		"- \"Lint with npm run lint.\": `package.json` has no `lint` script now",
		"- \"The full suite: npm run test.\": `package.json` has no `test` script now",
		"`test:ci`, `test:quick`")
	if strings.Contains(ctx, "set aside the notes") {
		t.Fatalf("the general line was used with every stale line named:\n%s", ctx)
	}
	if pending, err := os.ReadDir(filepath.Join(f.dir, NativePendingFolder)); err != nil || len(pending) != 1 {
		t.Fatalf("no rule-file rebuild asked for: %v %v", pending, err)
	}
}
