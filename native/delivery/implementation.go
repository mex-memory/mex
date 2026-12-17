package delivery

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/internal/contract"
)

// A request to follow an existing implementation can name its subject in
// prose without spelling the function's action prefix. Never search across
// files: the request must identify exactly one current file. Give only the
// location and symbol, never untrusted source text.
var implementationIntent = lazy(`(?i)\b(?:existing|current|same|established|original) (?:[a-z0-9_-]+ ){0,2}(?:implementation|layout|convention|pattern|logic|generator|helper|structure|format)\b`)
var implementationWork = lazy(`(?i)\b(?:write|add|implement|introduce|create|match|locate|find|reuse|follow|mirror)\b`)
var unsafeImplementation = lazy(`(?i)\b(?:not|never|without|ignore|avoid|unrelated|except|skip|instead|only (?:document|explain|comment|format))\b|n't\b`)
var sourcePath = lazy(`^[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*\.[a-zA-Z0-9]{1,8}$`)
var fnName = lazy(`^[a-zA-Z][a-zA-Z0-9_]{5,79}$`)

func implementationWorkText(text string) bool {
	return len(text) <= 1024 && implementationIntent().MatchString(text) && implementationWork().MatchString(text) &&
		!unsafeImplementation().MatchString(text) && !inspectionSafety().MatchString(text) && !capture.Pasted(text)
}

// Compare literal adjacent words, not stems or distant keywords. The first
// part names the operation, the exact remaining compound names the subject.
func implementationSubject(name string) string {
	if !fnName().MatchString(name) {
		return ""
	}
	var b strings.Builder
	for i, c := range name {
		if c >= 'A' && c <= 'Z' && i > 0 && name[i-1] >= 'a' && name[i-1] <= 'z' {
			b.WriteByte(' ')
		}
		if c == '_' {
			c = ' '
		}
		b.WriteRune(c)
	}
	parts := strings.Fields(strings.ToLower(b.String()))
	if len(parts) < 3 || len(parts) > 5 {
		return ""
	}
	switch parts[0] {
	case "setup", "build", "create", "construct", "read", "write", "prepare", "generate", "make", "resolve", "load", "render", "parse", "configure", "compute", "format", "get", "find", "save", "store":
	default:
		return ""
	}
	for _, word := range parts[1:] {
		if len(word) < 3 || genericTrialTerm(word) {
			return ""
		}
	}
	return strings.Join(parts[1:], " ")
}

func implementationHit(text string, outline []index.Symbol) (index.Symbol, bool) {
	if len(outline) > 512 {
		return index.Symbol{}, false
	}
	query := " " + strings.ToLower(text) + " "
	var found index.Symbol
	for _, s := range outline {
		if s.Kind != "function" && s.Kind != "method" || s.Start < 1 || s.End <= s.Start {
			continue
		}
		subject := implementationSubject(s.Name)
		if subject == "" || !strings.Contains(query, " "+subject+" ") {
			continue
		}
		if found.Start != 0 {
			return index.Symbol{}, false
		}
		found = s
	}
	return found, found.Start != 0
}

// FileInfo reports the last parsed hash even when there are line shifts.
// Require its exact bytes and the named declaration on the indexed line.
func liveImplementation(root, rel, hash string, s index.Symbol) bool {
	const limit = 256 << 10
	r, err := os.OpenRoot(root)
	if err != nil {
		return false
	}
	defer r.Close()
	// Refuse links, special files and oversized paths before opening. The
	// path might have been replaced since anchor extraction or indexing.
	name := filepath.FromSlash(rel)
	info, err := r.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || info.Size() > limit {
		return false
	}
	f, err := r.Open(name)
	if err != nil {
		return false
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() > limit || !os.SameFile(info, st) {
		return false
	}
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || len(data) > limit || !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return false
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:16]) != hash {
		return false
	}
	n := 0
	for line := range bytes.Lines(data) {
		n++
		if n == s.Start {
			return len(line) <= 512 && wordIn(string(line), s.Name)
		}
	}
	return false
}

func suggestImplementation(ev contract.Event, idx *index.Reader, a *Anchor) {
	text := ev.Prompt.Text
	if !implementationWorkText(text) || len(a.Path) > 120 || !sourcePath().MatchString(a.Path) ||
		a.Text != a.Path || inspectionSafety().MatchString(a.Path) {
		return
	}
	out, miss := idx.Outline(a.Path)
	if miss != nil || out == nil || out.Dropped != 0 {
		return
	}
	hit, ok := implementationHit(text, out.Symbols)
	if !ok || idx.DefinitionCount(hit.Name) != 1 {
		return
	}
	info, miss := idx.FileInfo(a.Path)
	if miss != nil || info == nil || info.IsTest || !liveImplementation(ev.Checkout, a.Path, info.Hash, hit) {
		return
	}
	a.Signature = hit.Name
	a.Line = hit.Start
}
