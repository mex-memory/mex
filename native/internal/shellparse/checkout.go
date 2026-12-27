package shellparse

import (
	"bufio"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/mex-memory/mex/native/internal/gitindex"
)

// Discover says whether a command should be checked for files it did not
// name, and whether a dirt-leaving git command in it blocks that check.
// A branch checkout does not block: after it, those files match HEAD.
// Stash, reset, clean, merge, rebase, pull, cherry-pick, revert and am can
// leave arbitrary dirty files, which cannot be told from a script's.
func Discover(command, cwd string) (discover, block bool) {
	if ProvenReadOnly(command) {
		return false, false
	}
	for _, seg := range Segments(command) {
		if readOnlySegment(seg) {
			continue
		}
		words := skipAssign(Words(blankRedirects(seg)))
		if gitDirt(words) {
			block = true
			continue
		}
		if gitTreeMove(words, cwd) {
			continue
		}
		discover = true
	}
	return discover, block
}

func gitDirt(words []string) bool {
	sub, args := gitInvocation(words)
	switch sub {
	case "reset", "clean", "merge", "rebase", "pull", "cherry-pick", "revert", "am":
		return true
	case "stash":
		return !stashIsRead(args)
	}
	return false
}

// HintDirs is directories a command names, so a wide tree can look for new
// files there. The directory the command ran in is left out: listing it
// walks the whole checkout.
func HintDirs(command, cwd string) []string {
	if cwd == "" || command == "" {
		return nil
	}
	seen := map[string]bool{}
	var out []string
	add := func(dir string) {
		if len(out) >= 24 || dir == "" {
			return
		}
		dir = filepath.Clean(dir)
		if !filepath.IsAbs(dir) || seen[dir] {
			return
		}
		rel, err := filepath.Rel(cwd, dir)
		if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return
		}
		seen[dir] = true
		out = append(out, dir)
	}
	for _, w := range Writes(command, cwd) {
		add(filepath.Dir(filepath.FromSlash(w.Path)))
	}
	for _, seg := range Segments(command) {
		for _, word := range Words(blankRedirects(seg)) {
			if !pathLikeHint(word) {
				continue
			}
			abs := filepath.FromSlash(Resolve(cwd, word))
			if info, err := os.Lstat(abs); err == nil && info.IsDir() {
				add(abs)
				continue
			}
			add(filepath.Dir(abs))
		}
	}
	return out
}

