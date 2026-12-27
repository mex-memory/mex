package crossing

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/filelock"
)

func TestFileOverOneMegabyteIsHashedUntilItsOwnCommit(t *testing.T) {
	root := t.TempDir()
	record := t.TempDir()
	body := bytes.Repeat([]byte("x"), 1<<20+1)
	body[0] = 'a'
	path := filepath.Join(root, "apps", "api", "dates.ts")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, body, 0o600); err != nil {
		t.Fatal(err)
	}
	git(t, root, "init")
	git(t, root, "add", "apps/api/dates.ts")
	git(t, root, "commit", "-m", "base")
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	snap := Open(record, root).rules["mx_layer1"].Files[0]
	if snap.Content == "large" || snap.Content == "unreadable" || len(snap.Content) != 64 {
		t.Fatalf("a file just over 1MB must be hashed, got %q", snap.Content)
	}
	body[len(body)-1] = 'Z'
	if err := os.WriteFile(path, body, 0o600); err != nil {
		t.Fatal(err)
	}
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("an uncommitted edit of a hashed file must keep the rule")
	}
	write(t, root, "README", "note\n")
	git(t, root, "add", "README")
	git(t, root, "commit", "-m", "unrelated")
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("an unrelated commit must not release a large file's crossing")
	}
	git(t, root, "add", "apps/api/dates.ts")
	git(t, root, "commit", "-m", "cross")
	if Open(record, root).Keeps("mx_layer1") {
		t.Fatal("committing the hashed file must release the rule")
	}
}

func TestUnhashableFileIsNotReleasedByAReadableCommit(t *testing.T) {
	previous := hashLimit
	hashLimit = 32
	t.Cleanup(func() { hashLimit = previous })
	root := t.TempDir()
	record := t.TempDir()
	write(t, root, "apps/api/dates.ts", strings.Repeat("x", 64)+"\n")
	git(t, root, "init")
	git(t, root, "add", "apps/api/dates.ts")
	git(t, root, "commit", "-m", "base")
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	if got := Open(record, root).rules["mx_layer1"].Files[0].Content; got != "large" {
		t.Fatalf("past the hash limit the baseline is large, got %q", got)
	}
	write(t, root, "apps/api/dates.ts", strings.Repeat("y", 64)+"\n")
	write(t, root, "README", "note\n")
	git(t, root, "add", "README")
	git(t, root, "commit", "-m", "unrelated")
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("a commit we can read must not release a file the hook could not hash")
	}
	git(t, root, "add", "apps/api/dates.ts")
	git(t, root, "commit", "-m", "cross")
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("committing an unhashable file must not release it on a guess")
	}
}

func TestStreamedHashMatchesTheLineFeedBlob(t *testing.T) {
	root := t.TempDir()
	raw := []byte("export {}\r\n")
	path := filepath.Join(root, "apps", "api", "dates.ts")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	snap := (&Set{checkout: root}).snapshot("apps/api/dates.ts")
	sum := sha256.Sum256(raw)
	if snap.Content != hex.EncodeToString(sum[:]) || snap.Blob != blobSHA1(raw) || snap.BlobLF != blobSHA1([]byte("export {}\n")) {
		t.Fatalf("streamed hashes: %+v", snap)
	}
	if snap.Blob256 == "" || snap.Blob256LF == "" {
		t.Fatalf("sha256 blobs missing: %+v", snap)
	}
}

func linkGit(t *testing.T, checkout, target string) {
	t.Helper()
	link := filepath.Join(checkout, ".git")
	if err := os.RemoveAll(link); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("this machine cannot make a symlink: %v", err)
	}
}

func TestGitSymlinkInsideTheCheckoutReleasesOnCommit(t *testing.T) {
	root := t.TempDir()
	record := t.TempDir()
	write(t, root, "apps/api/dates.ts", "export {}\n")
	git(t, root, "init")
	git(t, root, "add", "apps/api/dates.ts")
	git(t, root, "commit", "-m", "base")
	real := filepath.Join(root, "gitdir")
	if err := os.Rename(filepath.Join(root, ".git"), real); err != nil {
		t.Fatal(err)
	}
	linkGit(t, root, "gitdir")
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	write(t, root, "apps/api/dates.ts", "import m from 'moment'\n")
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("an uncommitted edit behind a .git symlink must keep the rule")
	}
	write(t, root, "README", "note\n")
	git(t, root, "add", "README")
	git(t, root, "commit", "-m", "unrelated")
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("an unrelated commit must not release a crossing behind a .git symlink")
	}
	git(t, root, "add", "apps/api/dates.ts")
	git(t, root, "commit", "-m", "cross")
	if Open(record, root).Keeps("mx_layer1") {
		t.Fatal("committing the file must release the rule when .git is a symlink")
	}
}

