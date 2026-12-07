// Package gitpath gives git a short name for a checkout whose path is
// longer than Windows allows. Git for Windows cannot enter a folder past
// 260 characters, including a \\?\ path. A directory junction under the
// temp folder is a short name for the same folder. Git's output then names
// the junction, so callers map it back before the junction is removed.
package gitpath

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const windowsPathLimit = 260

// Checkout is a path git can use as -C. Close removes only a junction this
// call created. Rewrite puts the real checkout path back into git's text.
type Checkout struct {
	Path    string
	Rewrite func(string) string
	Close   func()
}

// Open returns directory unchanged when it is short enough, or when a
// junction cannot be created. The caller still has to Close.
func Open(directory string) Checkout {
	plain := Checkout{Path: directory, Rewrite: func(text string) string { return text }, Close: func() {}}
	if runtime.GOOS != "windows" || len(directory) < windowsPathLimit {
		return plain
	}
	root := workTree(directory)
	parent, err := os.MkdirTemp("", "mex-git-")
	if err != nil {
		return plain
	}
	link := filepath.Join(parent, "r")
	if err := createJunction(link, root); err != nil {
		_ = os.Remove(parent)
		return plain
	}
	rel, err := filepath.Rel(root, directory)
	nested := link
	if err == nil && rel != "." && !strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel) {
		nested = filepath.Join(link, rel)
	}
	if len(nested) >= windowsPathLimit {
		removeJunction(link, parent)
		return plain
	}
	from := []string{link, filepath.ToSlash(link)}
	to := []string{root, filepath.ToSlash(root)}
	return Checkout{
		Path: nested,
		Rewrite: func(text string) string {
			for i := range from {
				text = replaceFold(text, from[i], to[i])
			}
			return text
		},
		Close: func() { removeJunction(link, parent) },
	}
}

// Config is the git -c option a caller adds when directory is past the
// Windows limit. Git resolves a junction back to that path and then refuses
// it unless core.longpaths is on. The junction still keeps -C short enough
// for the process to start. A short path needs nothing.
func (c Checkout) Config(directory string) []string {
	if runtime.GOOS != "windows" {
		return nil
	}
	if c.Path == directory && len(directory) < windowsPathLimit {
		return nil
	}
	return []string{"-c", "core.longpaths=true"}
}

func workTree(directory string) string {
	current := directory
	for {
		info, err := os.Lstat(filepath.Join(current, ".git"))
		if err == nil && (info.IsDir() || info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0) {
			return current
		}
		parent := filepath.Dir(current)
		if parent == current {
			return directory
		}
		current = parent
	}
}

func removeJunction(link, parent string) {
	_ = os.Remove(link)
	_ = os.Remove(parent)
}

func replaceFold(text, from, to string) string {
	if from == "" || text == "" {
		return text
	}
	needle := strings.ToLower(from)
	var b strings.Builder
	rest := text
	for {
		lower := strings.ToLower(rest)
		i := strings.Index(lower, needle)
		if i < 0 {
			b.WriteString(rest)
			return b.String()
		}
		b.WriteString(rest[:i])
		b.WriteString(to)
		rest = rest[i+len(from):]
	}
}
