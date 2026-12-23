package delivery

import (
	"os"
	"path"
	"strings"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
)

const (
	claudeVerifiedMaxBatch  = 64
	claudeVerifiedMaxReads  = 32
	claudeVerifiedMaxShift  = 4
	claudeVerifiedMinShift  = 2
	claudeVerifiedMaxSuffix = 8
	claudeVerifiedMaxBytes  = 4 * (96 << 10)
)

// noteClaudeVerifiedScopedReads admits an anchor-touch when a completed Claude
// Code Bash tool proves the exact file of a rule tagged for this prompt.
// Named Read stays on the existing route. Byte proof never sets generic
// success, an edit, or test completion.
func noteClaudeVerifiedScopedReads(ev contract.Event, env Environment, groups []*group, focus readFocus, loaded bool) {
	if ev.Kind != contract.PostToolBatch || ev.AgentID != "" || ev.Background || ev.ProjectID == "" ||
		ev.SessionID == "" || len(ev.Batch) == 0 || len(ev.Batch) > claudeVerifiedMaxBatch ||
		ev.Checkout == "" || ev.Cwd == "" {
		return
	}
	if surfaceSetting(env, ev.ProjectID, "prompt-anchor") == "off" {
		return
	}
	var g *group
	for _, cand := range groups {
		if cand.project == ev.ProjectID && slash(cand.checkout) == slash(ev.Checkout) && cand.snap != nil {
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
	if len(idx) == 0 || !claudeBatchMayProve(ev.Batch) {
		return
	}
	if env.Resolve != nil {
		project, checkout := env.Resolve(slash(ev.Cwd), false)
		if project != ev.ProjectID || slash(checkout) != slash(ev.Checkout) {
			return
		}
	}
	endRel, ok := claudeCheckoutCwd(ev.Checkout, ev.Cwd)
	if !ok {
		return
	}
	priorRel, cats, shifted, ok := claudeClassifyBatch(ev.Batch, ev.Checkout, ev.Cwd, endRel)
	if !ok {
		return
	}
	cwdRel := endRel
	if shifted {
		cwdRel = priorRel
		if env.Resolve != nil {
			priorAbs := slash(ev.Checkout)
			if priorRel != "" {
				priorAbs += "/" + priorRel
			}
			project, checkout := env.Resolve(priorAbs, false)
			if project != ev.ProjectID || slash(checkout) != slash(ev.Checkout) {
				return
			}
		}
	}
	rels := make([]string, len(cats))
	seen := map[string]bool{}
	tagged := false
	for i, cat := range cats {
		rel, joined := claudeJoinRel(cwdRel, cat.arg)
		if !joined || !ordinarySourcePath(rel) || seen[rel] && shifted {
			return
		}
		seen[rel] = true
		if targets[rel] {
			tagged = true
		}
		rels[i] = rel
	}
	if !tagged {
		return
	}
	for _, rel := range rels {
		if !provenInCheckout(env, g.project, g.checkout, rel) {
			return
		}
	}
	proof := newClaudeProof(g.checkout)
	defer proof.close()
	if !proof.ready(rels, cats, endRel, shifted) {
		return
	}
	proven := map[string]bool{}
	for i, cat := range cats {
		if !proof.match(rels[i], cat.stdout) {
			if shifted {
				return
			}
			continue
		}
		if targets[rels[i]] {
			proven[rels[i]] = true
		}
	}
	if len(proven) == 0 {
		return
	}
	delivered := map[string]bool{}
	for _, c := range g.cands {
		if c.item != nil && c.item.Entry != nil {
			delivered[c.item.Entry.ID] = true
		}
	}
	for _, i := range idx {
		it := &g.snap.Items[i]
		rel := it.Entry.Scope[0]
		if delivered[it.Entry.ID] || !proven[rel] {
			continue
		}
		delivered[it.Entry.ID] = true
		g.cands = append(g.cands, candidate{
			item: it, moment: momentAnchor, tier: tierFile, rel: rel,
			anchorRelease: true, anchorPaths: []string{rel},
		})
	}
}

func claudeBatchMayProve(batch []contract.Tool) bool {
	for _, tool := range batch {
		if !claudeBashTool(tool) {
			continue
		}
		if _, ok := claudeLiteralCatPath(tool.Input.Command); ok {
			return true
		}
	}
	return false
}

type claudeProof struct {
	checkout string
	root     *os.Root
	bodies   map[string]string
	reads    int
	bytes    int
}

type claudeCatCall struct {
	arg, stdout string
}

func newClaudeProof(checkout string) *claudeProof {
	return &claudeProof{checkout: checkout, bodies: map[string]string{}}
}

func (p *claudeProof) close() {
	if p.root != nil {
		_ = p.root.Close()
		p.root = nil
	}
}

func (p *claudeProof) open() bool {
	if p.root != nil {
		return true
	}
	root, err := readPrefixOpen(slash(p.checkout))
	if err != nil {
		return false
	}
	p.root = root
	return true
}

func (p *claudeProof) ready(rels []string, cats []claudeCatCall, endRel string, shifted bool) bool {
	if !p.open() {
		return false
	}
	total := 0
	for i, rel := range rels {
		info, ok := p.regular(rel)
		if !ok {
			return false
		}
		total += int(info.Size())
		if total > claudeVerifiedMaxBytes {
			return false
		}
		if !shifted {
			continue
		}
		other, joined := claudeJoinRel(endRel, cats[i].arg)
		if !joined || other == rel {
			return false
		}
		if _, err := p.root.Lstat(other); err == nil || !os.IsNotExist(err) {
			return false
		}
	}
	return true
}

func (p *claudeProof) match(rel, stdout string) bool {
	body := p.body(rel)
	return body != "" && checkoutBytesMatch(stdout, body)
}

func (p *claudeProof) regular(rel string) (os.FileInfo, bool) {
	if p.root == nil || !ordinarySourcePath(rel) {
		return nil, false
	}
	for dir := path.Dir(rel); dir != "."; dir = path.Dir(dir) {
		info, err := p.root.Lstat(dir)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return nil, false
		}
	}
	info, err := p.root.Lstat(rel)
	if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return nil, false
	}
	return info, true
}

