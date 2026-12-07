package hook

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/record/place"
)

func TestCompactionChecksRecordedClaudeHooks(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	prepareStore(t, h)
	const session = "compaction-check"
	send := func(name string, payload map[string]any) string {
		t.Helper()
		payload["hook_event_name"], payload["session_id"], payload["cwd"] = name, session, root
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		code, out := run(t, []string{"claude-code", name}, bytes.NewReader(raw), env)
		if code != 0 {
			t.Fatalf("%s: %d, %s", name, code, out)
		}
		return out
	}
	send("SessionStart", map[string]any{"source": "startup"})
	send("UserPromptSubmit", map[string]any{"prompt": "Keep LegacyWidget compatible with schema version 42."})
	send("UserPromptSubmit", map[string]any{"prompt": "<private>Don't repeat this private sentence.</private>"})
	send("UserPromptSubmit", map[string]any{"prompt": "Finish the registry migration."})
	send("PostToolUseFailure", map[string]any{"tool_name": "Bash", "tool_input": map[string]any{"command": "npm run ABI-check"}, "error": "Exit code 1\nprivate tool output"})
	file := filepath.Join(root, "src", "uncovered.ts")
	write(t, file, "const changed = true")
	send("PostToolBatch", map[string]any{"tool_calls": []any{map[string]any{
		"tool_name": "Edit", "tool_input": map[string]any{"file_path": file}, "tool_response": "File edited",
	}}})
	fixture := func(name string) map[string]any {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join("..", "adapter", "claude", "testdata", "payloads", "2.1.323", name+".json"))
		if err != nil {
			t.Fatal(err)
		}
		var body map[string]any
		if err := json.Unmarshal(raw, &body); err != nil {
			t.Fatal(err)
		}
		delete(body, "transcript_path")
		return body
	}
	post := fixture("PostCompact-auto")
	post["compact_summary"] = "Finish the registry migration."
	assertEmptyReply(t, 0, send("PostCompact", post))
	restart := fixture("SessionStart-compact")
	out := send("SessionStart", restart)
	for _, expected := range []string{"additionalContext", "Keep LegacyWidget compatible", "npm run ABI-check", "src/uncovered.ts"} {
		if !strings.Contains(out, expected) {
			t.Fatalf("recovery lacks %q: %s", expected, out)
		}
	}
	for _, excluded := range []string{"private sentence", "private tool output", "Finish the registry migration"} {
		if strings.Contains(out, excluded) {
			t.Fatalf("recovery repeats or exposes %q: %s", excluded, out)
		}
	}
	assertEmptyReply(t, 0, send("SessionStart", restart))
	db, err := sql.Open("sqlite", filepath.Join(h.mex, "hooks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var count int
	var detail string
	err = db.QueryRow(`SELECT count(*),max(detail) FROM deliveries
		WHERE session_id=? AND moment='compaction-check' AND action='control' AND tokens=0`, session).Scan(&count, &detail)
	if err != nil || count != 1 || detail != `{"kept":1,"checked":4,"estimated":true}` {
		t.Fatalf("compaction estimate count=%d detail=%q err=%v", count, detail, err)
	}
	scopes, err := os.ReadDir(filepath.Join(h.mex, "compaction-pending"))
	if err != nil || len(scopes) != 0 {
		t.Fatalf("recovered text retained: %v, %v", scopes, err)
	}
}

func TestCompactionRecoversPrunedLastRequest(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	write(t, filepath.Join(root, ".git", "HEAD"), "ref: refs/heads/main\n")
	register(t, h, root, projectID, "on", "")
	prepareStore(t, h)
	const session = "pruned"
	startSession(t, env, root, session, "startup")
	run(t, []string{"claude-code", "UserPromptSubmit"}, promptPayload(session, root, "Finish the registry migration."), env)
	rows := journalOf(t, h, session)
	if len(rows) != 1 {
		t.Fatalf("expected one capture row, got %d", len(rows))
	}
	// Retention removed the request row; recovery still has it.
	db, err := sql.Open("sqlite", hooksLocation(h, h.recordDirectory()).Hooks)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`DELETE FROM journal WHERE id <= ?`, rows[0].ID)
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(map[string]any{"session_id": session, "cwd": root, "hook_event_name": "PostCompact",
		"compact_summary": "The schema was reviewed."})
	code, out := run(t, []string{"claude-code", "PostCompact"}, bytes.NewReader(payload), env)
	assertEmptyReply(t, code, out)
	out = startSession(t, env, root, session, "compact")
	if !strings.Contains(out, "Finish the registry migration.") {
		t.Fatalf("missing last request after journal pruning: %s", out)
	}
}

