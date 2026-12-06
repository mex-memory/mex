package capture

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/mex-memory/mex/native/internal/proc"
)

// gitTimeout bounds a capture metadata read. Worktree patches share their
// caller's deadline across all Git reads.
const gitTimeout = 800 * time.Millisecond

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
func Branch(checkout string) string {
	dir, _, ok := gitDirs(checkout)
	if !ok {
		return ""
	}
	head, err := readSmall(filepath.Join(dir, "HEAD"), 4096)
	if err != nil {
		return ""
	}
	ref, found := strings.CutPrefix(strings.TrimSpace(head), "ref: refs/heads/")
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
	prefix := []string{"--no-pager", "--no-replace-objects", "--literal-pathspecs", "-C", checkout,
		"-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + os.DevNull,
		"-c", "log.showSignature=false", "-c", "submodule.recurse=false",
		"-c", "protocol.allow=never", "-c", "maintenance.auto=false", "-c", "gc.auto=0"}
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
	err := cmd.Run()
	if out.exceeded {
		return "", errors.New("git metadata exceeds its limit")
	}
	return out.buffer.String(), err
}

// Bound history, status and raw object reads before buffering their output.
type gitOutput struct {
	buffer   bytes.Buffer
	exceeded bool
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

// WorktreeSnapshot is one zero-context diff of everything the worktree has
// changed, plus untracked files gitignore does not hide. ok is false when
// git cannot be read or a content filter might run: a wide diff would run
// that filter, so the caller diffs named paths instead.
func WorktreeSnapshot(ctx context.Context, checkout string) (patch string, untracked []string, ok bool) {
	if ctx.Err() != nil {
		return "", nil, false
	}
	gitDir, _, ok := gitDirs(checkout)
	if !ok {
		return "", nil, false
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
				return "", nil, false
			}
		} else if strings.Trim(filters, "\x00") != "" {
			listed, err := run("", "ls-files", "--stage", "-z")
			if err != nil || ctx.Err() != nil {
				return "", nil, false
			}
			var paths strings.Builder
			for _, entry := range strings.Split(listed, "\x00") {
				if entry == "" || strings.HasPrefix(entry, "160000 ") {
					continue
				}
				_, path, found := strings.Cut(entry, "\t")
				if !found {
					return "", nil, false
				}
				paths.WriteString(path)
				paths.WriteByte(0)
			}
			if !statusFiltersSafe(run, paths.String()) {
				return "", nil, false
			}
		}
	}
	// Diff first. Listing untracked files walks the tree and, on Windows,
	// can take longer than the budget on a few thousand files. The tracked
	// hunks still count when that listing is cut off. The two are not run
	// together: they lock the index and then neither finishes in time.
	args := []string{"diff", "-U0", "--inter-hunk-context=0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
		"--ignore-submodules=all", "--no-relative", "--word-diff=none", "--src-prefix=a/", "--dst-prefix=b/", "HEAD"}
	patch, err := run("", args...)
	if err != nil {
		return "", nil, false
	}
	others := ""
	// Listing every untracked file walks the worktree. Past a couple of
	// thousand tracked files that walk does not finish inside the diff
	// budget, and waiting for it holds the hook after the tracked diff is
	// already done. Smaller checkouts still list new files.
	if ctx.Err() == nil && indexEntryCount(gitDir) <= 2000 {
		listed, err := run("", "ls-files", "--others", "--exclude-standard", "-z")
		if err == nil && ctx.Err() == nil {
			others = listed
		}
	}
	for _, path := range strings.Split(others, "\x00") {
		if path == "" || !filepath.IsLocal(filepath.FromSlash(path)) {
			continue
		}
		untracked = append(untracked, path)
	}
	return patch, untracked, true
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

func indexEntryCount(gitDir string) int {
	f, err := os.Open(filepath.Join(gitDir, "index"))
	if err != nil {
		return 0
	}
	defer f.Close()
	var head [12]byte
	if _, err := io.ReadFull(f, head[:]); err != nil || string(head[:4]) != "DIRC" {
		return 0
	}
	return int(binary.BigEndian.Uint32(head[8:12]))
}

