package hook

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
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
// write, so either one is enough to ask for a repair. A recorded path keeps a
// MEX exclusion only while it is a regular contained file whose raw bytes
// match the manifest hash and still carry the generated marker.

const (
	excludeStartMark = "# mex: local rule files (generated, personal)"
	excludeEndMark   = "# mex: end"
	generatedMark    = "<!-- mex:generated"
	agentsLimit      = 1024 * 1024
	ignoreLimit      = 64 * 1024
)

// Compiled on first use, so a hook call that never checks them pays nothing.
var (
	projectIDRe       = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`^[gf]-[a-f0-9]{24}$`) })
	fileHashRe        = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`^sha256:[a-f0-9]{64}$`) })
	generatedIgnoreRe = sync.OnceValue(func() *regexp.Regexp {
		return regexp.MustCompile(`^# mex: personal rules sha256:[a-f0-9]{64}\n/AGENTS\.md\n/\.gitignore\n/\.mex-install-\*\n$`)
	})
)

func isMissing(err error) bool {
	return err != nil && (os.IsNotExist(err) || errors.Is(err, os.ErrNotExist))
}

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

func inspectPersonalPath(root, rel string) (string, string) {
	if !isSafeRel(rel) {
		return "", "missing"
	}
	parts := strings.Split(rel, "/")
	actual := make([]string, 0, len(parts))
	current := root
	for i, part := range parts {
		entries, err := os.ReadDir(current)
		if err != nil {
			if isMissing(err) {
				return "", "missing"
			}
			return "", "unknown"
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
			return "", "missing"
		}
		full := filepath.Join(current, chosen)
		info, err := os.Lstat(full)
		if err != nil {
			if isMissing(err) {
				return "", "missing"
			}
			return "", "unknown"
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", "missing"
		}
		last := i == len(parts)-1
		if last {
			if !info.Mode().IsRegular() {
				return "", "missing"
			}
		} else if !info.IsDir() {
			return "", "missing"
		}
		actual = append(actual, chosen)
		current = full
	}
	spelled := strings.Join(actual, "/")
	if spelled == rel {
		return spelled, "here"
	}
	return spelled, "case"
}

func spelledPersonalPath(root, rel string) (string, bool) {
	spelled, state := inspectPersonalPath(root, rel)
	return spelled, state == "here" || state == "case"
}

func locatePersonalFile(root, rel string) string {
	_, state := inspectPersonalPath(root, rel)
	return state
}

func rawSha256(data []byte) string {
	sum := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(sum[:])
}

func generatedScopeIgnore(root, path string) []byte {
	return []byte("# mex: personal rules " + rawSha256([]byte(root+"\x00"+path)) + "\n/AGENTS.md\n/.gitignore\n/.mex-install-*\n")
}

func readRegularState(path string, maxBytes int64) ([]byte, string) {
	st, err := os.Lstat(path)
	if err != nil {
		if isMissing(err) {
			return nil, "missing"
		}
		return nil, "unknown"
	}
	if !st.Mode().IsRegular() || st.Mode()&os.ModeSymlink != 0 || st.Size() > maxBytes {
		return nil, "other"
	}
	body, err := os.ReadFile(path)
	if err != nil {
		if isMissing(err) {
			return nil, "missing"
		}
		return nil, "unknown"
	}
	if int64(len(body)) > maxBytes {
		return nil, "other"
	}
	return body, "bytes"
}

func isGeneratedScopeIgnore(body []byte) bool {
	return generatedIgnoreRe().Match(body)
}

func personalAgentsState(root, rel, digest string) string {
	located := locatePersonalFile(root, rel)
	if located == "unknown" {
		return "unknown"
	}
	if located == "missing" {
		_, err := os.Lstat(filepath.Join(root, filepath.FromSlash(rel)))
		if err != nil && !isMissing(err) {
			return "unknown"
		}
		if err == nil {
			return "edited"
		}
		return "missing"
	}
	path := rel
	if located == "case" {
		spelled, ok := spelledPersonalPath(root, rel)
		if !ok {
			return "unknown"
		}
		path = spelled
	}
	body, state := readRegularState(filepath.Join(root, filepath.FromSlash(path)), agentsLimit)
	if state == "unknown" {
		return "unknown"
	}
	if state != "bytes" {
		return "edited"
	}
	owned := rawSha256(body) == digest && bytes.Contains(body, []byte(generatedMark))
	if located == "case" {
		if owned {
			return "case"
		}
		return "edited"
	}
	if owned {
		return "owned"
	}
	return "edited"
}

