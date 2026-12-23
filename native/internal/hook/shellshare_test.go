package hook

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/internal/contract"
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
			"tool_name": "Bash", "tool_input": map[string]string{"command": command},
			"tool_response": "Wall time: 60 seconds\nOutput:\n",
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

func TestShellCallKeyIsTheToolID(t *testing.T) {
	shell := func(id, command string) contract.Tool {
		return contract.Tool{Name: contract.ToolShell, UseID: id, Input: contract.ToolInput{Command: command}, Output: &contract.ToolOutput{OK: true}}
	}
	one := contract.Event{Tool: &contract.Tool{Name: contract.ToolShell, UseID: "toolu_a", Input: contract.ToolInput{Command: "npm test"}, Output: &contract.ToolOutput{OK: true}}}
	if shellCallKey(one) != "toolu_a" {
		t.Fatalf("key %q", shellCallKey(one))
	}
	other := shell("toolu_b", "npm test")
	if shellCallKey(contract.Event{Tool: &other}) == shellCallKey(one) {
		t.Fatal("the same command with another id reused the key")
	}
	read := shell("toolu_a", "git log -1")
	if shellCallKey(contract.Event{Tool: &read}) != "" {
		t.Fatal("a read-only command got a key")
	}
	batch := contract.Event{Batch: []contract.Tool{shell("toolu_b", "npm test"), shell("toolu_a", "npm test")}}
	if got := shellCallKey(batch); got != "toolu_a\ntoolu_b" {
		t.Fatalf("batch key %q", got)
	}
	missing := shell("", "npm test")
	if shellCallKey(contract.Event{Tool: &missing}) != "" {
		t.Fatal("a call with no id got a key")
	}
	odd := shell("toolu/a", "npm test")
	if shellCallKey(contract.Event{Tool: &odd}) != "" {
		t.Fatal("an unsafe id got a key")
	}
	background := shell("toolu_a", "npm test")
	background.Output.Background = true
	if shellCallKey(contract.Event{Tool: &background}) != "" {
		t.Fatal("a background command got a key")
	}
}

