package hook

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/delivery"
	"github.com/mex-memory/mex/native/internal/contract"
	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

func personPayload(t *testing.T, event, session, root string, extra map[string]any) []byte {
	t.Helper()
	data := map[string]any{"hook_event_name": event, "source": "startup", "session_id": session, "cwd": root}
	for key, value := range extra {
		data[key] = value
	}
	encoded, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}

func personHook(t *testing.T, env Env, agent, event, session, root string, extra map[string]any) (string, string) {
	t.Helper()
	payload := personPayload(t, event, session, root, extra)
	code, out := run(t, []string{agent, event}, bytes.NewReader(payload), env)
	var value struct{ SystemMessage, Decision, Reason string }
	if code != 0 || json.Unmarshal([]byte(out), &value) != nil {
		t.Fatalf("invalid reply: %d %q", code, out)
	}
	field := "systemMessage"
	if event == "UserPromptSubmit" && value.Decision == "block" {
		// A consumed prompt never reaches the model; its reason is the person's confirmation.
		if value.SystemMessage != "" {
			t.Fatalf("consumed prompt carries a second line: %s", out)
		}
		field, value.SystemMessage = "reason", value.Reason
	}
	if line := value.SystemMessage; line != "" {
		if !strings.HasPrefix(line, "MEX · ") || !utf8.ValidString(line) || len(line) >= 120 ||
			strings.ContainsAny(line, "\r\n\u0085\u2028\u2029") || strings.Count(line, " · ") < 2 {
			t.Fatalf("invalid person line %q", line)
		}
		// Every line ends in a step that says where to type it.
		if step := line[strings.LastIndex(line, " · ")+len(" · "):]; !strings.HasPrefix(step, "type ") &&
			!(strings.HasPrefix(step, "run ") && strings.Contains(step, " in a terminal")) {
			t.Fatalf("person line ends in a bare step %q", line)
		}
		var fields map[string]json.RawMessage
		_ = json.Unmarshal([]byte(out), &fields)
		delete(fields, field)
		rest, _ := json.Marshal(fields)
		if strings.Contains(string(rest), line) {
			t.Fatalf("person line also in agent reply: %s", out)
		}
	}
	return value.SystemMessage, out
}

type shortPersonOutput struct{}

func (shortPersonOutput) Write(p []byte) (int, error) { return len(p) - 1, nil }

func TestPersonErrorsWaitForVisibleAndCompleteReply(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	noteHookError(h.mex, "claude-code", "Stop", errPanic, "private diagnosis", time.Now().Add(-time.Minute))
	if line, _ := personHook(t, env, "claude-code", "SessionStart", "first", root, nil); line != "" {
		t.Fatal(line)
	}
	const event = "UserPromptSubmit"
	payload := personPayload(t, event, "first", root, map[string]any{"prompt": "private prompt"})
	Run([]string{"claude-code", event}, bytes.NewReader(payload), shortPersonOutput{}, io.Discard, env)
	if got := loadHookErrors(hookErrorsPath(h.mex)).ShownAt; got != "" {
		t.Fatalf("marked on a short write: %s", got)
	}
	line, out := personHook(t, env, "claude-code", event, "first", root, map[string]any{"prompt": "private prompt"})
	if !strings.Contains(line, "1 hook error") || strings.Contains(out, "private diagnosis") || strings.Contains(out, "private prompt") {
		t.Fatal(out)
	}
	if got := loadHookErrors(hookErrorsPath(h.mex)).ShownAt; got == "" {
		t.Fatal("complete output had no receipt")
	}
	for _, session := range []string{"first", "again"} {
		personHook(t, env, "claude-code", "SessionStart", session, root, nil)
		if line, _ := personHook(t, env, "claude-code", event, session, root, nil); line != "" {
			t.Fatal(line)
		}
	}
}