func (p *claudeProof) body(rel string) string {
	if body, ok := p.bodies[rel]; ok {
		return body
	}
	if p.reads >= claudeVerifiedMaxReads || !p.open() {
		return ""
	}
	p.reads++
	body := readPrefixBody(p.root, rel)
	if body == nil {
		return ""
	}
	p.bytes += len(body)
	if p.bytes > claudeVerifiedMaxBytes {
		return ""
	}
	p.bodies[rel] = string(body)
	return p.bodies[rel]
}

func claudeClassifyBatch(batch []contract.Tool, checkout, endCwd, endRel string) (priorRel string, cats []claudeCatCall, shifted, ok bool) {
	if cats, ok = claudeStableCats(batch); ok {
		return endRel, cats, false, true
	}
	return claudeShiftedCats(batch, checkout, endCwd, endRel)
}

func claudeStableCats(batch []contract.Tool) ([]claudeCatCall, bool) {
	if len(batch) == 0 || len(batch) > claudeVerifiedMaxReads {
		return nil, false
	}
	cats := make([]claudeCatCall, 0, len(batch))
	for _, tool := range batch {
		cat, ok := claudeSuccessfulCat(tool)
		if !ok {
			return nil, false
		}
		cats = append(cats, cat)
	}
	return cats, true
}

