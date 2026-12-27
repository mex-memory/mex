package delivery

import (
	"fmt"
	"os"
	"strings"

	"github.com/mex-memory/mex/native/index/shift"
	"github.com/mex-memory/mex/native/internal/contract"
)

// A release reference in a review may be historical. Never project the
// instruction forward. If the user asks about the same operation, two
// independent examples in their current read can be useful on their own.
var sinceRelease = lazy(`(?i)\bsince (v[0-9]+)\b`)
var singleArgument = lazy(`^(?:(?:const|let|var) [a-zA-Z_]\w* = )?(?:await )?([a-zA-Z_]\w*)\.([a-zA-Z_]\w*)\(([a-zA-Z_]\w*)\);?$`)

func sharedCalls(text string, names []string) (int, int) {
	if len(names) != 2 || names[0] == names[1] {
		return 0, 0
	}
	var lines [2]int
	receiver, arg := "", ""
	for i, raw := range strings.Split(text, "\n") {
		match := singleArgument().FindStringSubmatch(strings.TrimSpace(raw))
		if match == nil {
			continue
		}
		for k, name := range names {
			if match[2] != name {
				continue
			}
			if lines[k] != 0 || receiver != "" && (receiver != match[1] || arg != match[3]) {
				return 0, 0
			}
			receiver, arg = match[1], match[3]
			lines[k] = i + 1
		}
	}
	if lines[0] == 0 || lines[1] == 0 || lines[0]-lines[1] > 40 || lines[1]-lines[0] > 40 {
		return 0, 0
	}
	return lines[0], lines[1]
}

func currentCallSites(c candidate, env *shapeEnv) string {
	e := c.item.Entry
	if env == nil || !c.requestedAction || c.moment != momentAnchor || !c.anchorRelease || c.item.Level != "personal" ||
		!e.VersionPinned() || !e.LearnedTrial() || e.Kind != "rule" || e.Source.Type != "review" || e.Status != "active" || e.Practice != nil ||
		len(e.When) != 0 || !sourcePath().MatchString(c.rel) || shift.DocumentationPath(c.rel) || processRule(e) ||
		releasePolicy().MatchString(e.OneLine) || releasePolicy().MatchString(e.Source.Quote) {
		return ""
	}
	for _, ch := range e.Checks {
		if ch.Kind == "until" {
			return ""
		}
	}
	version := sinceRelease().FindString(e.OneLine)
	if version == "" || !strings.Contains(e.Source.Quote, version) {
		return ""
	}
	names := backticked(e.OneLine)
	if len(names) != 2 {
		return ""
	}
	for _, name := range names {
		if !fnName().MatchString(name) || !strings.Contains(e.Source.Quote, "`"+name+"`") {
			return ""
		}
	}
	for _, v := range env.views {
		if v.rel != c.rel || v.name != contract.ToolRead || v.subagent || v.failed || v.unconfirmedShell || v.output == nil || !v.output.OK || v.output.Interrupted || v.output.Background {
			continue
		}
		if ev := env.evaluator(); ev == nil || ev.MissingScope(e.Scope) || env.learned(c.item, c.rel).Verdict != held {
			return ""
		}
		root, err := os.OpenRoot(env.checkout)
		if err != nil {
			return ""
		}
		code := strings.ReplaceAll(string(readAnchor(root, c.rel)), "\r\n", "\n")
		root.Close()
		if code == "" || len(v.output.Text) > 96<<10 || strings.TrimSpace(code) != strings.TrimSpace(strings.ReplaceAll(v.sourceText(96<<10), "\r\n", "\n")) {
			continue
		}
		a, b := sharedCalls(code, names)
		if a != 0 {
			return fmt.Sprintf("Current examples: compare the arguments to `%s` at `%s:%d` and `%s` at `%s:%d`.", names[0], c.rel, a, names[1], c.rel, b)
		}
	}
	return ""
}
