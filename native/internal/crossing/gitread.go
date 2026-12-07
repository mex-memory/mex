package crossing

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/gitpath"
	"github.com/mex-memory/mex/native/internal/proc"
)

func gitRan(err error) bool {
	var exit *exec.ExitError
	return errors.As(err, &exit)
}

func longPathRefusal(err error) bool {
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		return false
	}
	return gitpath.LongPathRefusal(string(exit.Stderr))
}

// gitBound is the hook budget for one git read. The same bound is what
// capture uses for a metadata read.
const gitBound = 800 * time.Millisecond

// runGitCommand is the git read. Tests replace it to count calls.
var runGitCommand = defaultRunGit

func defaultRunGit(ctx context.Context, checkout string, args ...string) ([]byte, error) {
	opened := gitpath.Open(checkout)
	defer opened.Close()
	prefix := []string{"--no-pager", "--no-replace-objects", "--literal-pathspecs", "-C", opened.Path,
		"-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + os.DevNull,
		"-c", "log.showSignature=false", "-c", "submodule.recurse=false",
		"-c", "protocol.allow=never", "-c", "maintenance.auto=false", "-c", "gc.auto=0"}
	prefix = append(prefix, opened.Config(checkout)...)
	cmd := proc.Hide(exec.CommandContext(ctx, "git", append(prefix, args...)...))
	// The work tree git is told about is the short path. A long GIT_WORK_TREE
	// is the same limit as a long -C, so the junction stands in for both.
	cmd.Env = gitEnv(opened.Path)
	stdout := &limitedWriter{max: 1 << 20}
	cmd.Stdout = stdout
	// Keep the first line of git's complaint. Leaving stderr on the hook
	// would print it into the agent's session, and the caller has to tell a
	// path-limit refusal from "there is no commit".
	stderr := &stderrCap{max: 4096}
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok && len(exit.Stderr) == 0 {
			exit.Stderr = stderr.buf.Bytes()
		}
		return nil, err
	}
	if stdout.over {
		return nil, errors.New("git output is too long")
	}
	return []byte(opened.Rewrite(stdout.buf.String())), nil
}

type limitedWriter struct {
	buf  bytes.Buffer
	max  int
	over bool
}

func (w *limitedWriter) Write(p []byte) (int, error) {
	if w.buf.Len()+len(p) > w.max {
		w.over = true
		return 0, errors.New("git output is too long")
	}
	return w.buf.Write(p)
}

// stderrCap keeps the start of git's message and does not fail the write.
// A failed stderr write would hide the exit git actually returned.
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

// gitEnv keeps this checkout's repository. A GIT_DIR left in the environment
// would otherwise answer about some other repository and could release the
// rule for a commit that is not this one.
func gitEnv(checkout string) []string {
	var env []string
	var gitDir, workTree string
	for _, value := range os.Environ() {
		key, val, ok := strings.Cut(value, "=")
		if !ok {
			continue
		}
		switch key {
		case "GIT_DIR":
			gitDir = val
			continue
		case "GIT_WORK_TREE":
			workTree = val
			continue
		}
		if strings.HasPrefix(strings.ToUpper(key), "GIT_") && key != "GIT_CONFIG_GLOBAL" && key != "GIT_CONFIG_SYSTEM" && key != "GIT_CONFIG_NOSYSTEM" {
			continue
		}
		env = append(env, value)
	}
	if gd, _, ok := locateGit(checkout); ok {
		env = append(env, "GIT_DIR="+gd, "GIT_WORK_TREE="+checkout)
	} else if gitDir != "" && workTree != "" && canonical(workTree) == checkout {
		env = append(env, "GIT_DIR="+gitDir, "GIT_WORK_TREE="+workTree)
	}
	env = append(env, "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", "GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL=", "LC_ALL=C")
	return env
}

func locateGit(checkout string) (gitDir, objectDir string, ok bool) {
	if gd, od, found := locateDotGit(checkout); found {
		return gd, od, true
	}
	wt := strings.TrimSpace(os.Getenv("GIT_WORK_TREE"))
	gd := strings.TrimSpace(os.Getenv("GIT_DIR"))
	if wt == "" || gd == "" || canonical(wt) != checkout {
		return "", "", false
	}
	if !filepath.IsAbs(gd) {
		gd = filepath.Join(checkout, gd)
	}
	return withCommon(filepath.Clean(gd))
}