func claudeShiftedCats(batch []contract.Tool, checkout, endCwd, endRel string) (string, []claudeCatCall, bool, bool) {
	if len(batch) < claudeVerifiedMinShift+1 || len(batch) > claudeVerifiedMaxShift+1 {
		return "", nil, false, false
	}
	last := batch[len(batch)-1]
	dir, ok := claudeFinalCd(last)
	if !ok {
		return "", nil, false, false
	}
	prior, reversed := claudeReverseCd(checkout, endCwd, dir)
	if !reversed {
		return "", nil, false, false
	}
	priorRel, known := claudeUnderCheckout(checkout, prior)
	if !known {
		return "", nil, false, false
	}
	if got, joined := claudeJoinDir(priorRel, dir); !joined || got != endRel {
		return "", nil, false, false
	}
	if !claudeCheckoutCwdOK(checkout, priorRel) {
		return "", nil, false, false
	}
	cats := make([]claudeCatCall, 0, len(batch)-1)
	seen := map[string]bool{}
	for _, tool := range batch[:len(batch)-1] {
		cat, good := claudeSuccessfulCat(tool)
		if !good || seen[cat.arg] {
			return "", nil, false, false
		}
		seen[cat.arg] = true
		cats = append(cats, cat)
	}
	if len(cats) < claudeVerifiedMinShift || len(cats) > claudeVerifiedMaxShift {
		return "", nil, false, false
	}
	return priorRel, cats, true, true
}

func claudeSuccessfulCat(tool contract.Tool) (claudeCatCall, bool) {
	if !claudeBashTool(tool) {
		return claudeCatCall{}, false
	}
	arg, ok := claudeLiteralCatPath(tool.Input.Command)
	if !ok || !claudeShellFinished(tool.Output) || claudeRewrittenRead(tool.Output.Text) {
		return claudeCatCall{}, false
	}
	return claudeCatCall{arg: arg, stdout: tool.Output.Text}, true
}

func claudeBashTool(tool contract.Tool) bool {
	return tool.Name == contract.ToolShell && (tool.RawName == "" || tool.RawName == "Bash")
}

func claudeFinalCd(tool contract.Tool) (string, bool) {
	if !claudeBashTool(tool) || !claudeCdFinished(tool.Output) || claudeCdDiagnostic(tool.Output.Text) ||
		claudePersistedOutput(tool.Output.Text) {
		return "", false
	}
	return claudeCdCommand(tool.Input.Command)
}

func claudeLiteralCatPath(command string) (string, bool) {
	parts, ok := claudeCommandParts(command)
	if !ok || len(parts) != 1 || parts[0].Before != "" {
		return "", false
	}
	words, parsed := readPrefixWords(parts[0].Text)
	if !parsed || len(words) != 2 || words[0].quoted || words[0].text != "cat" {
		return "", false
	}
	if strings.HasPrefix(words[1].text, "-") || !claudeRelLiteral(words[1].text) {
		return "", false
	}
	return words[1].text, true
}

func claudeCdCommand(command string) (string, bool) {
	parts, ok := claudeCommandParts(command)
	if !ok || len(parts) == 0 || len(parts) > claudeVerifiedMaxSuffix+1 || parts[0].Before != "" {
		return "", false
	}
	words, parsed := readPrefixWords(parts[0].Text)
	if !parsed || len(words) != 2 || words[0].quoted || words[0].text != "cd" || strings.HasPrefix(words[1].text, "-") || !claudeRelLiteral(words[1].text) {
		return "", false
	}
	for _, part := range parts[1:] {
		if part.Before != ";" || claudeDroppedTrailingOp(part.Text) || !claudeReadOnlySuffix(part.Text) {
			return "", false
		}
	}
	return words[1].text, true
}

func claudeCommandParts(command string) ([]shellparse.Part, bool) {
	if command == "" || len(command) > readPrefixMaxCommand || strings.ContainsAny(command, "\x00\r") {
		return nil, false
	}
	if shellparse.CompactCommand(command) != command {
		return nil, false
	}
	if claudeDroppedTrailingOp(command) {
		return nil, false
	}
	parts := shellparse.OrderedParts(command)
	if len(parts) == 0 || parts[0].Text == shellparse.TruncatedPart {
		return nil, false
	}
	return parts, true
}

