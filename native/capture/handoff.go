package capture

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record/place"
)

// A handoff is .mex/handoffs/<branch slug>.md in the repo, written by
// `mex handoff` with no AI and committed by its author (sheet 56). It is
// delivered once at session start on that branch, to anyone but its author,
// until it closes: the branch merged, or the receiver committed on it.

const (
	maxHandoffFile = 16 << 10
	// maxHandoffText bounds what goes to the model: about 100-200 tokens.
	maxHandoffText = 1000
)

var slugUnsafe = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`[^A-Za-z0-9._-]+`) })

// HandoffSlug turns a branch name into a file name. src/knowledge/handoff.ts
// holds the same rule.
func HandoffSlug(branch string) string {
	s := strings.Trim(slugUnsafe().ReplaceAllString(branch, "-"), "-.")
	if len(s) > 100 {
		s = strings.TrimRight(s[:100], "-.")
	}
	if s == "" {
		return "branch"
	}
	return s
}

// HandoffRel is the handoff's repo-relative path for a branch.
func HandoffRel(branch string) string { return ".mex/handoffs/" + HandoffSlug(branch) + ".md" }

// Handoff is a parsed handoff file.
type Handoff struct {
	Branch string
	From   string
	Body   string
}

// ParseHandoff reads the front matter and body of a version 1 handoff file.
// src/knowledge/handoff-format.ts holds the same rules. The front matter
// sits between two exact "---" lines, with no byte order mark, and holds
// one "key: value" per line: mex, version, branch, from and created once
// each, to at most once, and nothing else.
func ParseHandoff(text string) (Handoff, bool) {
	// The limit counts the bytes as stored, before CRLF becomes LF.
	if len(text) > maxHandoffFile || !utf8.ValidString(text) || strings.IndexByte(text, 0) >= 0 {
		return Handoff{}, false
	}
	text = strings.ReplaceAll(text, "\r\n", "\n")
	rest, ok := strings.CutPrefix(text, "---\n")
	if !ok || strings.IndexByte(text, '\r') >= 0 {
		return Handoff{}, false
	}
	fields := map[string]string{}
	for {
		line, after, found := strings.Cut(rest, "\n")
		if !found {
			return Handoff{}, false
		}
		rest = after
		if line == "---" {
			break
		}
		k, raw, _ := strings.Cut(line, ": ")
		v := handoffField(k, raw)
		if v == "" || fields[k] != "" {
			return Handoff{}, false
		}
		fields[k] = v
	}
	// Every stored value is nonempty, so a missing field reads as "".
	for _, k := range []string{"mex", "version", "branch", "from", "created"} {
		if fields[k] == "" {
			return Handoff{}, false
		}
	}
	body := strings.TrimFunc(rest, handoffSpace)
	if body == "" {
		return Handoff{}, false
	}
	return Handoff{Branch: fields["branch"], From: fields["from"], Body: body}, true
}

// handoffSpace covers every rune that Go or JavaScript trims.
func handoffSpace(r rune) bool { return unicode.IsSpace(r) || r == '\uFEFF' }

// handoffField decodes one value, or returns "" when the key or value is
// invalid. mex, version and created take only the bare form MEX writes.
func handoffField(k, raw string) string {
	switch k {
	case "mex":
		if raw == "handoff" {
			return raw
		}
	case "version":
		if raw == "1" {
			return raw
		}
	case "created":
		// The round trip refuses spellings other than YYYY-MM-DD.
		if d, err := time.Parse(time.DateOnly, raw); err == nil && d.Format(time.DateOnly) == raw {
			return raw
		}
	case "branch", "from", "to":
		return handoffScalar(raw)
	}
	return ""
}