func locateDotGit(checkout string) (gitDir, objectDir string, ok bool) {
	dir := filepath.Join(checkout, ".git")
	// A symlink is followed a few hops. A loop, or a link that is not a git
	// dir, stops. A directory reached through a link counts only when it is
	// this checkout's git dir: inside the checkout, or a worktree git dir
	// that points back here. A link to another repo is not this history.
	// A gitdir: file is git's own pointer (a worktree, a submodule) and is
	// not held to that rule.
	followed := false
	for hop := 0; hop < 8; hop++ {
		info, err := os.Lstat(dir)
		if err != nil {
			return "", "", false
		}
		if info.Mode()&os.ModeSymlink != 0 {
			next, err := os.Readlink(dir)
			if err != nil || next == "" {
				return "", "", false
			}
			if !filepath.IsAbs(next) {
				next = filepath.Join(filepath.Dir(dir), next)
			}
			dir = filepath.Clean(next)
			followed = true
			continue
		}
		if info.IsDir() {
			// A directory git found through a symlink has to be this
			// checkout's. checkout/.git itself is always this repo. A
			// gitdir: file is not a symlink, so a submodule still resolves.
			own := filepath.Clean(filepath.Join(checkout, ".git"))
			if !followed || samePath(filepath.Clean(dir), own) || insideCheckout(checkout, dir) || pointsAtCheckout(checkout, dir) {
				return withCommon(dir)
			}
			return "", "", false
		}
		data, err := readRegular(dir, 4096)
		if err != nil {
			return "", "", false
		}
		rest, found := strings.CutPrefix(strings.TrimSpace(string(data)), "gitdir:")
		if !found {
			return "", "", false
		}
		next := strings.TrimSpace(rest)
		if next == "" {
			return "", "", false
		}
		if !filepath.IsAbs(next) {
			next = filepath.Join(filepath.Dir(dir), next)
		}
		dir = filepath.Clean(next)
	}
	return "", "", false
}

func insideCheckout(checkout, dir string) bool {
	c := filepath.Clean(canonical(checkout))
	d := filepath.Clean(canonical(dir))
	if c == "" || d == "" {
		return false
	}
	if samePath(d, c) {
		return true
	}
	return hasPathPrefix(d, c+string(os.PathSeparator))
}

func pointsAtCheckout(checkout, gitDir string) bool {
	data, err := readRegular(filepath.Join(gitDir, "gitdir"), 4096)
	if err != nil {
		return false
	}
	p := strings.TrimSpace(string(data))
	if p == "" {
		return false
	}
	if !filepath.IsAbs(p) {
		p = filepath.Join(gitDir, p)
	}
	return insideCheckout(checkout, filepath.Clean(p))
}

func samePath(a, b string) bool {
	if a == b {
		return true
	}
	return os.PathSeparator == '\\' && strings.EqualFold(a, b)
}

func hasPathPrefix(path, prefix string) bool {
	if strings.HasPrefix(path, prefix) {
		return true
	}
	return os.PathSeparator == '\\' && len(path) >= len(prefix) && strings.EqualFold(path[:len(prefix)], prefix)
}

func withCommon(dir string) (gitDir, objectDir string, ok bool) {
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", "", false
	}
	common := dir
	if data, err := readRegular(filepath.Join(dir, "commondir"), 4096); err == nil {
		c := strings.TrimSpace(string(data))
		if c != "" {
			if !filepath.IsAbs(c) {
				c = filepath.Join(dir, c)
			}
			common = filepath.Clean(c)
		}
	}
	return dir, common, true
}

// readHeadFiles reads the commit id from git's files. needGit is set when a
// ref database we do not parse (a reftable, or a packed-refs file that is
// too large) may hold the commit. An empty repository needs neither.
func readHeadFiles(checkout string) (oid string, needGit bool, fp string) {
	gitDir, common, ok := locateGit(checkout)
	if !ok {
		return "", false, ""
	}
	data, err := readRegular(filepath.Join(gitDir, "HEAD"), 4096)
	if err != nil {
		return "", false, ""
	}
	text := strings.TrimSpace(string(data))
	if validSHA(text) {
		return strings.ToLower(text), false, ""
	}
	ref, found := strings.CutPrefix(text, "ref: ")
	if !found || !validRef(strings.TrimSpace(ref)) {
		return "", false, ""
	}
	ref = strings.TrimSpace(ref)
	for _, base := range []string{gitDir, common} {
		if raw, err := readRegular(filepath.Join(base, filepath.FromSlash(ref)), 128); err == nil {
			if sha := strings.ToLower(strings.TrimSpace(string(raw))); validSHA(sha) {
				return sha, false, ""
			}
		}
		if sha := packedRef(base, ref); sha != "" {
			return sha, false, ""
		}
		if gitDir == common {
			break
		}
	}
	if !hasRefDatabase(gitDir) && !hasRefDatabase(common) {
		return "", false, ""
	}
	return "", true, headFingerprint(common, text)
}

