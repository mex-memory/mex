package hook

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

// seedSession records one session's work the way the hooks do: a start brief
// with its internal marker, a note given and one withheld, an edit stopped and
// then crossed, a send-back at Stop the agent followed, and one outlined read.
func seedSession(t *testing.T, h home, root, agent, session string, at time.Time) {
	t.Helper()
	real, err := place.RealPath(root)
	if err != nil {
		t.Fatal(err)
	}
	hooks, err := localrecord.OpenHooks(hooksLocation(h, h.recordDirectory()))
	if err != nil {
		t.Fatal(err)
	}
	s := localrecord.Session{SessionID: session, Agent: agent, ProjectID: projectID, Checkout: real}
	events := []localrecord.SessionEvent{
		{Kind: "edit_stop", RuleID: "mx_gen00001", CheckKind: "edit", Title: "Don't edit generated files", Files: []string{"src/gen.ts"}, Outcome: "deliberate"},
		{Kind: "crossing", RuleID: "mx_gen00001", CheckKind: "edit", Title: "Don't edit generated files", Files: []string{"src/gen.ts"}, Outcome: "deliberate"},
		{Kind: "stop_send_back", RuleID: "mx_tests001", CheckKind: "command", Title: "Run the API tests", Files: []string{"src/api.ts"}, Proof: []string{"npm test"}, Outcome: "followed"},
		{Kind: "followup_asked", RuleID: "mx_tests001", CheckKind: "command", Title: "Run the API tests", Files: []string{"src/api.ts"}, Proof: []string{"npm test"}, Outcome: "followed"},
	}
	if err = hooks.SaveSessionActivity(s, at, events, nil); err != nil {
		t.Fatal(err)
	}
	hooks.Close()
	db, err := sql.Open("sqlite", filepath.Join(h.recordDirectory(), "hooks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	stamp := at.UTC().Format(time.RFC3339Nano)
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO sessions(session_id,agent,project_id,checkout,started_at,last_seen_at,paused) VALUES(?,?,?,?,?,?,0)`, []any{session, agent, projectID, real, stamp, stamp}},
		{`INSERT INTO epochs(session_id,agent_id,epoch,started_at) VALUES(?,'',0,?)`, []any{session, stamp}},
		{`INSERT INTO deliveries(id,session_id,agent_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout,title,kind,level)
			VALUES(?||'-m',?,'',0,?,'start-brief','mex:start-brief','one-line',10,'given',?,?,'','','')`, []any{session, session, stamp, projectID, real}},
		{`INSERT INTO deliveries(id,session_id,agent_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout,title,kind,level)
			VALUES(?||'-a',?,'',0,?,'start-brief','mx_pool0001','one-line',10,'given',?,?,'Use the pool for database calls','rule','team')`, []any{session, session, stamp, projectID, real}},
		{`INSERT INTO deliveries(id,session_id,agent_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout,title,kind,level)
			VALUES(?||'-b',?,'',0,?,'prompt','mx_old00001','one-line',0,'withheld',?,?,'Old deploy steps','recipe','team')`, []any{session, session, stamp, projectID, real}},
		{`INSERT INTO followups(delivery_id,ts,kind) VALUES(?||'-a',?,'followed')`, []any{session, stamp}},
		{`INSERT INTO outline_originals VALUES(?,?,'','src/big.ts',0,'original text')`, []any{agent, session}},
	} {
		if _, err := db.Exec(q.sql, q.args...); err != nil {
			t.Fatal(q.sql, err)
		}
	}
}

func typedWhat(t *testing.T, env Env, root, agent, session string) []string {
	t.Helper()
	payload, _ := json.Marshal(map[string]string{"session_id": session, "cwd": root, "prompt": "mex what", "hook_event_name": "UserPromptSubmit"})
	_, out := run(t, []string{agent, "UserPromptSubmit"}, strings.NewReader(string(payload)), env)
	var reply struct {
		Decision          string         `json:"decision"`
		Reason            string         `json:"reason"`
		HookSpecificOuput map[string]any `json:"hookSpecificOutput"`
	}
	if err := json.Unmarshal([]byte(out), &reply); err != nil || reply.Decision != "block" || reply.HookSpecificOuput != nil {
		t.Fatalf("%s: %s", agent, out)
	}
	return strings.Split(reply.Reason, "\n")
}

func TestTypedWhatSaysWhatMEXDidThisSession(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			seedSession(t, h, root, agent, "s", time.Now())
			rows := typedWhat(t, env, root, agent, "s")
			want := []string{
				"MEX · This session so far:",
				"Gave 1 (1 team rule): Use the pool for database calls",
				"Withheld 1 as out of date: Old deploy steps",
				"Shortened 1 long file read to an outline",
				"Stopped 1 edit: Don't edit generated files",
				"The agent went ahead against 1 rule: Don't edit generated files",
				"Sent the agent back 1 time at Stop: run npm test (done)",
				"Times, files and what came next · run mex what in a terminal",
			}
			if strings.Join(rows, "\n") != strings.Join(want, "\n") {
				t.Fatalf("got:\n%s", strings.Join(rows, "\n"))
			}
			if strings.Count(strings.Join(rows, "\n"), "MEX · ") != 1 {
				t.Fatalf("one answer carries the prefix once:\n%s", strings.Join(rows, "\n"))
			}
			for _, row := range rows {
				if len(row) >= 120 || strings.Contains(row, "mex hub") || strings.Contains(row, "mex status") || strings.Contains(row, " 0 ") {
					t.Fatalf("row %q", row)
				}
			}
		})
	}
}

func TestTypedWhatWithNothingSaysSoInOneRow(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		h, env := fakeHome(t, true)
		root := repo(t, t.TempDir())
		register(t, h, root, projectID, "on", "")
		rows := typedWhat(t, env, root, agent, "fresh")
		if len(rows) != 1 || rows[0] != "MEX · Nothing from MEX in this session yet · run mex brief in a terminal to see what a new session gets" {
			t.Fatal(agent, rows)
		}
	}
}

func TestTypedWhatSaysWhenMEXIsPausedOrOff(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	seedSession(t, h, root, "claude-code", "s", time.Now())
	send := func(prompt string) {
		payload, _ := json.Marshal(map[string]string{"session_id": "s", "cwd": root, "prompt": prompt})
		run(t, []string{"claude-code", "UserPromptSubmit"}, strings.NewReader(string(payload)), env)
	}
	send("mex pause")
	rows := typedWhat(t, env, root, "claude-code", "s")
	if !strings.Contains(strings.Join(rows, "\n"), "\nPaused for this session · type mex resume to turn MEX back on\nTimes, files") {
		t.Fatal(rows)
	}
	send("mex resume")
	register(t, h, root, projectID, "off", "")
	if rows = typedWhat(t, env, root, "claude-code", "s"); rows[len(rows)-2] != "Off in this repo · run mex on in a terminal" {
		t.Fatal(rows)
	}
	write(t, filepath.Join(h.mex, "controls.json"), `{"version":1,"off":true,"capture":true}`)
	if rows = typedWhat(t, env, root, "claude-code", "s"); rows[len(rows)-2] != "Off everywhere · run mex on --all in a terminal" {
		t.Fatal(rows)
	}
}

func terminalWhat(t *testing.T, env Env, cwd, session string) whatResponse {
	t.Helper()
	req, _ := json.Marshal(map[string]string{"cwd": cwd, "session": session})
	var out bytes.Buffer
	code := Run([]string{"--what"}, bytes.NewReader(req), &out, &bytes.Buffer{}, env)
	var res whatResponse
	if err := json.Unmarshal(out.Bytes(), &res); err != nil || code != 0 || !res.OK {
		t.Fatalf("%d %s", code, out.String())
	}
	return res
}

// The typed answer and the terminal list print the same rows for the same
// session: one wording, from one program.
func TestTerminalWhatSharesTheTypedWording(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			seedSession(t, h, root, agent, "older", time.Now().Add(-time.Hour))
			seedSession(t, h, root, agent, "s", time.Now())
			typed := typedWhat(t, env, root, agent, "s")
			res := terminalWhat(t, env, root, "")
			if res.Session != "s" || res.Agent != agent || !res.Registered {
				t.Fatalf("%+v", res)
			}
			shared := typed[1 : len(typed)-1]
			text := strings.Join(res.Lines, "\n")
			if !strings.Contains(text, strings.Join(shared, "\n")) {
				t.Fatalf("terminal:\n%s\ntyped:\n%s", text, strings.Join(typed, "\n"))
			}
			for _, part := range []string{"Session s in " + localrecord.AgentName(agent), "\nGiven\n", "Use the pool for database calls, at start · the agent used it",
				"Old deploy steps, with a prompt", "Don't edit generated files · rule mx_gen00001 · src/gen.ts · the agent went ahead",
				"run npm test (Run the API tests) · rule mx_tests001 · src/api.ts · done"} {
				if !strings.Contains(text, part) {
					t.Fatalf("missing %q in:\n%s", part, text)
				}
			}
			if strings.Contains(text, "mex:start-brief") || strings.Contains(text, "Follow-ups asked for") || strings.Contains(text, "mex hub") {
				t.Fatal(text)
			}
			if older := terminalWhat(t, env, root, "older"); older.Session != "older" || len(older.Items) != 2 {
				t.Fatalf("%+v", older)
			}
		})
	}
}

func TestTerminalWhatOutsideMEXOrBeforeAnySession(t *testing.T) {
	h, env := fakeHome(t, true)
	if res := terminalWhat(t, env, t.TempDir(), ""); res.Registered || !strings.Contains(res.Lines[0], "isn't on in this folder") {
		t.Fatalf("%+v", res)
	}
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	res := terminalWhat(t, env, root, "")
	if res.Session != "" || len(res.Lines) != 1 || !strings.HasPrefix(res.Lines[0], "No MEX sessions in this checkout yet") {
		t.Fatalf("%+v", res)
	}
	if exists(filepath.Join(h.recordDirectory(), "hooks.db")) {
		t.Fatal("a read created the record")
	}
}

// A start brief's receipts carry the entry's kind and its one line without
// the brief's label, so `mex what` can say what was given by kind and title.
func TestStartBriefReceiptsNameTheEntry(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			writeNotes(t, h, 1)
			payload, _ := json.Marshal(map[string]any{"session_id": "s", "hook_event_name": "SessionStart", "source": "startup", "cwd": root})
			if _, out := run(t, []string{agent, "SessionStart"}, strings.NewReader(string(payload)), env); !strings.Contains(out, "mx_note00") {
				t.Fatal(out)
			}
			summary, err := readWhat(t, filepath.Join(h.recordDirectory(), "hooks.db"), "s", root)
			if err != nil || len(summary.Items) != 1 || summary.Items[0].Kind != "rule" ||
				summary.Items[0].Title != "Note mx_note00 says deploys go from the release branch." {
				t.Fatalf("%+v %v", summary.Items, err)
			}
			if rows := typedWhat(t, env, root, agent, "s"); rows[1] != "Gave 1 (1 note): Note mx_note00 says deploys go from the release branch." {
				t.Fatal(rows)
			}
		})
	}
}