func TestPersonEditAndCrossingAreRecordedWhenProofChecksAreOff(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			env, root, file := speedBumpRepo(t)
			h := homeFrom(env)
			real, err := place.RealPath(root)
			if err != nil {
				t.Fatal(err)
			}
			const session = "activity"
			edit := map[string]any{"tool_name": "Edit", "tool_input": map[string]any{
				"file_path": file, "old_string": "export {}", "new_string": "import m from 'moment'\nexport {}"}}
			if agent == "codex" {
				edit = map[string]any{"tool_name": "apply_patch", "tool_input": map[string]any{"command": "*** Begin Patch\n*** Update File: apps/api/dates.ts\n@@\n-export {}\n+import m from 'moment'\n+export {}\n*** End Patch"}}
			}
			line, out := personHook(t, env, agent, "PreToolUse", session, root, edit)
			if line != "" || !strings.Contains(out, "deny") {
				t.Fatal(out)
			}
			line, out = personHook(t, env, agent, "PreToolUse", session, root, edit)
			if line != "" || strings.Contains(out, "deny") {
				t.Fatal(out)
			}
			quiet := withEnv(env, map[string]string{"MEX_STOP_CHECKS": "0", "MEX_RAW": "1"})
			line, out = personHook(t, quiet, agent, "Stop", session, root, nil)
			if strings.Contains(out, "no longer maintained") {
				t.Fatal(out)
			}
			// The stop and its crossing are in one file: the crossing tells both.
			if line != `MEX · the agent went ahead against "Dates in the API: date-fns,…" in apps/api/dates.ts · type mex what to see more` {
				t.Fatal(out)
			}
			events, lines, err := localrecord.ReadSessionActivity(filepath.Join(h.mex, "hooks.db"), agent, session, real)
			if err != nil || len(events) != 2 || len(lines) != 2 {
				t.Fatalf("events=%v lines=%v err=%v", events, lines, err)
			}
			for _, e := range events {
				if e.Outcome != "deliberate" || e.RuleID != "mx_dates1" || len(e.Files) != 1 || e.CheckKind != "anti" ||
					strings.Contains(e.Title+e.Reason, "no longer maintained") {
					t.Fatalf("%+v", e)
				}
			}
			for _, l := range lines {
				if l.Moment != "stop" {
					t.Fatalf("%s: %+v", agent, l)
				}
			}
			if line, _ := personHook(t, quiet, agent, "Stop", session, root, nil); line != "" {
				t.Fatal(line)
			}
		})
	}
}

func TestPersonStopAsksForACommandAndRecordsWhetherItRan(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			seedStopProof(t, h, root, agent, "proof")
			line, out := personHook(t, env, agent, "Stop", "proof", root, nil)
			if !strings.Contains(line, stopProofCommand) || !strings.Contains(out, stopProofCommand) {
				t.Fatal(out)
			}
			loc := hooksLocation(h, h.mex)
			tool := "Bash"
			if agent == "codex" {
				tool = "command_execution"
			}
			if code, _, stderr := postShell(t, env, agent, tool, root, "proof", stopProofCommand, 1); code != 0 || stderr != "" {
				t.Fatalf("post-tool exit=%d stderr=%q", code, stderr)
			}
			if line, _ := personHook(t, env, agent, "Stop", "proof", root, map[string]any{"stop_hook_active": true}); line != "" {
				t.Fatal(line)
			}
			events, _, err := localrecord.ReadSessionActivity(loc.Hooks, agent, "proof", root)
			if err != nil || len(events) != 2 || events[0].Kind != "followup_asked" || events[1].Kind != "stop_send_back" {
				t.Fatalf("%+v %v", events, err)
			}
			for _, e := range events {
				if e.Outcome != "followed" || e.CheckKind != "command" || len(e.Proof) != 1 || e.Proof[0] != stopProofCommand {
					t.Fatalf("%+v", e)
				}
			}
		})
	}
}

// The person decides, through the agent. Sent back once, the agent declines
// (the person asked it not to run anything) and stops again: that Stop is
// silent, and the record and `mex what` say skipped, not missed.
func TestPersonStopRecordsADeclinedChoreAsSkipped(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			hooks := seedStopProof(t, h, root, agent, "declined")
			line, out := personHook(t, env, agent, "Stop", "declined", root, nil)
			if !strings.Contains(line, stopProofCommand) || !strings.Contains(out, "sending you back once") ||
				!strings.Contains(out, "unless the person asked you not to") || !strings.Contains(out, "what you skipped and why") {
				t.Fatal(out)
			}
			line, out = personHook(t, env, agent, "Stop", "declined", root, map[string]any{"stop_hook_active": true})
			if line != "" || strings.Contains(out, "sending you back") {
				t.Fatalf("the continuing Stop was not silent: %q %s", line, out)
			}
			events, _, err := localrecord.ReadSessionActivity(hooksLocation(h, h.mex).Hooks, agent, "declined", root)
			if err != nil || len(events) != 2 {
				t.Fatalf("%+v %v", events, err)
			}
			for _, e := range events {
				// The record keeps schema 17's word; readers say skipped.
				if e.Outcome != "missed" {
					t.Fatalf("%+v", e)
				}
			}
			rows := strings.Join(typedWhat(t, env, root, agent, "declined"), "\n")
			if !strings.Contains(rows, "run "+stopProofCommand+" (skipped)") || strings.Contains(rows, "not done") {
				t.Fatal(rows)
			}
			// A later turn with another edit there is not sent back again.
			appendStopEdit(t, hooks, localrecord.Session{SessionID: "declined", Agent: agent, ProjectID: projectID, Checkout: root}, "packages/api/src/other.ts")
			if line, out := personHook(t, env, agent, "Stop", "declined", root, nil); line != "" || strings.Contains(out, "sending you back") {
				t.Fatalf("sent back twice: %q %s", line, out)
			}
		})
	}
}