func pathLikeHint(w string) bool {
	if w == "" || strings.HasPrefix(w, "-") || badPath(w) || strings.Contains(w, "://") {
		return false
	}
	return strings.ContainsAny(w, `/\`)
}

func checkoutSwitchesBranch(args []string) bool {
	for _, a := range args {
		switch a {
		case "-b", "-B", "--detach", "--orphan":
			return true
		}
		if strings.HasPrefix(a, "--detach=") || strings.HasPrefix(a, "--orphan=") {
			return true
		}
		if a == "--" {
			break
		}
	}
	return false
}

type knownKind struct {
	arg string
	dir bool
}

// resolveCheckout reports whether git would treat args as paths. files are
// the path arguments that name a file, not a directory. A ref wins over a
// file of the same name. A ref followed by paths checks out those paths.
func resolveCheckout(cwd string, args []string) (paths bool, files []string) {
	if cwd == "" || len(args) == 0 {
		return false, nil
	}
	work, gitDir, common, ok := locateGit(cwd)
	if !ok {
		return false, nil
	}
	start := 0
	if isCheckoutRef(gitDir, common, args[0]) {
		if len(args) == 1 {
			return false, nil
		}
		start = 1
	}
	var known []knownKind
	for _, arg := range args[start:] {
		k, ok := classifyCheckoutArg(work, gitDir, cwd, arg)
		if !ok {
			return false, nil
		}
		known = append(known, k)
	}
	for _, k := range known {
		if k.dir || k.arg == "." || strings.HasSuffix(k.arg, "/") || strings.HasSuffix(k.arg, `\`) {
			continue
		}
		files = append(files, k.arg)
	}
	return true, files
}

func classifyCheckoutArg(work, gitDir, cwd, arg string) (knownKind, bool) {
	if arg == "." {
		return knownKind{arg: arg, dir: true}, true
	}
	rel, ok := checkoutRel(work, cwd, arg)
	if !ok {
		return knownKind{}, false
	}
	if rel == "." {
		return knownKind{arg: arg, dir: true}, true
	}
	full := filepath.Join(work, filepath.FromSlash(rel))
	if info, err := os.Lstat(full); err == nil {
		return knownKind{arg: arg, dir: info.IsDir()}, true
	}
	if indexHas(gitDir, rel) {
		return knownKind{arg: arg, dir: false}, true
	}
	return knownKind{}, false
}

func checkoutRel(work, cwd, arg string) (string, bool) {
	if badPath(arg) {
		return "", false
	}
	var abs string
	if isAbs(arg) {
		abs = filepath.FromSlash(arg)
	} else {
		abs = filepath.Join(cwd, filepath.FromSlash(arg))
	}
	rel, err := filepath.Rel(work, abs)
	if err != nil {
		return "", false
	}
	rel = filepath.ToSlash(rel)
	if rel == ".." || strings.HasPrefix(rel, "../") || (rel != "." && !filepath.IsLocal(filepath.FromSlash(rel))) {
		return "", false
	}
	return rel, true
}

func indexHas(gitDir, rel string) bool {
	found := false
	err := gitindex.Each(filepath.Join(gitDir, "index"), func(name string) bool {
		if name == rel {
			found = true
			return false
		}
		return true
	})
	return err == nil && found
}

// locateGit walks up from cwd. A missing cwd is not a checkout: callers must
// not walk from a path that is not there into whatever repo contains the process.
func locateGit(start string) (work, gitDir, common string, ok bool) {
	info, err := os.Lstat(start)
	if err != nil || !info.IsDir() {
		return "", "", "", false
	}
	dir := start
	for range 40 {
		dot := filepath.Join(dir, ".git")
		st, err := os.Lstat(dot)
		if err == nil {
			if st.Mode()&os.ModeSymlink != 0 {
				if followed, ferr := os.Stat(dot); ferr == nil {
					st = followed
				}
			}
			switch {
			case st.IsDir():
				return dir, dot, commonGit(dot), true
			case st.Mode().IsRegular():
				text, err := os.ReadFile(dot)
				if err != nil || len(text) > 4096 {
					return "", "", "", false
				}
				path, found := strings.CutPrefix(strings.TrimSpace(string(text)), "gitdir:")
				if !found {
					return "", "", "", false
				}
				path = strings.TrimSpace(path)
				if !filepath.IsAbs(path) {
					path = filepath.Join(dir, path)
				}
				gitDir = filepath.Clean(path)
				return dir, gitDir, commonGit(gitDir), true
			default:
				return "", "", "", false
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return "", "", "", false
}

func commonGit(gitDir string) string {
	data, err := os.ReadFile(filepath.Join(gitDir, "commondir"))
	if err != nil || len(data) > 4096 {
		return gitDir
	}
	c := strings.TrimSpace(string(data))
	if c == "" {
		return gitDir
	}
	if !filepath.IsAbs(c) {
		c = filepath.Join(gitDir, c)
	}
	return filepath.Clean(c)
}

func isCheckoutRef(gitDir, common, name string) bool {
	switch name {
	case "HEAD", "@", "-":
		return true
	}
	if !refNameOK(name) {
		return false
	}
	var refs []string
	if strings.HasPrefix(name, "refs/") {
		refs = []string{name}
	} else {
		refs = []string{"refs/heads/" + name, "refs/tags/" + name, "refs/remotes/" + name}
	}
	for _, ref := range refs {
		if looseRef(gitDir, ref) || (common != gitDir && looseRef(common, ref)) || packedHas(common, ref) || (common != gitDir && packedHas(gitDir, ref)) {
			return true
		}
	}
	return false
}

func refNameOK(name string) bool {
	if name == "" || strings.ContainsAny(name, "\\\x00\n") {
		return false
	}
	for _, seg := range strings.Split(name, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

func looseRef(gitDir, ref string) bool {
	if !strings.HasPrefix(ref, "refs/") || !refNameOK(ref) {
		return false
	}
	info, err := os.Stat(filepath.Join(gitDir, filepath.FromSlash(ref)))
	return err == nil && info.Mode().IsRegular()
}

func packedHas(gitDir, ref string) bool {
	f, err := os.Open(filepath.Join(gitDir, "packed-refs"))
	if err != nil {
		return false
	}
	defer f.Close()
	scanner := bufio.NewScanner(io.LimitReader(f, 32<<20))
	for scanner.Scan() {
		line := scanner.Text()
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "^") {
			continue
		}
		_, name, found := strings.Cut(line, " ")
		if found && name == ref {
			return true
		}
	}
	return false
}
