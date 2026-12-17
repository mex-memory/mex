package delivery

import (
	"bytes"
	"io"
	"os"
	"path"
	"strings"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/internal/contract"
)

// A post-batch pointer is redundant when the agent opened both documents.
// A mixed read/write batch has already crossed the first-edit boundary.
func documentHandled(views []toolView, pair string) bool {
	for _, v := range views {
		if isEdit(v) {
			return true
		}
		if v.rel == pair && v.name == contract.ToolRead && !v.failed && !v.unconfirmedShell &&
			v.output != nil && v.output.OK && !v.output.Interrupted && !v.output.Background &&
			strings.TrimSpace(v.output.Text) != "" {
			return true
		}
	}
	return false
}

func (s *shapeEnv) documentTwin(scopes []string, rel string) string {
	ix := s.reader()
	if ix == nil {
		return ""
	}
	return matchingDocument(s.checkout, scopes, rel, ix.HasPath)
}

// The miner found a relationship between folders. A specific document
// still needs its own evidence. Use the index only for membership, then
// compare the two current files. Ambiguous and renamed files stay silent.
func matchingDocument(checkout string, scopes []string, rel string, listed func(string) bool) string {
	if len(scopes) != 2 || !plainDocPath(rel) || !listed(rel) {
		return ""
	}
	left, right := strings.TrimSuffix(scopes[0], "/**"), strings.TrimSuffix(scopes[1], "/**")
	if scopes[0] != left+"/**" || scopes[1] != right+"/**" || !plainDocPath(left) || !plainDocPath(right) {
		return ""
	}
	if strings.HasPrefix(rel, right+"/") {
		left, right = right, left
	}
	if !strings.HasPrefix(rel, left+"/") || strings.HasPrefix(rel, right+"/") {
		return ""
	}
	ext := path.Ext(rel)
	if ext != ".md" && ext != ".rst" && ext != ".mdx" {
		return ""
	}
	stem := right + strings.TrimSuffix(rel[len(left):], ext)
	var other string
	for _, suffix := range []string{".md", ".rst", ".mdx"} {
		file := stem + suffix
		if listed(file) {
			if other != "" || !plainDocPath(file) || strings.HasPrefix(file, left+"/") {
				return ""
			}
			other = file
		}
	}
	if other == "" {
		return ""
	}
	root, err := os.OpenRoot(checkout)
	if err != nil {
		return ""
	}
	defer root.Close()
	a, b := documentTerms(root, rel), documentTerms(root, other)
	shared := 0
	for word := range a {
		if b[word] {
			shared++
		}
	}
	// Use the same 0.4 Jaccard threshold as learn-deeper/mirrors.ts,
	// with a minimum overlap so short stubs cannot qualify by title alone.
	if shared < 16 || 5*shared < 2*(len(a)+len(b)-shared) {
		return ""
	}
	return other
}

func plainDocPath(rel string) bool {
	if len(rel) > 240 || strings.Count(rel, "/") > 20 {
		return false
	}
	for _, part := range strings.Split(rel, "/") {
		if part == "" || strings.HasPrefix(part, ".") {
			return false
		}
		for _, c := range part {
			if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.ContainsRune("_.-", c)) {
				return false
			}
		}
	}
	return true
}

// readAnchor reads one bounded source or documentation file. Callers
// validate the relative path with plainDocPath before opening it.
func readAnchor(root *os.Root, file string) []byte {
	const limit = 96 << 10
	for dir := path.Dir(file); dir != "."; dir = path.Dir(dir) {
		if info, err := root.Lstat(dir); err != nil || !info.IsDir() {
			return nil
		}
	}
	info, err := root.Lstat(file)
	if err != nil || !info.Mode().IsRegular() || info.Size() > limit {
		return nil
	}
	f, err := root.Open(file)
	if err != nil {
		return nil
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return nil
	}
	body, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(body)) != info.Size() || !utf8.Valid(body) || bytes.IndexByte(body, 0) >= 0 {
		return nil
	}
	return body
}

func documentTerms(root *os.Root, file string) map[string]bool {
	body := readAnchor(root, file)
	if body == nil {
		return nil
	}
	terms := map[string]bool{}
	for _, word := range strings.FieldsFunc(string(body), func(c rune) bool {
		return !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c == '_' || c >= '0' && c <= '9')
	}) {
		word = strings.TrimLeft(word, "0123456789")
		if len(word) >= 3 {
			terms[strings.ToLower(word)] = true
		}
	}
	return terms
}
