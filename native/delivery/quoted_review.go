package delivery

import (
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/pattern"
)

// A second spelling is considered only for a single-line reversal of the
// reviewed fix. Ordinary literals, including hand-written rules, stay exact.
type reviewEdit struct {
	fixed, proposed, reviewed string
}

// The trigger must be an entire call or type application with a single
// unescaped string argument, optionally preceded by one identifier.
var quotedForm = lazy(`^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*([(<])(?:[A-Za-z_]\w*,[ \t]*)?(?:'[\w.$-]+'|"[\w.$-]+")([)>])$`)

func reviewSpelling(rel, literal string) string {
	m := quotedForm().FindStringSubmatch(literal)
	if m == nil {
		return ""
	}
	switch filepath.Ext(rel) {
	case ".js", ".mjs", ".cjs", ".jsx":
		if m[1] != "(" {
			return ""
		}
	case ".ts", ".mts", ".cts", ".tsx":
	default:
		return ""
	}
	if (m[1] == "(") != (m[2] == ")") {
		return ""
	}
	i, j := strings.IndexAny(literal, "'\""), len(literal)-2
	q := "'"
	if literal[i] == '\'' {
		q = "\""
	}
	return literal[:i] + q + literal[i+1:j] + q + literal[j+1:]
}

func singleReview(it *entries.Item, rel string) bool {
	e := it.Entry
	return bumpType(it) == "anti" && e.Source.Producer == "learn-deeper" && e.Evidence == "review" && e.Source.Type == "review" &&
		len(e.Scope) == 1 && e.Scope[0] == rel && len(e.When) == 1 && e.When[0].Type == "anti" && e.When[0].Match == "literal"
}

// Light snapshots omit the fixture. Collect a bounded number of possible
// replays here and require the full note and the pinned file before stopping.
func reviewedEdits(snap *entries.Snapshot, v toolView, out []bump) []bump {
	if len(out) >= bumpMaxReasons || !v.knownEdit || (v.name != contract.ToolEdit && v.name != contract.ToolPatch) ||
		len(v.added) > 2048 || len(v.removed) > 2048 || !strings.ContainsAny(v.added, "'\"") {
		return out
	}
	added, old := strings.TrimSuffix(v.added, "\n"), strings.TrimSuffix(v.removed, "\n")
	if old == "" || strings.Count(added, "'")+strings.Count(added, "\"") != 2 || strings.ContainsAny(old, "\r\n") || strings.ContainsAny(added, "\r\n/\\\x60") {
		return out
	}
	for i := range snap.Items {
		it := &snap.Items[i]
		e := it.Entry
		if !singleReview(it, v.rel) {
			continue
		}
		t := e.When[0]
		if !strings.ContainsAny(t.Pattern, "'\"") {
			continue
		}
		other := reviewSpelling(v.rel, t.Pattern)
		if other == "" || strings.Count(added, other) != 1 || strings.Contains(added, t.Pattern) ||
			strings.Contains(old, other) || strings.Contains(old, t.Pattern) {
			continue
		}
		edit := &reviewEdit{fixed: old, proposed: added, reviewed: strings.Replace(added, other, t.Pattern, 1)}
		t.Pattern = other // Tell the user which spelling this edit actually adds.
		out = append(out, bump{item: it, trigger: t, rel: v.rel, project: v.project, check: v.checkout, review: edit})
		if len(out) >= bumpMaxReasons {
			break
		}
	}
	return out
}

func hasReviewLine(block, line string) bool {
	return strings.Contains("\n"+block+"\n", "\n"+line+"\n")
}

func (edit *reviewEdit) proved(e *entries.Entry, rel, checkout, other string) bool {
	if !singleReview(&entries.Item{Entry: e}, rel) || e.Fix == nil || e.Fix.Path != rel || !hasReviewLine(e.Fix.Snippet, edit.fixed) {
		return false
	}
	t := e.When[0]
	if reviewSpelling(rel, t.Pattern) != other {
		return false
	}
	// A supporting count alone could have been measured on the original
	// delimiter. Check the actual bytes at that same baseline for both.
	var digest, fixedDigest string
	var contrast bool
	for _, c := range e.Checks {
		if c.Kind == "pattern" && c.Role == "supporting" && c.Target["scope"] == rel && c.Target["pattern"] == t.Pattern &&
			c.Target["match"] == "literal" && c.Target["expect"] == "at-most" && c.Saw["count"] == float64(0) {
			digest = c.Files[rel]
		}
		if c.Kind == "pattern" && c.Role == "complete" && c.Target["scope"] == rel && c.Target["match"] == "literal" && c.Target["expect"] == "present" {
			if marker, _ := c.Target["pattern"].(string); marker != "" && strings.Contains(e.Fix.Snippet, marker) {
				fixedDigest = c.Files[rel]
			}
		}
		if c.Kind != "fixture" || c.Role != "complete" || c.Saw["ok"] != true {
			continue
		}
		proves, _ := c.Target["proves"].([]any)
		pairs, _ := c.Target["pairs"].([]any)
		if len(proves) != 1 || proves[0] != float64(0) || len(pairs) != 1 {
			continue
		}
		pair, _ := pairs[0].(map[string]any)
		before, _ := pair["before"].(map[string]any)
		after, _ := pair["after"].(map[string]any)
		a, _ := before["text"].(string)
		z, _ := after["text"].(string)
		if pair["path"] == rel && pair["commit"] == e.Fix.Commit && before["hash"] == contentHash(a) && after["hash"] == contentHash(z) &&
			hasReviewLine(a, edit.reviewed) && hasReviewLine(z, edit.fixed) &&
			pattern.CodeCount("literal", t.Pattern, a) == 1 && !strings.Contains(z, t.Pattern) && !strings.Contains(z, other) {
			contrast = true
		}
	}
	if !contrast || digest == "" || fixedDigest != digest {
		return false
	}
	const limit = 64 << 10
	f, err := os.OpenInRoot(checkout, filepath.FromSlash(rel))
	if err != nil {
		return false
	}
	defer f.Close()
	if info, err := f.Stat(); err != nil || !info.Mode().IsRegular() || info.Size() > limit {
		return false
	}
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || len(data) > limit || contentHash(string(data)) != digest {
		return false
	}
	current := pattern.NormalizeCode(string(data))
	if strings.Count(current, edit.fixed) != 1 || !hasReviewLine(current, edit.fixed) || !strings.Contains(current, e.Fix.Snippet) ||
		strings.Contains(current, t.Pattern) || strings.Contains(current, other) || pattern.CodeCount("structural", t.Pattern, current) != 0 {
		return false
	}
	// The same line inside a multiline comment or template is data, not code.
	proposed := strings.Replace(current, edit.fixed, edit.proposed, 1)
	return pattern.CodeCount("literal", other, proposed) == 1
}
