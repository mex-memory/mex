package capture

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/mex-memory/mex/native/internal/gitindex"
	"github.com/mex-memory/mex/native/internal/gitpath"
	"github.com/mex-memory/mex/native/internal/proc"
)

// gitTimeout bounds a capture metadata read. Worktree patches share their
// caller's deadline across all Git reads. A test may shorten it.
var gitTimeout = 800 * time.Millisecond

// readSmall reads a small regular file, refusing links and large files.
func readSmall(path string, max int64) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Size() > max {
		return "", errors.New("not a small regular file")
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil || int64(len(data)) > max {
		return "", errors.New("not a small regular file")
	}
	return string(data), nil
}

// gitDirs finds a checkout's git folder and, for a linked worktree, the
// common folder that holds shared refs. Plain file reads: no git process.
func gitDirs(checkout string) (dir, common string, ok bool) {
	dotgit := filepath.Join(checkout, ".git")
	info, err := os.Lstat(dotgit)
	if err != nil {
		return "", "", false
	}
	switch {
	case info.IsDir():
		dir = dotgit
	case info.Mode().IsRegular():
		text, err := readSmall(dotgit, 4096)
		if err != nil {
			return "", "", false
		}
		path, found := strings.CutPrefix(strings.TrimSpace(text), "gitdir:")
		if !found {
			return "", "", false
		}
		path = strings.TrimSpace(path)
		if !filepath.IsAbs(path) {
			path = filepath.Join(checkout, path)
		}
		dir = filepath.Clean(path)
	default:
		return "", "", false
	}
	common = dir
	if text, err := readSmall(filepath.Join(dir, "commondir"), 4096); err == nil {
		c := strings.TrimSpace(text)
		if !filepath.IsAbs(c) {
			c = filepath.Join(dir, c)
		}
		common = filepath.Clean(c)
	}
	return dir, common, true
}

// Branch is the checked-out branch, or "" on a detached HEAD or no git.
// Only the line ending is stripped: git allows Unicode spaces in a name.
func Branch(checkout string) string {
	dir, _, ok := gitDirs(checkout)
	if !ok {
		return ""
	}
	head, err := readSmall(filepath.Join(dir, "HEAD"), 4096)
	if err != nil {
		return ""
	}
	if line, ended := strings.CutSuffix(head, "\n"); ended {
		head = strings.TrimSuffix(line, "\r")
	}
	ref, found := strings.CutPrefix(head, "ref: refs/heads/")
	if !found || ref == "" || strings.ContainsAny(ref, "\x00\n") {
		return ""
	}
	return ref
}

// Head is the commit the branch points at, from loose or packed refs, or "".
func Head(checkout, branch string) string {
	dir, common, ok := gitDirs(checkout)
	if !ok || branch == "" {
		return ""
	}
	ref := "refs/heads/" + branch
	for _, base := range []string{dir, common} {
		if text, err := readSmall(filepath.Join(base, filepath.FromSlash(ref)), 256); err == nil {
			if sha := strings.TrimSpace(text); isSHA(sha) {
				return sha
			}
		}
	}
	f, err := os.Open(filepath.Join(common, "packed-refs"))
	if err != nil {
		return ""
	}
	defer f.Close()
	scanner := bufio.NewScanner(io.LimitReader(f, 32<<20))
	for scanner.Scan() {
		line := scanner.Text()
		if sha, name, found := strings.Cut(line, " "); found && name == ref && isSHA(sha) {
			return sha
		}
	}
	return ""
}

// commitAtHead is the checked-out commit, including a detached HEAD. It
// reads files only. An unborn branch has none, so a snapshot cannot be
// tied to a tree that does not exist yet.
func commitAtHead(checkout string) string {
	if branch := Branch(checkout); branch != "" {
		if sha := Head(checkout, branch); sha != "" {
			return sha
		}
	}
	dir, _, ok := gitDirs(checkout)
	if !ok {
		return ""
	}
	head, err := readSmall(filepath.Join(dir, "HEAD"), 4096)
	if err != nil {
		return ""
	}
	if sha := strings.TrimSpace(head); isSHA(sha) {
		return sha
	}
	return ""
}

