package capture

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
)

// Share is one worktree snapshot for a hook call. The journal and the rule
// check both ask for it; git runs on the first ask and the second reuses
// the result, including a failure, so a command pays for one read.
type Share struct {
	mu        sync.Mutex
	dirs      []string
	checkout  string
	patch     string
	untracked []string
	ok        bool
	ready     bool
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
	patch, untracked, ok = worktreeSnapshot(ctx, checkout, s.dirs, wideTreeDirs)
	s.checkout = checkout
	s.patch = patch
	s.untracked = append([]string(nil), untracked...)
	s.ok = ok
	s.ready = true
	return s.patch, append([]string(nil), s.untracked...), s.ok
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
