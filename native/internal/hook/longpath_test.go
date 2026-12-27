package hook

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLongPathRefusalStaysQuiet(t *testing.T) {
	previous := pathBlocksNotice
	t.Cleanup(func() { pathBlocksNotice = previous })
	_, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	pathBlocksNotice = func(string) bool { return true }
	var out, errOut bytes.Buffer
	code := Run([]string{"claude-code", "SessionStart"}, strings.NewReader(sessionStart(root)), &out, &errOut, env)
	assertEmptyReply(t, code, out.String())
	if errOut.Len() != 0 {
		t.Fatalf("the hook spoke: %s", errOut.String())
	}
	if strings.Contains(out.String(), "off here") || strings.Contains(out.String(), "not a git") || strings.Contains(out.String(), "not tracked") {
		t.Fatalf("the refusal was explained as an ordinary folder: %s", out.String())
	}
	home := env("HOME")
	if entries, err := os.ReadDir(filepath.Join(home, ".mex", "hook-notices")); err == nil && len(entries) != 0 {
		t.Fatalf("a notice was written: %v", entries)
	}
	if _, err := os.Stat(filepath.Join(home, ".mex", "projects")); err == nil {
		t.Fatal("a project id was written")
	}

	pathBlocksNotice = func(string) bool { return false }
	other := repo(t, t.TempDir())
	personHook(t, env, "claude-code", "SessionStart", "s2", other, nil)
	if line, _ := personHook(t, env, "claude-code", "UserPromptSubmit", "s2", other, nil); line != "MEX · Off in this repo · run mex in a terminal to turn it on" {
		t.Fatalf("a checkout git can use lost its notice: %q", line)
	}
}