const compactAsk = "Keep the public parser stable."

func compactHome(t *testing.T) (home, Env, string) {
	t.Helper()
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	write(t, filepath.Join(root, ".git", "HEAD"), "ref: refs/heads/main\n")
	register(t, h, root, projectID, "on", "")
	prepareStore(t, h)
	return h, env, root
}

func beginCompact(t *testing.T, env Env, agent, root, session string) {
	t.Helper()
	body := map[string]any{"session_id": session, "cwd": root, "hook_event_name": "SessionStart", "source": "startup"}
	if agent == "codex" {
		body["turn_id"] = "t1"
	}
	raw, _ := json.Marshal(body)
	code, out := run(t, []string{agent, "SessionStart"}, bytes.NewReader(raw), env)
	if code != 0 {
		t.Fatalf("startup: %d %s", code, out)
	}
	carryPrompt(t, env, agent, root, session, compactAsk)
}

func compactOut(t *testing.T, env Env, agent, root, session string) string {
	t.Helper()
	post := map[string]any{
		"session_id": session, "cwd": root, "hook_event_name": "PostCompact",
		"compact_summary": "The notes were reorganized.",
	}
	if agent == "codex" {
		post["turn_id"] = "t1"
	}
	raw, _ := json.Marshal(post)
	code, out := run(t, []string{agent, "PostCompact"}, bytes.NewReader(raw), env)
	if code != 0 {
		t.Fatalf("post compact: %d %s", code, out)
	}
	start := map[string]any{"session_id": session, "cwd": root, "hook_event_name": "SessionStart", "source": "compact"}
	if agent == "codex" {
		start["turn_id"] = "t1"
	}
	raw, _ = json.Marshal(start)
	code, out = run(t, []string{agent, "SessionStart"}, bytes.NewReader(raw), env)
	if code != 0 {
		t.Fatalf("compact start: %d %s", code, out)
	}
	return out
}

func commandStored(t *testing.T, h home, session, text string, exit int) bool {
	t.Helper()
	for _, row := range journalOf(t, h, session) {
		if row.Kind == "command" && row.Text == text && row.ExitCode != nil && *row.ExitCode == exit {
			return true
		}
	}
	return false
}

func requireCommand(t *testing.T, h home, session, text string, exit int) {
	t.Helper()
	if !commandStored(t, h, session, text, exit) {
		t.Fatalf("journal is missing %q exit %d: %+v", text, exit, journalOf(t, h, session))
	}
}

func continuityFile(t *testing.T, h home, root string) (capture.Continuity, string) {
	t.Helper()
	real, err := place.RealPath(root)
	if err != nil {
		t.Fatal(err)
	}
	dir := h.recordDirectory()
	for _, checkout := range []string{real, root} {
		if snap, ok := capture.ReadContinuity(dir, checkout, "main"); ok {
			return snap, capture.ContinuityPath(dir, checkout, "main")
		}
	}
	t.Fatal("missing continuity snapshot")
	return capture.Continuity{}, ""
}