func isSHA(s string) bool {
	if len(s) != 40 && len(s) != 64 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// git reads metadata without invoking configured monitors, hooks, pagers,
// signature verifiers or network helpers. Inherited Git routing and command
// configuration cannot redirect the read. Status also checks for content
// filters below, since those cannot be disabled with one fixed config key.
func git(checkout string, args ...string) (string, error) {
	return gitInput(checkout, "", args...)
}

func gitInput(checkout, input string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), gitTimeout)
	defer cancel()
	return gitInputContext(ctx, checkout, input, args...)
}

// gitCalls counts git processes started by this package. Tests use it to
// prove a read-only command never starts one.
var gitCalls atomic.Int64

func GitCalls() int64 { return gitCalls.Load() }

func gitInputContext(ctx context.Context, checkout, input string, args ...string) (string, error) {
	gitCalls.Add(1)
	// A checkout past 260 characters is a short junction for this call only.
	// The text git returns names that junction, so it is mapped back first.
	opened := gitpath.Open(checkout)
	defer opened.Close()
	// --no-optional-locks, with GIT_OPTIONAL_LOCKS=0, keeps a diff from
	// refreshing the index, so a listing of new files can run beside it.
	prefix := []string{"--no-pager", "--no-optional-locks", "--no-replace-objects", "--literal-pathspecs", "-C", opened.Path,
		"-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + os.DevNull,
		"-c", "log.showSignature=false", "-c", "submodule.recurse=false",
		"-c", "protocol.allow=never", "-c", "maintenance.auto=false", "-c", "gc.auto=0"}
	prefix = append(prefix, opened.Config(checkout)...)
	cmd := proc.Hide(exec.CommandContext(ctx, "git", append(prefix, args...)...))
	if input != "" {
		cmd.Stdin = strings.NewReader(input)
	}
	for _, value := range os.Environ() {
		key, _, _ := strings.Cut(value, "=")
		// Keep the user's config locations for author identity and filter
		// detection, but discard injected config, routing and trace sinks.
		if strings.HasPrefix(strings.ToUpper(key), "GIT_") && key != "GIT_CONFIG_GLOBAL" && key != "GIT_CONFIG_SYSTEM" && key != "GIT_CONFIG_NOSYSTEM" {
			continue
		}
		cmd.Env = append(cmd.Env, value)
	}
	cmd.Env = append(cmd.Env, "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", "GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL=", "LC_ALL=C")
	out := &gitOutput{}
	cmd.Stdout = out
	// Git's complaint stays in the error. The hook must not pass it through
	// to the agent, and a path-limit refusal has to be readable on the error.
	stderr := &stderrCap{max: 4096}
	cmd.Stderr = stderr
	err := cmd.Run()
	if exit, ok := err.(*exec.ExitError); ok {
		if len(exit.Stderr) == 0 {
			exit.Stderr = stderr.buf.Bytes()
		}
		exit.Stderr = []byte(opened.Rewrite(string(exit.Stderr)))
	}
	if out.exceeded {
		return "", errors.New("git metadata exceeds its limit")
	}
	return opened.Rewrite(out.buffer.String()), err
}

// Bound history, status and raw object reads before buffering their output.
type gitOutput struct {
	buffer   bytes.Buffer
	exceeded bool
}

// stderrCap keeps the start of git's message and does not fail the write.
type stderrCap struct {
	buf bytes.Buffer
	max int
}

func (s *stderrCap) Write(p []byte) (int, error) {
	if room := s.max - s.buf.Len(); room > 0 {
		if len(p) > room {
			p = p[:room]
		}
		_, _ = s.buf.Write(p)
	}
	return len(p), nil
}