func claudeReadOnlySuffix(seg string) bool {
	words, ok := readPrefixWords(seg)
	if !ok || len(words) == 0 || words[0].quoted {
		return false
	}
	for _, w := range words {
		if w.text == "cd" || w.text == "pushd" || w.text == "popd" || strings.ContainsAny(w.text, "$`\n\r<>") {
			return false
		}
	}
	switch words[0].text {
	case "sed":
		return claudeBoundedSed(words)
	case "cat":
		return len(words) == 2 && claudeRelLiteral(words[1].text)
	case "ls":
		return len(words) == 1 || len(words) == 2 && claudeRelLiteral(words[1].text)
	case "grep":
		return claudeBoundedGrep(words)
	default:
		return false
	}
}

func claudeBoundedSed(words []readPrefixWord) bool {
	if len(words) != 4 || words[1].quoted || words[1].text != "-n" || words[2].quoted {
		return false
	}
	if _, _, ok := readPrefixSpan(words[2].text); !ok {
		return false
	}
	return claudeRelLiteral(words[3].text)
}

func claudeBoundedGrep(words []readPrefixWord) bool {
	if len(words) < 3 {
		return false
	}
	i := 1
	for i < len(words) && strings.HasPrefix(words[i].text, "-") {
		if words[i].quoted {
			return false
		}
		switch words[i].text {
		case "-n", "-E", "-nE", "-En":
		default:
			return false
		}
		i++
	}
	if i >= len(words) {
		return false
	}
	i++
	if i >= len(words) {
		return false
	}
	for ; i < len(words); i++ {
		if !claudeGrepOperand(words[i].text) {
			return false
		}
	}
	return true
}

func claudeGrepOperand(p string) bool {
	if claudeRelLiteral(p) {
		return true
	}
	if !strings.HasPrefix(p, "*.") || strings.Count(p, "*") != 1 || strings.Contains(p, "/") {
		return false
	}
	ext := p[2:]
	if ext == "" {
		return false
	}
	for _, c := range ext {
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9') {
			return false
		}
	}
	return true
}

func claudeJoinRel(base, arg string) (string, bool) {
	if !claudeRelLiteral(arg) {
		return "", false
	}
	rel := arg
	if base != "" {
		if !plainDocPath(base) {
			return "", false
		}
		rel = base + "/" + arg
	}
	if !ordinarySourcePath(rel) {
		return "", false
	}
	return rel, true
}

func claudeJoinDir(base, dir string) (string, bool) {
	if !claudeRelLiteral(dir) {
		return "", false
	}
	rel := dir
	if base != "" {
		if !plainDocPath(base) {
			return "", false
		}
		rel = base + "/" + dir
	}
	if !plainDocPath(rel) {
		return "", false
	}
	return rel, true
}

func claudeUnderCheckout(checkout, abs string) (string, bool) {
	root := strings.TrimSuffix(slash(checkout), "/")
	p := strings.TrimSuffix(slash(abs), "/")
	if root == "" || p == "" {
		return "", false
	}
	if p == root {
		return "", true
	}
	if !strings.HasPrefix(p, root+"/") {
		return "", false
	}
	rel := p[len(root)+1:]
	if !plainDocPath(rel) {
		return "", false
	}
	return rel, true
}

func claudeCheckoutCwd(checkout, cwd string) (string, bool) {
	rel, ok := claudeUnderCheckout(checkout, cwd)
	if !ok || !claudeCheckoutCwdOK(checkout, rel) {
		return "", false
	}
	return rel, true
}

func claudeCheckoutCwdOK(checkout, rel string) bool {
	root, err := readPrefixOpen(slash(checkout))
	if err != nil {
		return false
	}
	defer root.Close()
	if rel == "" {
		return true
	}
	for dir := rel; dir != "."; dir = path.Dir(dir) {
		info, err := root.Lstat(dir)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return false
		}
	}
	return true
}

