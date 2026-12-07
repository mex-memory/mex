package capture

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/gitpath"
)

func TestLongCheckoutCaptureGitReturnsTheRealPath(t *testing.T) {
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
	initArgs := append([]string{"-C", opened.Path}, opened.Config(dir)...)
	initArgs = append(initArgs, "-c", "user.name=Dev", "-c", "user.email=dev@example.com", "init", "-q", "-b", "main")
	init := exec.Command("git", initArgs...)
	if out, err := init.CombinedOutput(); err != nil {
		opened.Close()
		t.Fatalf("git init: %v\n%s", err, out)
	}
	opened.Close()
	text, err := gitInputContext(context.Background(), dir, "", "rev-parse", "--show-toplevel")
	if err != nil {
		t.Fatal(err)
	}
	got := strings.ReplaceAll(strings.TrimSpace(text), "/", `\`)
	want := strings.ReplaceAll(dir, "/", `\`)
	if !strings.EqualFold(got, want) {
		t.Fatalf("toplevel %q, want %q", got, want)
	}
	if strings.Contains(strings.ToLower(got), "mex-git-") {
		t.Fatalf("the junction name leaked: %s", got)
	}
}
