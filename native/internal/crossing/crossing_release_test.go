package crossing

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// proveRelease is the real-repository check: a staged edit must survive an
// unrelated commit, including when the commit object is packed, and must
// release once that edit itself is committed.
func proveRelease(t *testing.T, checkout string, pack bool) {
	t.Helper()
	record := t.TempDir()
	const rel = "apps/api/dates.ts"
	const id = "mx_layer1"
	if err := Note(record, checkout, id, rel); err != nil {
		t.Fatal(err)
	}
	if Open(record, checkout).Keeps(id) {
		t.Fatal("a crossing that was not edited must not be kept")
	}
	write(t, checkout, rel, "import m from 'moment'\nexport {}\n")
	if !Open(record, checkout).Keeps(id) {
		t.Fatal("an uncommitted crossing must keep the rule")
	}
	git(t, checkout, "add", rel)
	write(t, checkout, "apps/note.txt", "note\n")
	git(t, checkout, "add", "apps/note.txt")
	git(t, checkout, "commit", "-m", "unrelated", "--", "apps/note.txt")
	if pack {
		packHead(t, checkout)
	}
	if !Open(record, checkout).Keeps(id) {
		t.Fatal("an unrelated commit must not retire a dirty crossing")
	}
	if !Open(record, checkout).Keeps(id) {
		t.Fatal("a second look at the same commit retired the rule")
	}
	data, err := os.ReadFile(pathFor(record, canonical(checkout)))
	if err != nil || !strings.Contains(string(data), id) {
		t.Fatal("the open crossing was dropped", err)
	}
	git(t, checkout, "commit", "-m", "cross", "--", rel)
	if pack {
		packHead(t, checkout)
	}
	if Open(record, checkout).Keeps(id) {
		t.Fatal("committing the crossed file must release the rule")
	}
	if err := Note(record, checkout, "mx_other", "apps/note.txt"); err != nil {
		t.Fatal(err)
	}
	data, err = os.ReadFile(pathFor(record, canonical(checkout)))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), id) {
		t.Fatal("a committed crossing must not stay recorded")
	}
}

