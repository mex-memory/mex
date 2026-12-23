package hook

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	localrecord "github.com/mex-memory/mex/native/record"
)

// codexRollout writes a rollout whose first line is shaped like the real one:
// the originator a few hundred bytes in, then about 18 KB of instructions.
func codexRollout(t *testing.T, h home, session, originator string) string {
	t.Helper()
	path := filepath.Join(h.codex, "sessions", "2026", "12", "10", "rollout-2026-12-10T20-00-31-"+session+".jsonl")
	meta := fmt.Sprintf(`{"timestamp":"2026-12-10T14:30:31.000Z","ordinal":0,"type":"session_meta","payload":{"account_scoped":true,"session_id":%q,"id":%q,"cwd":"C:\\proj","originator":%q,"cli_version":"0.176.0-alpha.10","source":"vscode","thread_source":"user","base_instructions":{"text":%q}}}`,
		session, session, originator, strings.Repeat("You are a coding agent. ", 750))
	write(t, path, meta+"\n"+`{"timestamp":"2026-12-10T14:30:32.000Z","type":"event_msg","payload":{"type":"task_started"}}`+"\n")
	return path
}

func TestCodexSurfaceFromTheRollout(t *testing.T) {
	h, _ := fakeHome(t, true)
	h.codex = filepath.Join(t.TempDir(), ".codex")
	const session = "01a2607a-0733-7ca2-904d-d526205cba58"
	for _, originator := range []string{"codex-tui", "codex_vscode", "Codex Desktop"} {
		path := codexRollout(t, h, session, originator)
		ev := contract.Event{Agent: "codex", Kind: contract.Prompt, SessionID: session, Transcript: path}
		if got := displaySurface(ev, h); got != originator {
			t.Errorf("%s: got %q", originator, got)
		}
	}
	// An unknown originator, a hand-edited line, a missing or foreign path: the terminal's row.
	for name, mutate := range map[string]func(path string){
		"unknown": func(path string) { codexRollout(t, h, session, "codex-web") },
		"escaped": func(path string) { codexRollout(t, h, session, `Codex\" Desktop`) },
		"not meta": func(path string) {
			write(t, path, `{"type":"event_msg","payload":{"originator":"Codex Desktop"}}`+"\n")
		},
		"missing": func(path string) { os.Remove(path) },
		"far inside": func(path string) {
			write(t, path, `{"type":"session_meta","payload":{"x":"`+strings.Repeat("a", 5000)+`","originator":"Codex Desktop"}}`+"\n")
		},
	} {
		path := codexRollout(t, h, session, "codex_vscode")
		mutate(path)
		ev := contract.Event{Agent: "codex", Kind: contract.Prompt, SessionID: session, Transcript: path}
		if got := displaySurface(ev, h); got != "" {
			t.Errorf("%s: got %q", name, got)
		}
	}
	// No rollout: the host's override, then nothing.
	h.getenv = func(k string) string {
		if k == "CODEX_INTERNAL_ORIGINATOR_OVERRIDE" {
			return "Codex Desktop"
		}
		return ""
	}
	if got := displaySurface(contract.Event{Agent: "codex", Kind: contract.Stop, SessionID: session}, h); got != "Codex Desktop" {
		t.Errorf("override: got %q", got)
	}
	// Tool moments never look.
	if got := displaySurface(contract.Event{Agent: "codex", Kind: contract.PostTool, SessionID: session}, h); got != "" {
		t.Errorf("tool moment: got %q", got)
	}
}