func generatedIgnoreHides(root, agentsRel, originalRel string) bool {
	if !strings.HasSuffix(agentsRel, "/AGENTS.md") {
		return false
	}
	ignore := filepath.Join(root, filepath.FromSlash(strings.TrimSuffix(agentsRel, "AGENTS.md")+".gitignore"))
	body, state := readRegularState(ignore, ignoreLimit)
	if state != "bytes" {
		return false
	}
	return bytes.Equal(body, generatedScopeIgnore(root, originalRel)) || bytes.Equal(body, generatedScopeIgnore(root, agentsRel)) || isGeneratedScopeIgnore(body)
}

func generatedIgnoreUnknown(root, rel string) bool {
	if !strings.HasSuffix(rel, "/AGENTS.md") {
		return false
	}
	ignore := filepath.Join(root, filepath.FromSlash(strings.TrimSuffix(rel, "AGENTS.md")+".gitignore"))
	_, state := readRegularState(ignore, ignoreLimit)
	return state == "unknown"
}

func personalAgentsStillHidden(root, rel string) bool {
	lines, ok := nativeExcludeLines(root)
	if ok {
		for _, line := range lines {
			path, agents := exactAgentsRel(line)
			if agents && path == rel {
				return true
			}
		}
	}
	if generatedIgnoreUnknown(root, rel) {
		return true
	}
	return generatedIgnoreHides(root, rel, rel)
}

func recordedFolderGone(root, rel string) bool {
	dir := filepath.Dir(filepath.FromSlash(rel))
	if dir == "." {
		return false
	}
	st, err := os.Lstat(filepath.Join(root, dir))
	if err != nil {
		return isMissing(err)
	}
	return !st.IsDir() || st.Mode()&os.ModeSymlink != 0
}

func recordedFolderUnknown(root, rel string) bool {
	dir := filepath.Dir(filepath.FromSlash(rel))
	if dir == "." {
		return false
	}
	_, err := os.Lstat(filepath.Join(root, dir))
	return err != nil && !isMissing(err)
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

// ownedAgentHashes lists this checkout's AGENTS.md hashes. known is false when
// the manifest cannot be read; an empty map then must not be treated as
// "nothing is missing".
func ownedAgentHashes(root, mex, projectID string) (map[string]string, bool) {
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
	owned := map[string]string{}
	for path, digest := range files {
		if (path == "AGENTS.md" || strings.HasSuffix(path, "/AGENTS.md")) && isSafeRel(path) {
			owned[path] = digest
		}
	}
	return owned, true
}

// personalExcludeNeedsHeal reports whether the block hides more than MEX
// wrote, a recorded AGENTS.md is no longer the bytes MEX wrote, or a moved
// generated ignore still needs its new path recorded. Paths that belong to
// another worktree are not inspected.
func personalExcludeNeedsHeal(root, mex, projectID string) bool {
	if real, err := place.RealPath(root); err == nil {
		root = real
	}
	lines, ok := nativeExcludeLines(root)
	if ok {
		for _, line := range lines {
			if line == "AGENTS.md" || strings.HasPrefix(line, "!") {
				return true
			}
		}
	}
	owned, known := ownedAgentHashes(root, mex, projectID)
	if !known {
		return false
	}
	for rel, digest := range owned {
		state := personalAgentsState(root, rel, digest)
		if state == "unknown" || state == "case" {
			return true
		}
		if state == "owned" {
			if !personalAgentsStillHidden(root, rel) {
				return true
			}
			if generatedIgnoreUnknown(root, rel) {
				return true
			}
			continue
		}
		if state == "edited" {
			if personalAgentsStillHidden(root, rel) {
				return true
			}
			if spelled, found := spelledPersonalPath(root, rel); found && spelled != rel && personalAgentsStillHidden(root, spelled) {
				return true
			}
			continue
		}
		if personalAgentsStillHidden(root, rel) || recordedFolderGone(root, rel) || recordedFolderUnknown(root, rel) {
			return true
		}
	}
	if ok {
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
	}
	return false
}
