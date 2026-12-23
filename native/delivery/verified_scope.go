package delivery

import (
	"path"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index/shift"
	"github.com/mex-memory/mex/native/internal/contract"
)

// tagVerifiedScopeFocus marks an eligible ordinary rule when a verified anchor
// is that rule's file or another source file in the same non-root directory.
// A byte already chosen for another focus decision stays. No path is stored.
func tagVerifiedScopeFocus(focused readFocus, items []entries.Item, anchors []Anchor) readFocus {
	if len(anchors) == 0 || len(items) == 0 || len(items) > maxFocusNotes {
		return focused
	}
	dirs := map[string]struct{}{}
	for _, a := range anchors {
		if ordinarySourcePath(a.Path) {
			dirs[path.Dir(a.Path)] = struct{}{}
		}
	}
	if len(dirs) == 0 {
		return focused
	}
	var out readFocus
	for i := range items {
		it := &items[i]
		if !verifiedScopeRule(it) {
			continue
		}
		if _, ok := dirs[path.Dir(it.Entry.Scope[0])]; !ok {
			continue
		}
		if i < len(focused) && focused[i] != usualRead {
			continue
		}
		if out == nil {
			out = make(readFocus, len(items))
			copy(out, focused)
		}
		out[i] = verifiedScopeRead
	}
	if out == nil {
		return focused
	}
	return out
}

// verifiedScopeRule is a personal active ordinary observed rule on one source
// file. Learned notes, hint gates, triggers, folders and repo-wide scopes are not.
func verifiedScopeRule(it *entries.Item) bool {
	if it == nil || it.Level != "personal" || it.NeedsHintGate || it.Entry == nil || it.Entry.Status != "active" {
		return false
	}
	e := it.Entry
	if e.Evidence != "observed" || e.Source.Type != "observed" || len(e.Scope) != 1 || !ordinarySourcePath(e.Scope[0]) {
		return false
	}
	return armedExactOrdinaryRule(it, e.Scope[0])
}

// sourceCodeExt is the index language list plus Go. The last suffix is what
// counts, so foo.test.ts is source and keys.pem, secrets, and data.csv are not.
var sourceCodeExt = map[string]bool{
	".go": true,
	".ts": true, ".tsx": true, ".mts": true, ".cts": true,
	".js": true, ".jsx": true, ".mjs": true, ".cjs": true,
	".py": true, ".pyi": true,
	".rs": true, ".cs": true,
}

// ordinarySourcePath is one source file outside the checkout root.
func ordinarySourcePath(rel string) bool {
	return rel != "" && path.Dir(rel) != "." && !strings.ContainsAny(rel, "*?[]{}\\") &&
		plainDocPath(rel) && sourceCodeExt[strings.ToLower(path.Ext(rel))] && !shift.DocumentationPath(rel)
}