func (b *gitOutput) Write(p []byte) (int, error) {
	if len(p) > (1<<20)-b.buffer.Len() {
		b.exceeded = true
		return 0, errors.New("git metadata exceeds its limit")
	}
	return b.buffer.Write(p)
}

// Uncommitted lists changed and untracked file names, at most limit of them,
// and how many there are in all. ok is false when git couldn't say.
func Uncommitted(checkout string, limit int) (names []string, total int, ok bool) {
	// Inspecting submodule dirtiness would run Git inside another repo with
	// its own filters. Do not report that uninspected tree as clean either.
	index, err := git(checkout, "ls-files", "--stage", "-z")
	if err != nil {
		return nil, 0, false
	}
	var paths strings.Builder
	for _, entry := range strings.Split(index, "\x00") {
		if entry == "" {
			continue
		}
		if strings.HasPrefix(entry, "160000 ") {
			return nil, 0, false
		}
		_, path, found := strings.Cut(entry, "\t")
		if !found {
			return nil, 0, false
		}
		paths.WriteString(path)
		paths.WriteByte(0)
	}
	// Installed tools often register filters globally even in repositories
	// that never use them. Only active filters on tracked paths can execute
	// during status. check-attr reads attributes without running the filters.
	if !statusFiltersSafe(func(input string, args ...string) (string, error) {
		return gitInput(checkout, input, args...)
	}, paths.String()) {
		return nil, 0, false
	}
	out, err := git(checkout, "status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=all")
	if err != nil {
		return nil, 0, false
	}
	parts := strings.Split(out, "\x00")
	for i := 0; i < len(parts); i++ {
		p := parts[i]
		if len(p) < 4 {
			continue
		}
		name := p[3:]
		if p[0] == 'R' || p[0] == 'C' {
			i++ // the rename's source follows
		}
		total++
		if len(names) < limit {
			names = append(names, name)
		}
	}
	return names, total, true
}

func statusFiltersSafe(run func(string, ...string) (string, error), paths string) bool {
	filters, err := run("", "config", "--includes", "--null", "--name-only", "--get-regexp", `^filter\..*\.(clean|process)$`)
	if err != nil {
		var exit *exec.ExitError
		return filters == "" && errors.As(err, &exit) && exit.ExitCode() == 1
	}
	drivers := map[string]bool{}
	for _, key := range strings.Split(filters, "\x00") {
		if key == "" {
			continue
		}
		name := strings.TrimPrefix(key, "filter.")
		name = name[:strings.LastIndexByte(name, '.')]
		drivers[name] = true
	}
	if paths == "" {
		return true
	}
	attributes, err := run(paths, "check-attr", "-z", "--stdin", "filter")
	if err != nil || !strings.HasSuffix(attributes, "\x00") {
		return false
	}
	fields := strings.Split(strings.TrimSuffix(attributes, "\x00"), "\x00")
	if len(fields)%3 != 0 {
		return false
	}
	for i := 0; i < len(fields); i += 3 {
		if fields[i+1] != "filter" || drivers[fields[i+2]] {
			return false
		}
	}
	return true
}

// WorktreePatch reads a zero-context diff for the named files. Files outside
// Git's index, or in a checkout with an unborn HEAD, have no patch baseline.
func WorktreePatch(ctx context.Context, checkout string, paths []string) (patch string, whole []string, ok bool) {
	if _, _, ok := gitDirs(checkout); !ok {
		return "", nil, false
	}
	run := func(input string, args ...string) (string, error) {
		return gitInputContext(ctx, checkout, input, args...)
	}
	listed, err := run("", append([]string{"ls-files", "--cached", "-z", "--"}, paths...)...)
	if err != nil {
		return "", nil, false
	}
	known := map[string]bool{}
	for _, path := range strings.Split(listed, "\x00") {
		known[path] = true
	}
	var tracked []string
	for _, path := range paths {
		if known[path] {
			tracked = append(tracked, path)
		} else {
			whole = append(whole, path)
		}
	}
	if len(tracked) == 0 {
		return "", whole, true
	}
	if !statusFiltersSafe(run, strings.Join(tracked, "\x00")+"\x00") {
		return "", nil, false
	}
	args := []string{"diff", "-U0", "--inter-hunk-context=0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
		"--ignore-submodules=all", "--no-relative", "--word-diff=none", "--src-prefix=a/", "--dst-prefix=b/", "HEAD", "--"}
	patch, err = run("", append(args, tracked...)...)
	if err == nil {
		return patch, whole, true
	}
	// Distinguish an unborn branch from a broken index, failed diff, or
	// unavailable Git. show-ref --exists returns 2 for a missing ref.
	ref, err := run("", "symbolic-ref", "--quiet", "HEAD")
	if err == nil && strings.HasPrefix(ref, "refs/heads/") {
		_, err = run("", "show-ref", "--exists", strings.TrimSpace(ref))
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() == 2 {
			return "", paths, true
		}
	}
	return "", nil, false
}

