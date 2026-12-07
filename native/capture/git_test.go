package capture

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
)

func TestSlowGitDoesNotDropContinuity(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := captureRepo(t)
	head := captureGit(t, root, "rev-parse", "HEAD")
	merged, known := Merged(root, "feat/capture", head)
	if !known || merged {
		t.Fatalf("a branch still at its first commit is not merged: merged %v known %v", merged, known)
	}
	record := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	path := ContinuityPath(record, root, "feat/capture")
	if err := writeJSON(path, Continuity{
		Version: 1, ProjectID: "p", Checkout: root, Branch: "feat/capture", Head: head,
		Session: "earlier", Agent: "claude-code", Updated: now.Format(time.RFC3339), LastAsk: "finish the note",
	}); err != nil {
		t.Fatal(err)
	}
	ev := contract.Event{Checkout: root, SessionID: "later", Agent: "claude-code"}
	env := Env{RecordDirectory: record, Now: now}
	old := gitTimeout
	// A one-millisecond budget races the Windows timer. Git can answer before
	// the deadline is noticed, and the carry is then shown. An already expired
	// budget is the same error a git that does not answer returns.
	gitTimeout = -time.Second
	t.Cleanup(func() { gitTimeout = old })
	if carry, ok := ContinuityCarry(ev, env); ok || carry.Text != "" {
		t.Fatalf("slow git produced a carry: %+v %v", carry, ok)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal("slow git removed the snapshot")
	}
	gitTimeout = old
	carry, ok := ContinuityCarry(ev, env)
	if !ok || !strings.Contains(carry.Text, "finish the note") {
		t.Fatalf("a real unmerged branch hid its carry: %+v %v", carry, ok)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal("showing the carry removed the snapshot")
	}
}