func validRef(ref string) bool {
	if ref == "" || len(ref) > 256 || !strings.HasPrefix(ref, "refs/") || strings.HasSuffix(ref, "/") {
		return false
	}
	return !strings.Contains(ref, "..") && !strings.ContainsAny(ref, "\\\x00\r\n\t ")
}

func packedRef(base, ref string) string {
	data, err := readRegular(filepath.Join(base, "packed-refs"), 256<<10)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(data), "\n") {
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "^") {
			continue
		}
		sha, name, ok := strings.Cut(line, " ")
		if ok && name == ref && validSHA(sha) {
			return strings.ToLower(sha)
		}
	}
	return ""
}

func hasRefDatabase(dir string) bool {
	if info, err := os.Lstat(filepath.Join(dir, "packed-refs")); err == nil && info.Mode().IsRegular() && info.Mode()&os.ModeSymlink == 0 {
		return true
	}
	info, err := os.Lstat(filepath.Join(dir, "reftable"))
	return err == nil && info.IsDir()
}

func headFingerprint(common, headText string) string {
	h := sha256.New()
	_, _ = io.WriteString(h, headText)
	sumFile(h, filepath.Join(common, "packed-refs"))
	entries, err := os.ReadDir(filepath.Join(common, "reftable"))
	if err == nil {
		n := 0
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			_, _ = io.WriteString(h, "\n"+entry.Name())
			sumFile(h, filepath.Join(common, "reftable", entry.Name()))
			n++
			if n == 8 {
				break
			}
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

func sumFile(h io.Writer, name string) {
	data, err := readRegular(name, 256<<10)
	if err != nil {
		info, statErr := os.Lstat(name)
		if statErr != nil {
			return
		}
		_, _ = fmtInt(h, info.Size(), info.ModTime().UnixNano())
		return
	}
	_, _ = h.Write(data)
}

func fmtInt(h io.Writer, size, mtime int64) (int, error) {
	var buf [64]byte
	b := buf[:0]
	b = append(b, '\n')
	b = strconvAppend(b, size)
	b = append(b, ' ')
	b = strconvAppend(b, mtime)
	return h.Write(b)
}

func strconvAppend(b []byte, n int64) []byte {
	if n == 0 {
		return append(b, '0')
	}
	var tmp [20]byte
	i := len(tmp)
	neg := n < 0
	if neg {
		n = -n
	}
	for n > 0 {
		i--
		tmp[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		tmp[i] = '-'
	}
	return append(b, tmp[i:]...)
}

// loose reads one object, following alternates. seen stops a cycle.
func loose(objectDir, sha string) ([]byte, bool) {
	if !validSHA(sha) {
		return nil, false
	}
	return looseFrom(filepath.Join(objectDir, "objects"), strings.ToLower(sha), map[string]bool{}, 0)
}

func looseFrom(objectsDir, sha string, seen map[string]bool, depth int) ([]byte, bool) {
	objectsDir = filepath.Clean(objectsDir)
	if seen[objectsDir] || depth > 4 {
		return nil, false
	}
	seen[objectsDir] = true
	if data, err := readRegular(filepath.Join(objectsDir, sha[:2], sha[2:]), objectBytes); err == nil {
		return data, true
	}
	alts := readAlternates(objectsDir)
	for _, alt := range alts {
		if data, ok := looseFrom(alt, sha, seen, depth+1); ok {
			return data, true
		}
	}
	return nil, false
}

func readAlternates(objectsDir string) []string {
	data, err := readRegular(filepath.Join(objectsDir, "info", "alternates"), 64<<10)
	if err != nil {
		return nil
	}
	var out []string
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if !filepath.IsAbs(line) {
			line = filepath.Join(objectsDir, line)
		}
		out = append(out, filepath.Clean(line))
		if len(out) == 8 {
			break
		}
	}
	return out
}

func parseLsTree(out []byte, rels []string) (map[string]string, bool) {
	blobs := make(map[string]string, len(rels))
	for _, rel := range rels {
		blobs[rel] = ""
	}
	rest := out
	for len(rest) > 0 {
		rec, next, found := bytes.Cut(rest, []byte{0})
		rest = next
		if len(rec) == 0 {
			if !found {
				break
			}
			continue
		}
		tab := bytes.IndexByte(rec, '\t')
		if tab < 0 {
			return nil, false
		}
		parts := strings.Fields(string(rec[:tab]))
		if len(parts) != 3 || !validSHA(parts[2]) {
			return nil, false
		}
		rel := string(rec[tab+1:])
		if _, want := blobs[rel]; want && parts[1] == "blob" {
			blobs[rel] = strings.ToLower(parts[2])
		}
		if !found {
			break
		}
	}
	return blobs, true
}