// gitUnanswered is a timeout, a signal, or a start that never produced an exit
// code. A numeric exit, including "no such ref", is an answer.
func gitUnanswered(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return true
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return exit.ProcessState != nil && !exit.ProcessState.Exited()
	}
	return true
}

// wideTreeDirs is how many tracked directories still fit in one untracked
// listing beside the diff. A django-shaped tree of about 1,200 directories
// finished both together in under half a second; a tree of about 2,000
// directories did not, and waiting on the listing can cancel the diff.
const wideTreeDirs = 1600

// WorktreeSnapshot is one zero-context diff of everything the worktree has
// changed, plus untracked files gitignore does not hide. ok is false when
// git cannot be read or a content filter might run: a wide diff would run
// that filter, so the caller diffs named paths instead.
func WorktreeSnapshot(ctx context.Context, checkout string) (patch string, untracked []string, ok bool) {
	shot := takeTree(ctx, checkout, nil, wideTreeDirs)
	return shot.patch, shot.untracked, shot.ok
}

func worktreeSnapshot(ctx context.Context, checkout string, dirs []string, dirLimit int) (patch string, untracked []string, ok bool) {
	shot := takeTree(ctx, checkout, dirs, dirLimit)
	return shot.patch, shot.untracked, shot.ok
}

// treeShot is one worktree read. complete means the untracked list is the
// whole tree. save is false when that list failed and must not be reused.
type treeShot struct {
	patch     string
	untracked []string
	ok        bool
	complete  bool
	hints     []string
	save      bool
}