func TestPersonPromptedRepliesUseOnlyThePersonChannel(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			prepareStore(t, h)
			for _, prompt := range []string{"mex pause", "mex what", "mex resume", "mex what"} {
				line, out := personHook(t, env, agent, "UserPromptSubmit", "s", root, map[string]any{"prompt": prompt})
				if line == "" || !strings.Contains(out, `"decision":"block"`) || strings.Contains(out, `"systemMessage"`) ||
					strings.Contains(out, "additionalContext") || strings.Contains(out, "hookSpecificOutput") {
					t.Fatalf("%s: %s", prompt, out)
				}
			}
		})
	}
}

func TestPersonNoPreToolOpenWhenOutboxIsEmpty(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			const event = "PreToolUse"
			line, out := personHook(t, env, agent, event, "s", root, map[string]any{
				"tool_name": "Read", "tool_input": map[string]any{"file_path": filepath.Join(root, "a.ts")}})
			if line != "" || out != "{}\n" || exists(filepath.Join(h.mex, "hooks.db")) {
				t.Fatalf("quiet pretool: %s", out)
			}
		})
	}
}

func TestStopOutboxTakesTheChecksConnection(t *testing.T) {
	h, _ := fakeHome(t, true)
	db, err := localrecord.OpenHooksUnhurried(hooksLocation(h, h.mex))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	outbox := sessionOutbox{directory: h.mex, h: h, stopRecord: db}
	got, err := outbox.open()
	if err != nil || got != db || outbox.stopRecord != nil {
		if got != nil && got != db {
			_ = got.Close()
		}
		t.Fatalf("outbox did not take the open connection: %v", err)
	}
}

func TestPersonComposerKeepsUnicodeOnOneRowAndTheNextStep(t *testing.T) {
	line := personLine("rule\nname\rwith\u2028unexpected\u2029breaks\u202e\x00 "+strings.Repeat("界", 60), "mex what")
	if !utf8.ValidString(line) || len(line) >= 120 || !strings.HasSuffix(line, " · type mex what to see more") ||
		strings.ContainsAny(line, "\r\n\u2028\u2029\u202e\x00") {
		t.Fatal(line)
	}
	repeated := personLine("MEX measured enough long sessions to suggest a compaction window", "mex compact")
	if strings.Contains(repeated, "MEX · MEX") || !strings.HasPrefix(repeated, "MEX · measured enough") {
		t.Fatal(repeated)
	}
}

func TestPersonSessionBudgetCarriesOnlyUnshownInformation(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	loc := hooksLocation(h, h.mex)
	if err = localrecord.PrepareHooks(loc); err != nil {
		t.Fatal(err)
	}
	first := sessionOutbox{ev: contract.Event{Agent: "claude-code", SessionID: "first", Checkout: root, ProjectID: projectID}, h: h, directory: h.mex, now: time.Now()}
	first.info("lower", "info", "Lower priority", "mex report", ledgerLinePriority, true, "")
	first.info("higher", "info", "Higher priority", "mex doctor", errorLinePriority, true, "")
	if err := os.MkdirAll(filepath.Join(h.mex, "person-outbox"), 0700); err != nil {
		t.Fatal(err)
	}
	hooks, err := localrecord.OpenHooks(loc)
	if err != nil {
		t.Fatal(err)
	}
	base := filepath.Join(h.mex, "person-outbox")
	if !first.save(hooks, filepath.Join(base, first.identity()), filepath.Join(base, "repo-"+place.ShortHash(root))) {
		t.Fatal("could not seed pending notices")
	}
	hooks.Close()
	if line, _ := personHook(t, env, "claude-code", "UserPromptSubmit", "first", root, nil); !strings.Contains(line, "Higher") {
		t.Fatal(line)
	}
	if line, _ := personHook(t, env, "claude-code", "Stop", "first", root, nil); line != "" {
		t.Fatal(line)
	}
	if line, _ := personHook(t, env, "claude-code", "UserPromptSubmit", "second", root, nil); !strings.Contains(line, "Lower") {
		t.Fatal(line)
	}
	if line, _ := personHook(t, env, "claude-code", "UserPromptSubmit", "third", root, nil); line != "" {
		t.Fatal(line)
	}
}

func seedPersonLine(t *testing.T, h home, root, session, key, text string, info bool) {
	t.Helper()
	outbox := sessionOutbox{ev: contract.Event{Agent: "claude-code", SessionID: session, Checkout: root, ProjectID: projectID}, h: h, directory: h.mex, now: time.Now()}
	if info {
		outbox.info(key, "info", text, "mex report", ledgerLinePriority, true, "")
	} else {
		outbox.lines = append(outbox.lines, localrecord.SessionLine{Key: key, Kind: "event", Text: text})
	}
	base := filepath.Join(h.mex, "person-outbox")
	if err := os.MkdirAll(base, 0700); err != nil {
		t.Fatal(err)
	}
	hooks, err := localrecord.OpenHooks(hooksLocation(h, h.mex))
	if err != nil {
		t.Fatal(err)
	}
	defer hooks.Close()
	if !outbox.save(hooks, filepath.Join(base, outbox.identity()), filepath.Join(base, "repo-"+place.ShortHash(root))) {
		t.Fatal("could not seed the outbox")
	}
}

