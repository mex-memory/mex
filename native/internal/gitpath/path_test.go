package gitpath

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func longDir(t *testing.T) string {
	t.Helper()
	base := t.TempDir()
	dir := filepath.Join(base, "checkout")
	for len(dir) < 300 {
		dir = filepath.Join(dir, "a-folder-name-that-makes-the-root-long")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Skipf("cannot create a long path: %v", err)
	}
	return dir
}

func git(t *testing.T, dir string, args ...string) {
	t.Helper()
	lead := []string{"-c", "user.name=Dev", "-c", "user.email=dev@example.com", "-c", "core.autocrlf=false", "-c", "core.longpaths=true"}
	cmd := exec.Command("git", append(lead, args...)...)
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func TestShortPathIsNotAJunction(t *testing.T) {
	dir := t.TempDir()
	opened := Open(dir)
	defer opened.Close()
	if opened.Path != dir {
		t.Fatalf("a short path was replaced: %s", opened.Path)
	}
	if strings.Contains(opened.Path, "mex-git-") {
		t.Fatal("a short path must not go through a junction")
	}
}

func TestLongCheckoutSkipReasonNamesTheGitVersion(t *testing.T) {
	const version = "git version 2.56.1.windows.1"
	for _, output := range []string{
		"fatal: Filename too long\n",
		"fatal: Invalid path 'C:/src/checkout': Filename too long\n",
		"fatal: cannot change to 'C:/src/checkout': Filename too long\n",
		"fatal: Invalid path 'C:/src/checkout'\n",
	} {
		reason := LongCheckoutSkipReason(output, version)
		if !strings.Contains(reason, version) || !strings.Contains(reason, "even through a junction") {
			t.Fatalf("reason %q for %q", reason, output)
		}
		if !strings.Contains(reason, "260") {
			t.Fatalf("reason does not name the limit: %q", reason)
		}
	}
	for _, output := range []string{
		"fatal: not a git repository: this folder\n",
		"fatal: unable to write loose object\n",
		"",
	} {
		if reason := LongCheckoutSkipReason(output, version); reason != "" {
			t.Fatalf("a different git failure was skipped: %q from %q", reason, output)
		}
	}
}

func TestLongPathRefusalIsOnlyFilenameTooLong(t *testing.T) {
	for _, output := range []string{
		"fatal: Filename too long\n",
		"fatal: Invalid path 'C:/src/checkout': Filename too long\n",
		"fatal: cannot change to 'C:/src/checkout': Filename too long\n",
	} {
		if !LongPathRefusal(output) {
			t.Fatalf("not recognised: %q", output)
		}
	}
	for _, output := range []string{
		"fatal: not a git repository: this folder\n",
		"fatal: Invalid path 'odd name': No such file or directory\n",
		"fatal: detected dubious ownership in repository\n",
	} {
		if LongPathRefusal(output) {
			t.Fatalf("a different failure was a path limit: %q", output)
		}
	}
}

func TestLongCheckoutGitSeesTheRealPath(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("the junction is the Windows path limit")
	}
	dir := longDir(t)
	if reason, err := ProbeLongCheckout(dir); err != nil {
		t.Fatal(err)
	} else if reason != "" {
		t.Skip(reason)
	}
	opened := Open(dir)
	if len(opened.Path) >= 260 {
		t.Fatalf("no short path for %s", dir)
	}
	git(t, opened.Path, "init", "-q", "-b", "main")
	git(t, opened.Path, "commit", "--allow-empty", "-qm", "base")
	opened.Close()

	again := Open(dir)
	defer again.Close()
	cmd := exec.Command("git", "-C", again.Path, "rev-parse", "--show-toplevel")
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	got := strings.ReplaceAll(strings.TrimSpace(again.Rewrite(string(out))), "/", `\`)
	want, err := filepath.EvalSymlinks(dir)
	if err != nil {
		want = dir
	}
	want = strings.ReplaceAll(want, "/", `\`)
	dirSlash := strings.ReplaceAll(dir, "/", `\`)
	if !strings.EqualFold(got, want) && !strings.EqualFold(got, dirSlash) {
		t.Fatalf("toplevel %q, want %q", got, dir)
	}
	if strings.Contains(strings.ToLower(got), "mex-git-") {
		t.Fatalf("the junction name leaked: %s", got)
	}
}

func TestLongCheckoutConfigIsOnlyForALongPath(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("the junction is the Windows path limit")
	}
	dir := longDir(t)
	opened := Open(dir)
	defer opened.Close()
	got := opened.Config(dir)
	if len(got) != 2 || got[0] != "-c" || got[1] != "core.longpaths=true" {
		t.Fatalf("a long checkout must let git use the real path, got %q", got)
	}
	if !strings.Contains(strings.ToLower(opened.Path), "mex-git-") {
		t.Fatal("a long checkout was not given a junction")
	}
	short := t.TempDir()
	plain := Open(short)
	defer plain.Close()
	if cfg := plain.Config(short); len(cfg) != 0 {
		t.Fatalf("a short checkout must not change git's path config, got %q", cfg)
	}
}
