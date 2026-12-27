package hook

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/index/shift"
)

func TestCodexSearchSpanThroughHook(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "adapter", "codex", "testdata", "payloads", "PostToolUse-Bash-recorded2.json"))
	if err != nil {
		t.Fatal(err)
	}
	h, env := fakeHome(t, true)
	env = withEnv(env, map[string]string{"MEX_DELIVERY_SURFACES": "{\"search-span\":\"on\"}"})
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	const source = "export function add(a, b) {\n  return a + b;\n}\n"
	write(t, filepath.Join(root, "math.js"), source)
	fakeIndex(t, h.mex, projectID, root, "math.js", []byte(source), []shift.Symbol{{Name: "add", Kind: "function", Start: 1, End: 3}})

	const match = "math.js:1:export function add(a, b) {\r\n"
	const header = "\nWall time: 0.1 seconds\nOutput:\n"
	for _, tc := range []struct {
		name, output string
		card         bool
	}{
		{"recorded missing rg", "", false},
		{"headerless match", match, true},
		{"exit one", "Exit code: 1" + header, true},
		{"exit two", "Exit code: 2" + header + match, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var payload map[string]any
			if err := json.Unmarshal(raw, &payload); err != nil {
				t.Fatal(err)
			}
			payload["cwd"] = root
			payload["session_id"] = tc.name
			// A person's thread always names a rollout; this one is not there.
			payload["transcript_path"] = filepath.Join(t.TempDir(), "rollout-"+tc.name+".jsonl")
			if tc.output != "" {
				payload["tool_input"] = map[string]string{"command": "rg -n -H add math.js"}
				payload["tool_response"] = tc.output
			}
			body, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			code, out := run(t, []string{"codex", "PostToolUse"}, bytes.NewReader(body), env)
			t.Logf("exit %d, reply %s", code, strings.TrimSpace(out))
			if !tc.card {
				assertEmptyReply(t, code, out)
			} else if code != 0 || !json.Valid([]byte(out)) || !strings.Contains(out, "return a + b;") || !strings.Contains(out, "\"additionalContext\"") {
				t.Fatalf("no card: exit %d, reply %s", code, out)
			}
		})
	}
}

func TestClaudeFilteredGrepGraphCard(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	const source = "export function area(\n  width: number,\n): number {\n  return width;\n}\n"
	write(t, filepath.Join(root, "area.ts"), source)
	fakeIndex(t, h.mex, projectID, root, "area.ts", []byte(source), []shift.Symbol{{Name: "area", Kind: "function", Start: 1, End: 5}})
	for _, file := range []string{"src/extra.ts", "src/another.ts", "src/third.ts", "src/caller.js"} {
		write(t, filepath.Join(root, file), "import { area } from '../area';\nfunction caller() {\n  return area(1);\n}\n")
	}
	plantShellEditGraph(t, h.mex, root, []string{"src/caller.js"})
	paths := []string{filepath.Join("src", "extra.ts"), filepath.Join("src", "another.ts"), filepath.Join("src", "third.ts")}
	for _, mode := range []string{"files_with_matches", "content"} {
		t.Run(mode, func(t *testing.T) {
			hits := strings.Join(paths, "\n")
			definition := "area.ts\n"
			if mode == "content" {
				definition = "area.ts:1:export function area(\narea.ts:2:  width: number,\narea.ts:3:): number {\narea.ts:4:  return width;\narea.ts:5:}\n"
				hits = strings.Join(paths, ":1:import { area } from '../area';\n") + ":1:import { area } from '../area';"
			}
			runGrep := func(glob, output string) string {
				t.Helper()
				input := map[string]string{"pattern": `\barea\b`, "path": root, "output_mode": mode}
				if glob != "" {
					input["glob"] = glob
				}
				body, err := json.Marshal(map[string]any{
					"cwd": root, "session_id": mode + glob, "hook_event_name": "PostToolBatch",
					"tool_calls": []any{map[string]any{"tool_name": "Grep", "tool_input": input, "tool_response": output}},
				})
				if err != nil {
					t.Fatal(err)
				}
				code, out := run(t, []string{"claude-code", "PostToolBatch"}, bytes.NewReader(body), env)
				if code != 0 || !json.Valid([]byte(out)) {
					t.Fatalf("exit %d, reply %s", code, out)
				}
				var reply struct {
					HookSpecificOutput struct {
						AdditionalContext string
					}
				}
				if err := json.Unmarshal([]byte(out), &reply); err != nil {
					t.Fatal(err)
				}
				return reply.HookSpecificOutput.AdditionalContext
			}
			baseline := runGrep("", definition+hits)
			if !strings.Contains(baseline, "src/caller.js:3") {
				t.Fatalf("unfiltered search: want one graph card, got %q", baseline)
			}
			got := runGrep("*.ts", definition+hits)
			// The receipt ID can differ between sessions.
			_, baseline, _ = strings.Cut(baseline, "\n")
			_, got, _ = strings.Cut(got, "\n")
			if got != baseline {
				t.Errorf("admitted filter: want %q, got %q", baseline, got)
			}
			if got := runGrep("src/*.ts", hits); got != "" {
				t.Errorf("excluded definition: want silence, got %q", got)
			}
		})
	}
}