func TestPersonEventCapAndTurnBudget(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	const session = "budget"
	prompt := func() string {
		line, _ := personHook(t, env, "claude-code", "UserPromptSubmit", session, root, map[string]any{"prompt": "continue"})
		return line
	}
	stop := func() string {
		line, _ := personHook(t, env, "claude-code", "Stop", session, root, nil)
		return line
	}
	if got := prompt(); got != "" {
		t.Fatal(got)
	}
	seedPersonLine(t, h, root, session, "event1", "First decision", false)
	if got := stop(); !strings.Contains(got, "First decision") {
		t.Fatal(got)
	}
	seedPersonLine(t, h, root, session, "event2", "Second decision", false)
	if got := stop(); got != "" {
		t.Fatalf("second line in the same turn: %q", got)
	}
	if got := prompt(); !strings.Contains(got, "Second decision") {
		t.Fatal(got)
	}
	seedPersonLine(t, h, root, session, "event3", "Third decision", false)
	if got := prompt(); !strings.Contains(got, "Third decision") {
		t.Fatal(got)
	}
	seedPersonLine(t, h, root, session, "event4", "Fourth decision", false)
	if got := prompt(); !strings.Contains(got, "More happened in this session") {
		t.Fatal(got)
	}
	seedPersonLine(t, h, root, session, "event5", "Fifth decision", false)
	if got := prompt(); got != "" {
		t.Fatalf("over cap: %q", got)
	}
	if got, _ := personHook(t, env, "claude-code", "UserPromptSubmit", session, root, map[string]any{"prompt": "mex what"}); got == "" {
		t.Fatal("explicit answer was capped")
	}
}

type personWriter func([]byte) (int, error)

func (w personWriter) Write(b []byte) (int, error) { return w(b) }

