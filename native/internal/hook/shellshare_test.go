package hook

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/mex-memory/mex/native/capture"
)

func TestCodexShellSharesOneGitRead(t *testing.T) {
	h, env := fakeHome(t, true)
	root := t.TempDir()
	git := func(args ...string) {
		t.Helper()
		c := exec.Command("git", append([]string{"-C", root, "-c", "user.name=mex", "-c", "user.email=fixture@example.com"}, args...)...)
		c.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_CONFIG_NOSYSTEM=1")
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	git("init", "-q", "-b", "main")
	git("config", "core.autocrlf", "false")
	if err := os.Mkdir(filepath.Join(root, "core"), 0o700); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(root, "core", "order.js"), "export const n = 1\n")
	git("add", "-A")
	git("commit", "-q", "-m", "base")
	write(t, filepath.Join(root, "core", "order.js"), "export const n = 2\n")
	register(t, h, root, projectID, "on", "")

	send := func(command string) {
		t.Helper()
		body, err := json.Marshal(map[string]any{
			"session_id": "s-shell", "turn_id": "t1", "cwd": root, "hook_event_name": "PostToolUse",
			"tool_name": "Bash", "tool_input": map[string]string{"command": command}, "tool_response": "",
		})
		if err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		if code := Run([]string{"codex", "PostToolUse"}, bytes.NewReader(body), &out, &bytes.Buffer{}, env); code != 0 {
			t.Fatalf("exit %d %s", code, out.String())
		}
	}
	before := capture.GitCalls()
	send("node scripts/fix.js")
	used := capture.GitCalls() - before
	before = capture.GitCalls()
	if _, _, ok := capture.WorktreeSnapshot(context.Background(), root); !ok {
		t.Fatal("snapshot")
	}
	one := capture.GitCalls() - before
	if used == 0 || used != one {
		t.Fatalf("hook started git %d times, one snapshot is %d", used, one)
	}
	var sawEdit bool
	for _, row := range journalOf(t, h, "s-shell") {
		if row.Kind == "edit" && row.Text == "core/order.js" {
			sawEdit = true
		}
	}
	if !sawEdit {
		t.Fatal("the unnamed edit was not journaled")
	}
	before = capture.GitCalls()
	send("git log -1")
	if capture.GitCalls() != before {
		t.Fatalf("git log started git: %d -> %d", before, capture.GitCalls())
	}
}
