package crossing

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/gitstate"
)

func git(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{
		"-c", "core.autocrlf=false",
		"-c", "user.name=Dev",
		"-c", "user.email=dev@example.com",
	}, args...)...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func write(t *testing.T, dir, rel, text string) {
	t.Helper()
	p := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestKeepsAnUncommittedCrossAndReleasesWhenItIsCommitted(t *testing.T) {
	root := t.TempDir()
	record := t.TempDir()
	write(t, root, "apps/api/dates.ts", "export {}\n")
	git(t, root, "init")
	git(t, root, "add", "apps/api/dates.ts")
	git(t, root, "commit", "-m", "base")
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	// The file is still the baseline: nothing to keep.
	if Open(record, root).Keeps("mx_layer1") {
		t.Fatal("a crossing that was reverted, or never edited, must not be kept")
	}
	if Open(record, root).Keeps("mx_other") {
		t.Fatal("a rule that was not crossed must not be kept")
	}

	write(t, root, "apps/api/dates.ts", "import m from 'moment'\nexport {}\n")
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("an uncommitted crossing must keep the rule")
	}

	write(t, root, "README", "note\n")
	git(t, root, "add", "README")
	git(t, root, "commit", "-m", "unrelated")
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("an unrelated commit must not retire a dirty crossing")
	}
	// The commit object may be packed later. Hiding it forces the index path.
	pos, ok := gitstate.Read(root)
	if !ok {
		t.Fatal("no HEAD")
	}
	obj := filepath.Join(root, ".git", "objects", pos.Head[:2], pos.Head[2:])
	aside := obj + ".aside"
	if err := os.Rename(obj, aside); err != nil {
		t.Fatal(err)
	}
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("the index still has the old blob; the crossing stays")
	}
	if err := os.Rename(aside, obj); err != nil {
		t.Fatal(err)
	}

	git(t, root, "add", "apps/api/dates.ts")
	git(t, root, "commit", "-m", "cross")
	if Open(record, root).Keeps("mx_layer1") {
		t.Fatal("a committed crossing must not keep the rule")
	}
	if err := os.Rename(obj, aside); err != nil {
		// The new commit's object is a different file. Hide that one.
		pos, ok = gitstate.Read(root)
		if !ok {
			t.Fatal("no HEAD after commit")
		}
		obj = filepath.Join(root, ".git", "objects", pos.Head[:2], pos.Head[2:])
		aside = obj + ".aside"
		if err := os.Rename(obj, aside); err != nil {
			t.Fatal(err)
		}
	}
	if Open(record, root).Keeps("mx_layer1") {
		t.Fatal("a committed crossing must not keep the rule when only the index can be read")
	}
	if err := os.Rename(aside, obj); err != nil {
		t.Fatal(err)
	}
	write(t, root, "apps/api/clock.ts", "export {}\n")
	if err := Note(record, root, "mx_other", "apps/api/clock.ts"); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(pathFor(record, canonical(root)))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "mx_layer1") {
		t.Fatal("a committed crossing must not stay recorded")
	}
}

func TestOneCommittedFileDoesNotReleaseTheOther(t *testing.T) {
	root := t.TempDir()
	record := t.TempDir()
	write(t, root, "apps/api/dates.ts", "export {}\n")
	write(t, root, "apps/api/clock.ts", "export {}\n")
	git(t, root, "init")
	git(t, root, "add", ".")
	git(t, root, "commit", "-m", "base")
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	if err := Note(record, root, "mx_layer1", "apps/api/clock.ts"); err != nil {
		t.Fatal(err)
	}
	write(t, root, "apps/api/dates.ts", "import m from 'moment'\nexport {}\n")
	write(t, root, "apps/api/clock.ts", "import m from 'moment'\nexport {}\n")
	git(t, root, "add", "apps/api/dates.ts")
	git(t, root, "commit", "-m", "dates only")
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("committing one crossed file must not release the other")
	}
	git(t, root, "add", "apps/api/clock.ts")
	git(t, root, "commit", "-m", "clock too")
	if Open(record, root).Keeps("mx_layer1") {
		t.Fatal("committing every crossed file must release the rule")
	}
}

func TestASecondNoteKeepsTheFirstBaseline(t *testing.T) {
	root := t.TempDir()
	record := t.TempDir()
	write(t, root, "apps/api/dates.ts", "export {}\n")
	write(t, root, "apps/api/clock.ts", "export {}\n")
	git(t, root, "init")
	git(t, root, "add", ".")
	git(t, root, "commit", "-m", "base")
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	if err := Note(record, root, "mx_clock", "apps/api/clock.ts"); err != nil {
		t.Fatal(err)
	}
	write(t, root, "apps/api/dates.ts", "import m from 'moment'\nexport {}\n")
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("noting a second rule before the edit lands must keep the first baseline")
	}
}

func TestKeepsReleasesAFileThatIsGone(t *testing.T) {
	root := t.TempDir()
	record := t.TempDir()
	write(t, root, "apps/api/dates.ts", "export {}\n")
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	write(t, root, "apps/api/dates.ts", "import m from 'moment'\n")
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("without a commit id, a dirty file still keeps the rule")
	}
	if err := os.Remove(filepath.Join(root, "apps", "api", "dates.ts")); err != nil {
		t.Fatal(err)
	}
	if Open(record, root).Keeps("mx_layer1") {
		t.Fatal("a deleted file must not keep the rule")
	}
}

func TestLFBlobMatchesTheNormalizedBytes(t *testing.T) {
	raw := []byte("export {}\r\n")
	snap := fileSnap{Blob: blobSHA1(raw), BlobLF: blobSHA1([]byte("export {}\n"))}
	if !sameBlob(snap.BlobLF, snap) {
		t.Fatal("the line-feed blob is the same committed file")
	}
	if sameBlob(blobSHA1([]byte("other\n")), snap) {
		t.Fatal("a different blob matched the baseline")
	}
}

func TestSHA256CommitReleasesTheCrossing(t *testing.T) {
	root := t.TempDir()
	record := t.TempDir()
	write(t, root, "apps/api/dates.ts", "export {}\n")
	cmd := exec.Command("git", "-c", "core.autocrlf=false", "-c", "user.name=Dev", "-c", "user.email=dev@example.com", "init", "--object-format=sha256")
	cmd.Dir = root
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Skipf("sha256 git repos are unavailable: %v\n%s", err, out)
	}
	git(t, root, "add", "apps/api/dates.ts")
	git(t, root, "commit", "-m", "base")
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	write(t, root, "apps/api/dates.ts", "import m from 'moment'\nexport {}\n")
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("an uncommitted crossing in a sha256 repo must keep the rule")
	}
	git(t, root, "add", "apps/api/dates.ts")
	git(t, root, "commit", "-m", "cross")
	if Open(record, root).Keeps("mx_layer1") {
		t.Fatal("a sha256 commit must not keep the rule in force")
	}
}

func TestUnsafePathsAreNotRecorded(t *testing.T) {
	root := t.TempDir()
	record := t.TempDir()
	if err := Note(record, root, "mx_layer1", "../dates.ts"); err != nil {
		t.Fatal(err)
	}
	if Open(record, root).Keeps("mx_layer1") {
		t.Fatal("a path outside the checkout was recorded")
	}
}
