package crossing

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestPathRefusalDoesNotCacheAnEmptyHead(t *testing.T) {
	messages := []string{
		"fatal: Filename too long\n",
		"fatal: Invalid path 'C:/src/checkout': Filename too long\n",
		"fatal: cannot change to 'C:/src/checkout': Filename too long\n",
	}
	for _, message := range messages {
		record, checkout := checkoutNeedingGit(t)
		stubGit(t, &exec.ExitError{Stderr: []byte(message)})
		set := Open(record, checkout)
		if _, ok := set.headCommit(); ok {
			t.Fatalf("%q was read as a commit", message)
		}
		if _, err := os.Stat(pathFor(set.recordDir, set.checkout)); !os.IsNotExist(err) {
			t.Fatalf("%q wrote a head cache: %v", message, err)
		}
	}
	record, checkout := checkoutNeedingGit(t)
	stubGit(t, &exec.ExitError{Stderr: []byte("fatal: not a git repository: this folder\n")})
	set := Open(record, checkout)
	if _, ok := set.headCommit(); ok {
		t.Fatal("not a repository was read as a commit")
	}
	data, err := os.ReadFile(pathFor(set.recordDir, set.checkout))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"heads"`) || !strings.Contains(string(data), `:""`) {
		t.Fatalf("a finished git with no commit must still be cached: %s", data)
	}
}

func TestGitExitKeepsThePathRefusal(t *testing.T) {
	installGitShim(t, "fatal: cannot change to 'C:/src/checkout': Filename too long\n")
	_, err := defaultRunGit(context.Background(), t.TempDir(), "rev-parse", "--verify", "--quiet", "HEAD")
	if !longPathRefusal(err) {
		t.Fatalf("stderr was dropped: %v", err)
	}
	var exit *exec.ExitError
	if !errorsAsExit(err, &exit) || exit.ExitCode() == 0 {
		t.Fatalf("git did not fail: %v", err)
	}
}

func checkoutNeedingGit(t *testing.T) (string, string) {
	t.Helper()
	checkout := t.TempDir()
	gitDir := filepath.Join(checkout, ".git")
	if err := os.MkdirAll(gitDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(gitDir, "HEAD"), []byte("ref: refs/heads/main\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A packed-refs file with no matching line is a ref database the files
	// do not answer, so the head has to be asked of git.
	if err := os.WriteFile(filepath.Join(gitDir, "packed-refs"), []byte("# pack-refs with: peeled fully-peeled sorted\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return t.TempDir(), checkout
}

func stubGit(t *testing.T, err error) {
	t.Helper()
	previous := runGitCommand
	runGitCommand = func(context.Context, string, ...string) ([]byte, error) {
		return nil, err
	}
	t.Cleanup(func() { runGitCommand = previous })
}

func installGitShim(t *testing.T, message string) {
	t.Helper()
	dir := t.TempDir()
	if runtime.GOOS == "windows" {
		body := "@echo off\r\necho " + strings.TrimSpace(message) + " 1>&2\r\nexit /b 128\r\n"
		if err := os.WriteFile(filepath.Join(dir, "git.cmd"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	} else {
		body := "#!/bin/sh\necho " + strings.TrimSpace(message) + " >&2\nexit 128\n"
		path := filepath.Join(dir, "git")
		if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// The shim is first. Replacing PATH would hide the program that runs a
	// Windows command script.
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func errorsAsExit(err error, target **exec.ExitError) bool {
	exit, ok := err.(*exec.ExitError)
	if ok {
		*target = exit
	}
	return ok
}