func TestReleaseFollowsTheCommit(t *testing.T) {
	t.Run("packed", func(t *testing.T) {
		root := newRepo(t)
		proveRelease(t, root, true)
	})
	t.Run("index-v4", func(t *testing.T) {
		root := newRepo(t)
		git(t, root, "config", "feature.manyFiles", "true")
		git(t, root, "update-index", "--index-version", "4")
		proveRelease(t, root, true)
	})
	t.Run("sha256", func(t *testing.T) {
		root := t.TempDir()
		if out, err := gitCmd(root, "init", "--object-format=sha256"); err != nil {
			t.Skipf("sha256 git repos are unavailable: %v\n%s", err, out)
		}
		write(t, root, "apps/api/dates.ts", "export {}\n")
		git(t, root, "add", "apps/api/dates.ts")
		git(t, root, "commit", "-m", "base")
		proveRelease(t, root, true)
	})
	t.Run("worktree", func(t *testing.T) {
		parent := t.TempDir()
		main := filepath.Join(parent, "main")
		wt := filepath.Join(parent, "wt")
		if err := os.Mkdir(main, 0o700); err != nil {
			t.Fatal(err)
		}
		git(t, main, "init")
		write(t, main, "apps/api/dates.ts", "export {}\n")
		git(t, main, "add", "apps/api/dates.ts")
		git(t, main, "commit", "-m", "base")
		git(t, main, "worktree", "add", "-b", "side", wt)
		info, err := os.Lstat(filepath.Join(wt, ".git"))
		if err != nil || info.IsDir() {
			t.Fatal(".git in a linked worktree must be a file", err)
		}
		proveRelease(t, wt, true)
	})
	t.Run("split-index", func(t *testing.T) {
		root := newRepo(t)
		git(t, root, "config", "core.splitIndex", "true")
		git(t, root, "update-index", "--split-index")
		proveRelease(t, root, true)
	})
	t.Run("sparse-index", func(t *testing.T) {
		root := newRepo(t)
		git(t, root, "config", "index.sparse", "true")
		git(t, root, "sparse-checkout", "set", "--cone", "apps")
		proveRelease(t, root, true)
	})
	t.Run("submodule", func(t *testing.T) {
		parent := t.TempDir()
		git(t, parent, "init")
		write(t, parent, "README", "parent\n")
		git(t, parent, "add", "README")
		git(t, parent, "commit", "-m", "parent")
		subGit := filepath.Join(parent, ".git", "modules", "vendor")
		sub := filepath.Join(parent, "vendor")
		if err := os.MkdirAll(filepath.Dir(subGit), 0o700); err != nil {
			t.Fatal(err)
		}
		if out, err := gitCmd(parent, "init", "--separate-git-dir", subGit, sub); err != nil {
			t.Fatalf("submodule layout: %v\n%s", err, out)
		}
		info, err := os.Lstat(filepath.Join(sub, ".git"))
		if err != nil || info.IsDir() {
			t.Fatal("a submodule checkout must use a gitdir file", err)
		}
		write(t, sub, "apps/api/dates.ts", "export {}\n")
		git(t, sub, "add", "apps/api/dates.ts")
		git(t, sub, "commit", "-m", "base")
		proveRelease(t, sub, true)
	})
	t.Run("git-dir", func(t *testing.T) {
		work := t.TempDir()
		gitDir := t.TempDir()
		if out, err := gitCmd(work, "init", "--separate-git-dir", gitDir); err != nil {
			t.Fatalf("separate git dir: %v\n%s", err, out)
		}
		if err := os.Remove(filepath.Join(work, ".git")); err != nil {
			t.Fatal(err)
		}
		t.Setenv("GIT_DIR", gitDir)
		t.Setenv("GIT_WORK_TREE", work)
		write(t, work, "apps/api/dates.ts", "export {}\n")
		git(t, work, "add", "apps/api/dates.ts")
		git(t, work, "commit", "-m", "base")
		proveRelease(t, work, true)
	})
	t.Run("alternates", func(t *testing.T) {
		proveAlternates(t)
	})
	t.Run("first-commit", func(t *testing.T) {
		root := t.TempDir()
		git(t, root, "init")
		write(t, root, "apps/api/dates.ts", "export {}\n")
		proveRelease(t, root, false)
	})
	t.Run("reftable", func(t *testing.T) {
		root := t.TempDir()
		if out, err := gitCmd(root, "init", "--ref-format=reftable"); err != nil {
			t.Skipf("reftable is unavailable: %v\n%s", err, out)
		}
		write(t, root, "apps/api/dates.ts", "export {}\n")
		git(t, root, "add", "apps/api/dates.ts")
		git(t, root, "commit", "-m", "base")
		proveRelease(t, root, false)
	})
}

func TestLooseCommitDoesNotAskGit(t *testing.T) {
	root := newRepo(t)
	calls := 0
	orig := runGitCommand
	runGitCommand = func(ctx context.Context, checkout string, args ...string) ([]byte, error) {
		calls++
		return orig(ctx, checkout, args...)
	}
	t.Cleanup(func() { runGitCommand = orig })
	record := t.TempDir()
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	write(t, root, "apps/api/dates.ts", "import m from 'moment'\nexport {}\n")
	write(t, root, "apps/note.txt", "note\n")
	git(t, root, "add", "apps/note.txt")
	git(t, root, "commit", "-m", "unrelated")
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("an unrelated commit must not retire a dirty crossing")
	}
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("a second look retired the rule")
	}
	if calls != 0 {
		t.Fatalf("a loose commit asked git %d times", calls)
	}
}

