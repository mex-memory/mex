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
	opened := gitpath.Open(dir)
	if len(opened.Path) >= 260 {
		opened.Close()
		t.Skip("no short path for this checkout")
	}
	cmd := exec.Command("git", "-C", opened.Path, "-c", "user.name=Dev", "-c", "user.email=dev@example.com", "-c", "core.autocrlf=false", "init", "-q", "-b", "main")
	if out, err := cmd.CombinedOutput(); err != nil {
		opened.Close()
		t.Fatalf("git init: %v\n%s", err, out)
	}
	commit := exec.Command("git", "-C", opened.Path, "-c", "user.name=Dev", "-c", "user.email=dev@example.com", "-c", "core.autocrlf=false", "commit", "--allow-empty", "-qm", "base")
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