func TestGitSymlinkToAForeignRepoDoesNotRelease(t *testing.T) {
	root := t.TempDir()
	other := t.TempDir()
	record := t.TempDir()
	write(t, root, "apps/api/dates.ts", "export {}\n")
	write(t, other, "apps/api/dates.ts", "export {}\n")
	git(t, root, "init")
	git(t, other, "init")
	git(t, root, "add", "apps/api/dates.ts")
	git(t, root, "commit", "-m", "base")
	git(t, other, "add", "apps/api/dates.ts")
	git(t, other, "commit", "-m", "other")
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	write(t, root, "apps/api/dates.ts", "import m from 'moment'\n")
	// Point this checkout at the other repository's git dir.
	linkGit(t, root, filepath.Join(other, ".git"))
	write(t, other, "apps/api/dates.ts", "import m from 'moment'\n")
	git(t, other, "add", "apps/api/dates.ts")
	git(t, other, "commit", "-m", "foreign")
	calls := 0
	previous := runGitCommand
	runGitCommand = func(ctx context.Context, checkout string, args ...string) ([]byte, error) {
		calls++
		return previous(ctx, checkout, args...)
	}
	t.Cleanup(func() { runGitCommand = previous })
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("a commit in a different repository must not release this checkout's rule")
	}
	if calls != 0 {
		t.Fatalf("a foreign .git symlink must not be asked: %d git calls", calls)
	}
}

func TestGitSymlinkToANonRepoDoesNotAskGit(t *testing.T) {
	root := t.TempDir()
	record := t.TempDir()
	write(t, root, "apps/api/dates.ts", "export {}\n")
	git(t, root, "init")
	git(t, root, "add", "apps/api/dates.ts")
	git(t, root, "commit", "-m", "base")
	if err := Note(record, root, "mx_layer1", "apps/api/dates.ts"); err != nil {
		t.Fatal(err)
	}
	write(t, root, "apps/api/dates.ts", "import m from 'moment'\n")
	plain := filepath.Join(root, "not-a-repo")
	if err := os.WriteFile(plain, []byte("hello\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	linkGit(t, root, plain)
	calls := 0
	previous := runGitCommand
	runGitCommand = func(ctx context.Context, checkout string, args ...string) ([]byte, error) {
		calls++
		return previous(ctx, checkout, args...)
	}
	t.Cleanup(func() { runGitCommand = previous })
	started := time.Now()
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("a .git symlink that is not a repository must not release the rule")
	}
	if calls != 0 {
		t.Fatalf("a non-repo symlink must not ask git: %d calls", calls)
	}
	if time.Since(started) > time.Second {
		t.Fatalf("a symlink loop or a non-repo must fail closed quickly, took %s", time.Since(started))
	}
}

func TestLockMissIsMergedByTheNextRead(t *testing.T) {
	root := t.TempDir()
	record := t.TempDir()
	write(t, root, "apps/api/dates.ts", "export {}\n")
	dest := pathFor(record, canonical(root))
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		t.Fatal(err)
	}
	lock, err := filelock.Lock(context.Background(), dest)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		done <- Note(record, root, "mx_layer1", "apps/api/dates.ts")
	}()
	held := dest + ".held"
	deadline := time.Now().Add(2 * time.Second)
	for {
		entries, _ := os.ReadDir(held)
		if len(entries) > 0 {
			break
		}
		if time.Now().After(deadline) {
			filelock.Unlock(lock)
			t.Fatal("a lock miss must keep the note beside the crossing file")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if data, err := os.ReadFile(dest); err == nil && strings.Contains(string(data), "mx_layer1") {
		filelock.Unlock(lock)
		t.Fatal("the crossing file was written while its lock was held")
	}
	filelock.Unlock(lock)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	write(t, root, "apps/api/dates.ts", "import m from 'moment'\n")
	if !Open(record, root).Keeps("mx_layer1") {
		t.Fatal("the next read must merge the note the lock miss kept")
	}
	if entries, err := os.ReadDir(held); err == nil && len(entries) > 0 {
		t.Fatalf("the side file is still there after it was merged: %d", len(entries))
	}
}
