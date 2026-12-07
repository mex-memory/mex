package shellparse

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
)

func testRepo(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	git := func(args ...string) {
		t.Helper()
		c := exec.Command("git", append([]string{"-C", root, "-c", "user.name=mex", "-c", "user.email=fixture@example.com"}, args...)...)
		c.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_CONFIG_NOSYSTEM=1")
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	git("init", "-q", "-b", "main")
	git("config", "core.autocrlf", "false")
	if err := os.Mkdir(filepath.Join(root, "src"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "scripts"), 0o700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"src/a.ts":    "export const a = 1\n",
		"src/gone.ts": "export const gone = 1\n",
		"feature":     "not a branch file\n",
	} {
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(name)), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	git("add", "-A")
	git("commit", "-q", "-m", "base")
	git("branch", "other-branch")
	git("branch", "feature")
	if err := os.Remove(filepath.Join(root, "src", "gone.ts")); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestCheckoutOfAPathIsAnEdit(t *testing.T) {
	root := testRepo(t)
	got := Writes("git checkout src/a.ts", root)
	want := []Write{{Path: Resolve(root, "src/a.ts")}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("path checkout: %#v", got)
	}
	if TreeMoveAt("git checkout src/a.ts", root) {
		t.Fatal("a path checkout was a tree move")
	}
	if !TreeMove("git checkout src/a.ts") || Writes("git checkout src/a.ts", "") != nil {
		t.Fatal("without a checkout, checkout of a name must stay a tree move and name nothing")
	}
	if !TreeMoveAt("git checkout other-branch", root) || Writes("git checkout other-branch", root) != nil {
		t.Fatal("a branch checkout was treated as a path")
	}
	if !TreeMoveAt("git checkout no/such.ts", root) || Writes("git checkout no/such.ts", root) != nil {
		t.Fatal("a missing path was treated as a path checkout")
	}
	if !TreeMoveAt("git checkout feature", root) || Writes("git checkout feature", root) != nil {
		t.Fatal("a branch that shares a file's name was treated as the file")
	}
	got = Writes("git checkout other-branch src/a.ts", root)
	if !reflect.DeepEqual(got, want) || TreeMoveAt("git checkout other-branch src/a.ts", root) {
		t.Fatalf("checkout of a path from a tree: move %v writes %#v", TreeMoveAt("git checkout other-branch src/a.ts", root), got)
	}
	got = Writes("git checkout HEAD src/a.ts", root)
	if !reflect.DeepEqual(got, want) || TreeMoveAt("git checkout HEAD src/a.ts", root) {
		t.Fatalf("checkout of a path from HEAD: %#v", got)
	}
	got = Writes("git checkout src/gone.ts", root)
	if !reflect.DeepEqual(got, []Write{{Path: Resolve(root, "src/gone.ts")}}) || TreeMoveAt("git checkout src/gone.ts", root) {
		t.Fatalf("deleted file still in the index: %#v", got)
	}
	if TreeMoveAt("git checkout .", root) || Writes("git checkout .", root) != nil {
		t.Fatal("checkout of . was a branch switch or named a file")
	}
	if TreeMoveAt("git checkout -q src/a.ts", root) || !reflect.DeepEqual(Writes("git checkout -q src/a.ts", root), want) {
		t.Fatal("a quiet path checkout was missed")
	}
	if !TreeMoveAt("git checkout -b new src/a.ts", root) || Writes("git checkout -b new src/a.ts", root) != nil {
		t.Fatal("-b was treated as a path checkout")
	}
}

func TestDiscoverFollowsEachCommand(t *testing.T) {
	root := testRepo(t)
	discover, block := Discover("git stash && node scripts/fix.js", root)
	if !discover || !block {
		t.Fatalf("stash beside a script: discover %v block %v", discover, block)
	}
	discover, block = Discover("git checkout other-branch && node scripts/fix.js", root)
	if !discover || block {
		t.Fatalf("branch checkout beside a script: discover %v block %v", discover, block)
	}
	discover, block = Discover("git stash pop", root)
	if discover || !block {
		t.Fatalf("stash alone: discover %v block %v", discover, block)
	}
	discover, block = Discover("git checkout other-branch", root)
	if discover || block {
		t.Fatalf("branch checkout: discover %v block %v", discover, block)
	}
	discover, block = Discover("git checkout src/a.ts", root)
	if !discover || block {
		t.Fatalf("path checkout: discover %v block %v", discover, block)
	}
	discover, block = Discover("git log -1", root)
	if discover || block {
		t.Fatalf("read-only: discover %v block %v", discover, block)
	}
}

func TestHintDirsStayOffTheCheckoutRoot(t *testing.T) {
	root := testRepo(t)
	got := HintDirs("node scripts/fix.js", root)
	want := filepath.Clean(filepath.Join(root, "scripts"))
	if len(got) != 1 || filepath.Clean(got[0]) != want {
		t.Fatalf("hints: %v", got)
	}
	for _, dir := range HintDirs("git checkout src/a.ts", root) {
		if filepath.Clean(dir) == filepath.Clean(root) {
			t.Fatal("hinted the checkout root")
		}
	}
}
