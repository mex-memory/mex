package gitstate

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDetachedHeadOnlyForJudgement(t *testing.T) {
	root := t.TempDir()
	write := func(path, value string) {
		t.Helper()
		path = filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	// A linked checkout keeps its own HEAD outside the working directory.
	write(".git", "gitdir: linked\n")
	for _, n := range []int{40, 64} {
		id := strings.Repeat("a", n)
		for _, suffix := range []string{"", "\n", "\r\n"} {
			write("linked/HEAD", id+suffix)
			if got, ok := ReadForJudgement(root); !ok || got != (Position{Head: id}) {
				t.Fatalf("full detached ID: %+v, %v", got, ok)
			}
			if _, ok := Read(root); ok {
				t.Fatal("a detached commit established ownership")
			}
			if _, ref, ok := ReadWithRef(root); ok || ref != "" {
				t.Fatalf("detached commit supplied a branch: %q", ref)
			}
		}
		for _, invalid := range []string{
			"", id[:12], id[1:], id + "a", " " + id, id + " ", id + "\r", id + "\n\n",
			id + "\x00", id + "\n" + id, id + " refs/heads/main", "ref: " + id,
			strings.ToUpper(id), strings.Repeat("0", n), strings.Repeat("g", n), strings.Repeat("a", 4097),
		} {
			write("linked/HEAD", invalid)
			if _, ok := ReadForJudgement(root); ok {
				t.Fatalf("accepted malformed HEAD %q", invalid)
			}
		}
	}
	const branch = "refs/heads/main"
	write("linked/HEAD", "ref: "+branch+"\n")
	if _, ok := ReadForJudgement(root); ok {
		t.Fatal("accepted an unborn branch")
	}
	if _, ref, ok := ReadWithRef(root); ok || ref != branch {
		t.Fatal("lost the name of an unborn branch")
	}
	id := strings.Repeat("b", 40)
	write("linked/"+branch, id+"\n")
	want := Position{Branch: branch, Head: id}
	if got, ok := ReadForJudgement(root); !ok || got != want {
		t.Fatal("lost the named branch in a judgement")
	}
	if got, ok := Read(root); !ok || got != want {
		t.Fatal("lost ownership of a named branch")
	}
}