func writeSnap(t *testing.T, path string, snap capture.Continuity) {
	t.Helper()
	raw, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func dropCommand(t *testing.T, h home, session, command string) {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(h.recordDirectory(), "hooks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	res, err := db.Exec(`DELETE FROM journal WHERE session_id=? AND kind='command' AND text=?`, session, command)
	if err != nil {
		t.Fatal(err)
	}
	n, err := res.RowsAffected()
	if err != nil || n != 1 {
		t.Fatalf("deleted %d rows of %q: %v", n, command, err)
	}
}

func wantText(t *testing.T, out string, parts ...string) {
	t.Helper()
	for _, p := range parts {
		if !strings.Contains(out, p) {
			t.Fatalf("missing %q in %s", p, out)
		}
	}
}

func banText(t *testing.T, out string, parts ...string) {
	t.Helper()
	for _, p := range parts {
		if strings.Contains(out, p) {
			t.Fatalf("unexpected %q in %s", p, out)
		}
	}
}

func TestCompactionDropsAnExplorationFailure(t *testing.T) {
	for _, agent := range []string{"claude-code"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := compactHome(t)
			beginCompact(t, env, agent, root, "s")
			carryShell(t, env, agent, root, "s", "cat CONTRIBUTING.md", 1)
			requireCommand(t, h, "s", "cat CONTRIBUTING.md", 1)
			out := compactOut(t, env, agent, root, "s")
			wantText(t, out, compactAsk)
			banText(t, out, "Last failing command", "CONTRIBUTING", "passed")
		})
	}
}

func TestCompactionDropsAFailureClearedByTheSameKind(t *testing.T) {
	for _, agent := range []string{"claude-code"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := compactHome(t)
			beginCompact(t, env, agent, root, "s")
			carryShell(t, env, agent, root, "s", "npm test", 1)
			carryShell(t, env, agent, root, "s", "npm run test", 0)
			requireCommand(t, h, "s", "npm test", 1)
			requireCommand(t, h, "s", "npm run test", 0)
			out := compactOut(t, env, agent, root, "s")
			wantText(t, out, compactAsk)
			banText(t, out, "Last failing command", "npm test", "npm run test", "passed")
		})
	}
}

func TestCompactionKeepsATestFailureWhenGitStatusPasses(t *testing.T) {
	for _, agent := range []string{"claude-code"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := compactHome(t)
			beginCompact(t, env, agent, root, "s")
			carryShell(t, env, agent, root, "s", "npm test", 1)
			carryShell(t, env, agent, root, "s", "git status", 0)
			// A later read is the newest failure. It must not take the place of the test.
			carryShell(t, env, agent, root, "s", "cat CONTRIBUTING.md", 1)
			requireCommand(t, h, "s", "npm test", 1)
			requireCommand(t, h, "s", "git status", 0)
			requireCommand(t, h, "s", "cat CONTRIBUTING.md", 1)
			out := compactOut(t, env, agent, root, "s")
			wantText(t, out, compactAsk, "Last failing command", "npm test")
			banText(t, out, "CONTRIBUTING", "git status", "passed")
		})
	}
}

func TestCompactionDropsAnUnnamedChain(t *testing.T) {
	const command = "git status && cat package.json"
	for _, agent := range []string{"claude-code"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := compactHome(t)
			beginCompact(t, env, agent, root, "s")
			carryShell(t, env, agent, root, "s", command, 1)
			requireCommand(t, h, "s", command, 1)
			out := compactOut(t, env, agent, root, "s")
			wantText(t, out, compactAsk)
			banText(t, out, "Last failing command", "package.json", "passed")
		})
	}
}

func TestCompactionFallbackDropsAStoredExplorationFailure(t *testing.T) {
	for _, agent := range []string{"claude-code"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := compactHome(t)
			beginCompact(t, env, agent, root, "s")
			snap, path := continuityFile(t, h, root)
			snap.LastFailure = &capture.Failure{Command: "cat CONTRIBUTING.md", Exit: 1}
			snap.FailureAt = time.Now().UTC().Format(time.RFC3339Nano)
			writeSnap(t, path, snap)
			if commandStored(t, h, "s", "cat CONTRIBUTING.md", 1) {
				t.Fatal("the exploration command was in the journal, so this does not test the fallback")
			}
			out := compactOut(t, env, agent, root, "s")
			wantText(t, out, compactAsk)
			banText(t, out, "Last failing command", "CONTRIBUTING", "passed")
		})
	}
}