func TestWorktreePatch(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := captureRepo(t)
	for path, text := range map[string]string{"README.md": "revised\n", "untracked file.ts": "export const x = 1\n"} {
		if err := os.WriteFile(filepath.Join(root, path), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	paths := []string{"README.md", "untracked file.ts", ".gitattributes"}
	patch, whole, ok := WorktreePatch(t.Context(), root, paths)
	if !ok || !reflect.DeepEqual(whole, paths[1:2]) || !strings.Contains(patch, "@@ -1 +1 @@\n-initial\n+revised\n") || strings.Contains(patch, ".gitattributes") {
		t.Fatalf("worktree patch: %q, whole files %v, ok %v", patch, whole, ok)
	}

	unborn := t.TempDir()
	captureGit(t, unborn, "init", "-q", "-b", "main")
	if err := os.WriteFile(filepath.Join(unborn, "first.ts"), []byte("export const x = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	captureGit(t, unborn, "add", "first.ts")
	if patch, whole, ok := WorktreePatch(t.Context(), unborn, []string{"first.ts"}); !ok || patch != "" || !reflect.DeepEqual(whole, []string{"first.ts"}) {
		t.Fatalf("unborn patch: %q, whole files %v, ok %v", patch, whole, ok)
	}
}

func captureGit(t *testing.T, root string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", root}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_CONFIG_NOSYSTEM=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func captureRepo(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	captureGit(t, root, "init", "-q", "-b", "main")
	captureGit(t, root, "config", "user.name", "Alex")
	captureGit(t, root, "config", "user.email", "alex@example.test")
	for name, text := range map[string]string{"README.md": "initial\n", ".gitattributes": "README.md filter=probe\n"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	captureGit(t, root, "add", ".")
	captureGit(t, root, "commit", "-q", "-m", "initial")
	captureGit(t, root, "checkout", "-q", "-b", "feat/capture")
	return root
}

func shellQuote(path string) string {
	return "'" + strings.ReplaceAll(filepath.ToSlash(path), "'", "'\"'\"'") + "'"
}

func TestUncommittedDoesNotRunConfiguredPrograms(t *testing.T) {
	for _, kind := range []string{"fsmonitor", "clean", "process"} {
		t.Run(kind, func(t *testing.T) {
			root := captureRepo(t)
			marker := filepath.Join(root, ".git", "executed")
			script := filepath.Join(root, ".git", "configured helper.sh")
			body := "#!/bin/sh\nprintf called >> " + shellQuote(marker) + "\n"
			if kind == "fsmonitor" {
				body += "printf 'token\\0'\n"
			} else {
				body += "cat\n"
			}
			if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
				t.Fatal(err)
			}
			key := "filter.probe." + kind
			if kind == "fsmonitor" {
				key = "core.fsmonitor"
			}
			captureGit(t, root, "config", key, "sh "+shellQuote(script))
			// Same length forces a content comparison (and hence the clean
			// filter) rather than a stat-only size mismatch.
			if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("changed\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if kind != "process" {
				// Prove the helper really runs without the hook's guard.
				captureGit(t, root, "status", "--porcelain")
				if err := os.Remove(marker); err != nil {
					t.Fatalf("configured helper did not run: %v", err)
				}
			}
			index, err := os.ReadFile(filepath.Join(root, ".git", "index"))
			if err != nil {
				t.Fatal(err)
			}
			names, total, ok := Uncommitted(root, 4)
			if kind == "fsmonitor" && (!ok || total != 1 || len(names) != 1 || names[0] != "README.md") {
				t.Fatalf("status unavailable with monitor disabled: %v %d %v", names, total, ok)
			}
			if kind != "fsmonitor" && ok {
				t.Fatal("status must remain unknown when content filters could run")
			}
			if _, err := os.Stat(marker); !os.IsNotExist(err) {
				t.Fatalf("hook ran the configured %s helper: %v", kind, err)
			}
			after, err := os.ReadFile(filepath.Join(root, ".git", "index"))
			if err != nil || string(index) != string(after) {
				t.Fatal("hook changed the index")
			}
		})
	}
}

func TestUncommittedDoesNotTreatUninspectedSubmodulesAsClean(t *testing.T) {
	root := captureRepo(t)
	head := captureGit(t, root, "rev-parse", "HEAD")
	captureGit(t, root, "update-index", "--add", "--cacheinfo", "160000,"+head+",sub")
	if _, _, ok := Uncommitted(root, 4); ok {
		t.Fatal("submodule state was not inspected and must remain unknown")
	}
}

func TestUncommittedChecksWhetherGlobalFiltersAreUsed(t *testing.T) {
	for _, attributes := range []string{"unused", "tracked", "info"} {
		t.Run(attributes, func(t *testing.T) {
			root := captureRepo(t)
			marker := filepath.Join(root, ".git", "global-filter-ran")
			script := filepath.Join(root, ".git", "global-filter.sh")
			if err := os.WriteFile(script, []byte("#!/bin/sh\nprintf called >> "+shellQuote(marker)+"\ncat\n"), 0o700); err != nil {
				t.Fatal(err)
			}
			config := filepath.Join(root, ".git", "global-config")
			// A dotted driver name must remain intact when parsing keys.
			captureGit(t, root, "config", "--file", config, "filter.runner.clean.clean", "sh "+shellQuote(script))
			t.Setenv("GIT_CONFIG_GLOBAL", config)
			if attributes != "unused" {
				path := filepath.Join(root, ".gitattributes")
				if attributes == "info" {
					path = filepath.Join(root, ".git", "info", "attributes")
				}
				if err := os.WriteFile(path, []byte("README.md filter=runner.clean\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("changed\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			names, total, ok := Uncommitted(root, 4)
			if attributes == "unused" {
				if !ok || total != 1 || len(names) != 1 || names[0] != "README.md" {
					t.Fatalf("unused global filter disabled status: %v %d %v", names, total, ok)
				}
			} else if ok {
				t.Fatal("status inspected content with an active global filter")
			}
			if _, err := os.Stat(marker); !os.IsNotExist(err) {
				t.Fatal("configured global filter ran")
			}
		})
	}
}

func TestGitMetadataIgnoresInheritedRouting(t *testing.T) {
	root, other := captureRepo(t), captureRepo(t)
	captureGit(t, other, "config", "user.email", "other@example.test")
	t.Setenv("GIT_DIR", filepath.Join(other, ".git"))
	t.Setenv("GIT_WORK_TREE", other)
	t.Setenv("GIT_CONFIG_COUNT", "1")
	t.Setenv("GIT_CONFIG_KEY_0", "user.email")
	t.Setenv("GIT_CONFIG_VALUE_0", "injected@example.test")
	if value, err := git(root, "config", "user.email"); err != nil || strings.TrimSpace(value) != "alex@example.test" {
		t.Fatalf("inherited Git configuration redirected the read: %q %v", value, err)
	}
}

func TestWideDiffDoesNotRunAContentFilter(t *testing.T) {
	root := captureRepo(t)
	marker := filepath.Join(root, ".git", "executed")
	script := filepath.Join(root, ".git", "configured helper.sh")
	body := "#!/bin/sh\nprintf called >> " + shellQuote(marker) + "\ncat\n"
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	captureGit(t, root, "config", "filter.probe.clean", "sh "+shellQuote(script))
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("changed\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := WorktreeSnapshot(t.Context(), root); ok {
		t.Fatal("wide diff ran where a content filter could")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("wide diff ran the clean filter: %v", err)
	}
}

func TestAttributesWithoutAFilterStillDiff(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := t.TempDir()
	captureGit(t, root, "init", "-q", "-b", "main")
	captureGit(t, root, "config", "user.name", "Alex")
	captureGit(t, root, "config", "user.email", "alex@example.test")
	if err := os.WriteFile(filepath.Join(root, ".gitattributes"), []byte("* text eol=lf\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("initial\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	captureGit(t, root, "add", ".")
	captureGit(t, root, "commit", "-q", "-m", "initial")
	gitDir, _, ok := gitDirs(root)
	if !ok {
		t.Fatal("no git dir")
	}
	rels, unknown := indexAttributePaths(filepath.Join(gitDir, "index"))
	if unknown || !reflect.DeepEqual(rels, []string{".gitattributes"}) {
		t.Fatalf("attribute paths: %v unknown %v", rels, unknown)
	}
	if diffFiltersPossible(root, gitDir) {
		t.Fatal("a line-ending attribute was treated as a content filter")
	}
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("revised\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	patch, _, ok := WorktreeSnapshot(t.Context(), root)
	if !ok || !strings.Contains(patch, "+revised") {
		t.Fatalf("snapshot: ok %v patch %q", ok, patch)
	}
}

func TestIndexVersion4FindsCompressedAttributePaths(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := t.TempDir()
	captureGit(t, root, "init", "-q", "-b", "main")
	captureGit(t, root, "config", "user.name", "Alex")
	captureGit(t, root, "config", "user.email", "alex@example.test")
	captureGit(t, root, "config", "index.version", "4")
	for path, text := range map[string]string{
		".gitattributes":         "* text eol=lf\n",
		"sub/a.txt":              "a\n",
		"sub/b.txt":              "b\n",
		"sub/dir/.gitattributes": "* filter=probe\n",
	} {
		full := filepath.Join(root, filepath.FromSlash(path))
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	captureGit(t, root, "add", ".")
	captureGit(t, root, "commit", "-q", "-m", "initial")
	gitDir, _, ok := gitDirs(root)
	if !ok {
		t.Fatal("no git dir")
	}
	rels, unknown := indexAttributePaths(filepath.Join(gitDir, "index"))
	want := []string{".gitattributes", "sub/dir/.gitattributes"}
	if unknown || !reflect.DeepEqual(rels, want) {
		t.Fatalf("attribute paths: %v unknown %v", rels, unknown)
	}
	if !diffFiltersPossible(root, gitDir) {
		t.Fatal("a filter in a prefix-compressed attributes path was missed")
	}
}

func TestShareRunsGitOnce(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := t.TempDir()
	captureGit(t, root, "init", "-q", "-b", "main")
	captureGit(t, root, "config", "user.name", "Alex")
	captureGit(t, root, "config", "user.email", "alex@example.test")
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("initial\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	captureGit(t, root, "add", "README.md")
	captureGit(t, root, "commit", "-q", "-m", "initial")
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("revised\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "fresh.ts"), []byte("export const x = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	share := &Share{}
	before := GitCalls()
	patch, files, ok := share.Snapshot(t.Context(), root)
	if !ok || !strings.Contains(patch, "+revised") || !containsPath(files, "fresh.ts") {
		t.Fatalf("first snapshot: ok %v patch %q files %v", ok, patch, files)
	}
	mid := GitCalls()
	if mid == before {
		t.Fatal("snapshot did not start git")
	}
	patch2, files2, ok := share.Snapshot(t.Context(), root)
	if !ok || patch2 != patch || !reflect.DeepEqual(files2, files) || GitCalls() != mid {
		t.Fatalf("second snapshot started git or changed: calls %d -> %d files %v", mid, GitCalls(), files2)
	}
}

func TestNewFileInALargeIndexIsListed(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := t.TempDir()
	captureGit(t, root, "init", "-q", "-b", "main")
	captureGit(t, root, "config", "user.name", "Alex")
	captureGit(t, root, "config", "user.email", "alex@example.test")
	captureGit(t, root, "config", "core.autocrlf", "false")
	flat := filepath.Join(root, "flat")
	if err := os.Mkdir(flat, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte("*.log\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("initial\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for i := range 2001 {
		name := filepath.Join(flat, "n"+strconv.Itoa(i)+".txt")
		if err := os.WriteFile(name, []byte("x\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	captureGit(t, root, "add", "-A")
	captureGit(t, root, "commit", "-q", "-m", "base")
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("revised\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "fresh.ts"), []byte("export const x = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "skip.log"), []byte("noise\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	patch, files, ok := WorktreeSnapshot(t.Context(), root)
	if !ok || !strings.Contains(patch, "+revised") {
		t.Fatalf("tracked edit dropped: ok %v patch %q", ok, patch)
	}
	if !containsPath(files, "fresh.ts") {
		t.Fatalf("new file not listed: %v", files)
	}
	if containsPath(files, "skip.log") {
		t.Fatalf("ignored file was listed: %v", files)
	}
}

func TestWideTreeListsOnlyHintedDirectories(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := t.TempDir()
	captureGit(t, root, "init", "-q", "-b", "main")
	captureGit(t, root, "config", "user.name", "Alex")
	captureGit(t, root, "config", "user.email", "alex@example.test")
	captureGit(t, root, "config", "core.autocrlf", "false")
	for _, dir := range []string{"keep", "other"} {
		if err := os.Mkdir(filepath.Join(root, dir), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, dir, "tracked.txt"), []byte("initial\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte("*.log\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	captureGit(t, root, "add", "-A")
	captureGit(t, root, "commit", "-q", "-m", "base")
	if err := os.WriteFile(filepath.Join(root, "keep", "tracked.txt"), []byte("revised\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "keep", "new.ts"), []byte("export const x = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "keep", "skip.log"), []byte("noise\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "other", "new.ts"), []byte("export const y = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	patch, files, ok := worktreeSnapshot(t.Context(), root, []string{"keep"}, 0)
	if !ok || !strings.Contains(patch, "+revised") {
		t.Fatalf("tracked edit dropped on a wide tree: ok %v patch %q", ok, patch)
	}
	if !containsPath(files, "keep/new.ts") {
		t.Fatalf("hinted file not listed: %v", files)
	}
	if containsPath(files, "other/new.ts") || containsPath(files, "keep/skip.log") {
		t.Fatalf("unhinted or ignored file listed: %v", files)
	}
	patch, files, ok = worktreeSnapshot(t.Context(), root, nil, 0)
	if !ok || !strings.Contains(patch, "+revised") {
		t.Fatalf("diff dropped when nothing is hinted: ok %v patch %q", ok, patch)
	}
	if len(files) != 0 {
		t.Fatalf("a wide tree with no hints walked untracked files: %v", files)
	}
}

func TestSnapshotFilesKeepsEditsAndNewFiles(t *testing.T) {
	patch := "diff --git a/old.go b/old.go\n--- a/old.go\n+++ b/old.go\n@@ -1 +1 @@\n-a\n+b\n" +
		"diff --git a/gone.go b/gone.go\n--- a/gone.go\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n" +
		"Binary files a/pic.bin and b/pic.bin differ\n"
	got := SnapshotFiles(patch, []string{"new.go", "old.go"})
	want := []string{"old.go", "pic.bin", "new.go"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("files: %v", got)
	}
}

func containsPath(files []string, want string) bool {
	for _, f := range files {
		if f == want {
			return true
		}
	}
	return false
}