// Once read, the surface stays with the session: later hooks don't read the rollout.
func TestCodexSurfaceIsReadOncePerSession(t *testing.T) {
	h, _ := fakeHome(t, true)
	h.codex = filepath.Join(t.TempDir(), ".codex")
	const session = "s-once"
	h.beat("codex", session, "C:\\proj", true, time.Now())
	path := codexRollout(t, h, session, "codex_vscode")
	ev := contract.Event{Agent: "codex", Kind: contract.Prompt, SessionID: session, Transcript: path}
	if got := displaySurface(ev, h); got != "codex_vscode" {
		t.Fatal(got)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if got := displaySurface(ev, h); got != "codex_vscode" {
		t.Fatalf("not kept: %q", got)
	}
	h.beat("codex", session, "C:\\proj", false, time.Now())
	data, _ := os.ReadFile(filepath.Join(h.heartbeatDir("codex"), session))
	var beat heartbeatFile
	if json.Unmarshal(data, &beat) != nil || beat.Surface != "codex_vscode" || beat.Started == "" {
		t.Fatalf("heartbeat: %s", data)
	}
}

// What the person sees of a Stop send-back, by Codex surface, from the probe:
// the terminal shows the line with the blocking Stop; VS Code shows it only
// at the next moment it shows (the follow-up Stop, else the next prompt); the
// app shows no line, so it is never marked shown and `mex what` keeps it.
func TestCodexStopLineBySurface(t *testing.T) {
	const want = "MEX · asked the agent to run " + stopProofCommand
	for _, c := range []struct {
		originator          string
		atBlock, atFollowUp string
		atPrompt            bool
		followUp            bool
	}{
		{"codex-tui", want, "", false, true},
		{"", want, "", false, true},
		{"codex_vscode", "", want, false, true},
		{"codex_vscode", "", "", true, false},
		{"Codex Desktop", "", "", false, true},
	} {
		t.Run(fmt.Sprintf("%s follow-up=%v", c.originator, c.followUp), func(t *testing.T) {
			h, env, root := subagentRepo(t, "codex")
			const session = "01a2605c-e77b-77a3-ac45-23b226b737e3"
			transcript := filepath.Join(h.codex, "sessions", "rollout-none-"+session+".jsonl")
			if c.originator != "" {
				transcript = codexRollout(t, h, session, c.originator)
			}
			extra := func(m map[string]any) map[string]any {
				m["transcript_path"], m["permission_mode"] = transcript, "default"
				return m
			}
			personHook(t, env, "codex", "SessionStart", session, root, extra(map[string]any{}))
			if line, _ := personHook(t, env, "codex", "UserPromptSubmit", session, root, extra(map[string]any{"prompt": "Fix the route\n"})); line != "" {
				t.Fatalf("prompt line: %q", line)
			}
			subagentEdit(t, env, "codex", session, root, "")
			line, out := personHook(t, env, "codex", "Stop", session, root, extra(map[string]any{"stop_hook_active": false}))
			if !strings.Contains(out, "sending you back once") || !strings.HasPrefix(line, c.atBlock) || (c.atBlock == "") != (line == "") {
				t.Fatalf("blocking Stop: %q %s", line, out)
			}
			if c.followUp {
				line, _ = personHook(t, env, "codex", "Stop", session, root, extra(map[string]any{"stop_hook_active": true}))
				if !strings.HasPrefix(line, c.atFollowUp) || (c.atFollowUp == "") != (line == "") {
					t.Fatalf("follow-up Stop: %q", line)
				}
			}
			line, _ = personHook(t, env, "codex", "UserPromptSubmit", session, root, extra(map[string]any{"prompt": "Thanks\n"}))
			if got := strings.HasPrefix(line, want); got != c.atPrompt {
				t.Fatalf("next prompt: %q", line)
			}
			hooks, err := localrecord.OpenHooks(localrecord.Location{Hooks: filepath.Join(h.mex, "hooks.db")})
			if err != nil {
				t.Fatal(err)
			}
			defer hooks.Close()
			pending, err := hooks.PendingSessionLines(localrecord.Session{SessionID: session, Agent: "codex", ProjectID: projectID, Checkout: root}, false)
			if err != nil {
				t.Fatal(err)
			}
			waiting := false
			for _, l := range pending {
				waiting = waiting || l.Kind == "event"
			}
			if hidden := c.originator == "Codex Desktop"; waiting != hidden {
				t.Fatalf("send-back line pending=%v on %q: %+v", waiting, c.originator, pending)
			}
		})
	}
}
