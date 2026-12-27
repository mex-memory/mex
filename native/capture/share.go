package capture

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// sharedSnapWait is how long the one snapshot shared by two processes may
// run. Each hook's own budget is shorter than that read on a large tree.
// Stopping it there would throw the result away, and the other process
// would start the same read. A stuck git still ends. A failed read is not
// saved, so the other process reads for itself.
var sharedSnapWait = 2 * time.Second

// Share is one worktree snapshot for a hook call. The journal and the rule
// check both ask for it; git runs on the first ask and the second reuses
// the result, including a failure, so a command pays for one read.
// Claude Code runs those two asks in two processes. Keep names a file under
// the MEX home so the second process can read the first process's snapshot.
type Share struct {
	mu        sync.Mutex
	dirs      []string
	checkout  string
	patch     string
	untracked []string
	ok        bool
	ready     bool
	home      string
	key       string
}

// SetDirs is the directories to search for new files when the tree is too
// wide for a full listing. It does nothing once a snapshot has run.
func (s *Share) SetDirs(dirs []string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ready {
		return
	}
	s.dirs = append([]string(nil), dirs...)
}

// Keep lets another process reuse this snapshot. home is the MEX home.
// key identifies the tool call. An empty key stays in this process only,
// which is what a command with no stable id, and every agent that runs
// both checks in one process, does.
func (s *Share) Keep(home, key string) {
	if s == nil || home == "" || key == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ready {
		return
	}
	s.home = home
	s.key = key
}

// Ready reports whether Snapshot has already run.
func (s *Share) Ready() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ready
}

// Snapshot returns the shared diff and untracked files. A nil share reads
// git itself, which is what tests do when they stub the read.
func (s *Share) Snapshot(ctx context.Context, checkout string) (patch string, untracked []string, ok bool) {
	if s == nil {
		return WorktreeSnapshot(ctx, checkout)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ready && s.checkout == checkout {
		return s.patch, append([]string(nil), s.untracked...), s.ok
	}
	if s.home != "" && s.key != "" {
		if patch, untracked, hit := loadSharedSnap(s.home, checkout, s.key, s.dirs); hit {
			s.remember(checkout, patch, untracked, true)
			return s.patch, append([]string(nil), s.untracked...), true
		}
		// This process is the one that reads git. Finish that read even
		// when the caller has already run out of time, so it can be saved.
		var stop context.CancelFunc
		ctx, stop = context.WithTimeout(context.Background(), sharedSnapWait)
		defer stop()
	}
	shot := takeTree(ctx, checkout, s.dirs, wideTreeDirs)
	s.remember(checkout, shot.patch, shot.untracked, shot.ok)
	if shot.ok && shot.save && s.home != "" && s.key != "" {
		storeSharedSnap(s.home, checkout, s.key, shot)
	}
	return s.patch, append([]string(nil), s.untracked...), s.ok
}

func (s *Share) remember(checkout, patch string, untracked []string, ok bool) {
	s.checkout = checkout
	s.patch = patch
	s.untracked = append([]string(nil), untracked...)
	s.ok = ok
	s.ready = true
}

// SnapshotFiles is the checkout-relative files a snapshot shows as written:
// tracked files with new text, and untracked files. A deletion has no
// worktree file, so it is not an edit.
func SnapshotFiles(patch string, untracked []string) []string {
	seen := map[string]bool{}
	var out []string
	add := func(rel string) {
		rel = filepath.ToSlash(strings.TrimSpace(rel))
		if rel == "" || rel == "." || seen[rel] || !filepath.IsLocal(filepath.FromSlash(rel)) {
			return
		}
		seen[rel] = true
		out = append(out, rel)
	}
	for _, line := range strings.Split(patch, "\n") {
		switch {
		case strings.HasPrefix(line, "+++ b/"):
			add(strings.TrimPrefix(line, "+++ b/"))
		case strings.HasPrefix(line, "Binary files ") && strings.Contains(line, " and b/") && strings.HasSuffix(line, " differ"):
			_, rest, ok := strings.Cut(line, " and b/")
			if ok {
				add(strings.TrimSuffix(rest, " differ"))
			}
		}
	}
	for _, rel := range untracked {
		add(rel)
	}
	return out
}
