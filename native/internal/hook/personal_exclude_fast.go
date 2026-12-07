package hook

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/record/place"
)

// The prompt check reads the exclude file and the recorded paths. It does not
// start Git. A bare name or a re-include hides or reveals files MEX did not
// write, so either one is enough to ask for a repair.

const (
	excludeStartMark = "# mex: local rule files (generated, personal)"
	excludeEndMark   = "# mex: end"
)

// Compiled on first use, so a hook call that never checks them pays nothing.
var (
	projectIDRe = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`^[gf]-[a-f0-9]{24}$`) })
	fileHashRe  = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`^sha256:[a-f0-9]{64}$`) })
)

// escapedByte is a byte Git would treat specially in an exclude line, or a
// space that has to stay when it is the last character of the line.
func escapedByte(c byte) bool {
	switch c {
	case '\\', '*', '?', '[', ']', ' ', '"', '\'', '!', '#':
		return true
	default:
		return false
	}
}

func isSafeRel(rel string) bool {
	if rel == "" || strings.HasPrefix(rel, "/") || strings.Contains(rel, "\x00") || strings.ContainsAny(rel, "\r\n") || strings.ContainsRune(rel, utf8.RuneError) {
		return false
	}
	// On Windows `\` is a separator, so a component that contains one would leave the repo.
	if runtime.GOOS == "windows" && (strings.Contains(rel, `\`) || strings.Contains(rel, ":")) {
		return false
	}
	for _, part := range strings.Split(rel, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
		for _, r := range part {
			if r < 0x20 || r == 0x7f {
				return false
			}
		}
	}
	return true
}

func escapePath(rel string) string {
	var b strings.Builder
	for i := 0; i < len(rel); i++ {
		if escapedByte(rel[i]) {
			b.WriteByte('\\')
		}
		b.WriteByte(rel[i])
	}
	return b.String()
}

func exactExcludePath(line string) (string, bool) {
	if !strings.HasPrefix(line, "/") || strings.ContainsAny(line, "\r\n") || strings.Contains(line, "\x00") {
		return "", false
	}
	body := line[1:]
	var b strings.Builder
	for i := 0; i < len(body); i++ {
		c := body[i]
		if c == '\\' {
			if i+1 >= len(body) || !escapedByte(body[i+1]) {
				return "", false
			}
			i++
			b.WriteByte(body[i])
			continue
		}
		if escapedByte(c) {
			return "", false
		}
		b.WriteByte(c)
	}
	rel := b.String()
	if !isSafeRel(rel) || escapePath(rel) != body {
		return "", false
	}
	return rel, true
}

func exactAgentsRel(line string) (string, bool) {
	rel, ok := exactExcludePath(line)
	if !ok || (rel != "AGENTS.md" && !strings.HasSuffix(rel, "/AGENTS.md")) {
		return "", false
	}
	return rel, true
}

// personalExcludeFile is info/exclude for this checkout, without asking Git.
// A linked worktree keeps the file in the common git dir.
func personalExcludeFile(root string) (string, bool) {
	git := filepath.Join(root, ".git")
	st, err := os.Lstat(git)
	if err != nil {
		return "", false
	}
	if st.Mode()&os.ModeSymlink != 0 {
		followed, err := os.Stat(git)
		if err != nil || !followed.IsDir() {
			return "", false
		}
		return filepath.Join(git, "info", "exclude"), true
	}
	if st.IsDir() {
		return filepath.Join(git, "info", "exclude"), true
	}
	if !st.Mode().IsRegular() || st.Size() > 4096 {
		return "", false
	}
	text, err := os.ReadFile(git)
	if err != nil {
		return "", false
	}
	var gitdir string
	for _, row := range strings.Split(string(text), "\n") {
		row = strings.TrimRight(row, "\r")
		if strings.HasPrefix(row, "gitdir:") {
			gitdir = strings.TrimSpace(row[len("gitdir:"):])
			break
		}
	}
	if gitdir == "" || strings.Contains(gitdir, "\x00") {
		return "", false
	}
	if !filepath.IsAbs(gitdir) {
		gitdir = filepath.Join(root, gitdir)
	}
	common := gitdir
	if pointed, err := os.ReadFile(filepath.Join(gitdir, "commondir")); err == nil {
		line := strings.TrimSpace(string(pointed))
		if line != "" && !strings.Contains(line, "\x00") {
			if filepath.IsAbs(line) {
				common = line
			} else {
				common = filepath.Join(gitdir, line)
			}
		}
	}
	return filepath.Join(common, "info", "exclude"), true
}

// nativeExcludeLines returns the lines inside MEX's block. ok is false when
// there is no closed block.
func nativeExcludeLines(root string) ([]string, bool) {
	file, ok := personalExcludeFile(root)
	if !ok {
		return nil, false
	}
	st, err := os.Lstat(file)
	if err != nil || !st.Mode().IsRegular() || st.Mode()&os.ModeSymlink != 0 || st.Size() > 1024*1024 {
		return nil, false
	}
	text, err := os.ReadFile(file)
	if err != nil {
		return nil, false
	}
	var lines []string
	inside := false
	for _, row := range strings.Split(string(text), "\n") {
		row = strings.TrimRight(row, "\r")
		if row == excludeStartMark {
			inside = true
			lines = nil
			continue
		}
		if row == excludeEndMark {
			if !inside {
				return nil, false
			}
			return lines, true
		}
		if inside {
			lines = append(lines, row)
		}
	}
	return nil, false
}

func spelledPersonalPath(root, rel string) (string, bool) {
	if !isSafeRel(rel) {
		return "", false
	}
	parts := strings.Split(rel, "/")
	actual := make([]string, 0, len(parts))
	current := root
	for i, part := range parts {
		entries, err := os.ReadDir(current)
		if err != nil {
			return "", false
		}
		chosen := ""
		folded := 0
		for _, entry := range entries {
			name := entry.Name()
			if name == part {
				chosen = name
				folded = 1
				break
			}
			if strings.EqualFold(name, part) {
				folded++
				chosen = name
			}
		}
		if folded != 1 {
			return "", false
		}
		full := filepath.Join(current, chosen)
		info, err := os.Lstat(full)
		if err != nil || info.Mode()&os.ModeSymlink != 0 {
			return "", false
		}
		last := i == len(parts)-1
		if last {
			if !info.Mode().IsRegular() {
				return "", false
			}
		} else if !info.IsDir() {
			return "", false
		}
		actual = append(actual, chosen)
		current = full
	}
	return strings.Join(actual, "/"), true
}

func locatePersonalFile(root, rel string) string {
	spelled, ok := spelledPersonalPath(root, rel)
	if !ok {
		return "missing"
	}
	if spelled == rel {
		return "here"
	}
	return "case"
}

type localManifest struct {
	Version   int                          `json:"version"`
	Files     map[string]string            `json:"files"`
	Checkouts map[string]map[string]string `json:"checkouts"`
}

func fileMap(value map[string]string) bool {
	if value == nil {
		return false
	}
	for _, hash := range value {
		if !fileHashRe().MatchString(hash) {
			return false
		}
	}
	return true
}

// ownedAgentPaths lists this checkout's AGENTS.md files. known is false when
// the manifest cannot be read; an empty map then must not be treated as
// "nothing is missing".
func ownedAgentPaths(root, mex, projectID string) (map[string]struct{}, bool) {
	if !projectIDRe().MatchString(projectID) {
		return nil, false
	}
	file := filepath.Join(mex, "projects", projectID, "native-local.json")
	st, err := os.Lstat(file)
	if err != nil || !st.Mode().IsRegular() || st.Mode()&os.ModeSymlink != 0 || st.Size() > 128*1024 {
		return nil, false
	}
	body, err := os.ReadFile(file)
	if err != nil {
		return nil, false
	}
	var parsed localManifest
	if json.Unmarshal(body, &parsed) != nil || parsed.Version != 1 {
		return nil, false
	}
	var files map[string]string
	if len(parsed.Checkouts) > 0 {
		if fileMap(parsed.Checkouts[root]) {
			files = parsed.Checkouts[root]
		} else {
			for key, value := range parsed.Checkouts {
				if !fileMap(value) {
					continue
				}
				real, err := place.RealPath(key)
				if err == nil && real == root {
					files = value
					break
				}
			}
			if files == nil {
				files = map[string]string{}
			}
		}
	} else if fileMap(parsed.Files) {
		files = parsed.Files
	} else {
		return nil, false
	}
	owned := map[string]struct{}{}
	for path := range files {
		if (path == "AGENTS.md" || strings.HasSuffix(path, "/AGENTS.md")) && isSafeRel(path) {
			owned[path] = struct{}{}
		}
	}
	return owned, true
}

// personalExcludeNeedsHeal reports whether the block hides more than MEX
// wrote, or one of this checkout's recorded AGENTS.md files is no longer at
// that exact path. Paths that belong to another worktree are not inspected.
func personalExcludeNeedsHeal(root, mex, projectID string) bool {
	lines, ok := nativeExcludeLines(root)
	if !ok {
		return false
	}
	for _, line := range lines {
		if line == "AGENTS.md" || strings.HasPrefix(line, "!") {
			return true
		}
	}
	owned, known := ownedAgentPaths(root, mex, projectID)
	if !known {
		return false
	}
	for _, line := range lines {
		rel, agents := exactAgentsRel(line)
		if !agents {
			continue
		}
		if _, ours := owned[rel]; !ours {
			continue
		}
		if locatePersonalFile(root, rel) != "here" {
			return true
		}
	}
	return false
}