func takeTree(ctx context.Context, checkout string, dirs []string, dirLimit int) treeShot {
	if ctx.Err() != nil {
		return treeShot{}
	}
	gitDir, _, found := gitDirs(checkout)
	if !found {
		return treeShot{}
	}
	run := func(input string, args ...string) (string, error) {
		return gitInputContext(ctx, checkout, input, args...)
	}
	// A filter driver in the gitconfig does nothing until an attributes file
	// assigns it. Repos that never do can skip the git process that would
	// check; the diff budget fits one startup, not a check plus a diff.
	if diffFiltersPossible(checkout, gitDir) {
		filters, err := run("", "config", "--includes", "--null", "--name-only", "--get-regexp", `^filter\..*\.(clean|process)$`)
		if err != nil {
			var exit *exec.ExitError
			if filters != "" || !errors.As(err, &exit) || exit.ExitCode() != 1 {
				return treeShot{}
			}
		} else if strings.Trim(filters, "\x00") != "" {
			listed, err := run("", "ls-files", "--stage", "-z")
			if err != nil || ctx.Err() != nil {
				return treeShot{}
			}
			var paths strings.Builder
			for _, entry := range strings.Split(listed, "\x00") {
				if entry == "" || strings.HasPrefix(entry, "160000 ") {
					continue
				}
				_, path, cut := strings.Cut(entry, "\t")
				if !cut {
					return treeShot{}
				}
				paths.WriteString(path)
				paths.WriteByte(0)
			}
			if !statusFiltersSafe(run, paths.String()) {
				return treeShot{}
			}
		}
	}
	// The diff and the untracked listing overlap. Optional locks are off, so
	// they do not take turns on the index. The diff is kept when the listing
	// is cut off: a wide tree only lists directories the command touched.
	wide := indexWiderThan(gitDir, dirLimit)
	var hints []string
	wantList := !wide
	if wide {
		hints = cleanUntrackedHints(checkout, dirs)
		wantList = len(hints) > 0
	}
	type gitResult struct {
		out string
		err error
	}
	diffCh := make(chan gitResult, 1)
	listCh := make(chan gitResult, 1)
	go func() {
		args := []string{"diff", "-U0", "--inter-hunk-context=0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
			"--ignore-submodules=all", "--no-relative", "--word-diff=none", "--src-prefix=a/", "--dst-prefix=b/", "HEAD"}
		out, err := run("", args...)
		diffCh <- gitResult{out, err}
	}()
	go func() {
		if !wantList {
			listCh <- gitResult{}
			return
		}
		args := []string{"ls-files", "--others", "--exclude-standard", "-z"}
		if len(hints) > 0 {
			args = append(args, "--")
			args = append(args, hints...)
		}
		out, err := run("", args...)
		listCh <- gitResult{out, err}
	}()
	diffRes := <-diffCh
	listRes := <-listCh
	if diffRes.err != nil {
		return treeShot{}
	}
	shot := treeShot{patch: diffRes.out, ok: true, hints: hints}
	// A listing that was not run, or that failed, is not the whole tree.
	// The diff still stands. Another process must not reuse the gap.
	if !wantList || listRes.err != nil {
		shot.save = !wantList
		return shot
	}
	for _, path := range strings.Split(listRes.out, "\x00") {
		if path == "" || !filepath.IsLocal(filepath.FromSlash(path)) {
			continue
		}
		shot.untracked = append(shot.untracked, path)
	}
	shot.save = true
	shot.complete = !wide
	return shot
}

// indexWiderThan reports that the index has more tracked directories than
// limit. A missing index is not wider: the listing is cheap. Any other
// unreadable index is wider, so the caller does not walk a tree it cannot size.
func indexWiderThan(gitDir string, limit int) bool {
	if limit < 0 {
		return true
	}
	n := 0
	seen := map[string]struct{}{}
	err := gitindex.Each(filepath.Join(gitDir, "index"), func(name string) bool {
		dir := ""
		if i := strings.LastIndex(name, "/"); i >= 0 {
			dir = name[:i]
		}
		if _, ok := seen[dir]; ok {
			return true
		}
		seen[dir] = struct{}{}
		n++
		return n <= limit
	})
	if errors.Is(err, os.ErrNotExist) {
		return false
	}
	if err != nil {
		return true
	}
	return n > limit
}

// cleanUntrackedHints keeps checkout-relative directories, at most 32.
// A file path becomes its parent. The checkout root is left out: listing it
// is a full walk.
func cleanUntrackedHints(checkout string, dirs []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, dir := range dirs {
		if len(out) >= 32 {
			break
		}
		rel := dir
		if filepath.IsAbs(dir) {
			got, err := filepath.Rel(checkout, dir)
			if err != nil {
				continue
			}
			rel = got
		}
		rel = strings.Trim(filepath.ToSlash(rel), "/")
		if rel == "" || rel == "." || strings.HasPrefix(rel, "../") || strings.Contains(rel, "/../") {
			continue
		}
		if !filepath.IsLocal(filepath.FromSlash(rel)) {
			continue
		}
		full := filepath.Join(checkout, filepath.FromSlash(rel))
		if info, err := os.Lstat(full); err == nil && info.Mode().IsRegular() {
			rel = filepath.ToSlash(filepath.Dir(rel))
			if rel == "." || rel == "" {
				continue
			}
		}
		if seen[rel] {
			continue
		}
		seen[rel] = true
		out = append(out, rel)
	}
	return out
}

