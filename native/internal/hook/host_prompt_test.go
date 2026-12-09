package hook

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/internal/adapter"
	localrecord "github.com/mex-memory/mex/native/record"
)

// vscodeFirstPrompt is shaped like the first prompt Claude Code in VS Code
// sends: about 4 KB of the host's own instructions in one block, a newline,
// then what the person typed.
func vscodeFirstPrompt(typed string) string {
	var b strings.Builder
	b.WriteString("<browser_instruction># Claude in Chrome browser automation\n\n")
	for b.Len() < 4000 {
		b.WriteString("You must always ask before opening a new tab. Never submit a form without asking the person first.\n")
	}
	b.WriteString("</browser_instruction>\n")
	b.WriteString(typed)
	return b.String()
}

func vscodeEnv(env Env) Env {
	return func(key string) string {
		if key == "CLAUDE_CODE_ENTRYPOINT" {
			return "claude-vscode"
		}
		return env(key)
	}
}

func TestVSCodeFirstPromptStillMatchesTypedControls(t *testing.T) {
	h, env := fakeHome(t, true)
	env = vscodeEnv(env)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	send := func(prompt string) string {
		t.Helper()
		payload, _ := json.Marshal(map[string]string{"session_id": "s", "cwd": root, "prompt": prompt})
		_, out := run(t, []string{"claude-code", "UserPromptSubmit"}, strings.NewReader(string(payload)), env)
		return out
	}
	paused := func() bool {
		t.Helper()
		hooks, err := localrecord.OpenHooks(localrecord.Location{Hooks: filepath.Join(h.mex, "hooks.db")})
		if err != nil {
			t.Fatal(err)
		}
		defer hooks.Close()
		s, err := hooks.Session("s")
		if err != nil {
			t.Fatal(err)
		}
		return s != nil && s.Paused
	}
	if out := send(vscodeFirstPrompt("mex what")); !strings.Contains(out, `"decision":"block"`) || !strings.Contains(out, "MEX · ") {
		t.Fatalf("what: %s", out)
	}
	if out := send(vscodeFirstPrompt("mex pause")); !strings.Contains(out, `"decision":"block"`) || !paused() {
		t.Fatalf("pause: %s", out)
	}
	if out := send(vscodeFirstPrompt("mex resume")); !strings.Contains(out, `"decision":"block"`) || paused() {
		t.Fatalf("resume: %s", out)
	}
}

// Only one closed block at the very start is the host's. Anything else is
// the person's text and is matched as it came.
func TestHostBlockLookalikesAreNotControls(t *testing.T) {
	h, env := fakeHome(t, true)
	env = vscodeEnv(env)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	huge := strings.Replace(vscodeFirstPrompt("mex pause"), "</browser_instruction>", strings.Repeat("x", 16<<10)+"</browser_instruction>", 1)
	block := "<browser_instruction>host text</browser_instruction>\n"
	for _, prompt := range []string{
		"please " + vscodeFirstPrompt("mex pause"),
		strings.TrimPrefix(vscodeFirstPrompt("mex pause"), "<browser_instruction>"),
		"<browser_instruction>host text never closed\nmex pause",
		huge,
		block + block + "mex pause",
		" " + block + "mex pause",
		"<browser_instructions>host text</browser_instructions>\nmex pause",
		"<system-reminder>host text</system-reminder>\nmex pause",
		block + "please mex pause",
		"mex pause " + block,
	} {
		payload, _ := json.Marshal(map[string]string{"session_id": "s", "cwd": root, "prompt": prompt})
		_, out := run(t, []string{"claude-code", "UserPromptSubmit"}, strings.NewReader(string(payload)), env)
		if strings.Contains(out, `"decision":"block"`) || sessionPaused(h.mex, "claude-code", "s") {
			t.Fatalf("consumed %q: %s", prompt[:min(len(prompt), 80)], out)
		}
	}
}

// The host block is not the person's words: it is never quoted back to the
// agent as a rule the person stated.
func TestVSCodeHostBlockIsNotQuotedAsAPersonRule(t *testing.T) {
	h, env := fakeHome(t, true)
	env = vscodeEnv(env)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	payload, _ := json.Marshal(map[string]string{"session_id": "s", "cwd": root, "prompt": vscodeFirstPrompt("hello, reply with one word")})
	_, out := run(t, []string{"claude-code", "UserPromptSubmit"}, strings.NewReader(string(payload)), env)
	if strings.Contains(out, "the person said") || strings.Contains(out, "new tab") {
		t.Fatal(out)
	}
}

func TestVSCodeFirstPromptIsWhatThePersonTyped(t *testing.T) {
	profile, _ := adapter.Lookup("claude-code")
	for _, typed := range []string{"mex note: use pnpm here", "fix the login bug", ""} {
		payload, _ := json.Marshal(map[string]string{"session_id": "s", "cwd": "/repo", "prompt": vscodeFirstPrompt(typed)})
		ev, err := profile.Parse("UserPromptSubmit", payload)
		if err != nil || ev.Prompt == nil || ev.Prompt.Text != typed {
			t.Fatalf("%q: %+v %v", typed, ev.Prompt, err)
		}
	}
	payload, _ := json.Marshal(map[string]string{"session_id": "s", "cwd": "/repo", "prompt": vscodeFirstPrompt("mex note: use pnpm here")})
	ev, _ := profile.Parse("UserPromptSubmit", payload)
	if body, ok := capture.NoteCommand(ev, func(string) string { return "" }); !ok || body != "use pnpm here" {
		t.Fatalf("typed note: %q %v", body, ok)
	}
	// Codex has never been seen to add the block; its prompt stays as sent.
	codex, _ := adapter.Lookup("codex")
	if ev, err := codex.Parse("UserPromptSubmit", payload); err != nil || ev.Prompt.Text != vscodeFirstPrompt("mex note: use pnpm here") {
		t.Fatal("codex prompt changed")
	}
}

// The note offer can be the only block MEX sends. It names itself rather
// than falling back to "[mex unmarked]".
func TestNoteOfferAloneCarriesItsOwnMarker(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			root := repo(t, t.TempDir())
			register(t, h, root, projectID, "on", "")
			prepareStore(t, h)
			payload, _ := json.Marshal(map[string]any{"session_id": "offer", "hook_event_name": "UserPromptSubmit", "cwd": root, "prompt": "Always use pnpm in this repo."})
			code, out := run(t, []string{agent, "UserPromptSubmit"}, strings.NewReader(string(payload)), env)
			if code != 0 || !strings.Contains(out, `[mex note-offer]\nMEX: the person said`) || strings.Contains(out, "unmarked") {
				t.Fatal(code, out)
			}
		})
	}
}