func claudeReverseCd(checkout, cwd, dir string) (string, bool) {
	cwd = strings.TrimSuffix(slash(cwd), "/")
	if !claudeRelLiteral(dir) {
		return "", false
	}
	suffix := "/" + dir
	if !strings.HasSuffix(cwd, suffix) {
		return "", false
	}
	prior := strings.TrimSuffix(cwd, suffix)
	if prior == "" {
		return "", false
	}
	if _, ok := claudeUnderCheckout(checkout, prior); !ok {
		return "", false
	}
	return prior, true
}

func claudeCdFinished(out *contract.ToolOutput) bool {
	if out == nil || !out.OK || out.Background || out.Interrupted {
		return false
	}
	if out.ExitCode != nil && *out.ExitCode != 0 {
		return false
	}
	if len(out.Text) > readPrefixMaxBytes {
		return false
	}
	first, _, _ := strings.Cut(out.Text, "\n")
	return !strings.HasPrefix(strings.TrimSpace(first), "Exit code")
}

func claudeShellFinished(out *contract.ToolOutput) bool {
	if out == nil || !out.OK || out.Background || out.Interrupted {
		return false
	}
	if out.ExitCode != nil && *out.ExitCode != 0 {
		return false
	}
	if len(out.Text) == 0 || len(out.Text) > readPrefixMaxBytes || claudePersistedOutput(out.Text) {
		return false
	}
	first, _, _ := strings.Cut(out.Text, "\n")
	return !strings.HasPrefix(strings.TrimSpace(first), "Exit code")
}

func claudePersistedOutput(text string) bool {
	head := text
	if len(head) > 240 {
		head = head[:240]
	}
	return strings.Contains(head, "Output too large") || strings.Contains(head, "Saved to ") ||
		strings.Contains(head, "<persisted-output>") || strings.Contains(head, "Full output saved")
}

func claudeRewrittenRead(text string) bool {
	if text == "" {
		return true
	}
	if strings.Contains(text, "-line file shown as outline") || strings.Contains(text, `"type":"file_unchanged"`) ||
		strings.Contains(text, `"type": "file_unchanged"`) {
		return true
	}
	trim := strings.TrimSpace(text)
	return strings.HasPrefix(trim, "{") && strings.Contains(trim, "file_unchanged")
}

func claudeCdDiagnostic(text string) bool {
	if text == "" {
		return false
	}
	lower := strings.ToLower(text)
	if strings.Contains(lower, "no such file") || strings.Contains(lower, "permission denied") ||
		strings.Contains(lower, "line 1: cd") || strings.Contains(lower, "not a directory") {
		return true
	}
	for _, line := range strings.Split(text, "\n") {
		trim := strings.ToLower(strings.TrimSpace(line))
		if strings.HasPrefix(trim, "cd:") || strings.Contains(trim, ": cd:") {
			return true
		}
	}
	return false
}

func claudeDroppedTrailingOp(command string) bool {
	s := strings.TrimSpace(command)
	return strings.HasSuffix(s, "&&") || strings.HasSuffix(s, "||") || strings.HasSuffix(s, "&") || strings.HasSuffix(s, "|")
}

func claudeRelLiteral(p string) bool {
	if p == "" || strings.HasPrefix(p, "-") || claudeAbsPath(p) || strings.ContainsAny(p, "\\\x00\n\r$`*?[]{}|;<>&") || strings.Contains(p, "//") {
		return false
	}
	if strings.HasPrefix(p, "./") || strings.Contains(p, "/./") || strings.HasSuffix(p, "/.") || strings.HasPrefix(p, "~") {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return plainDocPath(p)
}

func claudeAbsPath(p string) bool {
	p = slash(p)
	if strings.HasPrefix(p, "/") {
		return true
	}
	return len(p) >= 3 && p[1] == ':' && (p[2] == '/' || p[2] == '\\')
}

func checkoutBytesMatch(got, body string) bool {
	if got == "" || strings.TrimSpace(got) == "" || body == "" {
		return false
	}
	if got == body {
		return true
	}
	return strings.HasSuffix(body, "\n") && got == body[:len(body)-1]
}