func TestPersonOutboxRecoversWhenDatabaseLocksAfterOutput(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	seedPersonLine(t, h, root, "s", "locked", "A queued notice", true)
	db, err := sql.Open("sqlite", filepath.Join(h.mex, "hooks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	prompt := "UserPromptSubmit"
	args := []string{"claude-code", prompt}
	payload := personPayload(t, prompt, "s", root, map[string]any{"prompt": "continue"})
	var line string
	writer := personWriter(func(b []byte) (int, error) {
		line = string(b)
		if _, err := db.Exec("BEGIN IMMEDIATE"); err != nil {
			t.Fatal(err)
		}
		return len(b), nil
	})
	if code := Run(args, bytes.NewReader(payload), writer, io.Discard, env); code != 0 || !strings.Contains(line, "A queued notice") {
		t.Fatalf("code=%d stdout=%s", code, line)
	}
	if _, err = db.Exec("ROLLBACK"); err != nil {
		t.Fatal(err)
	}
	if got, _ := personHook(t, env, "claude-code", prompt, "s", root, nil); got != "" {
		t.Fatalf("repeated after recovering receipt: %q", got)
	}
	_, lines, err := localrecord.ReadSessionActivity(filepath.Join(h.mex, "hooks.db"), "claude-code", "s", root)
	if err != nil || len(lines) != 1 || lines[0].ShownAt == "" {
		t.Fatalf("receipt=%v %v", lines, err)
	}
}

func TestPersonOutboxSerializesTwoSessions(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	seedPersonLine(t, h, root, "one", "shared", "One shared notice", true)
	prompt := "UserPromptSubmit"
	payload := personPayload(t, prompt, "one", root, map[string]any{"prompt": "continue"})
	entered, release, done := make(chan string, 1), make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		Run([]string{"claude-code", prompt}, bytes.NewReader(payload), personWriter(func(b []byte) (int, error) {
			entered <- string(b)
			<-release
			return len(b), nil
		}), io.Discard, env)
	}()
	out := <-entered
	got, _ := personHook(t, env, "claude-code", prompt, "two", root, nil)
	close(release)
	<-done
	if !strings.Contains(out, "One shared notice") || got != "" {
		t.Fatalf("one=%q two=%q", out, got)
	}
	if got, _ := personHook(t, env, "claude-code", prompt, "two", root, nil); got != "" {
		t.Fatalf("repeated after receipt: %q", got)
	}
}

func TestPersonCodexShowsAQueuedEditStopAtItsNextStop(t *testing.T) {
	env, root, _ := speedBumpRepo(t)
	edit := map[string]any{"tool_name": "apply_patch", "tool_input": map[string]any{"command": "*** Begin Patch\n*** Update File: apps/api/dates.ts\n@@\n-export {}\n+import m from 'moment'\n+export {}\n*** End Patch"}}
	const session = "observed"
	if line, out := personHook(t, env, "codex", "PreToolUse", session, root, edit); line != "" || !strings.Contains(out, "deny") {
		t.Fatal(out)
	}
	if line, out := personHook(t, env, "codex", "PostToolUse", session, root, map[string]any{
		"tool_name": "Bash", "tool_input": map[string]any{"command": "ls"}, "tool_response": "a"}); line != "" {
		t.Fatal(out)
	}
	if line, out := personHook(t, env, "codex", "Stop", session, root, nil); !strings.Contains(line, `stopped 1 edit in apps/api/dates.ts: "Dates in the API: date-fns, not moment.js" · type mex what to see more`) {
		t.Fatal(out)
	}
	if line, _ := personHook(t, env, "codex", "UserPromptSubmit", session, root, map[string]any{"prompt": "Continue"}); line != "" {
		t.Fatal(line)
	}
}

func TestPersonDisplayTableBySurface(t *testing.T) {
	all := []contract.Kind{contract.SessionStart, contract.Prompt, contract.PreTool, contract.PostTool, contract.Stop, contract.PreCompact, contract.SessionEnd}
	cases := []struct {
		agent, entrypoint string
		shown             []contract.Kind
	}{
		{"claude-code", "cli", []contract.Kind{contract.SessionStart, contract.Prompt, contract.Stop}},
		{"claude-code", "claude-desktop", []contract.Kind{contract.Prompt, contract.Stop}},
		{"claude-code", "claude-vscode", []contract.Kind{contract.Prompt, contract.Stop}},
		{"claude-code", "", []contract.Kind{contract.Prompt, contract.Stop}},
		{"claude-code", "sdk-ts", []contract.Kind{contract.Prompt, contract.Stop}},
		{"claude-code", "cli" + strings.Repeat("x", 4096), []contract.Kind{contract.Prompt, contract.Stop}},
		// Codex surfaces look alike from a hook; a Claude variable leaking into its env changes nothing.
		{"codex", "", []contract.Kind{contract.Prompt, contract.Stop}},
		{"codex", "cli", []contract.Kind{contract.Prompt, contract.Stop}},
		{"cursor", "cli", nil},
	}
	for _, c := range cases {
		surface := displaySurface(contract.Event{Agent: c.agent, Kind: contract.Prompt}, home{getenv: func(k string) string {
			if k == "CLAUDE_CODE_ENTRYPOINT" {
				return c.entrypoint
			}
			return ""
		}})
		for _, kind := range all {
			want := slices.Contains(c.shown, kind)
			if got := showsPersonLine(contract.Event{Agent: c.agent, Kind: kind}, surface); got != want {
				t.Errorf("%s %.20q %s: shown=%v, want %v", c.agent, c.entrypoint, kind, got, want)
			}
			if showsPersonLine(contract.Event{Agent: c.agent, Kind: kind, AgentID: "sub"}, surface) {
				t.Errorf("%s %.20q %s: subagent line shown", c.agent, c.entrypoint, kind)
			}
		}
	}
	// Every probed moment stays in the table; tool moments are only unused for queued lines.
	for _, surface := range []string{"cli", "claude-desktop", "claude-vscode"} {
		for _, kind := range []contract.Kind{contract.Prompt, contract.PreTool, contract.PostTool, contract.Stop} {
			if !slices.Contains(personDisplay["claude-code"][surface], kind) {
				t.Errorf("%s lost %s", surface, kind)
			}
		}
	}
}

// An errors line queued at a session start reaches the person at the first
// moment the surface shows, and is marked shown only then.
func TestPersonErrorsLineWaitsForTheFirstShownMomentOnEachSurface(t *testing.T) {
	cases := []struct {
		agent, entrypoint string
		atStart           bool
	}{
		{"claude-code", "cli", true},
		{"claude-code", "claude-desktop", false},
		{"claude-code", "claude-vscode", false},
		{"claude-code", "", false},
		{"codex", "", false},
	}
	for _, c := range cases {
		t.Run(c.agent+"-"+c.entrypoint, func(t *testing.T) {
			h, env := fakeHome(t, true)
			env = withEnv(env, map[string]string{"CLAUDE_CODE_ENTRYPOINT": c.entrypoint})
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			noteHookError(h.mex, c.agent, "Stop", errPanic, "private diagnosis", time.Now().Add(-time.Minute))
			shownAt := func() string { return loadHookErrors(hookErrorsPath(h.mex)).ShownAt }
			line, out := personHook(t, env, c.agent, "SessionStart", "s", root, nil)
			if c.atStart != strings.Contains(line, "1 hook error") || strings.Contains(out, "private diagnosis") {
				t.Fatalf("session start: %s", out)
			}
			if c.atStart != (shownAt() != "") {
				t.Fatalf("marked shown=%q at a session start the person sees=%v", shownAt(), c.atStart)
			}
			line, out = personHook(t, env, c.agent, "UserPromptSubmit", "s", root, map[string]any{"prompt": "private prompt"})
			if c.atStart == strings.Contains(line, "1 hook error") || shownAt() == "" || strings.Contains(out, "private prompt") {
				t.Fatalf("first prompt: %s shown=%q", out, shownAt())
			}
			if strings.Contains(out, "hook error") && !strings.Contains(out, `"systemMessage":"MEX · 1 hook error`) {
				t.Fatalf("line outside the person channel: %s", out)
			}
			_, lines, err := localrecord.ReadSessionActivity(filepath.Join(h.mex, "hooks.db"), c.agent, "s", root)
			want := string(contract.Prompt)
			if c.atStart {
				want = string(contract.SessionStart)
			}
			if err != nil || len(lines) != 1 || lines[0].Kind != "errors" || lines[0].Moment != want {
				t.Fatalf("lines=%+v err=%v", lines, err)
			}
			if line, _ := personHook(t, env, c.agent, "Stop", "s", root, nil); line != "" {
				t.Fatalf("repeated at stop: %q", line)
			}
		})
	}
}

// Tool moments never look at the outbox, even with a line waiting and a
// surface that would show it.
func TestPersonToolMomentsLeaveTheOutboxAlone(t *testing.T) {
	h, env := fakeHome(t, true)
	env = withEnv(env, map[string]string{"CLAUDE_CODE_ENTRYPOINT": "cli"})
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	seedPersonLine(t, h, root, "s", "waiting", "A queued notice", true)
	db := filepath.Join(h.mex, "hooks.db")
	aside := filepath.Join(h.mex, "aside.db")
	if err := os.Rename(db, aside); err != nil {
		t.Fatal(err)
	}
	for _, event := range []string{"PreToolUse", "PostToolUse"} {
		line, out := personHook(t, env, "claude-code", event, "s", root, map[string]any{
			"tool_name": "Read", "tool_input": map[string]any{"file_path": filepath.Join(root, "a.ts")}, "tool_response": "x"})
		if line != "" || exists(db) {
			t.Fatalf("%s opened the outbox: %s", event, out)
		}
	}
	if err := os.Rename(aside, db); err != nil {
		t.Fatal(err)
	}
	if line, _ := personHook(t, env, "claude-code", "UserPromptSubmit", "s", root, nil); !strings.Contains(line, "A queued notice") {
		t.Fatal(line)
	}
}

func TestPersonRoutesLedgerAndDeliveryNoticesByPriority(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	prepareStore(t, h)
	env = withEnv(env, map[string]string{"MEX_LEVERS": "on"})
	write(t, filepath.Join(h.mex, "ledger-off.shell-trim"), "1\n")
	db, err := sql.Open("sqlite", filepath.Join(h.mex, "hooks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(`INSERT INTO surface_gates(project_id,surface,state) VALUES (?,'search-span','off')`, projectID); err != nil {
		t.Fatal(err)
	}
	announced := func() int {
		t.Helper()
		var bit int
		if err := db.QueryRow("SELECT announced FROM surface_gates WHERE project_id=?", projectID).Scan(&bit); err != nil {
			t.Fatal(err)
		}
		return bit
	}
	if line, _ := personHook(t, env, "claude-code", "SessionStart", "one", root, nil); line != "" || announced() != 0 {
		t.Fatalf("hidden delivery notice: %q", line)
	}
	if line, _ := personHook(t, env, "claude-code", "UserPromptSubmit", "one", root, nil); !strings.Contains(line, "search-span turned off") || announced() != 1 {
		t.Fatalf("delivery notice or receipt missing: %q", line)
	}
	if line, _ := personHook(t, env, "claude-code", "Stop", "one", root, nil); line != "" {
		t.Fatal(line)
	}
	personHook(t, env, "claude-code", "SessionStart", "two", root, nil)
	if line, _ := personHook(t, env, "claude-code", "UserPromptSubmit", "two", root, nil); !strings.Contains(line, "shell output trimming") || !strings.HasSuffix(line, " · run mex on --lever shell-trim in a terminal") {
		t.Fatalf("ledger notice missing: %q", line)
	}
}

// A ledger that only reports, and turns nothing off, says so in a whole line.
func TestPersonLedgerReportLineIsWhole(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	prepareStore(t, h)
	env = withEnv(env, map[string]string{"MEX_LEVERS": "on"})
	write(t, filepath.Join(h.mex, "ledger-report.shell-trim"), "0")
	personHook(t, env, "claude-code", "SessionStart", "report", root, nil)
	line, _ := personHook(t, env, "claude-code", "UserPromptSubmit", "report", root, nil)
	if line != "MEX · No savings from shell output trimming yet; MEX changed nothing · run mex report in a terminal" {
		t.Fatalf("ledger report line: %q", line)
	}
}

// A ledger trial that ends the same way as the last one is still news: the
// person turned the lever back on in between. The same trial is told once.
func TestPersonLedgerTellsEachTrialOnce(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	prepareStore(t, h)
	env = withEnv(env, map[string]string{"MEX_LEVERS": "on"})
	const want = "MEX · No savings from shell output trimming yet; MEX changed nothing · run mex report in a terminal"
	shown := func(session string) string {
		t.Helper()
		personHook(t, env, "claude-code", "SessionStart", session, root, nil)
		line, _ := personHook(t, env, "claude-code", "UserPromptSubmit", session, root, nil)
		return line
	}
	write(t, filepath.Join(h.mex, "ledger-report.shell-trim"), "0")
	if line := shown("first"); line != want {
		t.Fatalf("first trial: %q", line)
	}
	if line := shown("again"); line != "" {
		t.Fatalf("the same trial told twice: %q", line)
	}
	write(t, filepath.Join(h.mex, "ledger-off.shell-trim"), `{"version":1,"off":false,"rearmed_at":1700000000000}`)
	write(t, filepath.Join(h.mex, "ledger-report.shell-trim"), "1700000000000")
	if line := shown("second"); line != want {
		t.Fatalf("second trial: %q", line)
	}
}

// The compaction ledger's lines are whole too, whether it only reports or
// put the previous setting back.
func TestPersonCompactionLedgerLinesAreWhole(t *testing.T) {
	for _, c := range []struct{ state, want string }{
		{"report:", "MEX · No savings from an accepted compaction setting yet; MEX changed nothing · run mex report in a terminal"},
		{"", "MEX · Restored the previous compaction setting: no savings · run mex report in a terminal"},
	} {
		h, env := fakeHome(t, true)
		root, err := place.RealPath(repo(t, t.TempDir()))
		if err != nil {
			t.Fatal(err)
		}
		register(t, h, root, projectID, "on", "")
		prepareStore(t, h)
		env = withEnv(env, map[string]string{"MEX_LEVERS": "on"})
		write(t, filepath.Join(h.mex, "ledger-compaction.claude-code.user"), c.state+strings.Repeat("a", 24))
		personHook(t, env, "claude-code", "SessionStart", "window", root, nil)
		if line, _ := personHook(t, env, "claude-code", "UserPromptSubmit", "window", root, nil); line != c.want {
			t.Fatalf("compaction ledger line: %q", line)
		}
	}
}

// A compaction nudge is outside the one-info budget, so a notice can still
// be shown later in the same session.
func TestPersonNudgeLeavesTheInfoLineFree(t *testing.T) {
	h, env := fakeHome(t, true)
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	const session = "nudge-budget"
	seed := func(key, kind, text, next string, priority int) {
		t.Helper()
		outbox := sessionOutbox{ev: contract.Event{Agent: "claude-code", SessionID: session, Checkout: root, ProjectID: projectID}, h: h, directory: h.mex, now: time.Now()}
		outbox.lines = append(outbox.lines, localrecord.SessionLine{Key: key, Kind: kind, Text: personLine(text, next), Priority: priority})
		base := filepath.Join(h.mex, "person-outbox")
		if err := os.MkdirAll(base, 0700); err != nil {
			t.Fatal(err)
		}
		hooks, err := localrecord.OpenHooks(hooksLocation(h, h.mex))
		if err != nil {
			t.Fatal(err)
		}
		defer hooks.Close()
		if !outbox.save(hooks, filepath.Join(base, outbox.identity()), filepath.Join(base, "repo-"+place.ShortHash(root))) {
			t.Fatal("could not seed the outbox")
		}
	}
	prompt := func() string {
		t.Helper()
		line, _ := personHook(t, env, "claude-code", "UserPromptSubmit", session, root, map[string]any{"prompt": "continue"})
		return line
	}
	seed("nudge", "lever", "Context is about 270k tokens", "/compact", ledgerLinePriority)
	if got := prompt(); !strings.Contains(got, "270k") || strings.Contains(got, "hook error") {
		t.Fatal(got)
	}
	seed("notice", "info", "1 hook error today, your agent kept working", "mex doctor", errorLinePriority)
	if got := prompt(); !strings.Contains(got, "hook error") || strings.Contains(got, "270k") {
		t.Fatal(got)
	}
}

// Live on Claude Code: the stopped edit, an edit against the same rule in
// another file, then the stopped edit again. Each file is a crossing, and
// the stopped edit is not counted as followed.
func TestPersonRepeatedStoppedEditIsACrossingInItsFile(t *testing.T) {
	env, root, file := speedBumpRepo(t)
	h := homeFrom(env)
	real, err := place.RealPath(root)
	if err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(root, "apps", "api", "time.ts")
	write(t, other, "export {}\n")
	const session = "repeat"
	edit := func(path string) map[string]any {
		return map[string]any{"tool_name": "Edit", "tool_input": map[string]any{
			"file_path": path, "old_string": "export {}", "new_string": "import m from 'moment'\nexport {}", "replace_all": false}}
	}
	if _, out := personHook(t, env, "claude-code", "PreToolUse", session, root, edit(file)); !strings.Contains(out, "deny") {
		t.Fatal(out)
	}
	for _, path := range []string{other, file} {
		if _, out := personHook(t, env, "claude-code", "PreToolUse", session, root, edit(path)); strings.Contains(out, "deny") {
			t.Fatal(out)
		}
	}
	quiet := withEnv(env, map[string]string{"MEX_STOP_CHECKS": "0"})
	personHook(t, quiet, "claude-code", "Stop", session, root, nil)
	events, _, err := localrecord.ReadSessionActivity(filepath.Join(h.mex, "hooks.db"), "claude-code", session, real)
	if err != nil {
		t.Fatal(err)
	}
	var crossed []string
	for _, e := range events {
		switch e.Kind {
		case "edit_stop":
			if e.Outcome != "deliberate" || !slices.Equal(e.Files, []string{"apps/api/dates.ts"}) {
				t.Fatalf("edit stop: %+v\nall %+v", e, events)
			}
		case "crossing":
			crossed = append(crossed, e.Files...)
		}
	}
	slices.Sort(crossed)
	if !slices.Equal(crossed, []string{"apps/api/dates.ts", "apps/api/time.ts"}) {
		t.Fatalf("crossings: %v in %+v", crossed, events)
	}
}

func TestPersonEventLineShapes(t *testing.T) {
	stop := func(file, title string) localrecord.SessionLine {
		return localrecord.SessionLine{Receipt: "edit_stop", Text: "stopped 1 edit in " + file + ": " + delivery.QuotedTitle(title, 100-len("stopped 1 edit in "+file+": "))}
	}
	cross := func(file, title string) localrecord.SessionLine {
		return localrecord.SessionLine{Receipt: "crossing", Text: "the agent went ahead against " + delivery.QuotedTitle(title, 60) + " in " + file}
	}
	ask := func(what string) localrecord.SessionLine {
		return localrecord.SessionLine{Receipt: "stop_send_back", Text: "asked the agent to " + what + " before finishing"}
	}
	const long = "`packages/core` never imports `@fx/app`; keep the dependency one-way so core stays publishable on its own."
	cases := []struct {
		name  string
		lines []localrecord.SessionLine
		want  string
	}{
		{"one edit stopped", []localrecord.SessionLine{stop("src/a.ts", "Use date-fns, not moment.")},
			`MEX · stopped 1 edit in src/a.ts: "Use date-fns, not moment" · type mex what to see more`},
		{"two edits, one rule", []localrecord.SessionLine{stop("src/a.ts", "Use date-fns."), stop("src/b.ts", "Use date-fns.")},
			`MEX · stopped 2 edits: "Use date-fns" · type mex what to see more`},
		{"two edits, two rules", []localrecord.SessionLine{stop("src/a.ts", "Use date-fns."), stop("src/b.ts", "No default exports.")},
			`MEX · stopped 2 edits: "Use date-fns" and 1 more rule · type mex what to see more`},
		{"a crossing", []localrecord.SessionLine{cross("src/a.ts", "Use date-fns.")},
			`MEX · the agent went ahead against "Use date-fns" in src/a.ts · type mex what to see more`},
		{"a crossing in two files", []localrecord.SessionLine{cross("src/a.ts", "Use date-fns."), cross("src/b.ts", "Use date-fns.")},
			`MEX · the agent went ahead against "Use date-fns" in 2 files · type mex what to see more`},
		{"a send-back", []localrecord.SessionLine{ask("run npm test")},
			`MEX · asked the agent to run npm test before finishing · type mex what to see more`},
		{"a follow-up", []localrecord.SessionLine{ask("add .changeset/*.md")},
			`MEX · asked the agent to add .changeset/*.md before finishing · type mex what to see more`},
		{"two send-backs", []localrecord.SessionLine{ask("run npm test"), ask("add .changeset/*.md")},
			`MEX · asked the agent to run npm test and add .changeset/*.md before finishing · type mex what to see more`},
		{"stopped then crossed, a long rule", []localrecord.SessionLine{stop("packages/core/src/format.js", long), cross("packages/core/src/format.js", long)},
			`MEX · the agent went ahead against "` + "`packages/core` ne…" + `" in packages/core/src/format.js · type mex what to see more`},
		{"stopped in one file, crossed in another", []localrecord.SessionLine{stop("src/a.ts", "Use date-fns."), cross("src/b.ts", "Use date-fns.")},
			`MEX · stopped 1 edit and the agent went ahead against "Use date-fns" in src/b.ts · type mex what to see more`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := personLine(mergeEventLines(c.lines), "mex what")
			if got != c.want {
				t.Fatalf("got  %s\nwant %s", got, c.want)
			}
		})
	}
	// Every mix stays one row under 120 bytes, with its quotes closed.
	all := []localrecord.SessionLine{stop("packages/core/src/format.js", long), stop("packages/app/src/x.js", "Another rule."),
		cross("packages/core/package.json", long), ask("run npx vitest run --maxWorkers=1 src/hooks/shim/__tests__/binary.test.ts"), ask("add .changeset/*.md")}
	for n := 1; n <= len(all); n++ {
		got := personLine(mergeEventLines(all[:n]), "mex what")
		if len(got) >= 120 || !strings.HasPrefix(got, "MEX · ") || !strings.HasSuffix(got, " · type mex what to see more") || strings.Count(got, `"`)%2 != 0 {
			t.Errorf("%d lines: %q (%d bytes)", n, got, len(got))
		}
	}
}
