package hook

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/record/place"
)

func fileDigest(body string) string {
	sum := sha256.Sum256([]byte(body))
	return "sha256:" + hex.EncodeToString(sum[:])
}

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
	body := "<!-- mex:generated -->\nrule\n"
	write(t, filepath.Join(root, "src", "area", "AGENTS.md"), body)
	write(t, filepath.Join(root, ".git", "info", "exclude"), excludeBlock("/"+rel))
	hash := fileDigest(body)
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

	write(t, filepath.Join(root, "src", "area", "AGENTS.md"), body)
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
				shown := strings.Contains(out, "src/moved/AGENTS.md is personal and staged") && strings.Contains(out, "git restore --staged -- src/moved/AGENTS.md")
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
	body := "<!-- mex:generated -->\nrule\n"
	write(t, notes, body)
	write(t, draft, body)
	write(t, filepath.Join(root, ".git", "info", "exclude"), excludeBlock(`/my\ notes/AGENTS.md`, `/\[draft\]/AGENTS.md`))
	hash := fileDigest(body)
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

func TestPersonalExcludeNeedsHealWhenTheRecordedBytesChange(t *testing.T) {
	h, root, real := personalRepo(t)
	rel := "src/area/AGENTS.md"
	body := "<!-- mex:generated -->\nrule\n"
	write(t, filepath.Join(root, "src", "area", "AGENTS.md"), body)
	write(t, filepath.Join(root, ".git", "info", "exclude"), excludeBlock("/"+rel))
	writeManifest(t, h, map[string]string{rel: fileDigest(body)})
	if personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("an intact recorded file started a repair")
	}

	write(t, filepath.Join(root, "src", "area", "AGENTS.md"), body+"Edited by the person.\n")
	if !personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("an edit that keeps the marker should be shown")
	}

	write(t, filepath.Join(root, "src", "area", "AGENTS.md"), "# Replaced by the person.\n")
	if !personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("a same-path replacement should be shown")
	}
}

func TestPersonalExcludeNeedsHealWhenAGeneratedIgnoreStillHidesAnEdit(t *testing.T) {
	h, root, real := personalRepo(t)
	rel := "src/area/AGENTS.md"
	body := "<!-- mex:generated -->\nrule\n"
	write(t, filepath.Join(root, "src", "area", "AGENTS.md"), body)
	ignore := "# mex: personal rules " + fileDigest(real+"\x00"+rel) + "\n/AGENTS.md\n/.gitignore\n/.mex-install-*\n"
	write(t, filepath.Join(root, "src", "area", ".gitignore"), ignore)
	writeManifest(t, h, map[string]string{rel: fileDigest(body)})
	if personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("an intact generated ignore started a repair")
	}
	write(t, filepath.Join(root, "src", "area", "AGENTS.md"), body+"Edited by the person.\n")
	if !personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("a generated ignore still hiding an edited rule should be repaired")
	}
}

func TestPersonalExcludeNeedsHealWhenAGeneratedIgnoreOutlivesItsAgentsFile(t *testing.T) {
	h, root, real := personalRepo(t)
	rel := "src/area/AGENTS.md"
	body := "<!-- mex:generated -->\nrule\n"
	write(t, filepath.Join(root, "src", "area", "AGENTS.md"), body)
	ignore := "# mex: personal rules " + fileDigest(real+"\x00"+rel) + "\n/AGENTS.md\n/.gitignore\n/.mex-install-*\n"
	write(t, filepath.Join(root, "src", "area", ".gitignore"), ignore)
	writeManifest(t, h, map[string]string{rel: fileDigest(body)})
	if err := os.Remove(filepath.Join(root, "src", "area", "AGENTS.md")); err != nil {
		t.Fatal(err)
	}
	if !personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("a leftover generated ignore should be released")
	}
}

func TestPersonalExcludeNeedsHealWhenAnOwnedFileIsNoLongerHidden(t *testing.T) {
	h, root, real := personalRepo(t)
	rel := "src/area/AGENTS.md"
	body := "<!-- mex:generated -->\nrule\n"
	write(t, filepath.Join(root, "src", "area", "AGENTS.md"), body)
	write(t, filepath.Join(root, ".git", "info", "exclude"), excludeBlock())
	writeManifest(t, h, map[string]string{rel: fileDigest(body)})
	if !personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("an owned file that is no longer hidden should be repaired")
	}
}

func TestPersonalExcludeNeedsHealWhenACaseRenamedEditIsStillHidden(t *testing.T) {
	h, root, real := personalRepo(t)
	from := filepath.Join(root, "src", "area")
	write(t, filepath.Join(from, "AGENTS.md"), "<!-- mex:generated -->\nrule\n")
	ignore := "# mex: personal rules " + fileDigest(real+"\x00src/area/AGENTS.md") + "\n/AGENTS.md\n/.gitignore\n/.mex-install-*\n"
	write(t, filepath.Join(from, ".gitignore"), ignore)
	writeManifest(t, h, map[string]string{"src/area/AGENTS.md": fileDigest("<!-- mex:generated -->\nrule\n")})
	tmp := filepath.Join(root, "src", "area-tmp")
	if err := os.Rename(from, tmp); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, filepath.Join(root, "src", "Area")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(root, "src", "area")); err == nil {
		t.Skip("this filesystem keeps only one spelling of the folder")
	}
	write(t, filepath.Join(root, "src", "Area", "AGENTS.md"), "<!-- mex:generated -->\nrule\nEdited by the person.\n")
	if !personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("a case-renamed edited rule still hidden by the old marker should be repaired")
	}
}

func TestPersonalExcludeNeedsHealWhenAMovedIgnoreStillAuthenticatesTheOldPath(t *testing.T) {
	h, root, real := personalRepo(t)
	from := "src/area/AGENTS.md"
	to := "src/renamed/AGENTS.md"
	body := "<!-- mex:generated -->\nrule\n"
	write(t, filepath.Join(root, "src", "area", "AGENTS.md"), body)
	ignore := "# mex: personal rules " + fileDigest(real+"\x00"+from) + "\n/AGENTS.md\n/.gitignore\n/.mex-install-*\n"
	write(t, filepath.Join(root, "src", "area", ".gitignore"), ignore)
	if err := os.Rename(filepath.Join(root, "src", "area"), filepath.Join(root, "src", "renamed")); err != nil {
		t.Fatal(err)
	}
	writeManifest(t, h, map[string]string{to: fileDigest(body)})
	write(t, filepath.Join(root, "src", "renamed", "AGENTS.md"), body+"Edited by the person.\n")
	if !personalExcludeNeedsHeal(real, h.mex, projectID) {
		t.Fatal("a stale generated ignore marker should still count as hiding the edited rule")
	}
}
