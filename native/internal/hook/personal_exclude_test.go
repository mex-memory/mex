package hook

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/record/place"
)

func personalRepo(t *testing.T) (home, string, string) {
	t.Helper()
	h, _ := fakeHome(t, true)
	root := repo(t, t.TempDir())
	real, err := place.RealPath(root)
	if err != nil {
		t.Fatal(err)
	}
	return h, root, real
}

func writeManifest(t *testing.T, h home, files map[string]string) {
	t.Helper()
	if files == nil {
		files = map[string]string{}
	}
	body, err := json.Marshal(map[string]any{"version": 1, "files": files})
	if err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(h.mex, "projects", projectID, "native-local.json"), string(body)+"\n")
}

func excludeBlock(lines ...string) string {
	return "# mex: local rule files (generated, personal)\n" + strings.Join(lines, "\n") + "\n# mex: end\n"
}

func TestPersonalExcludeNeedsHeal(t *testing.T) {
	h, root, real := personalRepo(t)
	rel := "src/area/AGENTS.md"
	write(t, filepath.Join(root, "src", "area", "AGENTS.md"), "<!-- mex:generated -->\nrule\n")
	write(t, filepath.Join(root, ".git", "info", "exclude"), excludeBlock("/"+rel))
	hash := "sha256:" + strings.Repeat("ab", 32)
	writeManifest(t, h, map[string]string{rel: hash})
	if personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("the recorded file is still at its path")
	}

	// Another worktree's path shares this exclude file. Its absence is not this checkout's move.
	write(t, filepath.Join(root, ".git", "info", "exclude"), excludeBlock("/"+rel, "/other/checkout/AGENTS.md"))
	if personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("a path this checkout does not own started a repair")
	}

	if err := os.Remove(filepath.Join(root, "src", "area", "AGENTS.md")); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(root, ".git", "info", "exclude"), excludeBlock("/"+rel))
	if !personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("a recorded file that is gone should be looked for")
	}

	write(t, filepath.Join(root, "src", "area", "AGENTS.md"), "<!-- mex:generated -->\nrule\n")
	from := filepath.Join(root, "src", "area")
	tmp := filepath.Join(root, "src", "area-tmp")
	if err := os.Rename(from, tmp); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, filepath.Join(root, "src", "Area")); err != nil {
		t.Fatal(err)
	}
	if !personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("a case-only rename should be recorded again")
	}
}

func TestPersonalExcludeNeedsHealOnABlanketLine(t *testing.T) {
	h, root, real := personalRepo(t)
	write(t, filepath.Join(root, ".git", "info", "exclude"), excludeBlock("AGENTS.md"))
	if !personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("a bare AGENTS.md line hides files MEX did not write")
	}
	write(t, filepath.Join(root, ".git", "info", "exclude"), excludeBlock("/src/area/AGENTS.md", "!/src/area/AGENTS.md"))
	if !personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("a re-include would show a personal rule a folder ignore had hidden")
	}
	// The manifest cannot be read. Only the blanket pattern is repaired, not a missing path.
	write(t, filepath.Join(root, ".git", "info", "exclude"), excludeBlock("/src/missing/AGENTS.md"))
	if personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("a missing path started a repair when the manifest could not be read")
	}
}

func TestPersonalExcludeFollowsTheCommonGitDir(t *testing.T) {
	h, _, real := personalRepo(t)
	parent := filepath.Dir(real)
	common := filepath.Join(parent, "common-git")
	link := filepath.Join(real, "gitdir-link")
	write(t, filepath.Join(common, "info", "exclude"), excludeBlock("AGENTS.md"))
	write(t, filepath.Join(link, "commondir"), common+"\n")
	if err := os.Rename(filepath.Join(real, ".git"), filepath.Join(real, "git-dir-aside")); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(real, ".git"), "gitdir: gitdir-link\n")
	if !personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("a linked worktree's exclude file was not read")
	}
}