// handoffScalar decodes a JSON string as Node writes it, or a legacy plain
// or single-quoted value. Padded values are refused, never trimmed.
func handoffScalar(raw string) string {
	v := raw
	switch {
	case raw == "":
		return ""
	case raw[0] == '"':
		// encoding/json skips trailing space, so the quote must end the line.
		if raw[len(raw)-1] != '"' || json.Unmarshal([]byte(raw), &v) != nil {
			return ""
		}
	case raw[0] == '\'':
		if len(raw) < 2 || raw[len(raw)-1] != '\'' || strings.ContainsAny(raw[1:len(raw)-1], `'"\`) {
			return ""
		}
		v = raw[1 : len(raw)-1]
	case !handoffPlain(raw):
		return ""
	}
	// encoding/json may turn an unpaired surrogate escape into U+FFFD.
	if strings.TrimFunc(v, handoffSpace) != v ||
		strings.ContainsFunc(v, func(r rune) bool { return unicode.IsControl(r) || r == utf8.RuneError }) {
		return ""
	}
	return v
}

// handoffPlain reports an unquoted value that reads one way only. Others
// need a JSON string.
func handoffPlain(v string) bool {
	return !strings.ContainsAny(v, "'\"\\\u2028\u2029\uFEFF") &&
		strings.IndexByte("[]{},&*!|>%@`#", v[0]) < 0 &&
		(strings.IndexByte("-?:", v[0]) < 0 || (len(v) > 1 && v[1] != ' ')) &&
		!strings.Contains(v, ": ") && !strings.HasSuffix(v, ":") && !strings.Contains(v, " #") &&
		v != "~" && !strings.EqualFold(v, "null")
}

// readHandoff reads the branch's handoff from the working tree. Redirected
// folders or files are ignored.
func readHandoff(checkout, branch string) (string, bool) {
	dir := checkout
	for _, part := range []string{".mex", "handoffs"} {
		dir = filepath.Join(dir, part)
		info, err := os.Lstat(dir)
		if err != nil || !info.IsDir() {
			return "", false
		}
	}
	text, err := readSmall(filepath.Join(dir, HandoffSlug(branch)+".md"), maxHandoffFile)
	if err != nil {
		return "", false
	}
	h, ok := ParseHandoff(text)
	if !ok || h.Branch != branch {
		return "", false
	}
	return strings.ReplaceAll(text, "\r\n", "\n"), true
}

// HandoffCarry builds the handoff block for a new session on its branch.
func HandoffCarry(ev contract.Event) (Carry, bool) {
	if ev.AgentID != "" || ev.Checkout == "" || ev.SessionID == "" {
		return Carry{}, false
	}
	branch := Branch(ev.Checkout)
	if branch == "" {
		return Carry{}, false
	}
	working, ok := readHandoff(ev.Checkout, branch)
	if !ok {
		return Carry{}, false
	}
	rel := HandoffRel(branch)
	// The commit that wrote it, and its author. An uncommitted handoff is
	// still with its author.
	out, err := git(ev.Checkout, "log", "-1", "--format=%H%x00%ae", "--", rel)
	commit, author, found := strings.Cut(strings.TrimSpace(out), "\x00")
	if err != nil || !found || !isSHA(commit) {
		return Carry{}, false
	}
	// Bind the delivered body to the commit used for its author and notice.
	// A local edit (staged or unstaged) is still a draft and must not consume
	// the committed handoff's once-only notice. Accept checkout CRLF only.
	committed, err := git(ev.Checkout, "cat-file", "blob", commit+":"+rel)
	if err != nil || len(committed) > maxHandoffFile || strings.ReplaceAll(committed, "\r\n", "\n") != working {
		return Carry{}, false
	}
	h, ok := ParseHandoff(committed)
	if !ok || h.Branch != branch {
		return Carry{}, false
	}
	if HandoffClosed(ev.Checkout, branch, commit, author) {
		return Carry{}, false
	}
	if me, err := git(ev.Checkout, "config", "user.email"); err == nil && strings.EqualFold(strings.TrimSpace(me), author) {
		return Carry{}, false // the author doesn't receive their own handoff
	}
	body := Redact(h.Body)
	if len(body) > maxHandoffText {
		body = clip(body, maxHandoffText-len("…")) + "…"
	}
	text := "Handoff for " + branch + " from a teammate (written by `mex handoff`, not verified):\n" + body
	// The checkout may have switched branches while git ran.
	if Branch(ev.Checkout) != branch {
		return Carry{}, false
	}
	return Carry{EntryID: "mex:handoff", NoticeID: "handoff:" + place.ShortHash(ev.Checkout+"\x00"+branch+"\x00"+commit), Text: text, Tokens: Tokens(text)}, true
}

// HandoffClosed reports a handoff that closed itself: its branch merged, or
// someone other than its author committed on the branch after it.
func HandoffClosed(checkout, branch, commit, author string) bool {
	merged, known := Merged(checkout, branch, Head(checkout, branch))
	// Unknown is not "still open": say nothing, and do not delete the file.
	if !known || merged {
		return true
	}
	out, err := git(checkout, "log", "--format=%ae", commit+"..HEAD")
	if gitUnanswered(err) {
		return true
	}
	if err != nil {
		return false
	}
	for _, email := range strings.Fields(out) {
		if !strings.EqualFold(email, author) {
			return true
		}
	}
	return false
}