// diffFiltersPossible reports whether a wide diff might run a clean or
// process filter. A configured filter driver does not run until an
// attributes file assigns it, so the common repo needs no git process to
// decide. Unreadable or unexpected files take the git check.
func diffFiltersPossible(checkout, gitDir string) bool {
	if fileMentions(filepath.Join(gitDir, "info", "attributes"), "filter") || fileMentions(filepath.Join(checkout, ".gitattributes"), "filter") {
		return true
	}
	// Any tracked attributes file, at any depth. An untracked one in a
	// subdirectory is not seen here; walking the tree to find it costs more
	// than the diff budget on a few thousand files. The file is read: a
	// line-ending attributes file does not assign a content filter.
	rels, unknown := indexAttributePaths(filepath.Join(gitDir, "index"))
	if unknown {
		return true
	}
	for _, rel := range rels {
		path := filepath.Join(checkout, filepath.FromSlash(rel))
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || fileMentions(path, "filter") {
			return true
		}
	}
	etc, etcOK := systemGitEtc()
	if !etcOK {
		return true
	}
	if fileMentions(filepath.Join(etc, "gitattributes"), "filter") {
		return true
	}
	for _, path := range userAttributeFiles() {
		if fileMentions(path, "filter") {
			return true
		}
	}
	return configsSetAttributesFile(gitDir, etc)
}

func fileMentions(path, needle string) bool {
	data, err := os.ReadFile(path)
	if err != nil {
		return !os.IsNotExist(err)
	}
	if len(data) > 1<<20 {
		return true
	}
	return bytes.Contains(bytes.ToLower(data), []byte(strings.ToLower(needle)))
}

// indexAttributePaths lists tracked .gitattributes paths. unknown is set when
// the index cannot be read, so the caller asks git instead of guessing.
func indexAttributePaths(path string) (rels []string, unknown bool) {
	err := gitindex.Each(path, func(name string) bool {
		if name == ".gitattributes" || strings.HasSuffix(name, "/.gitattributes") {
			rels = append(rels, name)
		}
		return true
	})
	if err != nil {
		return nil, !os.IsNotExist(err)
	}
	return rels, false
}

func userAttributeFiles() []string {
	var out []string
	if home, err := os.UserHomeDir(); err == nil {
		out = append(out, filepath.Join(home, ".config", "git", "attributes"))
	}
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		out = append(out, filepath.Join(xdg, "git", "attributes"))
	}
	return out
}