func TestPackedHeadIsAskedOncePerMove(t *testing.T) {
	root := newRepo(t)
	record := t.TempDir()
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	write(t, root, "apps/api/dates.ts", "import m from 'moment'\nexport {}\n")
	git(t, root, "add", "apps/api/dates.ts")
	write(t, root, "apps/note.txt", "note\n")
	git(t, root, "add", "apps/note.txt")
	git(t, root, "commit", "-m", "unrelated", "--", "apps/note.txt")
	packHead(t, root)
	calls := 0
	orig := runGitCommand
	runGitCommand = func(ctx context.Context, checkout string, args ...string) ([]byte, error) {
		calls++
		return orig(ctx, checkout, args...)
	}
	t.Cleanup(func() { runGitCommand = orig })
	start := time.Now()
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("a packed unrelated commit must not retire a dirty crossing")
	}
	first := time.Since(start)
	if calls != 1 {
		t.Fatalf("first look at a packed commit made %d git calls, want 1", calls)
	}
	start = time.Now()
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("the cached answer retired the rule")
	}
	cached := time.Since(start)
	if calls != 1 {
		t.Fatalf("the same HEAD asked git again, %d calls", calls)
	}
	t.Logf("packed HEAD first look %v (one git call), cached look %v (no git)", first, cached)
	write(t, root, "apps/note.txt", "note 2\n")
	git(t, root, "add", "apps/note.txt")
	git(t, root, "commit", "-m", "unrelated again", "--", "apps/note.txt")
	packHead(t, root)
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("the next unrelated commit retired the rule")
	}
	if calls != 2 {
		t.Fatalf("a moved HEAD made %d git calls, want 2", calls)
	}
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("the second cache retired the rule")
	}
	if calls != 2 {
		t.Fatalf("the new HEAD was asked again, %d calls", calls)
	}
}

func TestGitTimeoutDoesNotRetireOrStore(t *testing.T) {
	root := newRepo(t)
	record := t.TempDir()
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	write(t, root, "apps/api/dates.ts", "import m from 'moment'\nexport {}\n")
	git(t, root, "add", "apps/api/dates.ts")
	write(t, root, "apps/note.txt", "note\n")
	git(t, root, "add", "apps/note.txt")
	git(t, root, "commit", "-m", "unrelated", "--", "apps/note.txt")
	packHead(t, root)
	restorePacks := hidePacks(t, root)
	restoreGit := prependSlowGit(t)
	start := time.Now()
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("a git read that does not finish must not retire the rule")
	}
	elapsed := time.Since(start)
	if elapsed > 4*time.Second {
		t.Fatalf("git was not bounded: %v", elapsed)
	}
	if elapsed < 200*time.Millisecond {
		t.Fatalf("git was not asked: %v", elapsed)
	}
	data, err := os.ReadFile(pathFor(record, canonical(root)))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), `"trees"`) {
		t.Fatal("a timed-out read was stored")
	}
	restoreGit()
	restorePacks()
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("the next hook must still be able to keep the rule")
	}
	git(t, root, "commit", "-m", "cross", "--", "apps/api/dates.ts")
	if Open(record, root).Keeps("mx_layer1") {
		t.Fatal("once git can answer, committing the file must release the rule")
	}
}

func TestForeignGitDirDoesNotAnswerForThisCheckout(t *testing.T) {
	root := newRepo(t)
	other := newRepo(t)
	record := t.TempDir()
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	write(t, root, "apps/api/dates.ts", "import m from 'moment'\nexport {}\n")
	// The other repository's HEAD does not contain this edit. Pointing git at
	// it must not release the rule for this checkout.
	t.Setenv("GIT_DIR", filepath.Join(other, ".git"))
	t.Setenv("GIT_WORK_TREE", other)
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("another repository's GIT_DIR retired the rule")
	}
}

func proveAlternates(t *testing.T) {
	t.Helper()
	upstream := newRepo(t)
	child := filepath.Join(t.TempDir(), "child")
	if out, err := gitCmd(filepath.Dir(child), "clone", "--shared", upstream, child); err != nil {
		t.Fatalf("clone --shared: %v\n%s", err, out)
	}
	alt, err := os.ReadFile(filepath.Join(child, ".git", "objects", "info", "alternates"))
	if err != nil || len(strings.TrimSpace(string(alt))) == 0 {
		t.Fatal("shared clone has no alternates file", err)
	}
	record := t.TempDir()
	if err := Note(record, child, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	write(t, child, "apps/api/dates.ts", "import m from 'moment'\nexport {}\n")
	git(t, child, "add", "apps/api/dates.ts")
	write(t, child, "apps/note.txt", "note\n")
	git(t, child, "add", "apps/note.txt")
	git(t, child, "commit", "-m", "unrelated", "--", "apps/note.txt")
	moveHeadToAlternate(t, child, upstream)
	if !Open(record, child).Keeps("mx_layer1") {
		t.Fatal("a commit stored only in an alternate must not retire a dirty crossing")
	}
	git(t, child, "commit", "-m", "cross", "--", "apps/api/dates.ts")
	moveHeadToAlternate(t, child, upstream)
	if Open(record, child).Keeps("mx_layer1") {
		t.Fatal("committing the crossed file must release the rule when the commit is in an alternate")
	}
}

func newRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	git(t, dir, "init")
	write(t, dir, "apps/api/dates.ts", "export {}\n")
	git(t, dir, "add", "apps/api/dates.ts")
	git(t, dir, "commit", "-m", "base")
	return dir
}