func TestClaudePostToolAndBatchShareOneGitRead(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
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

	type call struct {
		name, id, command string
	}
	send := func(session, kind string, calls ...call) {
		t.Helper()
		var body []byte
		var err error
		if kind == "PostToolUse" {
			body, err = json.Marshal(map[string]any{
				"session_id": session, "cwd": root, "hook_event_name": "PostToolUse",
				"tool_name": "Bash", "tool_use_id": calls[0].id,
				"duration_ms":   60000,
				"tool_input":    map[string]string{"command": calls[0].command},
				"tool_response": map[string]any{"stdout": "ok", "stderr": "", "interrupted": false},
			})
		} else {
			var tools []any
			for _, c := range calls {
				tools = append(tools, map[string]any{
					"tool_name": "Bash", "tool_use_id": c.id,
					"tool_input":    map[string]string{"command": c.command},
					"tool_response": "ok",
				})
			}
			body, err = json.Marshal(map[string]any{
				"session_id": session, "cwd": root, "hook_event_name": "PostToolBatch",
				"tool_calls": tools,
			})
		}
		if err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		if code := Run([]string{"claude-code", kind}, bytes.NewReader(body), &out, &bytes.Buffer{}, env); code != 0 {
			t.Fatalf("exit %d %s", code, out.String())
		}
	}
	pair := func(session, id, command string) {
		t.Helper()
		send(session, "PostToolUse", call{"Bash", id, command})
		send(session, "PostToolBatch", call{"Bash", id, command})
	}
	before := capture.GitCalls()
	pair("s-shell", "toolu_a", "node scripts/fix.js")
	used := capture.GitCalls() - before
	before = capture.GitCalls()
	if _, _, ok := capture.WorktreeSnapshot(context.Background(), root); !ok {
		t.Fatal("snapshot")
	}
	one := capture.GitCalls() - before
	if used == 0 || used != one {
		t.Fatalf("post-tool then batch started git %d times, one snapshot is %d", used, one)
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
	filesBefore, err := os.ReadDir(filepath.Join(h.mex, "shell-snapshots"))
	if err != nil {
		t.Fatal(err)
	}
	before = capture.GitCalls()
	pair("s-shell", "toolu_log", "git log -1")
	if capture.GitCalls() != before {
		t.Fatalf("git log started git: %d -> %d", before, capture.GitCalls())
	}
	filesAfter, err := os.ReadDir(filepath.Join(h.mex, "shell-snapshots"))
	if err != nil || len(filesAfter) != len(filesBefore) {
		t.Fatalf("a read-only command wrote a snapshot: %d -> %d", len(filesBefore), len(filesAfter))
	}
	before = capture.GitCalls()
	pair("s-shell", "toolu_b", "npm test")
	if capture.GitCalls()-before != one {
		t.Fatalf("second call started git %d times, one snapshot is %d", capture.GitCalls()-before, one)
	}
	before = capture.GitCalls()
	send("s-other", "PostToolUse", call{"Bash", "toolu_c", "npm test"})
	if capture.GitCalls()-before != one {
		t.Fatalf("second session reused the snapshot: calls %d, one snapshot is %d", capture.GitCalls()-before, one)
	}
	before = capture.GitCalls()
	send("s-shell", "PostToolBatch", call{"Bash", "toolu_b", "npm test"}, call{"Bash", "toolu_d", "node scripts/fix.js"})
	if capture.GitCalls()-before != one {
		t.Fatalf("a batch of two reused one call: calls %d, one snapshot is %d", capture.GitCalls()-before, one)
	}
	before = capture.GitCalls()
	send("s-shell", "PostToolUse", call{"Bash", "", "npm test"})
	send("s-shell", "PostToolBatch", call{"Bash", "", "npm test"})
	if capture.GitCalls()-before != 2*one {
		t.Fatalf("a call with no id started git %d times, two snapshots are %d", capture.GitCalls()-before, 2*one)
	}
}

func TestClaudeSessionsInParallelDoNotShare(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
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
	write(t, filepath.Join(root, "README.md"), "initial\n")
	git("add", "-A")
	git("commit", "-q", "-m", "base")
	write(t, filepath.Join(root, "README.md"), "revised\n")
	register(t, h, root, projectID, "on", "")
	send := func(session, kind, id, command string) error {
		var body []byte
		var err error
		if kind == "PostToolUse" {
			body, err = json.Marshal(map[string]any{
				"session_id": session, "cwd": root, "hook_event_name": "PostToolUse",
				"tool_name": "Bash", "tool_use_id": id,
				"tool_input":    map[string]string{"command": command},
				"tool_response": map[string]any{"stdout": "ok", "stderr": "", "interrupted": false},
			})
		} else {
			body, err = json.Marshal(map[string]any{
				"session_id": session, "cwd": root, "hook_event_name": "PostToolBatch",
				"tool_calls": []any{map[string]any{
					"tool_name": "Bash", "tool_use_id": id,
					"tool_input":    map[string]string{"command": command},
					"tool_response": "ok",
				}},
			})
		}
		if err != nil {
			return err
		}
		var out bytes.Buffer
		if code := Run([]string{"claude-code", kind}, bytes.NewReader(body), &out, &bytes.Buffer{}, env); code != 0 {
			return fmt.Errorf("exit %d %s", code, out.String())
		}
		return nil
	}
	if err := send("s-one", "PostToolUse", "toolu_a", "npm test"); err != nil {
		t.Fatal(err)
	}
	before := capture.GitCalls()
	if _, _, ok := capture.WorktreeSnapshot(context.Background(), root); !ok {
		t.Fatal("snapshot")
	}
	one := capture.GitCalls() - before
	before = capture.GitCalls()
	var wg sync.WaitGroup
	errc := make(chan error, 2)
	wg.Add(2)
	go func() {
		defer wg.Done()
		errc <- send("s-one", "PostToolBatch", "toolu_a", "npm test")
	}()
	go func() {
		defer wg.Done()
		errc <- send("s-two", "PostToolUse", "toolu_b", "npm test")
	}()
	wg.Wait()
	close(errc)
	for err := range errc {
		if err != nil {
			t.Fatal(err)
		}
	}
	if used := capture.GitCalls() - before; used != one {
		t.Fatalf("parallel sessions shared or both read git: calls %d, one snapshot is %d", used, one)
	}
}
