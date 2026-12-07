package capture

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func snapRepo(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	captureGit(t, root, "init", "-q", "-b", "main")
	captureGit(t, root, "config", "user.name", "Alex")
	captureGit(t, root, "config", "user.email", "alex@example.test")
	captureGit(t, root, "config", "core.autocrlf", "false")
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("initial\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	captureGit(t, root, "add", "README.md")
	captureGit(t, root, "commit", "-q", "-m", "initial")
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("revised\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "fresh.ts"), []byte("export const x = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return root
}

func oneSnapshot(t *testing.T, root string) int64 {
	t.Helper()
	before := GitCalls()
	if _, _, ok := WorktreeSnapshot(t.Context(), root); !ok {
		t.Fatal("snapshot")
	}
	n := GitCalls() - before
	if n == 0 {
		t.Fatal("snapshot started no git")
	}
	return n
}

func TestSavedSnapshotIsReused(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := snapRepo(t)
	home := t.TempDir()
	one := oneSnapshot(t, root)
	first := &Share{}
	first.Keep(home, "toolu_a")
	before := GitCalls()
	patch, files, ok := first.Snapshot(t.Context(), root)
	if !ok || !strings.Contains(patch, "+revised") || !containsPath(files, "fresh.ts") {
		t.Fatalf("first snapshot: ok %v patch %q files %v", ok, patch, files)
	}
	if GitCalls()-before != one {
		t.Fatalf("first snapshot started git %d times, one snapshot is %d", GitCalls()-before, one)
	}
	if _, err := os.Stat(filepath.Join(root, "shell-snapshots")); !os.IsNotExist(err) {
		t.Fatal("the snapshot was written into the checkout")
	}
	second := &Share{}
	second.Keep(home, "toolu_a")
	before = GitCalls()
	patch2, files2, ok := second.Snapshot(t.Context(), root)
	if !ok || patch2 != patch || !reflect.DeepEqual(files2, files) || GitCalls() != before {
		t.Fatalf("same call started git or changed: calls %d files %v", GitCalls()-before, files2)
	}
}

func TestSharedSnapshotOutlivesTheCallerDeadline(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := snapRepo(t)
	home := t.TempDir()
	one := oneSnapshot(t, root)
	expired, cancel := context.WithTimeout(context.Background(), time.Nanosecond)
	defer cancel()
	time.Sleep(time.Millisecond)
	first := &Share{}
	first.Keep(home, "toolu_a")
	before := GitCalls()
	patch, files, ok := first.Snapshot(expired, root)
	if !ok || !strings.Contains(patch, "+revised") || !containsPath(files, "fresh.ts") || GitCalls()-before != one {
		t.Fatalf("shared read died with the caller: ok %v calls %d patch %q files %v", ok, GitCalls()-before, patch, files)
	}
	second := &Share{}
	second.Keep(home, "toolu_a")
	before = GitCalls()
	if _, _, ok := second.Snapshot(context.Background(), root); !ok || GitCalls() != before {
		t.Fatalf("the saved snapshot was not reused: ok %v calls %d", ok, GitCalls()-before)
	}
}

func TestSharedSnapshotStopsWhenItsOwnWaitEnds(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := snapRepo(t)
	home := t.TempDir()
	one := oneSnapshot(t, root)
	old := sharedSnapWait
	sharedSnapWait = time.Nanosecond
	t.Cleanup(func() { sharedSnapWait = old })
	first := &Share{}
	first.Keep(home, "toolu_a")
	if _, _, ok := first.Snapshot(context.Background(), root); ok {
		t.Fatal("a snapshot past its wait was kept")
	}
	sharedSnapWait = old
	second := &Share{}
	second.Keep(home, "toolu_a")
	before := GitCalls()
	patch, _, ok := second.Snapshot(context.Background(), root)
	if !ok || !strings.Contains(patch, "+revised") || GitCalls()-before != one {
		t.Fatalf("a timed-out snapshot was reused: ok %v calls %d want %d", ok, GitCalls()-before, one)
	}
}

func TestSnapshotWithoutAKeyStopsWithTheCaller(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := snapRepo(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	before := GitCalls()
	_, _, ok := (&Share{}).Snapshot(ctx, root)
	if ok || GitCalls() != before {
		t.Fatalf("a cancelled read with no key ran: ok %v calls %d", ok, GitCalls()-before)
	}
}

func TestSavedSnapshotRejectsADifferentCall(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := snapRepo(t)
	home := t.TempDir()
	one := oneSnapshot(t, root)
	first := &Share{}
	first.Keep(home, "toolu_a")
	if _, _, ok := first.Snapshot(t.Context(), root); !ok {
		t.Fatal("first")
	}
	other := &Share{}
	other.Keep(home, "toolu_b")
	before := GitCalls()
	patch, _, ok := other.Snapshot(t.Context(), root)
	if !ok || !strings.Contains(patch, "+revised") || GitCalls()-before != one {
		t.Fatalf("different call reused the snapshot: ok %v calls %d want %d", ok, GitCalls()-before, one)
	}
}

func TestSavedSnapshotRejectsAChangedFile(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := snapRepo(t)
	home := t.TempDir()
	one := oneSnapshot(t, root)
	first := &Share{}
	first.Keep(home, "toolu_a")
	if _, _, ok := first.Snapshot(t.Context(), root); !ok {
		t.Fatal("first")
	}
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("revised again\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	again := &Share{}
	again.Keep(home, "toolu_a")
	before := GitCalls()
	patch, _, ok := again.Snapshot(t.Context(), root)
	if !ok || GitCalls()-before != one || !strings.Contains(patch, "+revised again") || strings.Contains(patch, "+revised\n") {
		t.Fatalf("changed file reused the old snapshot: ok %v calls %d patch %q", ok, GitCalls()-before, patch)
	}
}

func TestSavedSnapshotRejectsANewCommit(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := snapRepo(t)
	home := t.TempDir()
	one := oneSnapshot(t, root)
	first := &Share{}
	first.Keep(home, "toolu_a")
	if _, _, ok := first.Snapshot(t.Context(), root); !ok {
		t.Fatal("first")
	}
	captureGit(t, root, "add", "README.md")
	captureGit(t, root, "commit", "-q", "-m", "revise")
	again := &Share{}
	again.Keep(home, "toolu_a")
	before := GitCalls()
	patch, _, ok := again.Snapshot(t.Context(), root)
	if !ok || GitCalls()-before != one || strings.Contains(patch, "+revised") {
		t.Fatalf("new commit reused the old snapshot: ok %v calls %d patch %q", ok, GitCalls()-before, patch)
	}
}

func TestStaleSnapshotIsNotReused(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := snapRepo(t)
	home := t.TempDir()
	one := oneSnapshot(t, root)
	first := &Share{}
	first.Keep(home, "toolu_a")
	if _, _, ok := first.Snapshot(t.Context(), root); !ok {
		t.Fatal("first")
	}
	dir := filepath.Join(home, "shell-snapshots")
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("snapshot file: %v %v", entries, err)
	}
	path := filepath.Join(dir, entries[0].Name())
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var rec snapRecord
	if json.Unmarshal(data, &rec) != nil {
		t.Fatal("record")
	}
	rec.Taken = time.Now().Add(-time.Minute).UnixNano()
	rewritten, err := json.Marshal(rec)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, rewritten, 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Minute)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	stale := filepath.Join(dir, "old.json")
	if err := os.WriteFile(stale, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(stale, old, old); err != nil {
		t.Fatal(err)
	}
	kept := filepath.Join(dir, "fresh.json")
	if err := os.WriteFile(kept, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	again := &Share{}
	again.Keep(home, "toolu_a")
	before := GitCalls()
	if _, _, ok := again.Snapshot(t.Context(), root); !ok || GitCalls()-before != one {
		t.Fatalf("stale snapshot was reused: ok %v calls %d want %d", ok, GitCalls()-before, one)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatal("stale snapshot file was kept")
	}
	if _, err := os.Stat(kept); err != nil {
		t.Fatal("a fresh file was removed")
	}
}

func TestSnapshotFileRejectsADifferentTree(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := snapRepo(t)
	home := t.TempDir()
	first := &Share{}
	first.Keep(home, "toolu_a")
	patch, _, ok := first.Snapshot(t.Context(), root)
	if !ok || !strings.Contains(patch, "+revised") {
		t.Fatal("first")
	}
	dir := filepath.Join(home, "shell-snapshots")
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatal(entries, err)
	}
	path := filepath.Join(dir, entries[0].Name())
	rewrite := func(edit func(*snapRecord)) {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var rec snapRecord
		if json.Unmarshal(data, &rec) != nil {
			t.Fatal("record")
		}
		edit(&rec)
		rewritten, err := json.Marshal(rec)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, rewritten, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	rewrite(func(rec *snapRecord) { rec.Checkout = filepath.Join(root, "other") })
	if _, _, hit := loadSharedSnap(home, root, "toolu_a", nil); hit {
		t.Fatal("a snapshot for another checkout was reused")
	}
	rewrite(func(rec *snapRecord) {
		rec.Checkout = filepath.Clean(root)
		rec.Head = strings.Repeat("ab", 20)
	})
	if _, _, hit := loadSharedSnap(home, root, "toolu_a", nil); hit {
		t.Fatal("a snapshot from another commit was reused")
	}
	rewrite(func(rec *snapRecord) {
		rec.Head = commitAtHead(root)
		rec.Complete = false
		rec.Hints = []string{"keep"}
	})
	if _, _, hit := loadSharedSnap(home, root, "toolu_a", []string{"other"}); hit {
		t.Fatal("a partial snapshot covered a directory it did not list")
	}
	if _, _, hit := loadSharedSnap(home, root, "toolu_a", []string{"keep"}); !hit {
		t.Fatal("a partial snapshot refused a directory it listed")
	}
	rewrite(func(rec *snapRecord) { rec.Complete = true })
	if _, _, hit := loadSharedSnap(home, root, "toolu_a", []string{"other"}); !hit {
		t.Fatal("a full snapshot refused a different hint")
	}
}

func TestSnapshotFileKeepsRawDiffBytes(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := snapRepo(t)
	home := t.TempDir()
	raw := "\xff not a path\n"
	storeSharedSnap(home, root, "toolu_raw", treeShot{ok: true, save: true, complete: true, patch: raw})
	patch, _, hit := loadSharedSnap(home, root, "toolu_raw", nil)
	if !hit || patch != raw {
		t.Fatalf("raw diff bytes were not kept: hit %v %q", hit, patch)
	}
}

func TestParallelSessionsDoNotShare(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := snapRepo(t)
	home := t.TempDir()
	one := oneSnapshot(t, root)
	first := &Share{}
	first.Keep(home, "toolu_a")
	if _, _, ok := first.Snapshot(t.Context(), root); !ok {
		t.Fatal("first")
	}
	before := GitCalls()
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		same := &Share{}
		same.Keep(home, "toolu_a")
		same.Snapshot(context.Background(), root)
	}()
	go func() {
		defer wg.Done()
		other := &Share{}
		other.Keep(home, "toolu_b")
		other.Snapshot(context.Background(), root)
	}()
	wg.Wait()
	if used := GitCalls() - before; used != one {
		t.Fatalf("parallel sessions shared or both read git: calls %d, one snapshot is %d", used, one)
	}
}