func systemGitEtc() (string, bool) {
	git, err := exec.LookPath("git")
	if err != nil {
		return "", false
	}
	dir := filepath.Dir(git)
	for range 4 {
		etc := filepath.Join(dir, "etc")
		if info, err := os.Stat(etc); err == nil && info.IsDir() {
			return etc, true
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	if info, err := os.Stat("/etc/gitconfig"); err == nil && !info.IsDir() {
		return "/etc", true
	}
	return "", false
}

func configsSetAttributesFile(gitDir, etc string) bool {
	paths := []string{filepath.Join(gitDir, "config"), filepath.Join(etc, "gitconfig")}
	if p := os.Getenv("GIT_CONFIG_GLOBAL"); p != "" {
		paths = append(paths, p)
	} else if home, err := os.UserHomeDir(); err == nil {
		paths = append(paths, filepath.Join(home, ".gitconfig"), filepath.Join(home, ".config", "git", "config"))
	}
	if os.Getenv("GIT_CONFIG_NOSYSTEM") != "1" {
		if p := os.Getenv("GIT_CONFIG_SYSTEM"); p != "" {
			paths = append(paths, p)
		}
	}
	for _, path := range paths {
		if fileMentions(path, "attributesfile") {
			return true
		}
	}
	return false
}

// DirtyFiles lists tracked and untracked paths git currently sees as changed.
// ok is false when the checkout has no git directory, git could not be read,
// or a content filter might run while status hashes a file. Deletions are
// left out: there is no worktree file to treat as an edit.
func DirtyFiles(ctx context.Context, checkout string) ([]string, bool) {
	if ctx.Err() != nil {
		return nil, false
	}
	if _, _, ok := gitDirs(checkout); !ok {
		return nil, false
	}
	run := func(input string, args ...string) (string, error) {
		return gitInputContext(ctx, checkout, input, args...)
	}
	if !statusSafe(run) {
		return nil, false
	}
	out, err := run("", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all")
	if err != nil || ctx.Err() != nil {
		return nil, false
	}
	return porcelainPaths(out), true
}

func statusSafe(run func(string, ...string) (string, error)) bool {
	filters, err := run("", "config", "--includes", "--null", "--name-only", "--get-regexp", `^filter\..*\.(clean|process)$`)
	if err != nil {
		var exit *exec.ExitError
		return filters == "" && errors.As(err, &exit) && exit.ExitCode() == 1
	}
	if strings.Trim(filters, "\x00") == "" {
		return true
	}
	// A configured filter can run during status. Refuse unless no tracked
	// path uses one. A submodule is not a file this scan diffs.
	index, err := run("", "ls-files", "--stage", "-z")
	if err != nil {
		return false
	}
	var paths strings.Builder
	for _, entry := range strings.Split(index, "\x00") {
		if entry == "" || strings.HasPrefix(entry, "160000 ") {
			continue
		}
		_, path, found := strings.Cut(entry, "\t")
		if !found {
			return false
		}
		paths.WriteString(path)
		paths.WriteByte(0)
	}
	return statusFiltersSafe(run, paths.String())
}

func porcelainPaths(out string) []string {
	parts := strings.Split(out, "\x00")
	var names []string
	seen := map[string]bool{}
	for i := 0; i < len(parts); i++ {
		p := parts[i]
		if len(p) < 4 || p[2] != ' ' {
			continue
		}
		xy, name := p[:2], p[3:]
		if xy[0] == 'R' || xy[0] == 'C' {
			i++ // the source path follows, with no status columns of its own
		}
		if name == "" || seen[name] || xy[0] == 'D' || xy[1] == 'D' || !filepath.IsLocal(filepath.FromSlash(name)) {
			continue
		}
		seen[name] = true
		names = append(names, name)
	}
	return names
}

// defaultBranch is the remote's default branch, else a local main or master.
// known is false when git did not answer: the caller must not treat that as
// "there is no default branch".
func defaultBranch(checkout string) (ref, name string, known bool) {
	out, err := git(checkout, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD")
	if gitUnanswered(err) {
		return "", "", false
	}
	if err == nil {
		r := strings.TrimSpace(out)
		return r, strings.TrimPrefix(r, "refs/remotes/origin/"), true
	}
	for _, n := range []string{"main", "master"} {
		_, err = git(checkout, "rev-parse", "--verify", "--quiet", "refs/heads/"+n)
		if gitUnanswered(err) {
			return "", "", false
		}
		if err == nil {
			return "refs/heads/" + n, n, true
		}
	}
	return "", "", true
}

// Merged reports whether the branch's commit is already in the default
// branch. known is false when git did not answer, which is not "not merged".
// A branch with no commits of its own counts as not merged when that is known.
func Merged(checkout, branch, head string) (merged, known bool) {
	ref, name, known := defaultBranch(checkout)
	if !known {
		return false, false
	}
	if ref == "" || name == branch || head == "" {
		return false, true
	}
	// A branch still at the commit it was created on has nothing of its own
	// to merge, even after the default branch moves on.
	out, err := git(checkout, "reflog", "show", "--format=%H", "refs/heads/"+branch, "--")
	if gitUnanswered(err) {
		return false, false
	}
	if err == nil {
		lines := strings.Fields(out)
		if len(lines) > 0 && lines[len(lines)-1] == head {
			return false, true
		}
	}
	_, err = git(checkout, "merge-base", "--is-ancestor", head, ref)
	if gitUnanswered(err) {
		return false, false
	}
	return err == nil, true
}