// indexAttributePaths lists tracked .gitattributes paths. unknown is set when
// the index cannot be read, so the caller asks git instead of guessing.
func indexAttributePaths(path string) (rels []string, unknown bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, !os.IsNotExist(err)
	}
	if len(data) < 12 || len(data) > 8<<20 || string(data[:4]) != "DIRC" {
		return nil, true
	}
	version := binary.BigEndian.Uint32(data[4:8])
	count := binary.BigEndian.Uint32(data[8:12])
	if version < 2 || version > 4 || count > 2_000_000 {
		return nil, true
	}
	i := 12
	var prev string
	for n := uint32(0); n < count; n++ {
		if i+62 > len(data) {
			return nil, true
		}
		flags := binary.BigEndian.Uint16(data[i+60 : i+62])
		nameAt := i + 62
		if version >= 3 && flags&0x4000 != 0 {
			nameAt += 2
		}
		var name string
		var endAt int
		if version >= 4 {
			// Version 4 stores the path relative to the previous entry:
			// a varint of how many trailing bytes to drop, then the new
			// tail and a NUL. The name length in the flags is the full path.
			strip, nread, ok := indexVarint(data[nameAt:])
			if !ok || strip > len(prev) {
				return nil, true
			}
			nameAt += nread
			end := bytes.IndexByte(data[nameAt:], 0)
			if end < 0 {
				return nil, true
			}
			name = prev[:len(prev)-strip] + string(data[nameAt:nameAt+end])
			prev = name
			endAt = nameAt + end + 1
		} else {
			nameLen := int(flags & 0xFFF)
			if nameLen == 0xFFF {
				end := bytes.IndexByte(data[nameAt:], 0)
				if end < 0 {
					return nil, true
				}
				nameLen = end
			} else if nameAt+nameLen > len(data) {
				return nil, true
			}
			name = string(data[nameAt : nameAt+nameLen])
			endAt = nameAt + nameLen + 1
		}
		if name == ".gitattributes" || strings.HasSuffix(name, "/.gitattributes") {
			rels = append(rels, name)
		}
		// Versions 2 and 3 pad the entry, including its NUL, to a multiple
		// of 8. Version 4 does not: the next entry starts at the next byte.
		span := endAt - i
		if version < 4 && span%8 != 0 {
			span += 8 - span%8
		}
		if span <= 0 || i+span > len(data) {
			return nil, true
		}
		i += span
	}
	return rels, false
}

// indexVarint reads the index's offset encoding: the low 7 bits of each
// byte, and a high bit that means another byte follows. Each continuation
// adds one, matching how git writes a prefix-compressed path.
func indexVarint(data []byte) (int, int, bool) {
	if len(data) == 0 {
		return 0, 0, false
	}
	c := data[0]
	val := int(c & 127)
	i := 1
	for c&128 != 0 {
		if i >= len(data) || val > 1<<24 {
			return 0, 0, false
		}
		val++
		c = data[i]
		i++
		val = (val << 7) + int(c&127)
	}
	return val, i, true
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
func defaultBranch(checkout string) (ref, name string) {
	if out, err := git(checkout, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"); err == nil {
		r := strings.TrimSpace(out)
		return r, strings.TrimPrefix(r, "refs/remotes/origin/")
	}
	for _, n := range []string{"main", "master"} {
		if _, err := git(checkout, "rev-parse", "--verify", "--quiet", "refs/heads/"+n); err == nil {
			return "refs/heads/" + n, n
		}
	}
	return "", ""
}

// Merged reports whether the branch's commit is already in the default
// branch. A branch with no commits of its own counts as not merged.
func Merged(checkout, branch, head string) bool {
	ref, name := defaultBranch(checkout)
	if ref == "" || name == branch || head == "" {
		return false
	}
	// A branch still at the commit it was created on has nothing of its own
	// to merge, even after the default branch moves on.
	if out, err := git(checkout, "reflog", "show", "--format=%H", "refs/heads/"+branch, "--"); err == nil {
		lines := strings.Fields(out)
		if len(lines) > 0 && lines[len(lines)-1] == head {
			return false
		}
	}
	_, err := git(checkout, "merge-base", "--is-ancestor", head, ref)
	return err == nil
}
