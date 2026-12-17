package delivery

import (
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index/shift"
	"github.com/mex-memory/mex/native/internal/contract"
)

const compatibilityLocator = "compatibility-locator"

var releaseTag = lazy(`\bv[0-9]+(?:[.+-][a-zA-Z0-9]+)*\b`)
var releasePolicy = lazy(`(?i)\b(?:until|through|expires?|temporary|backports?|branches|branch|releases?|revert\w*|supersed\w*|withdrawn|cancell?ed)\b`)

// A version in a review is not proof of the checkout's current release.
// Keep the pin in force on all channels. On a source read only, locate
// the matching transition in the checkout without repeating either the
// instruction or its private quote. Recent decisions have already passed
// the revision, expiry and retirement gates before candidate selection.
func compatibilityPointer(c candidate, env *shapeEnv) string {
	if text := currentCallSites(c, env); text != "" {
		return text
	}
	e := c.item.Entry
	if env == nil || c.moment != momentAnchor || !c.anchorRelease || c.item.Level != "personal" ||
		!e.RecentDecision() || !e.LearnedTrial() || e.Source.Type != "review" || e.Status != "active" ||
		e.Practice != nil || len(e.When) != 0 || len(e.Scope) > 8 || !slices.Contains(e.Scope, c.rel) ||
		shift.DocumentationPath(c.rel) || releasePolicy().MatchString(e.OneLine) || releasePolicy().MatchString(e.Source.Quote) {
		return ""
	}
	for _, check := range e.Checks {
		if check.Kind == "until" {
			return ""
		}
	}
	var doc string
	for _, file := range e.Scope {
		if !plainDocPath(file) {
			return ""
		}
		if shift.DocumentationPath(file) {
			if doc != "" {
				return ""
			}
			doc = file
		}
	}
	if doc == "" || documentHandled(env.views, doc) {
		return ""
	}
	versions := releaseTag().FindAllString(e.Source.Quote, 3)
	if len(versions) != 2 || !slices.Equal(releaseTag().FindAllString(e.OneLine, 2), versions[:1]) {
		return ""
	}
	from, err := strconv.Atoi(versions[0][1:])
	to, nextErr := strconv.Atoi(versions[1][1:])
	if err != nil || nextErr != nil || to <= from {
		return ""
	}
	for _, view := range env.views {
		if view.rel != c.rel || view.name != contract.ToolRead || view.subagent || view.failed || view.unconfirmedShell ||
			view.output == nil || !view.output.OK || view.output.Interrupted || view.output.Background {
			continue
		}
		read := strings.ReplaceAll(strings.TrimSpace(boundedText(view.output.Text, 96<<10)), "\r\n", "\n")
		if !slices.Contains(releaseTag().FindAllString(read, 16), versions[0]) {
			continue
		}
		if ev := env.evaluator(); ev == nil || ev.MissingScope(e.Scope) || env.learned(c.item, c.rel).Verdict != held {
			return ""
		}
		root, err := os.OpenRoot(env.checkout)
		if err != nil {
			return ""
		}
		code, guide := readAnchor(root, c.rel), readAnchor(root, doc)
		root.Close()
		if !strings.Contains(strings.ReplaceAll(string(code), "\r\n", "\n"), read) {
			return ""
		}
		line, api := compatibilityPassage(string(guide), read, e.Source.Quote, versions)
		if line != 0 {
			return fmt.Sprintf("%s Check version compatibility for `%s` in `%s:%d` before changing this code.", entries.Label(e, c.item.Level), api, doc, line)
		}
	}
	return ""
}

// Require a unique passage naming both versions, a function in the
// current read and a full sentence also found in the review. A shared
// version or the name of a file alone is not enough to route a pointer.
func compatibilityPassage(guide, read, quote string, versions []string) (int, string) {
	if strings.Contains(guide, "<!--") {
		return 0, ""
	}
	quote = " " + strings.ToLower(quote)
	var line int
	var api, fence string
	for i, raw := range strings.Split(guide, "\n") {
		text := strings.TrimSpace(raw)
		if strings.HasPrefix(text, "```") || strings.HasPrefix(text, "~~~") {
			if fence == "" {
				fence = text[:3]
			} else if fence == text[:3] {
				fence = ""
			}
			continue
		}
		if fence != "" || len(text) > 2048 || !strings.HasPrefix(raw, text) || strings.HasPrefix(text, ">") ||
			!strings.Contains(text, versions[0]) || !slices.Equal(releaseTag().FindAllString(text, 3), versions) {
			continue
		}
		if line != 0 || releasePolicy().MatchString(text) || strings.ContainsAny(text, "<>") {
			return 0, ""
		}
		for _, sentence := range strings.SplitAfter(strings.ToLower(text), ".") {
			sentence = strings.TrimSpace(sentence)
			if len(strings.Fields(sentence)) >= 8 && strings.HasSuffix(sentence, ".") && strings.Contains(quote, " "+sentence) {
				line = i + 1
				break
			}
		}
		for _, token := range backticked(text) {
			if name, call := strings.CutSuffix(token, "()"); call && len(name) >= 4 && len(name) <= 64 &&
				trialSymbol().MatchString(name) && containsSymbol(read, name) {
				api = name
				break
			}
		}
		if line == 0 || api == "" {
			return 0, ""
		}
	}
	return line, api
}