func packHead(t *testing.T, checkout string) {
	t.Helper()
	git(t, checkout, "repack", "-Ad")
	git(t, checkout, "prune-packed")
	oid := strings.TrimSpace(gitOutput(t, checkout, "rev-parse", "HEAD"))
	if _, err := os.Lstat(looseObject(checkout, oid)); err == nil {
		t.Fatalf("HEAD %s is still a loose object", oid)
	}
}

func hidePacks(t *testing.T, checkout string) func() {
	t.Helper()
	objects := filepath.Dir(filepath.Dir(looseObject(checkout, strings.Repeat("ab", 20))))
	pack := filepath.Join(objects, "pack")
	aside := pack + "-aside"
	if err := os.Rename(pack, aside); err != nil {
		t.Fatal(err)
	}
	return func() {
		if err := os.Rename(aside, pack); err != nil {
			t.Fatal(err)
		}
	}
}

func moveHeadToAlternate(t *testing.T, child, upstream string) {
	t.Helper()
	oid := strings.TrimSpace(gitOutput(t, child, "rev-parse", "HEAD"))
	src := looseObject(child, oid)
	dst := looseObject(upstream, oid)
	if _, err := os.Lstat(src); err != nil {
		t.Fatalf("HEAD %s is not a loose object in the child: %v", oid, err)
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(src, dst); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(src); err == nil {
		t.Fatal("the commit object is still in the child")
	}
}

func looseObject(checkout, oid string) string {
	gitDir := filepath.Join(checkout, ".git")
	if info, err := os.Lstat(gitDir); err == nil && !info.IsDir() {
		data, _ := os.ReadFile(gitDir)
		rest, _ := strings.CutPrefix(strings.TrimSpace(string(data)), "gitdir:")
		gitDir = strings.TrimSpace(rest)
		if !filepath.IsAbs(gitDir) {
			gitDir = filepath.Join(checkout, gitDir)
		}
	} else if err != nil {
		if gd := os.Getenv("GIT_DIR"); gd != "" {
			gitDir = gd
		}
	}
	common := gitDir
	if data, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil {
		c := strings.TrimSpace(string(data))
		if c != "" {
			if !filepath.IsAbs(c) {
				c = filepath.Join(gitDir, c)
			}
			common = filepath.Clean(c)
		}
	}
	return filepath.Join(common, "objects", oid[:2], oid[2:])
}

func gitOutput(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "core.autocrlf=false"}, args...)...)
	cmd.Dir = dir
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return string(out)
}

func prependSlowGit(t *testing.T) func() {
	t.Helper()
	dir := t.TempDir()
	src := filepath.Join(dir, "slow.go")
	if err := os.WriteFile(src, []byte("package main\nimport (\"os\"; \"time\")\nfunc main() { time.Sleep(5 * time.Second); os.Exit(1) }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	name := "git"
	if runtime.GOOS == "windows" {
		name = "git.exe"
	}
	out := filepath.Join(dir, name)
	cmd := exec.Command("go", "build", "-o", out, src)
	cmd.Env = append(os.Environ(), "GO111MODULE=off")
	if b, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build slow git: %v\n%s", err, b)
	}
	old := os.Getenv("PATH")
	t.Setenv("PATH", dir+string(os.PathListSeparator)+old)
	return func() { t.Setenv("PATH", old) }
}