func TestCompactionFallbackDropsAFailureClearedByTheSameKind(t *testing.T) {
	for _, agent := range []string{"claude-code"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := compactHome(t)
			beginCompact(t, env, agent, root, "s")
			carryShell(t, env, agent, root, "s", "npm test", 1)
			snap, path := continuityFile(t, h, root)
			if snap.LastFailure == nil || snap.LastFailure.Command != "npm test" {
				t.Fatalf("snapshot did not store the test: %+v", snap.LastFailure)
			}
			saved, savedAt := *snap.LastFailure, snap.FailureAt
			carryShell(t, env, agent, root, "s", "npm run test", 0)
			requireCommand(t, h, "s", "npm run test", 0)
			dropCommand(t, h, "s", "npm test")
			if commandStored(t, h, "s", "npm test", 1) {
				t.Fatal("the failed command is still in the journal, so this does not test the fallback")
			}
			snap, path = continuityFile(t, h, root)
			snap.LastFailure = &saved
			snap.FailureAt = savedAt
			writeSnap(t, path, snap)
			out := compactOut(t, env, agent, root, "s")
			wantText(t, out, compactAsk)
			banText(t, out, "Last failing command", "npm test", "npm run test", "passed")
		})
	}
}

func TestCompactionFallbackKeepsATestFailure(t *testing.T) {
	for _, agent := range []string{"claude-code"} {
		t.Run(agent, func(t *testing.T) {
			h, env, root := compactHome(t)
			beginCompact(t, env, agent, root, "s")
			carryShell(t, env, agent, root, "s", "git status", 0)
			carryShell(t, env, agent, root, "s", "cat CONTRIBUTING.md", 1)
			requireCommand(t, h, "s", "git status", 0)
			requireCommand(t, h, "s", "cat CONTRIBUTING.md", 1)
			snap, path := continuityFile(t, h, root)
			snap.LastFailure = &capture.Failure{Command: "npm test", Exit: 1}
			snap.FailureAt = time.Now().UTC().Format(time.RFC3339Nano)
			writeSnap(t, path, snap)
			out := compactOut(t, env, agent, root, "s")
			wantText(t, out, compactAsk, "Last failing command", "npm test")
			banText(t, out, "CONTRIBUTING", "git status", "passed")
		})
	}
}

// Codex sends no summary. A payload that includes one must still stage
// nothing, and the compact session start must not add a recovery block.
// The same journal names npm test for Claude Code.
func TestCodexPostCompactStagesNothing(t *testing.T) {
	h, env, root := compactHome(t)
	const session = "s"
	beginCompact(t, env, "codex", root, session)
	carryShell(t, env, "codex", root, session, "npm test", 1)
	carryShell(t, env, "codex", root, session, "git status", 0)
	carryShell(t, env, "codex", root, session, "cat CONTRIBUTING.md", 1)
	requireCommand(t, h, session, "npm test", 1)
	requireCommand(t, h, session, "git status", 0)
	requireCommand(t, h, session, "cat CONTRIBUTING.md", 1)

	post := map[string]any{
		"session_id": session, "cwd": root, "hook_event_name": "PostCompact",
		"turn_id": "t1", "compact_summary": "The notes were reorganized.",
	}
	raw, _ := json.Marshal(post)
	code, out := run(t, []string{"codex", "PostCompact"}, bytes.NewReader(raw), env)
	if code != 0 {
		t.Fatalf("post compact: %d %s", code, out)
	}
	banText(t, out, "Last failing command", "npm test", compactAsk, "The compaction summary may have missed")
	pending := filepath.Join(h.recordDirectory(), "compaction-pending")
	if _, err := os.Stat(pending); !os.IsNotExist(err) {
		t.Fatalf("post compact staged a recovery file: %v", err)
	}
	db, err := sql.Open("sqlite", filepath.Join(h.recordDirectory(), "hooks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var n int
	if err := db.QueryRow(`SELECT count(*) FROM deliveries WHERE session_id=? AND moment='compaction-check'`, session).Scan(&n); err != nil || n != 0 {
		t.Fatalf("compaction was scored: %d %v", n, err)
	}

	start := map[string]any{
		"session_id": session, "cwd": root, "hook_event_name": "SessionStart",
		"source": "compact", "turn_id": "t1",
	}
	raw, _ = json.Marshal(start)
	code, out = run(t, []string{"codex", "SessionStart"}, bytes.NewReader(raw), env)
	if code != 0 {
		t.Fatalf("compact start: %d %s", code, out)
	}
	banText(t, out, "Last failing command", "Last user request", "npm test", compactAsk, "The compaction summary may have missed", "passed")
}
