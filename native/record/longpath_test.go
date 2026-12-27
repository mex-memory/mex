package record

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/gitpath"
)

func longCheckout(t *testing.T) string {
	t.Helper()
	if runtime.GOOS != "windows" {
		t.Skip("the junction is the Windows path limit")
	}
	base := t.TempDir()
	dir := filepath.Join(base, "checkout")
	for len(dir) < 300 {
		dir = filepath.Join(dir, "a-folder-name-that-makes-the-root-long")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Skipf("cannot create a long path: %v", err)
	}
	if reason, err := gitpath.ProbeLongCheckout(dir); err != nil {
		t.Fatal(err)
	} else if reason != "" {
		t.Skip(reason)
	}
	opened := gitpath.Open(dir)
	if len(opened.Path) >= 260 {
		opened.Close()
		t.Skip("no short path for this checkout")
	}
	gitArgs := func(args ...string) *exec.Cmd {
		lead := append([]string{"-C", opened.Path}, opened.Config(dir)...)
		lead = append(lead, "-c", "user.name=Dev", "-c", "user.email=dev@example.com", "-c", "core.autocrlf=false")
		return exec.Command("git", append(lead, args...)...)
	}
	cmd := gitArgs("init", "-q", "-b", "main")
	if out, err := cmd.CombinedOutput(); err != nil {
		opened.Close()
		t.Fatalf("git init: %v\n%s", err, out)
	}
	commit := gitArgs("commit", "--allow-empty", "-qm", "base")
	if out, err := commit.CombinedOutput(); err != nil {
		opened.Close()
		t.Fatalf("git commit: %v\n%s", err, out)
	}
	opened.Close()
	return dir
}

func TestResolveProjectOnALongCheckout(t *testing.T) {
	dir := longCheckout(t)
	id, err := ResolveProject(dir)
	if err != nil {
		t.Fatal(err)
	}
	if id.Kind != "git" || !strings.HasPrefix(id.ID, "g-") {
		t.Fatalf("a long checkout must still be its git id, got %+v", id)
	}
	if strings.Contains(strings.ToLower(id.RootPath), "mex-git-") || strings.Contains(id.ID, "mex-git-") {
		t.Fatalf("the junction name leaked into the identity: %+v", id)
	}
}