// Codex filters most of its shell searches by file type. A filter that admits
// the definition gets the same graph card as the unfiltered search.
func TestCodexFilteredShellSearchGraphCard(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	const source = "export function area(\n  width: number,\n): number {\n  return width;\n}\n"
	write(t, filepath.Join(root, "area.ts"), source)
	fakeIndex(t, h.mex, projectID, root, "area.ts", []byte(source), []shift.Symbol{{Name: "area", Kind: "function", Start: 1, End: 5}})
	for _, file := range []string{"src/extra.ts", "src/another.ts", "src/third.ts", "src/caller.js"} {
		write(t, filepath.Join(root, file), "import { area } from '../area';\nfunction caller() {\n  return area(1);\n}\n")
	}
	plantShellEditGraph(t, h.mex, root, []string{"src/caller.js"})
	const definition = "area.ts:1:export function area(\narea.ts:2:  width: number,\narea.ts:3:): number {\narea.ts:4:  return width;\narea.ts:5:}\n"
	const hits = "src/extra.ts:1:import { area } from '../area';\nsrc/another.ts:1:import { area } from '../area';\nsrc/third.ts:1:import { area } from '../area';\n"
	search := func(command, output string) string {
		t.Helper()
		body, err := json.Marshal(map[string]any{
			"session_id": command, "turn_id": "t1", "cwd": root, "hook_event_name": "PostToolUse", "model": "gpt-6.1-sol",
			"permission_mode": "default", "tool_name": "exec_command", "tool_input": map[string]string{"command": command},
			"tool_response": output, "tool_use_id": "c1",
		})
		if err != nil {
			t.Fatal(err)
		}
		code, out := run(t, []string{"codex", "PostToolUse"}, bytes.NewReader(body), env)
		if code != 0 {
			t.Fatalf("exit %d, reply %s", code, out)
		}
		if strings.TrimSpace(out) == "" {
			return ""
		}
		var reply struct {
			HookSpecificOutput struct {
				AdditionalContext string
			}
		}
		if err := json.Unmarshal([]byte(out), &reply); err != nil {
			t.Fatalf("reply %s: %v", out, err)
		}
		// The receipt ID can differ between sessions.
		_, card, _ := strings.Cut(reply.HookSpecificOutput.AdditionalContext, "\n")
		return card
	}
	baseline := search("grep -rn area .", definition+hits)
	if !strings.Contains(baseline, "src/caller.js:3") {
		t.Fatalf("unfiltered search: want one graph card, got %q", baseline)
	}
	for _, command := range []string{"grep -rn --include=*.ts area .", "rg -n -g '*.ts' area .", "rg -n -t ts area .", "rg -n --iglob '*.TS' area"} {
		if got := search(command, definition+hits); got != baseline {
			t.Errorf("%s: want %q, got %q", command, baseline, got)
		}
	}
	for _, command := range []string{"grep -rn --include=*.js area .", "rg -n -g 'src/*.ts' area .", "rg -n -t js area .", "rg -n -t nosuch area ."} {
		if got := search(command, hits); got != "" {
			t.Errorf("%s: want silence, got %q", command, got)
		}
	}
}