// noteVerifiedScopedReads admits an anchor-touch when a root Codex command's
// stdout proves the exact file of a rule tagged for this prompt. Byte proof
// never sets generic success, an edit, or test completion. Focus already
// loaded for this collect is reused; an unrelated command does not scan.
func noteVerifiedScopedReads(ev contract.Event, env Environment, groups []*group, focus readFocus, loaded bool) {
	if ev.Agent == "claude-code" {
		noteClaudeVerifiedScopedReads(ev, env, groups, focus, loaded)
		return
	}
	if ev.Tool == nil || ev.Tool.Output == nil || !plausibleLiteralRead(ev.Tool.Input.Command, ev.Tool.Output.Text) ||
		!sameShellRoot(ev.Checkout, ev.Cwd) || !verifiedScopeCommand(ev) || ev.ProjectID == "" {
		return
	}
	if env.Resolve != nil {
		project, checkout := env.Resolve(slash(ev.Cwd), false)
		if project != ev.ProjectID || checkout != ev.Checkout {
			return
		}
	}
	if rel, ok := relTo(ev.Checkout, ev.Cwd); !ok || rel != "" {
		return
	}
	if surfaceSetting(env, ev.ProjectID, "prompt-anchor") == "off" {
		return
	}
	var g *group
	for _, cand := range groups {
		if cand.project == ev.ProjectID && cand.checkout == ev.Checkout && cand.snap != nil {
			g = cand
			break
		}
	}
	if g == nil {
		return
	}
	if !loaded {
		focus = loadFocus(ev, env, g.snap)
	}
	if len(focus) == 0 {
		return
	}
	targets := map[string]bool{}
	var idx []int
	for i := range g.snap.Items {
		if i < len(focus) && focus[i] == verifiedScopeRead && verifiedScopeRule(&g.snap.Items[i]) {
			idx = append(idx, i)
			targets[g.snap.Items[i].Entry.Scope[0]] = true
		}
	}
	if len(idx) == 0 {
		return
	}
	// Paths are already canonical. One tagged scope is required, and every
	// path must be an ordinary source file proven in this checkout.
	proven := map[string]bool{}
	for _, rel := range verifiedScopedPaths(slash(g.checkout), ev.Tool.Input.Command, ev.Tool.Output.Text, func(paths []string) bool {
		if len(paths) == 0 {
			return false
		}
		tagged := false
		for _, rel := range paths {
			if !ordinarySourcePath(rel) || !provenInCheckout(env, g.project, g.checkout, rel) {
				return false
			}
			if targets[rel] {
				tagged = true
			}
		}
		return tagged
	}) {
		proven[rel] = true
	}
	if len(proven) == 0 {
		return
	}
	seen := map[string]bool{}
	for _, c := range g.cands {
		if c.item != nil && c.item.Entry != nil {
			seen[c.item.Entry.ID] = true
		}
	}
	for _, i := range idx {
		it := &g.snap.Items[i]
		rel := it.Entry.Scope[0]
		if seen[it.Entry.ID] || !proven[rel] {
			continue
		}
		seen[it.Entry.ID] = true
		g.cands = append(g.cands, candidate{
			item: it, moment: momentAnchor, tier: tierFile, rel: rel,
			anchorRelease: true, anchorPaths: []string{rel},
		})
	}
}

// plausibleLiteralRead is a cheap gate: bounded command and nonempty stdout,
// starting with a literal cat, ls, or sed. The full parser runs later and
// accepts a safe final read-only rg suffix, so this does not inspect segments.
func plausibleLiteralRead(command, stdout string) bool {
	if command == "" || len(command) > readPrefixMaxCommand || stdout == "" || len(stdout) > readPrefixMaxBytes || strings.TrimSpace(stdout) == "" {
		return false
	}
	command = strings.TrimSpace(command)
	return strings.HasPrefix(command, "cat ") || strings.HasPrefix(command, "cat\t") ||
		strings.HasPrefix(command, "ls ") || strings.HasPrefix(command, "ls\t") ||
		strings.HasPrefix(command, "sed ") || strings.HasPrefix(command, "sed\t")
}

func sameShellRoot(checkout, cwd string) bool {
	return checkout != "" && slash(checkout) == slash(cwd)
}

func verifiedScopeCommand(ev contract.Event) bool {
	if ev.Agent != "codex" || ev.Kind != contract.PostTool || len(ev.Batch) != 0 ||
		ev.AgentID != "" || ev.Background || ev.Tool == nil || ev.Tool.Name != contract.ToolShell ||
		ev.Tool.Output == nil {
		return false
	}
	out := ev.Tool.Output
	return strings.TrimSpace(out.Text) != "" && !contraryReadStatus(out)
}

// contraryReadStatus rejects failure, a nonzero exit, or a header that disagrees
// with the structured status. A missing exit code is not success by itself.
func contraryReadStatus(out *contract.ToolOutput) bool {
	if out == nil || !out.OK || out.Background || out.Interrupted {
		return true
	}
	if out.ExitCode != nil && *out.ExitCode != 0 {
		return true
	}
	if codexFailed(toolView{output: out}) {
		return true
	}
	first, _, _ := strings.Cut(out.Text, "\n")
	rest, ok := strings.CutPrefix(strings.TrimSpace(first), "Exit code:")
	if !ok {
		return false
	}
	code := strings.TrimSpace(rest)
	if out.ExitCode == nil {
		return code != "0"
	}
	return code != strconv.Itoa(*out.ExitCode)
}

// provenInCheckout drops a path that resolves into a nested project.
func provenInCheckout(env Environment, project, checkout, rel string) bool {
	if !ordinarySourcePath(rel) {
		return false
	}
	if env.Resolve == nil {
		return true
	}
	abs := slash(filepath.Join(filepath.FromSlash(checkout), filepath.FromSlash(rel)))
	gotProject, gotCheckout := env.Resolve(abs, true)
	return gotProject == project && gotCheckout == checkout
}