func TestPersonalExcludeHookMentionsAStagedRule(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, root, _ := personalRepo(t)
			register(t, h, root, projectID, "on", "")
			prepareStore(t, h)
			write(t, filepath.Join(root, ".git", "info", "exclude"), excludeBlock("AGENTS.md"))
			note := "src/moved/AGENTS.md is a personal rule and it is staged. Unstage it with: git restore --staged -- src/moved/AGENTS.md"
			previous := healPersonalRules
			calls := map[string]int{}
			healPersonalRules = func(home, string, string) []personalNote {
				calls["heal"]++
				return []personalNote{{Key: "src/moved/AGENTS.md\tstaged", Note: note}}
			}
			t.Cleanup(func() { healPersonalRules = previous })
			env := func(k string) string {
				if k == "HOME" || k == "USERPROFILE" {
					return h.user
				}
				return ""
			}
			payload := func(event string) string {
				body, _ := json.Marshal(map[string]any{"session_id": "s", "hook_event_name": event, "cwd": root, "prompt": "continue", "source": "startup"})
				return string(body)
			}
			for _, event := range []string{"SessionStart", "UserPromptSubmit", "Stop"} {
				calls["heal"] = 0
				code, out := run(t, []string{agent, event}, strings.NewReader(payload(event)), env)
				shown := strings.Contains(out, "src/moved/AGENTS.md is a personal rule and it is staged") && strings.Contains(out, "git restore --staged -- src/moved/AGENTS.md")
				if code != 0 || !json.Valid([]byte(out)) || shown != (event == "UserPromptSubmit") {
					t.Fatalf("%s code %d out %s", event, code, out)
				}
				if calls["heal"] != 1 {
					t.Fatalf("%s heal calls = %d", event, calls["heal"])
				}
			}
			calls["heal"] = 0
			tool := "Bash"
			if agent == "codex" {
				tool = "command_execution"
			}
			pre, _ := json.Marshal(map[string]any{"session_id": "s", "hook_event_name": "PreToolUse", "cwd": root, "tool_name": tool, "tool_input": map[string]any{"command": "npm test"}})
			code, out := run(t, []string{agent, "PreToolUse"}, strings.NewReader(string(pre)), env)
			if code != 0 || !json.Valid([]byte(out)) {
				t.Fatalf("pre-tool code %d out %s", code, out)
			}
			if calls["heal"] != 0 {
				t.Fatal("a prompt's tool check started a repair")
			}
			if strings.Contains(out, "src/moved/AGENTS.md is a personal rule") {
				t.Fatal("a pre-tool reply carried the personal-rule sentence")
			}
		})
	}
}

func TestPersonalExcludeSpawnFailureStaysOpen(t *testing.T) {
	h, root, _ := personalRepo(t)
	register(t, h, root, projectID, "on", "")
	prepareStore(t, h)
	write(t, filepath.Join(root, ".git", "info", "exclude"), excludeBlock("AGENTS.md"))
	missing := filepath.Join(t.TempDir(), "missing-node")
	write(t, filepath.Join(h.mex, "bin", "launcher.json"), `{"version":1,"node":"`+filepath.ToSlash(missing)+`","entry":"`+filepath.ToSlash(missing)+`"}\n`)
	env := func(k string) string {
		if k == "HOME" || k == "USERPROFILE" {
			return h.user
		}
		return ""
	}
	body, _ := json.Marshal(map[string]any{"session_id": "s", "hook_event_name": "SessionStart", "source": "startup", "cwd": root})
	code, out := run(t, []string{"claude-code", "SessionStart"}, strings.NewReader(string(body)), env)
	if code != 0 || !json.Valid([]byte(out)) {
		t.Fatalf("code %d out %s", code, out)
	}
}

func TestPersonalExcludeEscapedPath(t *testing.T) {
	h, root, real := personalRepo(t)
	notes := filepath.Join(root, "my notes", "AGENTS.md")
	draft := filepath.Join(root, "[draft]", "AGENTS.md")
	write(t, notes, "<!-- mex:generated -->\nrule\n")
	write(t, draft, "<!-- mex:generated -->\nrule\n")
	write(t, filepath.Join(root, ".git", "info", "exclude"), excludeBlock(`/my\ notes/AGENTS.md`, `/\[draft\]/AGENTS.md`))
	hash := "sha256:" + strings.Repeat("ab", 32)
	writeManifest(t, h, map[string]string{
		"my notes/AGENTS.md": hash,
		"[draft]/AGENTS.md":  hash,
	})
	if personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("escaped paths that are still on disk started a repair")
	}
	if err := os.Remove(notes); err != nil {
		t.Fatal(err)
	}
	if !personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("a missing escaped path should be looked for")
	}
}

func TestPersonalExcludeFastDoesNotCallGit(t *testing.T) {
	body, err := os.ReadFile("personal_exclude_fast.go")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(body), "os/exec") {
		t.Fatal("the prompt check must not start a process")
	}
}
