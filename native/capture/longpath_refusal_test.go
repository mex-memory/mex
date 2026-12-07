package capture

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/gitpath"
)

func TestCaptureKeepsAPathRefusalQuiet(t *testing.T) {
	dir := t.TempDir()
	shim := t.TempDir()
	message := "fatal: Invalid path 'C:/src/checkout': Filename too long"
	if runtime.GOOS == "windows" {
		body := "@echo off\r\necho " + message + " 1>&2\r\nexit /b 128\r\n"
		if err := os.WriteFile(filepath.Join(shim, "git.cmd"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	} else {
		body := "#!/bin/sh\necho " + message + " >&2\nexit 128\n"
		if err := os.WriteFile(filepath.Join(shim, "git"), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", shim+string(os.PathListSeparator)+os.Getenv("PATH"))
	_, err := gitInputContext(context.Background(), dir, "", "status", "--porcelain")
	var exit *exec.ExitError
	if !errors.As(err, &exit) || !gitpath.LongPathRefusal(string(exit.Stderr)) {
		t.Fatalf("the refusal was not kept on the error: %v", err)
	}
	if strings.Contains(string(exit.Stderr), "not a git repository") {
		t.Fatal("the path limit was read as not a repository")
	}
}
